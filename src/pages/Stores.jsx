import React, { useState, useEffect, useRef, useCallback } from "react";
import { base44 } from "@/api/base44Client";
import StoreCard from "../components/stores/StoreCard";
import StoreForm from "../components/stores/StoreForm";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Plus, Building2 } from "lucide-react";
import { getData, invalidate } from "../components/utils/dataManager";
import { createStoreLocal, updateStoreLocal, deleteStoreLocal } from "../components/utils/offlineMutations";
import { offlineDB } from "../components/utils/offlineDatabase";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { sortStores } from "../components/utils/sorting";
import { mergeUsersWithAppUsers } from "../components/utils/driverUtils";
import { userHasRole, isAppOwner, isDriverLevelStoresViewer } from "../components/utils/userRoles";
import { useUser } from "../components/utils/UserContext";
import { useAppData } from "../components/utils/AppDataContext";
import { useCompanyStoreScope, filterRowsByCompany } from "../components/utils/companyScope";
import SmartRefreshIndicator from '../components/layout/SmartRefreshIndicator';
import StoreOnlineStatusBanner from '../components/stores/StoreOnlineStatusBanner';
import { edmontonTodayKey } from '@/components/utils/albertaTime';

export default function StoresPage() {
  const { currentUser } = useUser();

  // OWNER DIRECTIVE (Dec 15 2026): "Riyaz should have the same access to the Stores
  // page as drivers do." His account carries admin + driver, so every admin branch
  // on this page and inside StoreCard would open for him. For this page only his
  // app_roles are narrowed to driver, so the page and its cards render exactly the
  // driver view: active stores only, no company filter, no Add Store, no edit or
  // delete, no store-hours or slot editing. userHasRole reads app_roles only, so
  // this is all it takes; his account itself is untouched everywhere else.
  const driverLevelViewer = isDriverLevelStoresViewer(currentUser);
  const pageUser = React.useMemo(() => (
    driverLevelViewer && currentUser && Array.isArray(currentUser.app_roles) ?
    { ...currentUser, app_roles: currentUser.app_roles.filter((r) => r !== 'admin') } :
    currentUser),
  [currentUser, driverLevelViewer]);
  const {
    stores: contextStores = [],
    cities: contextCities = [],
    users: contextUsers = [],
    appUsers: contextAppUsers = [],
    deliveries: contextDeliveries = [],
    selectedDate: contextSelectedDate = null,
    isDataLoaded: contextDataLoaded
  } = useAppData();
  // CRITICAL: Track max store count to detect wipe origins via console
  const maxStoreCountRef = useRef(0);
  const [stores, setStores] = useState(() => contextStores.length ? sortStores(contextStores) : []);
  const [cities, setCities] = useState(() => contextCities.length ? contextCities : []);
  // COMPANY FILTER (owner request Dec 13 2026): a company selector sits to the left
  // of + Add Store so the page can be narrowed to one company's stores. Companies
  // come from the offline copy first (instant, no API call), then the server list.
  const [companies, setCompanies] = useState([]);
  const [companyFilter, setCompanyFilter] = useState('all');
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const local = await offlineDB.getAll(offlineDB.STORES.COMPANIES).catch(() => []);
        if (alive && Array.isArray(local) && local.length) setCompanies(local);
        const server = await base44.entities.Company.list('-created_date', 50).catch(() => null);
        if (alive && Array.isArray(server) && server.length) setCompanies(server);
      } catch (_) { /* filter simply stays hidden */ }
    })();
    return () => { alive = false; };
  }, []);
  const activeCompanies = React.useMemo(
    () => (companies || []).filter((c) => c && c.name && c.status !== 'inactive'),
    [companies]
  );
  // A store belongs to a company by its own company_id, or by the company's
  // store_ids list (the two records are maintained separately, so either counts).
  const storeMatchesCompany = React.useCallback((store, company) => {
    if (!store || !company) return true;
    if (String(store.company_id || '') === String(company.id)) return true;
    return Array.isArray(company.store_ids) && company.store_ids.includes(store.id);
  }, []);

  // Hydrate stores from offline IndexedDB on mount — runs before AppDataContext syncs
  useEffect(() => {
    if (stores.length > 0) return; // already seeded from context
    (async () => {
      try {
        const { offlineDB } = await import('../components/utils/offlineDatabase');
        const offlineStores = await offlineDB.getAll(offlineDB.STORES.STORES);
        if ((offlineStores || []).length > 0) setStores(sortStores(offlineStores));
      } catch (_) {/* non-critical */}
    })();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const [drivers, setDrivers] = useState(() => {
    if (!contextUsers.length) return [];
    return contextUsers.
    filter((u) => u && u.status === 'active' && (userHasRole(u, 'driver') || userHasRole(u, 'dispatcher') || userHasRole(u, 'admin'))).
    sort((a, b) => {
      const orderA = a.sort_order ?? Infinity;
      const orderB = b.sort_order ?? Infinity;
      if (orderA !== orderB) return orderA - orderB;
      return (a.user_name || a.full_name || '').localeCompare(b.user_name || b.full_name || '');
    });
  });
  const [allUsers, setAllUsers] = useState(() => contextUsers.length ? contextUsers : []);

  // Drivers should only ever see active stores on this page — inactive
  // stores aren't stops they get assigned to, so showing them was just
  // clutter/confusion. Admins and dispatchers still see every store
  // (active + inactive) since they manage store status here.
  const isPureDriverViewer = !!(pageUser && userHasRole(pageUser, 'driver') && !userHasRole(pageUser, 'admin') && !userHasRole(pageUser, 'dispatcher') && !userHasRole(pageUser, 'store_owner'));
  const { companyIds: activeCompanyIds } = useCompanyStoreScope();

  const visibleStores = React.useMemo(() => {
    let list = isPureDriverViewer ? stores.filter((store) => store.status !== 'inactive') : stores;
    // COMPANY SCOPE (owner directive Dec 15 2026): a company-assigned user must not
    // see another company's stores — the page's own IndexedDB seed is unscoped.
    list = filterRowsByCompany(list, activeCompanyIds);
    if (companyFilter !== 'all') {
      const company = activeCompanies.find((c) => String(c.id) === String(companyFilter));
      if (company) list = list.filter((store) => storeMatchesCompany(store, company));
    }
    return list;
  }, [stores, isPureDriverViewer, companyFilter, activeCompanies, storeMatchesCompany, activeCompanyIds]);

  // ----- Dispatcher limited view for ALL stores -----
  // Dispatchers see every store card in the limited format: basic header
  // info, who is on duty for the selected date, the projected pickup window
  // (or actual pickup time once picked up), and a call button only (no
  // navigate). Applies to their own stores too (owner directive Sep 27).
  const isDispatcherViewer = !!(pageUser && (userHasRole(pageUser, 'dispatcher') || userHasRole(pageUser, 'store_owner')) && !userHasRole(pageUser, 'admin'));

  const dispatcherSummaries = React.useMemo(() => {
    if (!isDispatcherViewer) return {};
    const dateStr = contextSelectedDate || (typeof window !== 'undefined' && window.__appSelectedDate) || (localStorage.getItem('global_selected_date') || edmontonTodayKey());
    // Day-of-week determines which slot row applies (weekday/saturday/sunday)
    const dayIdx = new Date(`${dateStr}T12:00:00`).getDay();
    const dayKey = dayIdx === 0 ? 'sunday' : dayIdx === 6 ? 'saturday' : 'weekday';

    // AppUser lookup by either id form, for duty status + name resolution
    const auById = new Map();
    (contextAppUsers || []).forEach((au) => {
      if (!au) return;
      if (au.id) auById.set(au.id, au);
      if (au.user_id) auById.set(au.user_id, au);
    });

    const dateDeliveries = (contextDeliveries || []).filter((d) => d && d.delivery_date === dateStr);

    const out = {};
    stores.forEach((store) => {
      const slots = [];
      [['am', 'AM'], ['pm', 'PM']].forEach(([half, label]) => {
        const enabled = store[`${dayKey}_${half}_enabled`] !== false;
        const driverId = store[`${dayKey}_${half}_driver_id`] || store[`driver_${dayKey}_${half}`] || null;
        const fallbackName = store[`${dayKey}_${half}_driver`] || store[`driver_${dayKey}_${half}`] || '';
        if (!enabled && !driverId) return;
        const au = driverId ? auById.get(driverId) : null;
        const driverName = (au && (au.user_name || au.full_name)) || fallbackName || null;
        const onDuty = au ? (au.driver_status === 'on_duty' || au.driver_status === 'online') : null;

        // If the pickup for this slot is already completed, show the time it
        // was picked up instead of the projected window.
        const pickup = dateDeliveries.find((d) =>
          d.store_id === store.id && !d.patient_id && d.driver_id &&
          (d.am_pm === label || d.am_pm === label.toLowerCase()) &&
          (d.status === 'completed' || d.status === 'cancelled')
        );
        const windowStr = (store[`${dayKey}_${half}_start`] && store[`${dayKey}_${half}_end`])
          ? `${store[`${dayKey}_${half}_start`]} - ${store[`${dayKey}_${half}_end`]}`
          : null;

        slots.push({
          half: label,
          driverName,
          onDuty,
          windowStr,
          pickedUpAt: pickup?.actual_delivery_time ? pickup.actual_delivery_time.slice(11, 16) : null,
          pickedUpBy: pickup?.driver_name || null
        });
      });
      out[store.id] = { dateStr, slots };
    });
    return out;
  }, [isDispatcherViewer, stores, contextAppUsers, contextDeliveries, contextSelectedDate]);
  const [showForm, setShowForm] = useState(false);
  const [editingStore, setEditingStore] = useState(null);
  const [isLoading, setIsLoading] = useState(true);
  const skipNextContextSync = React.useRef(false);

  useEffect(() => {
    loadData();

    const handleOfflineRecordReplaced = (event) => {
      const { entity, oldId, record } = event.detail || {};
      if (entity !== 'Store' || !oldId || !record) return;
      setStores((prev) => sortStores(prev.map((store) => store.id === oldId ? record : store)));
    };

    window.addEventListener('offlineMutationRecordReplaced', handleOfflineRecordReplaced);

    // Listen for store updates from StoreCard (app fees checkbox, etc.)
    // CRITICAL: Always merge surgically — never fetch/replace. A full reload on every
    // store update would clear unmatched stores from React state, causing all devices to
    // lose stores that don't match the current city/date filter in AppDataContext.
    const handleStoreUpdated = async (event) => {
      const { storeId, updatedStore } = event.detail || {};
      if (!storeId || !updatedStore) return;
      setStores((prev) => sortStores(prev.map((store) => store.id === storeId ? { ...store, ...updatedStore } : store)));
    };
    window.addEventListener('storeUpdated', handleStoreUpdated);
    return () => {
      window.removeEventListener('offlineMutationRecordReplaced', handleOfflineRecordReplaced);
      window.removeEventListener('storeUpdated', handleStoreUpdated);
    };
  }, []);

  // WebSocket real-time subscription for Store entity changes
  useEffect(() => {
    const unsubscribe = base44.entities.Store.subscribe((event) => {
      console.log(`📡 [Stores] WebSocket: Store ${event.id} ${event.type}`);
      if (event.type === 'create') {
        setStores((prev) => sortStores([...prev.filter((s) => s.id !== event.id), event.data]));
        if (event.data) {
          offlineDB.bulkSave(offlineDB.STORES.STORES, [event.data]).catch(() => {});
        }
      } else if (event.type === 'update') {
        setStores((prev) => sortStores(prev.map((s) => s.id === event.id ? { ...s, ...event.data } : s)));
        if (event.data) {
          offlineDB.bulkSave(offlineDB.STORES.STORES, [event.data]).catch(() => {});
        }
      } else if (event.type === 'delete') {
        setStores((prev) => prev.filter((s) => s.id !== event.id));
        offlineDB.deleteRecord(offlineDB.STORES.STORES, event.id).catch(() => {});
      }
    });
    return unsubscribe;
  }, []);

  // DIAGNOSTIC: Track max store count — logs a warning + trace if stores drops unexpectedly.
  // Guards against re-entry — only checks once per shrink event.
  const storeShrinkGateRef = useRef(false);
  useEffect(() => {
    if (stores.length > maxStoreCountRef.current) {
      maxStoreCountRef.current = stores.length;
      storeShrinkGateRef.current = false;
    } else if (stores.length < maxStoreCountRef.current && stores.length > 0 && !storeShrinkGateRef.current) {
      storeShrinkGateRef.current = true;
      console.warn(`🛑 [Stores] Store count dropped from ${maxStoreCountRef.current} → ${stores.length}. Source:`, new Error().stack?.split('\n').slice(2, 6).join('\n'));
      // Attempt to restore from offline DB
      (async () => {
        try {
          const { offlineDB } = await import('../components/utils/offlineDatabase');
          const allFromOffline = await offlineDB.getAll(offlineDB.STORES.STORES);
          if (allFromOffline?.length > stores.length) {
            console.log(`🔄 [Stores] Auto-restoring ${allFromOffline.length} stores from offline DB`);
            setStores(sortStores(allFromOffline));
          } else {
            console.warn(`🛑 [Stores] Offline DB only has ${allFromOffline?.length || 0} stores — cannot auto-restore. Offline DB itself may be incomplete.`);
          }
        } catch (_) {}
      })();
    }
  }, [stores]);

  // Sync context data for real-time updates - OPTIMIZED to prevent unnecessary re-renders
  // CRITICAL: Always MERGE context stores into local state — never replace. Context stores
  // may be city-filtered (from Layout's AppDataContext). Replacing local stores with a
  // filtered subset would wipe out stores from other cities on ALL devices simultaneously.
  useEffect(() => {
    if (contextDataLoaded) {
      if (contextStores.length > 0 && stores.length > 0) {
        // Skip one sync cycle after a local save to avoid overwriting our optimistic state
        if (skipNextContextSync.current) {
          skipNextContextSync.current = false;
        } else {
          // MERGE: only apply stores from context that are updates to existing local stores
          // or new stores (created elsewhere). Never remove stores that context doesn't have.
          const contextMap = new Map(contextStores.map((s) => [s.id, s]));
          const merged = stores.map((s) => contextMap.has(s.id) ? { ...s, ...contextMap.get(s.id) } : s);
          // Add any stores from context that are completely new
          contextStores.forEach((cs) => {
            if (!merged.some((m) => m.id === cs.id)) merged.push(cs);
          });
          const sortedStores = sortStores(merged);
          if (JSON.stringify(sortedStores) !== JSON.stringify(stores)) {
            console.log("🔄 [Stores] Merging updated stores from AppDataContext");
            setStores(sortedStores);
          }
        }
      } else if (contextStores.length > 0 && stores.length === 0) {
        // Only if stores is empty, accept context stores as initial seed
        const sortedStores = sortStores(contextStores);
        if (JSON.stringify(sortedStores) !== JSON.stringify(stores)) {
          console.log("🔄 [Stores] Seeding stores from AppDataContext");
          setStores(sortedStores);
        }
      }
      if (contextCities.length > 0 && JSON.stringify(contextCities) !== JSON.stringify(cities)) {
        console.log("🔄 [Stores] Syncing cities from AppDataContext");
        setCities(contextCities);
      }
      if (contextUsers.length > 0 && contextUsers !== allUsers) {
        const activeDrivers = contextUsers.filter((user) =>
        user &&
        user.status === 'active' && (
        userHasRole(user, 'driver') || userHasRole(user, 'dispatcher') || userHasRole(user, 'admin'))
        );
        const sortedDrivers = activeDrivers.sort((a, b) => {
          const orderA = a.sort_order ?? Infinity;
          const orderB = b.sort_order ?? Infinity;
          if (orderA !== orderB) return orderA - orderB;
          const nameA = a.user_name || a.full_name || '';
          const nameB = b.user_name || b.full_name || '';
          return nameA.localeCompare(nameB);
        });

        // Only update if data changed
        if (JSON.stringify(sortedDrivers) !== JSON.stringify(drivers)) {
          console.log("🔄 [Stores] Syncing drivers from AppDataContext");
          setDrivers(sortedDrivers);
        }
        if (JSON.stringify(contextUsers) !== JSON.stringify(allUsers)) {
          setAllUsers(contextUsers);
        }
      }
    }
  }, [contextDataLoaded, contextStores, contextCities, contextUsers]);

  const loadData = async () => {
    try {
      setIsLoading(true);

      // Fetch stores and cities
      const [storesData, citiesData, authUsers, appUsers] = await Promise.all([
      getData('Store'),
      getData('City'),
      getData('User'),
      getData('AppUser')]
      );

      // Merge users
      const mergedUsers = mergeUsersWithAppUsers(authUsers || [], appUsers || []);

      // Filter to only active drivers/dispatchers/admins
      const activeDrivers = mergedUsers.filter((user) =>
      user &&
      user.status === 'active' && (
      userHasRole(user, 'driver') || userHasRole(user, 'dispatcher') || userHasRole(user, 'admin'))
      );

      // Sort stores and drivers
      const sortedStores = sortStores(storesData || []);
      const sortedDrivers = activeDrivers.sort((a, b) => {
        const orderA = a.sort_order ?? Infinity;
        const orderB = b.sort_order ?? Infinity;
        if (orderA !== orderB) return orderA - orderB;
        const nameA = a.user_name || a.full_name || '';
        const nameB = b.user_name || b.full_name || '';
        return nameA.localeCompare(nameB);
      });

      setStores(sortedStores);
      setCities(citiesData || []);
      setDrivers(sortedDrivers);
      setAllUsers(mergedUsers);
    } catch (error) {
      console.error("Error loading data:", error);
      alert("Failed to load stores. Please refresh the page.");
    } finally {
      setIsLoading(false);
    }
  };

  const handleAddStore = () => {
    if (driverLevelViewer) return;
    setEditingStore(null);
    setShowForm(true);
  };

  const handleEditStore = (store) => {
    // Driver-level viewer (owner directive Dec 15 2026) never edits a store.
    if (driverLevelViewer) return;
    setEditingStore(store);
    setShowForm(true);
  };

  const handleSaveStore = async (storeData) => {
    try {
      let savedStore;
      if (editingStore) {
        savedStore = await updateStoreLocal(editingStore.id, storeData);
        setStores((prev) => sortStores(prev.map((s) => s.id === editingStore.id ? savedStore : s)));
      } else {
        savedStore = await createStoreLocal(storeData);
        setStores((prev) => sortStores([...prev, savedStore]));
      }

      // Close form first to prevent re-render issues
      setShowForm(false);
      setEditingStore(null);

      // Skip the next context sync so our optimistic local state isn't overwritten
      skipNextContextSync.current = true;

      // Dispatch a targeted store update event so Layout merges just this store
      // without triggering a full data reload (which invalidate('Store') would cause).
      window.dispatchEvent(new CustomEvent('storeUpdated', {
        detail: { storeId: savedStore?.id, updatedStore: savedStore }
      }));
    } catch (error) {
      console.error("Error saving store:", error);
      throw error;
    }
  };

  const handleDeleteStore = async (storeId) => {
    // Driver-level viewer (owner directive Dec 15 2026) never deletes a store.
    if (driverLevelViewer) return;
    if (!confirm("Are you sure you want to delete this store? This action cannot be undone.")) {
      return;
    }

    try {
      await deleteStoreLocal(storeId);
      setStores((prev) => prev.filter((s) => s.id !== storeId));
      invalidate('Store');
    } catch (error) {
      console.error("Error deleting store:", error);
      alert("Failed to delete store. Please try again.");
    }
  };

  if (isLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center" style={{ background: 'var(--bg-slate-50)' }}>
        <div className="text-center">
          <div className="animate-spin w-12 h-12 border-4 border-emerald-500 border-t-transparent rounded-full mx-auto mb-4"></div>
          <p className="text-label">Loading stores...</p>
        </div>
      </div>);

  }

  return (
    <div className="h-full flex flex-col overflow-hidden" style={{ background: 'var(--bg-slate-50)' }}>
      {/* Static header */}
      <div className="flex-shrink-0 px-6 pt-6 pb-4 max-w-7xl w-full mx-auto">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            {/* Refresh spinner rides the title row, right of the "Stores" text
                (owner request Dec 13 2026). */}
            <div className="flex items-center gap-2">
              <h1 className="text-3xl font-bold text-body">Stores</h1>
              <SmartRefreshIndicator inline={true} />
            </div>
            <p className="mt-1 text-label">
              Manage your pharmacy store locations and schedules
            </p>
          </div>
          <div className="flex items-center gap-2 flex-shrink-0">
            {/* Company filter — left of + Add Store (owner request Dec 13 2026).
                Hidden when there is only one company, so it never adds a control
                that cannot change anything. */}
            {/* Owner rule (Dec 13 2026): company filters and selectors are visible and
                usable only by the app owner, app wide. */}
            {isAppOwner(pageUser) && activeCompanies.length > 1 && !isPureDriverViewer &&
            <Select value={companyFilter} onValueChange={setCompanyFilter}>
              <SelectTrigger className="w-[190px] bg-white dark:bg-slate-900">
                <div className="flex items-center gap-2 min-w-0">
                  <Building2 className="w-4 h-4 text-slate-500 flex-shrink-0" />
                  <SelectValue placeholder="All Companies" />
                </div>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Companies</SelectItem>
                {activeCompanies.map((c) =>
                <SelectItem key={c.id} value={String(c.id)}>{c.name}</SelectItem>
                )}
              </SelectContent>
            </Select>
            }
            {pageUser && userHasRole(pageUser, 'admin') &&
            <Button
              onClick={handleAddStore}
              className="bg-emerald-500 hover:bg-emerald-600">
              
                <Plus className="w-5 h-5 mr-2" />
                Add Store
              </Button>
            }
          </div>
        </div>

        {/* Online Status Banner */}
        {/* OWNER REQUEST (Dec 13 2026): the status bar follows the company filter, so
            only the selected company's stores are listed. */}
        <StoreOnlineStatusBanner stores={visibleStores} appUsers={contextAppUsers} />
      </div>


      {/* Scrollable content area */}
      <div className="flex-1 overflow-y-auto px-6 pb-6">
        <div className="max-w-8xl mx-auto">
          {visibleStores.length > 0 ?
          <div className="grid gap-5 justify-center" style={{ gridTemplateColumns: 'repeat(auto-fit, 400px)' }}>
              {visibleStores.map((store) =>
            <StoreCard
              key={store.id}
              store={store}
              onEdit={handleEditStore}
              onDelete={handleDeleteStore}
              onSave={handleSaveStore}
              currentUser={pageUser}
              drivers={drivers}
              isLimitedView={pageUser && !userHasRole(pageUser, 'admin')}
              hideEditDelete={pageUser && userHasRole(pageUser, 'dispatcher')}
              isDispatcherOtherStore={isDispatcherViewer}
              dispatcherSummary={dispatcherSummaries[store.id]} />

            )}
            </div> :

          <div className="text-center py-12">
              <p className="mb-4 text-soft">
                {companyFilter !== 'all'
                  ? `No stores found for ${(activeCompanies.find((c) => String(c.id) === String(companyFilter)) || {}).name || 'this company'}`
                  : 'No stores found'}
              </p>
              {companyFilter === 'all' && pageUser && userHasRole(pageUser, 'admin') &&
            <Button onClick={handleAddStore} variant="outline" style={{ borderColor: 'var(--border-slate-300)' }} className="text-body bg-surface">
                  <Plus className="w-4 h-4 mr-2" />
                  Add Your First Store
                </Button>
            }
            </div>
          }
        </div>
      </div>

      <Dialog open={showForm} onOpenChange={setShowForm}>
        <DialogContent className="w-full max-w-2xl max-h-[90vh] overflow-y-auto overflow-x-hidden px-4 sm:px-6 py-3 bg-surface border-surface">
          <StoreForm
            store={editingStore}
            onSave={handleSaveStore}
            onCancel={() => {
              setShowForm(false);
              setEditingStore(null);
            }}
            cities={cities}
            drivers={drivers}
            allUsers={allUsers} />
          
        </DialogContent>
      </Dialog>
    </div>);

}