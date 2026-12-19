import { format } from 'date-fns';
import { globalFilters } from '../utils/globalFilters';
import { userHasRole, isAppOwner } from '../utils/userRoles';
import { invalidateCompanyStoreScope } from '../utils/companyScope';
import { saveSetting } from '../utils/userSettingsManager';

/**
 * Sets globalFilters (selectedDate + selectedDriverId) based on role-based priorities:
 * - Drivers: always today + their own driver ID
 * - Dispatchers: always today + saved driver preference (or 'all')
 * - Admins: restore saved date + driver (defaults to today/'all')
 * - Fallback: today + all
 */
export function initializeGlobalFilters(fetchedUser, savedSettings) {
  const todayStr = format(new Date(), 'yyyy-MM-dd');
  const s = savedSettings || {};

  // Register the signed-in user FIRST so every restore call below (and every
  // later dashboard selection) persists with the right user even if a call
  // site omits the explicit userId.
  globalFilters.setActiveUserId(fetchedUser.id);

  const isDriverOnly = userHasRole(fetchedUser, 'driver') && !userHasRole(fetchedUser, 'admin');
  const isDispatcherOnly = userHasRole(fetchedUser, 'dispatcher') && !userHasRole(fetchedUser, 'admin');
  const isAdmin = userHasRole(fetchedUser, 'admin');

  // PERSISTENCE FIX (owner report Nov 8 2026: "the selected driver resets to the
  // admin user on refresh/restart"). A server setting that came back empty used
  // to overwrite the good local selection with 'all', and the dashboard then fell
  // back to the admin's own id. Trust order is now: saved server value → the
  // selection already in this device's globalFilters/localStorage → 'all'.
  // OWNER REPORT (Dec 13 2026): "for administrators and dispatchers, when the app
  // loads or refreshes on the dashboard it always reloads the selected driver from
  // the last session. I've been noticing that when I am administrator and the app
  // owner reloads or refreshes the dashboard it always defaults back to me as the
  // driver." selected_driver_id is a DEVICE setting, so THIS device's stored value
  // is by definition the last pick made here. The old order trusted the SERVER copy
  // first, and on a rate-limited or failed write (common on the editor device) the
  // server keeps a stale id — usually the admin's own id written once by the
  // dashboard's old fallback — and every boot restored that over the good local
  // pick. Local specific driver now wins, then the server copy, then 'all'.
  const savedDriverId = () => {
    // The last REAL pick on this device (written only by handleDriverChange) outranks
    // everything else. selected_driver_id can be poisoned to 'all' by an old boot
    // fallback, which then survived every restart (owner report Dec 13 2026).
    let explicit = '';
    try { explicit = String(localStorage.getItem('rx_selected_driver_explicit') || ''); } catch (_) {explicit = '';}
    if (explicit) return explicit;
    const local = String(globalFilters.getSelectedDriverId() || '');
    if (local && local !== 'all') return local;
    const fromServer = String(s.selected_driver_id || '');
    if (fromServer && fromServer !== 'all') return fromServer;
    return 'all';
  };

  // A saved id equal to the admin's OWN id, with no real pick ever recorded on
  // this device, is the retired self-default from an early boot — not a choice.
  // It restores as 'all' so the dashboard stops opening on the admin's own route.
  const explicitPick = (() => {
    try { return String(localStorage.getItem('rx_selected_driver_explicit') || ''); } catch (_) { return ''; }
  })();
  const dropSelfDefault = (id) =>
    isAdmin && String(id || '') === String(fetchedUser.id) && explicitPick !== String(fetchedUser.id) ? 'all' : id;

  if (isDriverOnly) {
    // Drivers: always today + their own ID
    globalFilters.setSelectedDate(todayStr, fetchedUser.id);
    globalFilters.setSelectedDriverId(fetchedUser.id, fetchedUser.id);
  } else if (isDispatcherOnly) {
    // Dispatchers: always today + saved driver pref (or 'all')
    globalFilters.setSelectedDate(todayStr, fetchedUser.id);
    globalFilters.setSelectedDriverId(dropSelfDefault(savedDriverId()), fetchedUser.id);
  } else if (isAdmin) {
    // Admins: restore saved date + driver, fallback to today/'all'
    globalFilters.setSelectedDate(s.selected_date || todayStr, fetchedUser.id);
    globalFilters.setSelectedDriverId(dropSelfDefault(savedDriverId()), fetchedUser.id);
  } else {
    // Fallback
    globalFilters.setSelectedDate(todayStr, fetchedUser.id);
    globalFilters.setSelectedDriverId('all', fetchedUser.id);
  }

  // COMPANY FILTER (owner report Dec 17 2026): "There are times the app loads and
  // displays All Companies even though say RGistics is selected during load."
  // Same shape as the driver fix above: an explicit pick saved on THIS origin wins
  // (an explicit 'all' included, so choosing All Companies sticks), then the copy
  // saved to the user's settings, then All Companies. The restore runs before
  // userSettingsLoaded flips, so the first dashboard sync is already scoped and
  // nothing has to be re-read afterwards. Only the app owner has this filter.
  if (isAppOwner(fetchedUser)) {
    let localPick = null;
    try { localPick = localStorage.getItem('app_selectedCompanyId'); } catch (_) { localPick = null; }
    const serverPick = s.selected_company_id ? String(s.selected_company_id) : '';
    const restoredPick = localPick || (serverPick && serverPick !== 'all' ? serverPick : 'all');

    // BACKFILL (owner report Dec 18 2026: "There's times where RGistics is selected
    // on load but it is showing on the dashboard all companies"). The restore above
    // had nothing to restore: the pick only ever reached this origin's localStorage,
    // and the settings write that was supposed to carry it never landed (Robert's
    // saved global_settings held only units_of_measurement). So any boot on another
    // origin of the same device (editor preview frame, preview host, the APK's live
    // boot, cleared storage) had no pick and loaded every company. Whenever THIS
    // device holds a real pick that the saved settings do not, push it up so the
    // next boot anywhere restores it.
    if (localPick && localPick !== 'all' && serverPick !== localPick) {
      saveSetting(fetchedUser.id, 'selected_company_id', localPick).catch(() => {});
    }

    const currentPick = String(globalFilters.getSelectedCompanyId() || 'all');
    const changed = restoredPick !== currentPick;
    // One line per boot, warn level on purpose (production strips console.log):
    // this is the only way to see, from the hourly digest, whether a load ran with
    // the pick the owner expected.
    console.warn(`[CompanyScope] boot pick local=${localPick || '-'} server=${serverPick || '-'} restored=${restoredPick} changed=${changed}`);

    if (changed) {
      globalFilters.updateFilters({ selectedCompanyId: restoredPick });
      // The store set belongs to the OLD pick: drop it (and its mirrored copy) so
      // the new company's stores are resolved instead of inherited.
      try { invalidateCompanyStoreScope(); } catch (_) {}
      try { window.dispatchEvent(new CustomEvent('companyChanged', { detail: { companyId: restoredPick } })); } catch (_) {}
      // The rows already loaded belong to the previous scope. Ask for one scoped
      // re-read (Layout runs its light, company-aware sync) instead of leaving the
      // screen to be corrected by the render gate alone.
      try { globalFilters.invalidateRefreshCooldown(); } catch (_) {}
      try { window.dispatchEvent(new CustomEvent('companyScopeRestored', { detail: { companyId: restoredPick } })); } catch (_) {}
    }
  }
}

