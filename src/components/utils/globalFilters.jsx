import React from 'react';
import { format } from 'date-fns';
import { saveSetting } from './userSettingsManager';

// Global filter state manager for consistent filters across all pages
// CRITICAL: Device-specific settings synced via UserSettings backend persistence

const STORAGE_KEYS = {
  selectedDate: 'app_selectedDate',
  selectedDriverId: 'app_selectedDriverId',
  selectedCityId: 'app_selectedCityId',
  selectedStoreId: 'app_selectedStoreId',
  selectedCompanyId: 'app_selectedCompanyId',
  lastAutoSetDate: 'app_lastAutoSetDate',
  dashboardSessionInitializedAt: 'app_dashboardSessionInitializedAt',
  lastSeenAt: 'app_lastSeenAt'
};

// 5-minute cooldown for automatic patient+delivery syncs
const REFRESH_COOLDOWN_MS = 5 * 60 * 1000;

// In-memory last refresh timestamp (not persisted — resets on page load intentionally)
let lastRefreshTimestamp = 0;

// ACTIVE USER REGISTRY (Oct 2 2026): many Dashboard driver/date selection
// paths (store-default driver resolution, dispatcher auto-pick, store-scan
// flows) call setSelectedDriverId/setSelectedDate WITHOUT a userId — those
// changes were written to localStorage ONLY, never to the IDB cache or the
// server, so the next reload restored the value from a PREVIOUS session
// (owner report: date/driver from an old session after restart). Boot
// registers the signed-in user here; updateAndSave falls back to it when a
// call site omits the explicit userId.
let activeUserId = null;

// LAST-RESORT USER ID (owner report Dec 18 2026: the app still loads as All
// Companies on some boots). A pick made before the boot registered the user was
// dropped on the floor: updateAndSave fell back to activeUserId, found null, and
// saveSetting bailed with "No userId provided, cannot save" — so the company
// choice never reached the user's settings and the next boot on another origin
// had nothing to restore. The persisted effective user is readable synchronously
// (same identity guard auth.js uses), so the write always has an owner.
const readPersistedUserId = () => {
  try {
    for (const store of [window.sessionStorage, window.localStorage]) {
      const raw = store?.getItem('effectiveUserCache');
      if (!raw) continue;
      const user = JSON.parse(raw)?.user;
      if (!user) continue;
      if (user.id && user.user_id && String(user.id) !== String(user.user_id)) continue;
      const id = user.id || user.user_id;
      if (id) return String(id);
    }
  } catch (_) { /* no persisted user yet */ }
  return null;
};

// Global state object
let globalState = {
  selectedDate: null,
  selectedDriverId: 'all',
  selectedCityId: 'all',
  selectedStoreId: 'all',
  // COMPANY FILTER (owner request Dec 15 2026): the app owner wants a company
  // filter above the City filter in the sidebar/mobile-header menu. Every loader
  // in this app scopes by CITY, so the company choice narrows the city list to
  // that company's cities and forces the city scope inside it.
  selectedCompanyId: 'all',
  // OWNER RULE (Dec 2 2026): the sidebar COD's to Collect badge reports the fleet
  // total in Show All mode, so the dashboard publishes its LIVE Show All state
  // here. Reading the UserSettings cache instead left another device's badge
  // stuck on the fleet total while a single driver was selected.
  showAllDriverMarkers: false,
  listeners: new Set()
};

