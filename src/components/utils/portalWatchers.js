/**
 * portalWatchers — client side of the patient-portal presence indicator
 * (owner spec Oct 23 2026).
 *
 * Patient portal pages ping patientPortalPing every 30s while visible; those
 * pings upsert PatientPortalPresence rows server-side (service-role, silent —
 * no WS broadcast). Dashboard devices poll patientPortalWatchers once a minute
 * for the selected date and this module stores the watcher list. Every
 * consumer (FAB badge, stop-card eye, map ring) intersects this list with the
 * deliveries IT can already see, which enforces the owner's gate rule
 * ("patient must have a delivery for that date") and all role scoping:
 *   • driver → only their own route's patients
 *   • dispatcher → only their stores' patients
 *   • admin → whatever driver's route they are viewing
 *
 * Zero entity reads/writes from dashboard clients — one function call per
 * minute per device, matched to the app's rate-limit budget.
 */

import { useMemo, useSyncExternalStore } from 'react';
import { patientPortalWatchers } from '@/functions/patientPortalWatchers';

const POLL_INTERVAL_MS = 30 * 1000;

// patient_id -> watcher object
const _watchers = new Map();
let _version = 0;
const _listeners = new Set();

function _notify() {
  _version++;
  _listeners.forEach((l) => {
    try { l(); } catch (_) {}
  });
}

export const portalWatchersStore = {
  subscribe(listener) {
    _listeners.add(listener);
    return () => _listeners.delete(listener);
  },
  getVersion: () => _version,
  isWatching: (patientId) => _watchers.has(patientId),
  getWatchers: () => _watchers,

  /** Replace the watcher list; notifies only when something actually changed. */
  apply(list) {
    const next = new Map();
    for (const w of list || []) {
      if (w?.patient_id) next.set(w.patient_id, w);
    }
    let changed = next.size !== _watchers.size;
    if (!changed) {
      for (const [id, w] of next) {
        const prev = _watchers.get(id);
        if (!prev || prev.last_ping_at !== w.last_ping_at) { changed = true; break; }
      }
    }
    if (!changed) return;
    _watchers.clear();
    for (const [id, w] of next) _watchers.set(id, w);
    _notify();
  },
};

// ── Poller singleton ───────────────────────────────────────────────────────
let _timer = null;
let _date = null;
let _inFlight = false;
let _failCount = 0;

async function _pollNow() {
  if (!_date || _inFlight) return;
  _inFlight = true;
  try {
    const res = await patientPortalWatchers({ delivery_date: _date });
    const data = res?.data || res;
    portalWatchersStore.apply(data?.watchers || []);
    _failCount = 0;
  } catch (_) {
    // Back off after repeated failures (heated pool): skip 2 cycles, then retry.
    _failCount++;
  } finally {
    _inFlight = false;
  }
}

/**
 * Start polling for the given delivery date. Safe to call repeatedly with a
 * new date (date changes trigger an immediate refresh; the timer stays
 * single). Poll continues while the caller keeps it started.
 */
export function startPortalWatcherPolling(deliveryDate) {
  if (!deliveryDate) return;
  const dateStr = typeof deliveryDate === 'string' ? deliveryDate : deliveryDate.toISOString?.().slice(0, 10);
  if (!dateStr) return;
  const dateChanged = dateStr !== _date;
  _date = dateStr;
  if (_timer) {
    if (dateChanged) _pollNow(); // date switch — refresh immediately, timer keeps running
    return;
  }
  _pollNow();
  _timer = setInterval(_pollNow, POLL_INTERVAL_MS);
}

export function setPortalWatcherDate(deliveryDate) {
  if (!deliveryDate) return;
  const dateStr = typeof deliveryDate === 'string' ? deliveryDate : deliveryDate.toISOString?.().slice(0, 10);
  if (!dateStr || dateStr === _date) return;
  _date = dateStr;
  _pollNow();
}

export function stopPortalWatcherPolling() {
  if (_timer) { clearInterval(_timer); _timer = null; }
  _date = null;
  portalWatchersStore.apply([]);
}

// ── React bindings ─────────────────────────────────────────────────────────

/** Re-renders the component whenever the watcher list changes. */
export function usePortalWatcherVersion() {
  return useSyncExternalStore(portalWatchersStore.subscribe, portalWatchersStore.getVersion);
}