export const createMergedUser = (authUser, appUser) => {
  if (!authUser && !appUser) return null;
  if (!authUser && appUser) return {
    id: appUser.user_id, user_id: appUser.user_id, email: null,
    full_name: appUser.user_name || 'Unknown User', user_name: appUser.user_name || 'Unknown User',
    display_name: appUser.user_name || 'Unknown User',
    app_roles: Array.isArray(appUser.app_roles) ? appUser.app_roles : [],
    status: appUser.status || 'inactive', driver_status: appUser.driver_status,
    city_id: appUser.city_id, store_ids: appUser.store_ids, sort_order: appUser.sort_order,
    phone: appUser.phone, home_latitude: appUser.home_latitude, home_longitude: appUser.home_longitude,
    current_latitude: appUser.current_latitude, current_longitude: appUser.current_longitude,
    location_updated_at: appUser.location_updated_at, location_tracking_enabled: appUser.location_tracking_enabled
  };
  let merged = {
    ...authUser, id: authUser.id, user_name: authUser.full_name,
    display_name: authUser.full_name, app_roles: [], status: 'inactive'
  };
  if (appUser) {
    merged = {
      ...merged, ...appUser, id: authUser.id,
      user_name: appUser.user_name ?? merged.user_name,
      full_name: appUser.user_name ?? merged.full_name,
      display_name: appUser.user_name ?? merged.display_name,
      app_roles: Array.isArray(appUser.app_roles) ? appUser.app_roles : merged.app_roles,
      status: appUser.status ?? merged.status
    };
  }
  return merged;
};

// CRITICAL: driver_status, location fields, company_id intentionally excluded — changes to these
// must NOT trigger a full data reload (would wipe sidebar + appUsers from state).
// company_id is fixed at account creation and never changes during a session; including it
// caused false-positive reloads because currentUser (merged auth+appUser) sometimes carries
// it as undefined while the raw AppUser record has the real value.
const CURRENT_USER_REFRESH_KEYS = ['app_roles', 'store_ids', 'city_id', 'status', 'user_name', 'square_location_ids'];

// Keys that are purely operational/transient — changes to these alone should never trigger reload.
const TRANSIENT_ONLY_KEYS = new Set(['driver_status', 'location_tracking_enabled', 'current_latitude', 'current_longitude', 'location_updated_at', 'updated_date']);

export const hasCurrentUserRefreshImpact = (currentUser, updateData = {}) => {
  if (!currentUser || !updateData) return false;

  // Collect the keys that actually changed
  const changedKeys = CURRENT_USER_REFRESH_KEYS.filter((key) =>
    key in updateData && JSON.stringify(currentUser[key] ?? null) !== JSON.stringify(updateData[key] ?? null)
  );

  if (changedKeys.length === 0) return false;

  // If the only changes in the entire update payload are transient fields, don't reload.
  // This handles the case where a SmartRefresh poll returns appUser data that includes
  // a sentinel refresh key alongside transient fields (e.g. company_id mismatch).
  const nonTransientChangedKeys = Object.keys(updateData).filter(k => !TRANSIENT_ONLY_KEYS.has(k));
  if (nonTransientChangedKeys.length === 0) return false;

  return true;
};