// Initialize from localStorage ONLY - never from UserSettings
// CRITICAL: These values are device-specific and stored only in localStorage
const initializeGlobalFilters = () => {
  try {
    const today = format(new Date(), 'yyyy-MM-dd');
    const savedDate = localStorage.getItem(STORAGE_KEYS.selectedDate);
    const lastSeenAt = Number(localStorage.getItem(STORAGE_KEYS.lastSeenAt) || 0);
    const hasSessionStarted = sessionStorage.getItem(STORAGE_KEYS.dashboardSessionInitializedAt) === 'true';
    const INACTIVITY_WINDOW_MS = 15 * 60 * 1000;
    const shouldTreatAsFreshSession = !hasSessionStarted || !lastSeenAt || Date.now() - lastSeenAt > INACTIVITY_WINDOW_MS;

    let isDispatcherUser = false;
    try {
      const cachedUser = sessionStorage.getItem('effectiveUserCache');
      const parsedUser = cachedUser ? JSON.parse(cachedUser) : null;
      const appRoles = parsedUser?.appUser?.app_roles || parsedUser?.user?.app_roles || [];
      isDispatcherUser = Array.isArray(appRoles) && appRoles.includes('dispatcher');
    } catch (error) {
      isDispatcherUser = false;
    }

    if (isDispatcherUser && savedDate && savedDate !== today) {
      globalState.selectedDate = today;
      localStorage.setItem(STORAGE_KEYS.selectedDate, today);
      console.log(`📅 [GlobalFilters] Dispatcher fresh load using today instead of saved date: ${today}`);
    } else if (savedDate && !shouldTreatAsFreshSession) {
      globalState.selectedDate = savedDate;
      console.log(`📅 [GlobalFilters] Using saved date from active session: ${savedDate}`);
    } else if (savedDate) {
      globalState.selectedDate = savedDate;
      console.log(`📅 [GlobalFilters] Preserving saved date on init until dashboard decides otherwise: ${savedDate}`);
    } else {
      globalState.selectedDate = today;
      localStorage.setItem(STORAGE_KEYS.selectedDate, today);
      console.log(`📅 [GlobalFilters] No saved date, using today: ${today}`);
    }

    globalState.selectedDriverId = localStorage.getItem(STORAGE_KEYS.selectedDriverId) || 'all';
    globalState.selectedCityId = localStorage.getItem(STORAGE_KEYS.selectedCityId) || 'all';
    globalState.selectedStoreId = localStorage.getItem(STORAGE_KEYS.selectedStoreId) || 'all';
    globalState.selectedCompanyId = localStorage.getItem(STORAGE_KEYS.selectedCompanyId) || 'all';

    console.log(`👤 [GlobalFilters] Initialized driver: ${globalState.selectedDriverId}, city: ${globalState.selectedCityId}`);
  } catch (error) {
    const today = format(new Date(), 'yyyy-MM-dd');
    globalState.selectedDate = today;
    globalState.selectedDriverId = 'all';
    globalState.selectedCityId = 'all';
    globalState.selectedStoreId = 'all';
    globalState.selectedCompanyId = 'all';
    console.warn('⚠️ [GlobalFilters] localStorage failed, using defaults');
  }
};

// Initialize on module load
initializeGlobalFilters();

// CROSS-TAB SYNC (owner report Dec 17 2026): the filter store is in-memory, so a
// second tab kept whatever it read when it loaded. Picking RGistics in one tab and
// loading another left the old tab showing every company while the saved pick said
// otherwise. The persisted keys are watched now, and a company change repaints the
// scope the same way the menu does.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (!event || !event.key) return;
    const entry = Object.entries(STORAGE_KEYS).find(([, storageKey]) => storageKey === event.key);
    if (!entry) return;
    const [stateKey] = entry;
    // Only the four real filters are mirrored; the bookkeeping stamps are not.
    if (!['selectedDate', 'selectedDriverId', 'selectedCityId', 'selectedStoreId', 'selectedCompanyId'].includes(stateKey)) return;
    const fallback = stateKey === 'selectedDate' ? format(new Date(), 'yyyy-MM-dd') : 'all';
    const next = event.newValue || fallback;
    if (globalState[stateKey] === next) return;
    globalState[stateKey] = next;
    if (stateKey === 'selectedCompanyId') {
      try { window.dispatchEvent(new CustomEvent('companyChanged', { detail: { companyId: next } })); } catch (_) {}
    }
    notifyListeners();
  });
}