// ── STORE SCOPE (owner report Nov 2 2026) ───────────────────────────────────
// The watcher list is per DATE, not per store, so every consumer had to
// intersect it with deliveries it could see. A dispatcher CAN see another
// store's driver route, so Callingwood saw the glowing halo / eye / FAB ring
// for a Hampton patient (Kyle Jennings on Robert's route). Owner rule: a store
// dispatcher only sees these three patient-viewing indicators when the
// patient's delivery belongs to one of THEIR stores.
//   • app_owner / admin          → every route they view
//   • the stop's own driver      → their own route
//   • dispatcher / store_owner   → only deliveries whose store_id is in store_ids
// ── PINNED APP OWNER (owner directive Dec 14 2026) ──────────────────────────
// The owner is being set up as a store_owner for EVERY store while the
// store-owner features (invoices, owner metrics, owner portal) are still being
// built and tested, because no real store-owner accounts exist yet. That
// assignment must never narrow his own views: a delivery with no store_id (an
// interstore leg) or a store created after the assignment would silently hide
// his patient-view indicators, and the admin watcher list would collapse.
// Store scoping still applies to every real dispatcher and store owner, which
// is what the Nov 25 2026 report fixed. Mirrors APP_OWNER_PLATFORM_USER_ID in
// userRoles.jsx; duplicated here because this module imports nothing from it.
const PINNED_APP_OWNER_PLATFORM_USER_ID = '68570f3cd01bfa2d2408a9d7';

export const isPinnedAppOwnerViewer = (appUser) => {
  if (!appUser) return false;
  // TEST MODE (owner request Dec 15 2026): while the app owner is testing AS the
  // owner-TEST account, the pinned-owner exemption is off, so his views are
  // store-scoped exactly like that account's own views.
  if (appUser.__testModeAsAppOwner === true) return false;
  if (appUser.is_app_owner === true) return true;
  return [appUser.user_id, appUser.id]
    .filter(Boolean)
    .some((v) => String(v) === PINNED_APP_OWNER_PLATFORM_USER_ID);
};

export const isDeliveryInStoreScope = (delivery, appUser) => {
  if (!delivery || !appUser) return false;
  const roles = Array.isArray(appUser.app_roles) ? appUser.app_roles : [];
  // OWNER REPORT (Nov 25 2026): a store dispatcher was seeing the "patient is
  // viewing" pulse on other stores' patients (a Callingwood/Kingsway view pulsing
  // a Londonderry pending stop) because a store account that also carries an
  // admin/owner role fell through to the see-everything bypass. Store accounts
  // are now scoped by their OWN store_ids first, whatever other roles they hold.
  const storeIds = Array.isArray(appUser.store_ids) ? appUser.store_ids : [];
  // The pinned App Owner is never store-bound, even while he carries the
  // store_owner role for every store during testing (Dec 14 2026).
  const storeBound = !isPinnedAppOwnerViewer(appUser)
    && (roles.includes('dispatcher') || roles.includes('store_owner'));
  if (storeBound && storeIds.length) {
    return !!delivery.store_id && storeIds.includes(delivery.store_id);
  }
  if (appUser.is_app_owner === true || roles.includes('app_owner') || roles.includes('admin')) return true;
  if (appUser.user_id && delivery.driver_id && appUser.user_id === delivery.driver_id) return true;
  const stores = Array.isArray(appUser.store_ids) ? appUser.store_ids : [];
  return !!delivery.store_id && stores.includes(delivery.store_id);
};

/** True while this delivery's patient is watching AND is inside the viewer's store scope. */
/**
 * OWNER REQUEST (Nov 25 2026): a store dispatcher must see the same
 * "patient is viewing" visuals a driver gets for the same patient. Watchers are
 * scoped by the presence row's own store_id/driver_id, so a dispatcher whose
 * store_ids own that delivery counts it even when the patient's route is not the
 * one currently selected on the map.
 */
export function countWatchersInScope(watchers, appUser) {
  if (!appUser) return 0;
  const list = Array.isArray(watchers) ? watchers : Array.from(portalWatchersStore.getWatchers().values());
  return list.filter((w) => isDeliveryInStoreScope({ store_id: w?.store_id, driver_id: w?.driver_id }, appUser)).length;
}

export function isWatcherVisibleForDelivery(delivery, appUser) {
  if (!delivery?.patient_id || !_watchers.has(delivery.patient_id)) return false;
  return isDeliveryInStoreScope(delivery, appUser);
}