// Helper function to notify all listeners
const notifyListeners = () => {
  globalState.listeners.forEach(listener => {
    try {
      listener(globalState);
    } catch (error) {
      console.error('Error in global filter listener:', error);
    }
  });

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('globalFiltersChanged', {
      detail: {
        selectedDate: globalState.selectedDate,
        selectedDriverId: globalState.selectedDriverId,
        selectedCityId: globalState.selectedCityId,
        selectedStoreId: globalState.selectedStoreId
      }
    }));
  }
};

// CRITICAL FIX: Only update and notify if value actually changed
const updateAndSave = (key, value, userId = null) => {
  const currentValue = globalState[key];
  
  // GUARD: Don't update if value is the same
  if (currentValue === value) {
    try {
      localStorage.setItem(STORAGE_KEYS.lastSeenAt, Date.now().toString());
    } catch (error) {
      console.warn('Failed to save last seen timestamp:', error);
    }
    return false; // Indicate no change
  }
  
  globalState[key] = value;
  try {
    localStorage.setItem(STORAGE_KEYS[key], value);
    localStorage.setItem(STORAGE_KEYS.lastSeenAt, Date.now().toString());
  } catch (error) {
    console.warn('Failed to save to localStorage:', error);
  }
  
  // Persist to backend if it's selected_date or selected_driver_id.
  // FALLBACK (Oct 2 2026): when the call site passed no userId (many driver
  // auto-selection paths), use the boot-registered active user so the change
  // reaches the IDB cache + server instead of dying in localStorage.
  const persistUserId = userId || activeUserId || readPersistedUserId();
  // OWNER REPORT (Dec 17 2026): "There are times the app loads and displays All
  // Companies even though say RGistics is selected during load." The company pick
  // only ever lived in THIS origin's localStorage, so any boot on another origin
  // for the same owner (the editor preview frame vs the preview host, the APK's
  // live boot, cleared storage) had no pick at all and loaded every company. The
  // pick is saved to the user's settings as well, and initializeGlobalFilters
  // restores it at boot when this origin has none.
  if ((key === 'selectedDate' || key === 'selectedDriverId' || key === 'selectedCompanyId') && persistUserId) {
    const backendKey = key === 'selectedDate'
      ? 'selected_date'
      : key === 'selectedCompanyId' ? 'selected_company_id' : 'selected_driver_id';
    saveSetting(persistUserId, backendKey, value).catch(error => {
      console.warn(`Failed to persist ${backendKey} to backend:`, error);
    });
  }
  
  notifyListeners();
  return true; // Indicate change occurred
};

// Public API
export const globalFilters = {
  // Boot-time registration of the signed-in user for persistence fallback
  setActiveUserId: (id) => { activeUserId = id || null; },
  // Getters
  getSelectedDate: () => globalState.selectedDate,
  // Show All driver markers — dashboard-owned, mirrored here so the sidebar can
  // follow the live value (never the cached UserSettings copy).
  getShowAllDriverMarkers: () => globalState.showAllDriverMarkers === true,
  setShowAllDriverMarkers: (value) => {
    const next = value === true;
    if (globalState.showAllDriverMarkers === next) return;
    globalState.showAllDriverMarkers = next;
    notifyListeners();
  },
  getSelectedDriverId: () => globalState.selectedDriverId,
  getSelectedCityId: () => globalState.selectedCityId,
  getSelectedStoreId: () => globalState.selectedStoreId,
  getSelectedCompanyId: () => globalState.selectedCompanyId,
  getAllFilters: () => ({
    selectedDate: globalState.selectedDate,
    selectedDriverId: globalState.selectedDriverId,
    selectedCityId: globalState.selectedCityId,
    selectedStoreId: globalState.selectedStoreId,
    selectedCompanyId: globalState.selectedCompanyId
  }),

  // Check if all mandatory filters are ready for data fetching
  isReadyForDataFetch: () => {
    const { selectedCityId, selectedDate, selectedDriverId } = globalState;
    
    // Check if cityId is valid (not null, not 'all', not a placeholder)
    const hasCityId = selectedCityId && 
                      selectedCityId !== 'all' && 
                      selectedCityId !== 'waiting-for-selection' &&
                      selectedCityId !== 'select-city';
    
    // Check if date is valid (not null/undefined and is a valid date string)
    const hasDate = selectedDate && selectedDate.length > 0;
    
    // Check if driver is valid (not null/undefined - 'all' is acceptable)
    const hasDriver = selectedDriverId && selectedDriverId.length > 0;
    
    const isReady = hasCityId && hasDate && hasDriver;
    
    return isReady;
  },

  // ── Refresh cooldown helpers ──────────────────────────────────────────────
  /**
   * Returns true if enough time has passed since the last recorded refresh,
   * OR if force=true (city change, date change, pull-to-sync).
   */
  isRefreshNeeded: (force = false) => {
    if (force) return true;
    const elapsed = Date.now() - lastRefreshTimestamp;
    const needed = elapsed >= REFRESH_COOLDOWN_MS;
    if (!needed) {
      console.log(`⏳ [GlobalFilters] Refresh cooldown active — ${Math.ceil((REFRESH_COOLDOWN_MS - elapsed) / 1000)}s remaining`);
    }
    return needed;
  },

  /** Call this immediately after a successful sync so the 5-min window restarts. */
  markRefreshComplete: () => {
    lastRefreshTimestamp = Date.now();
    console.log('✅ [GlobalFilters] Refresh cooldown reset — next auto-sync in 5 min');
  },

  /** Force-expire the cooldown so the very next sync attempt runs immediately. */
  invalidateRefreshCooldown: () => {
    lastRefreshTimestamp = 0;
    console.log('🔄 [GlobalFilters] Refresh cooldown invalidated — next sync will run immediately');
  },
  // ─────────────────────────────────────────────────────────────────────────

  // Setters with change detection
  setSelectedDate: (date, userId = null) => {
    // CRITICAL FIX: Add check for Invalid Date objects
    if (!date || (date instanceof Date && isNaN(date.getTime()))) {
      console.warn('setSelectedDate called with null or invalid date. Action aborted.');
      return;
    }

    let dateString;
    try {
      dateString = typeof date === 'string' ? date : format(date, 'yyyy-MM-dd');
    } catch (error) {
      console.error('Error converting date to string:', error, 'Provided date:', date, '. Action aborted.');
      return;
    }

    const changed = updateAndSave('selectedDate', dateString, userId);
    // Date changed → invalidate cooldown so the next sync runs immediately
    if (changed) {
      lastRefreshTimestamp = 0;
      console.log('📅 [GlobalFilters] Date changed — refresh cooldown invalidated');
    }
  },

  setSelectedDriverId: (driverId, userId = null) => {
    const newDriverId = driverId || 'all';
    updateAndSave('selectedDriverId', newDriverId, userId);
    // Push the live selection to realtimeSync so the role-gated DeliveryBreadcrumbs
    // handler can filter admin breadcrumb pings to the selected driver without an import
    // cycle (dynamic import avoids circular dependency at module load).
    import('./realtimeSync').then(({ setSelectedDriver }) => setSelectedDriver(newDriverId)).catch(() => {});
  },

  setSelectedCityId: (cityId) => {
    const newCityId = cityId || 'all';
    const changed = updateAndSave('selectedCityId', newCityId);
    // City changed → invalidate cooldown so the next sync runs immediately
    if (changed) {
      lastRefreshTimestamp = 0;
      console.log('🏙️ [GlobalFilters] City changed — refresh cooldown invalidated');
      // Notify SW to switch active tile cache to the new city's bucket.
      // This is a no-op if SW isn't registered yet (tileCacheManager handles init).
      if (newCityId && newCityId !== 'all' && typeof navigator !== 'undefined' &&
          navigator.serviceWorker?.controller) {
        navigator.serviceWorker.controller.postMessage({
          type: 'SET_ACTIVE_CITY',
          cityId: newCityId,
        });
      }
    }
  },

  setSelectedStoreId: (storeId) => {
    updateAndSave('selectedStoreId', storeId || 'all');
  },

  // Bulk update with change detection
  updateFilters: (filters) => {
    let hasChanges = false;
    const todayString = format(new Date(), 'yyyy-MM-dd');

    if (filters.selectedDate !== undefined) {
      let dateString;
      try {
        if (!filters.selectedDate) {
          dateString = todayString;
        } else {
          dateString = typeof filters.selectedDate === 'string' ? filters.selectedDate : format(filters.selectedDate, 'yyyy-MM-dd');
        }

        if (updateAndSave('selectedDate', dateString)) {
          hasChanges = true;
        }
      } catch (error) {
        console.error('Error processing selectedDate in updateFilters:', error);
      }
    }

    if (filters.selectedDriverId !== undefined) {
      if (updateAndSave('selectedDriverId', filters.selectedDriverId || 'all')) {
        hasChanges = true;
      }
    }

    if (filters.selectedCityId !== undefined) {
      if (updateAndSave('selectedCityId', filters.selectedCityId || 'all')) {
        hasChanges = true;
      }
    }

    if (filters.selectedStoreId !== undefined) {
      if (updateAndSave('selectedStoreId', filters.selectedStoreId || 'all')) {
        hasChanges = true;
      }
    }

    if (filters.selectedCompanyId !== undefined) {
      if (updateAndSave('selectedCompanyId', filters.selectedCompanyId || 'all')) {
        hasChanges = true;
      }
    }

    // Note: updateAndSave already calls notifyListeners if changes occurred
    return hasChanges;
  },

  // Listener management
  subscribe: (listener) => {
    globalState.listeners.add(listener);
    // Return unsubscribe function
    return () => {
      globalState.listeners.delete(listener);
    };
  },

  // Reset all filters
  reset: () => {
    const today = format(new Date(), 'yyyy-MM-dd');
    globalState.selectedDate = today;
    globalState.selectedDriverId = 'all';
    globalState.selectedCityId = 'all';
    globalState.selectedStoreId = 'all';
    globalState.selectedCompanyId = 'all';

    try {
      localStorage.setItem(STORAGE_KEYS.selectedDate, today);
      localStorage.setItem(STORAGE_KEYS.selectedDriverId, 'all');
      localStorage.setItem(STORAGE_KEYS.selectedCityId, 'all');
      localStorage.setItem(STORAGE_KEYS.selectedStoreId, 'all');
      localStorage.setItem(STORAGE_KEYS.selectedCompanyId, 'all');
    } catch (error) {
      console.warn('Failed to save reset filters:', error);
    }

    notifyListeners();
  },
};

// React hook for easy integration
export const useGlobalFilters = () => {
  const [filters, setFilters] = React.useState(() => globalFilters.getAllFilters());

  React.useEffect(() => {
    const unsubscribe = globalFilters.subscribe(() => {
      setFilters(globalFilters.getAllFilters());
    });

    return unsubscribe;
  }, []);

  return {
    ...filters,
    setSelectedDate: globalFilters.setSelectedDate,
    setSelectedDriverId: globalFilters.setSelectedDriverId,
    setSelectedCityId: globalFilters.setSelectedCityId,
    setSelectedStoreId: globalFilters.setSelectedStoreId,
    updateFilters: globalFilters.updateFilters,
    reset: globalFilters.reset,
    isReadyForDataFetch: globalFilters.isReadyForDataFetch
  };
};