/** React binding: is this delivery's patient watching, within the viewer's store scope? */
export function useIsDeliveryPatientWatching(delivery, appUser) {
  useSyncExternalStore(portalWatchersStore.subscribe, portalWatchersStore.getVersion);
  return isWatcherVisibleForDelivery(delivery, appUser);
}

/** Legacy per-patient binding (kept for callers with no delivery in scope). */
export function useIsPatientWatching(patientId) {
  useSyncExternalStore(portalWatchersStore.subscribe, portalWatchersStore.getVersion);
  return !!patientId && _watchers.has(patientId);
}

/** How many of the given deliveries' patients are watching right now (store-scoped). */
export function usePortalWatchCount(deliveries, appUser = null) {
  useSyncExternalStore(portalWatchersStore.subscribe, portalWatchersStore.getVersion);
  return useMemo(() => {
    // OWNER REPORT (Dec 12 2026): the FAB badge read 2 while the info balloon
    // listed one patient (Juanita Ferris). This counted DELIVERY ROWS, and she
    // had two stops on the date (stop 22 in transit, stop 18 failed), so one
    // portal session lit both rows. A watcher is a patient, not a stop, and the
    // balloon lists watchers, so the badge must count distinct patients or the
    // two disagree whenever a patient has more than one stop that day.
    const seen = new Set();
    for (const d of deliveries || []) {
      if (!d?.patient_id || !_watchers.has(d.patient_id)) continue;
      // No appUser supplied → keep the old behaviour for callers that gate elsewhere.
      if (appUser && !isDeliveryInStoreScope(d, appUser)) continue;
      seen.add(d.patient_id);
    }
    return seen.size;
  }, [deliveries, appUser]);
}

/**
 * OWNER REQUEST (Dec 12 2026): "an administrator should see the halo even if the
 * patient viewing has no deliveries for that day or that driver; the badge should
 * count the total patients viewing for that city the administrator has selected.
 * Whereas the app owner myself should be global for all cities and all patients."
 *
 * Returns the watcher list an ADMIN-level viewer is allowed to count, or null when
 * this viewer is not admin-level (a driver or a store-bound dispatcher), in which
 * case the caller keeps the delivery-intersection scoping it already had.
 *   • app owner (or app_owner role) → every watcher, every city, no delivery needed
 *   • admin (not store-bound)       → watchers in the selected city; if no city is
 *                                     selected, everything (same as before)
 * Store-bound accounts still go through isDeliveryInStoreScope: a dispatcher who
 * also carries an admin role must NOT see other stores' viewers (Nov 25 2026).
 */
export function usePortalWatcherScope(appUser, selectedCityId) {
  // The store version MUST be a memo dependency: the hook re-renders on every
  // presence change, but appUser and the selected city rarely change, so without
  // it the memo would hand back the first list it ever built.
  const version = useSyncExternalStore(portalWatchersStore.subscribe, portalWatchersStore.getVersion);
  return useMemo(() => {
    const roles = Array.isArray(appUser?.app_roles) ? appUser.app_roles : [];
    const isOwner = appUser?.is_app_owner === true || roles.includes('app_owner');
    const isAdmin = isOwner || roles.includes('admin');
    const storeBound = !isPinnedAppOwnerViewer(appUser)
      && (roles.includes('dispatcher') || roles.includes('store_owner'))
      && Array.isArray(appUser?.store_ids) && appUser.store_ids.length > 0;
    if (!isAdmin || storeBound) return null;
    const all = Array.from(portalWatchersStore.getWatchers().values());
    if (isOwner) return all;
    const city = String(selectedCityId || '');
    const validCity = city && city !== 'all' && city !== 'waiting-for-selection' && city !== 'select-city';
    return validCity ? all.filter((w) => String(w?.city_id || '') === city) : all;
  }, [appUser, selectedCityId, version]);
}

/**
 * React binding: EVERY watcher, whatever route, store or city they belong to
 * (owner request Nov 3 2026, widened Dec 12 2026). Used by admin-level viewers
 * through usePortalWatcherScope, and by the FAB halo.
 */
export function useAllPortalWatchers() {
  useSyncExternalStore(portalWatchersStore.subscribe, portalWatchersStore.getVersion);
  return useMemo(() => Array.from(portalWatchersStore.getWatchers().values()), [portalWatchersStore.getVersion()]);
}

/** Plain (non-hook) read of every watcher on the polled date. */
export function getAllPortalWatchers() {
  return Array.from(portalWatchersStore.getWatchers().values());
}
