import { useEffect, useRef } from 'react';
import { format } from '../utils/dataManager';
import { globalFilters } from '../utils/globalFilters';
import { requestThrottler } from '../utils/requestThrottler';
import { queueEntityRequest } from '../utils/requestQueue';
import { getEffectiveUser, clearUserCache } from '../utils/auth';
import { hopOwnerToPreviewIfNeeded } from '../utils/ownerPreviewHop';
import { destroyKey } from '../utils/idbCrypto';
import { clearAllBreadcrumbCaches } from '../utils/locationBreadcrumbService';
import { base44 } from '@/api/base44Client';
import { isCapacitorNativeApp } from '@/components/utils/locationProviders/capacitorRuntime';
import { userHasRole } from '../utils/userRoles';
import { loadUserSettings, clearSettingsCache, getDeviceType, getDeviceIdentifier, defaultThemePreference } from '../utils/userSettingsManager';
import { getCompanyBranding, getCachedBranding } from '../utils/brandingManager';
import { offlineDB } from '../utils/offlineDatabase';
import { initializeGlobalFilters } from './initializeGlobalFilters';
import { loadNotificationTemplates, subscribeToTemplateUpdates } from '../utils/notificationRules';
import { smartRefreshManager } from '../utils/smartRefreshManager';
import { initializeDailyCleanup } from '../utils/messageCleaner';
import { backgroundSyncManager } from '../utils/backgroundSyncManager';
import { runBootstrapBackgroundSync } from '../utils/bootstrapBackgroundSync';
import { connectionMonitor } from '../utils/connectionMonitor';
import { subscribeToUserSettingsUpdates } from '../utils/userSettingsManager';
import { indexInterStoreLocation, resetInterStoreLocationsCache } from '../utils/interStoreDisplayName';
import { heartbeatService } from '../utils/heartbeatService';
import { runPatientDbPrioritySync } from '../utils/patientDbPrioritySync';
import { loadBootDeliverySlice, loadBootPatientSlice } from '../utils/idbFirstLoaders';
import { dedupeAppUsers } from '../utils/appUserDedupe';

/**
 * useLayoutInit
 *
 * Owns the one-time app bootstrap sequence and the three small companion
 * useEffects that were grouped with it in Layout.jsx:
 *   - daily message cleanup
 *   - loading-spinner auto-retry timer
 *   - background sync manager start/stop
 */
export function useLayoutInit({
  isLoadingLayout, isFormOverlayOpen, dataLoaded, currentUser, currentPageName,
  setIsLoadingLayout, setDeviceTypeDetected, setHasAccess, setCurrentUser,
  setDataLoaded, setDeviceRegistered, setAwaitingDeviceChooser, setSidebarWidth, setThemePreference,
  setDataSource, setUserSettingsLoaded, setAppVersion, setAdminImportEnabled,
  setBranding, setCities, setShowCitySelectionPopup, setSquareLocationConfigs,
  setCatalogItems, setSquareTransactions, setDeliveries, setPatients,
  setAppUsers, setStores, setInitialGlobalFiltersSet, setShowInitRetryHint,
  setInitialFabPhase,
}) {
  const initAutoRefreshTimerRef = useRef(null);
  const initRetryHintTimerRef   = useRef(null);
  // True once the 5-min historical-sync delay timer has been armed for the
  // first Dashboard view this boot — subsequent returns to Dashboard start the
  // background sync manager immediately (the one-shot delay already served).
  const historicalSyncStartedRef = useRef(false);
  // True once the boot pauses because the current device has no UserDevice record.
  // Disarms the 60s auto-reload so the DeviceRegistration modal can be reached
  // instead of looping the page reload every minute (boot-loop root cause).
  const waitingForDeviceRegistrationRef = useRef(false);
  // Holds the bootstrap init function so it can be re-invoked in-place after the
  // user completes device registration (no page reload required).
  const initRef = useRef(null);

  useEffect(() => {
    const init = async () => {
      setIsLoadingLayout(true);
      try {
        setDeviceTypeDetected(getDeviceType());

        // CRITICAL: Wrap the user fetch in a timeout — if the backend is unreachable
        // or the throttler is stuck, the boot would hang here forever, and the 60s
        // auto-reload timer would fire and retry in an infinite loop.
        const _withTimeout = (promise, ms, label) =>
          Promise.race([promise, new Promise((_, reject) =>
            setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
          )]);

        // OWNER REPORT (Nov 18 2026): on a weak connection the very first
        // getEffectiveUser call timed out, which dropped the user straight onto the
        // dead-end "Redirecting to login..." screen with no retry and no navigation.
        // A timeout is a NETWORK failure, not a signed-out user, so give it two more
        // attempts before treating the session as gone.
        let fetchedUser;
        let lastAuthError = null;
        for (let attempt = 1; attempt <= 3; attempt += 1) {
          try {
            fetchedUser = await _withTimeout(
              requestThrottler.queue(() => getEffectiveUser(), 'critical', 'getEffectiveUser'),
              10000, 'getEffectiveUser'
            );
            lastAuthError = null;
            break;
          } catch (e) {
            lastAuthError = e;
            const status = e?.response?.status;
            const hardAuthFail = status === 401 || status === 403;
            console.warn(`⚠️ [Init] getEffectiveUser attempt ${attempt}/3 failed:`, e?.message || e);
            if (hardAuthFail || attempt === 3) break;
            await new Promise((r) => setTimeout(r, attempt * 1500));
          }
        }
        if (lastAuthError) {
          console.error('❌ [Init] getEffectiveUser failed/timeout after retries:', lastAuthError?.message || lastAuthError);
          setHasAccess(false);setCurrentUser(null);setIsLoadingLayout(false);setDataLoaded(true);return;
        }
        if (!fetchedUser) {setHasAccess(false);setCurrentUser(null);setIsLoadingLayout(false);setDataLoaded(true);return;}
        // OWNER HOP FIRST (owner report Dec 7 2026): the App Owner on the native APK is
        // sent to the preview host the instant the user is known, BEFORE the device
        // identifier restore, the device chooser, the location/install/push prompts
        // or any data load. Previously the hop sat in UserProvider, which mounts only
        // after this boot finishes, so on a fresh device the owner had to clear every
        // overlay on the LIVE host (and the chooser stopped taking taps) before the
        // app finally rebooted to preview. When the hop starts the page is about to be
        // replaced, so stop booting and open nothing; if it cannot start (not the
        // owner, not native, already on preview, mint failed) boot continues as before.
        try {
          const hopping = await hopOwnerToPreviewIfNeeded(fetchedUser);
          if (hopping) {
            // OWNER FIX (Dec 8 2026, "it took five tries of closing and reopening"):
            // returning here leaves isLoadingLayout true forever, so when the
            // navigation to preview does not actually happen the owner stares at
            // the loading screen with nothing retrying. The page is replaced on a
            // successful hop, which kills this timer; if we are still here after
            // the grace period, boot live instead of stranding him.
            setTimeout(() => {
              try {
                if (window.location.hostname === 'preview--rx-deliver-2408a9d6.base44.app') return;
                setIsLoadingLayout(false);
                setDataLoaded(true);
              } catch (_) { /* ignore */ }
            }, 5000);
            return;
          }
        } catch (_) { /* never block boot on the hop */ }
        // OWNER FIX (Oct 8 2026): Android WebView localStorage eviction wiped the
        // device identifier → drivers were re-prompted to select a device from
        // the device manager on every boot. Restore from the IDB backup first,
        // then keep the backup current.
        // Did this browser already have an identifier BEFORE this boot? A
        // generated-on-this-boot id must never be written into the IDB backup:
        // it would overwrite the good backup with a throwaway id and re-prompt
        // the device chooser on every later boot (owner report Nov 3 2026).
        let hadIdentifierBeforeBoot = false;
        let identifierFromIdbBackup = false;
        try {
          const dm = await import('../utils/deviceManager.jsx');
          hadIdentifierBeforeBoot = !!localStorage.getItem('rxdeliver_device_identifier');
          identifierFromIdbBackup = await dm.restoreDeviceIdentifierFromIdb();
          // Only keep the backup current when the id is a real, previously
          // registered one — never a freshly generated placeholder.
          if (hadIdentifierBeforeBoot || identifierFromIdbBackup) {
            dm.backupDeviceIdentifierToIdb().catch(() => {});
          }
        } catch (e) { /* non-fatal — boot continues with whatever id exists */ }
        const deviceIdentifier = getDeviceIdentifier();
        // The identifier this boot will actually register/link against. A
        // successful silent re-link swaps this to the linked device (below) so
        // the registered flag and the remembered identity are written against
        // the REAL device, never the throwaway id the browser generated.
        let effectiveDeviceIdentifier = deviceIdentifier;
        const todayStr = format(new Date(), 'yyyy-MM-dd');
        const cachedReg = localStorage.getItem(`rxdeliver_device_registered_${deviceIdentifier}`);

        // ── STEP 1: Load ALL static bootstrap entities from IndexedDB immediately ──
        // This runs in parallel with the slim backend manifest call so neither blocks the other.
        // Wrap the entire bootstrap Promise.all in a timeout — if ANY single
        // getAll() call hangs (not rejects), the .catch(() => []) is useless
        // because catch only fires on rejection, not on a promise that never settles.
        // OWNER FIX (Nov 18 2026): the network manifest call used to live inside the
        // SAME Promise.all as the local IDB reads, so on a weak signal a slow
        // getBootstrapManifest burned the whole 10s budget and the boot threw away
        // perfectly good local data ("continuing with empty IDB data"). The two are
        // now raced separately: both start together, the local reads get their 10s,
        // and the network call keeps its own 10s budget. Wall time is still
        // max(idb, manifest) — not the sum — so a slow network can no longer blank
        // the boot, a slow disk can no longer hide the manifest, and the worst-case
        // boot wait is unchanged at ~10s.
        const _manifestPromise = requestThrottler.queue(
          () => base44.functions.invoke('getBootstrapManifest', { deviceIdentifier, todayStr }),
          'critical', 'getBootstrapManifest'
        ).catch((e) => ({ _error: e }));

        const _bootstrapPromise = Promise.all([
          // IDB-FIRST BOOT (owner directive Oct 22 2026): NEVER preload the whole
          // offline store at boot again — 20k+ delivery records + 4k+ patients were
          // read AND decrypted here every boot, blowing the 10s bootstrap timeout
          // and leaving the map on a 10-minute catch-up. Load ONLY today's date
          // slice (all drivers; UI filters by city/driver at render). Patients for
          // that date are hydrated right after, from the deliveries' references.
          loadBootDeliverySlice(todayStr).catch(() => []),
          // STRICT reads (owner report Nov 15 2026): getAll() swallows a timed-out
          // read as [], which looked identical to a genuinely empty cache and
          // fired the full priority server fetch. null = the READ failed.
          offlineDB.getAllStrict(offlineDB.STORES.APP_USERS).catch(() => null),
          offlineDB.getAllStrict(offlineDB.STORES.STORES).catch(() => null),
          offlineDB.getAllStrict(offlineDB.STORES.CITIES).catch(() => null),
          offlineDB.getAllStrict(offlineDB.STORES.SQUARE_LOCATION_CONFIGS).catch(() => null),
          offlineDB.getAll(offlineDB.STORES.SQUARE_CATALOG_ITEMS).catch(() => []),
          offlineDB.getAll(offlineDB.STORES.SQUARE_TRANSACTIONS).catch(() => []),
          offlineDB.getAll(offlineDB.STORES.INTER_STORE_LOCATIONS).catch(() => []),
        ]);

        let offlineManifestResult, offlineDels, offlinePats = [], offlineAppUsers, offlineStores, offlineCities,
            sqConfigs, sqCatalog, sqTx, offlineInterStoreLocations;
        // True when the offline read itself failed/was too slow — NOT when the
        // cache is genuinely empty (see the priority-fetch gate below).
        let bootstrapReadFailed = false;
        // Local reads first — a stalled/slow NETWORK call must never discard them.
        try {
          [
            offlineDels, offlineAppUsers, offlineStores, offlineCities,
            sqConfigs, sqCatalog, sqTx, offlineInterStoreLocations,
          ] = await _withTimeout(_bootstrapPromise, 10000, 'bootstrap IDB reads');
        } catch (bootTimeoutErr) {
          console.error('❌ [Init] Bootstrap IDB reads timed out — continuing with empty IDB data:', bootTimeoutErr.message);
          bootstrapReadFailed = true;
          offlineDels = []; offlineAppUsers = []; offlineStores = [];
          offlineCities = []; sqConfigs = []; sqCatalog = []; sqTx = []; offlineInterStoreLocations = [];
        }
        // Then the manifest, with its own budget (it has been running in parallel
        // since before the IDB reads, so this adds no latency in the normal case).
        try {
          offlineManifestResult = await _withTimeout(_manifestPromise, 10000, 'bootstrap manifest');
        } catch (manifestTimeoutErr) {
          console.warn('⚠️ [Init] Bootstrap manifest slow/unavailable — continuing on cached device state:', manifestTimeoutErr.message);
          offlineManifestResult = { _error: manifestTimeoutErr };
        }

        // The four critical stores are read strictly: null means the offline READ
        // failed (timeout/stall) rather than an empty store, so the boot must not
        // answer it with a server burst — the cache is intact underneath.
        if (offlineAppUsers === null || offlineStores === null || offlineCities === null || sqConfigs === null) {
          console.warn('⚠️ [Init] Offline read failed for a critical store — keeping the cache, skipping the boot priority fetch');
          bootstrapReadFailed = true;
        }
        offlineAppUsers = offlineAppUsers || [];
        offlineStores = offlineStores || [];
        offlineCities = offlineCities || [];
        sqConfigs = sqConfigs || [];

        // IDB-FIRST PATIENT SLICE: only the patients referenced by today's
        // delivery slice (~60 records), read from IDB; server fallback pulls
        // just the missing referenced ids. Bounded so a slow read can never
        // stall the boot gate.
        if (Array.isArray(offlineDels) && offlineDels.length > 0) {
          try {
            offlinePats = await _withTimeout(loadBootPatientSlice(offlineDels), 8000, 'boot patient slice');
          } catch (patErr) {
            console.warn('⚠️ [Init] Boot patient slice failed:', patErr?.message || patErr);
            offlinePats = [];
          }
        }

        // Handle manifest response (slim — device check + API key only)
        let manifest = {}, isDeviceRegistered = false, manifestSucceeded = false;
        if (offlineManifestResult && !offlineManifestResult._error) {
          manifest = offlineManifestResult?.data || offlineManifestResult || {};
          isDeviceRegistered = manifest.deviceRegistered === true;
          manifestSucceeded = true; // Server responded — its deviceRegistered flag is authoritative
        } else if (cachedReg === 'true') {
          isDeviceRegistered = true; // Offline fallback — manifest fetch failed, trust last known cache
        } else if (offlineManifestResult?._error) {
          throw offlineManifestResult._error;
        }

        // KEEP LOADING SPINNER while waiting for device registration.
        // CRITICAL: Once the manifest call succeeds, the server's deviceRegistered flag
        // is authoritative and must NEVER be overridden by a stale local cache flag.
        // Previously `cachedReg === 'true'` alone could suppress the registration dialog
        // forever even after the server correctly reported deviceRegistered:false (e.g.
        // the UserDevice record was deleted/never created) — silently disabling GPS
        // heartbeats for that user with no way to self-heal. Only trust the cache when
        // the manifest call itself failed (offline), never to override a fresh "false".
        // SELF-HEAL (owner report Nov 3 2026 — dispatchers were treated as
        // first-time logins every morning): before pausing the boot for the
        // device chooser, try to silently re-link this machine to a device the
        // account already has. Only when nothing is certain do we fall through
        // to the chooser below, exactly as before.
        if (!isDeviceRegistered && (manifestSucceeded || cachedReg !== 'true')) {
          try {
            const { trySelfHealDeviceRegistration } = await import('../utils/deviceSelfHeal.jsx');
            const healed = await _withTimeout(
              trySelfHealDeviceRegistration({ userId: fetchedUser.id, deviceIdentifier }),
              12000, 'device self-heal'
            ).catch(() => null);
            if (healed?.device_identifier) {
              isDeviceRegistered = true;
              effectiveDeviceIdentifier = healed.device_identifier;
              localStorage.setItem(`rxdeliver_device_registered_${healed.device_identifier}`, 'true');
            }
          } catch (_) { /* fall through to the chooser */ }
        }

        if (!isDeviceRegistered && (manifestSucceeded || cachedReg !== 'true')) {
          // Device not registered — pause boot so the DeviceRegistration modal
          // (rendered via GlobalOverlays) becomes the user's only path forward to
          // reselect/create the correct device. CRITICAL: clear the auto-reload
          // timers so a degraded platform can't keep reloading the page every 60s
          // and trap the user in a loop before the modal appears. The modal calls
          // window.location.reload() itself once a device is chosen, resuming boot.
          waitingForDeviceRegistrationRef.current = true;
          try { setAwaitingDeviceChooser && setAwaitingDeviceChooser(true); } catch (_) {}
          setCurrentUser(fetchedUser);
          // CRITICAL: Release the loading gate so GlobalOverlays (which hosts the
          // DeviceRegistration modal) actually renders. Previously the spinner
          // stayed up while the modal — gated behind isLoadingLayout=false —
          // never appeared, deadlocking the boot on an infinite spinner. This
          // was the root cause of the editor-only "stuck on Loading RxDeliver"
          // hang: the preview device has no UserDevice record, so every boot
          // paused here and never recovered.
          setHasAccess(true);
          setIsLoadingLayout(false);
          if (initAutoRefreshTimerRef.current) { clearTimeout(initAutoRefreshTimerRef.current); initAutoRefreshTimerRef.current = null; }
          if (initRetryHintTimerRef.current) { clearTimeout(initRetryHintTimerRef.current); initRetryHintTimerRef.current = null; }
          setShowInitRetryHint(false);
          return;
        }
        localStorage.setItem(`rxdeliver_device_registered_${effectiveDeviceIdentifier}`, 'true');
        try { setAwaitingDeviceChooser && setAwaitingDeviceChooser(false); } catch (_) {}
        setDeviceRegistered(true);
        // Remember the device this browser profile uses for this user, so the
        // next boot can re-link it silently instead of prompting.
        try {
          const { rememberDeviceIdentity } = await import('../utils/deviceSelfHeal.jsx');
          rememberDeviceIdentity(fetchedUser.id, { device_identifier: effectiveDeviceIdentifier }).catch(() => {});
        } catch (_) { /* non-fatal */ }

        try {
          // Wrap loadUserSettings in a timeout — if the throttler is stuck or the
          // UserSettings fetch hangs (mobile/laptop can stall here during the first
          // editor-preview boot), the boot would hang on the loading screen forever.
          // BOOT STALL FIX (Oct 5 2026): do NOT queue loadUserSettings through
          // requestThrottler — the queue serializes all 'critical' calls with
          // 800ms spacing, so on a degraded connection this waited behind every
          // other queued critical before even starting, adding seconds to the
          // loading gate. loadUserSettings serves from IndexedDB (per-device
          // profile cache) instantly for every established device; only a
          // first-ever boot falls through to the network. The 10s timeout stays
          // as the online budget for that rare path.
          const s = await _withTimeout(
            loadUserSettings(fetchedUser.id),
            10000, 'loadUserSettings'
          );
          if (s.sidebar_width) setSidebarWidth(s.sidebar_width);
          // FIX (Sep 29 2026): theme_preference was only honored on mobile UAs —
          // every desktop was force-flipped to 'light' on each load even when the
          // user had chosen Dark in Settings (owner saw the wrong theme in desktop
          // Chrome preview). Every device now honors its own saved preference, and
          // a device with no saved preference defaults to Light (Nov 13 2026) —
          // the OS colour scheme is never consulted.
          // Persist alongside the state: Layout seeds its initial state from this
          // key, and index.html's head script reads it before React boots.
          // No saved theme at all = DEVICE default (Auto on phones/tablets,
          // Light on PC/laptop) — owner directive Nov 13 2026.
          const resolvedThemePref = s.theme_preference || defaultThemePreference();
          try { localStorage.setItem('rxdeliver_theme_preference', resolvedThemePref); } catch { /* storage blocked */ }
          setThemePreference(resolvedThemePref);
          if (s.data_source) setDataSource(s.data_source);
          if (s.fab_map_cycle_phase && setInitialFabPhase) setInitialFabPhase(Number(s.fab_map_cycle_phase) || 1);
          initializeGlobalFilters(fetchedUser, s);
          setUserSettingsLoaded(true);
        } catch (_settingsErr) {
          // FILTERS-READY HANG (owner report Oct 25 2026 — Sharuk stuck on
          // "Initializing filters..."): when loadUserSettings timed out or
          // threw, this catch marked settings loaded but NEVER initialized
          // the global filters — date/driver stayed unset, the Dashboard's
          // one-shot readiness check failed forever, and drivers (who never
          // see a city/date picker) could only recover by force-closing the
          // app. Initialize with role-based defaults even on failure; the
          // city is set later in the boot flow regardless.
          try { initializeGlobalFilters(fetchedUser, {}); } catch (_) {}
          setUserSettingsLoaded(true);
        }

        // MANIFEST KEY CACHE (Oct 5 2026): the slim manifest carries the HERE /
        // polyline / routing keys + app version. On a degraded connection the
        // manifest call times out and ms = {} — previously that meant a boot
        // with NO keys at all (map tiles, route engine, and version display all
        // broken) even though the device had perfectly good keys from the last
        // successful boot. Persist the last-known slim appSettings and restore
        // them whenever the fresh manifest didn't arrive.
        const MANIFEST_SETTINGS_CACHE_KEY = 'rxdeliver_manifest_appsettings';
        let ms = manifest.appSettings || {};
        if (ms && Object.keys(ms).length > 0) {
          try {
            localStorage.setItem(MANIFEST_SETTINGS_CACHE_KEY, JSON.stringify({ ...ms, _savedAt: Date.now() }));
          } catch {}
        } else {
          try {
            const cachedMs = JSON.parse(localStorage.getItem(MANIFEST_SETTINGS_CACHE_KEY) || 'null');
            if (cachedMs && (Date.now() - (cachedMs._savedAt || 0)) < 7 * 24 * 60 * 60 * 1000) {
              ms = cachedMs;
              console.log('📦 [Init] Manifest missing/degraded — restored last-known appSettings keys from cache');
            }
          } catch {}
        }
        // Smart Refresh is always on — toggle/interval UI has been removed.
        smartRefreshManager._initialized = true;
        if (ms.appVersion) {const v = ms.appVersion;setAppVersion(`v${v.major}.${v.minor}.${v.build}`);}
        setAdminImportEnabled(ms.adminImportEnabled === true);

        // Load notification templates from entity so runtime messaging respects admin config
        loadNotificationTemplates(base44).catch(() => { /* non-critical */ });
        // Subscribe to live template changes — updates take effect immediately for all users
        subscribeToTemplateUpdates(base44);
        if (ms.hereApiKey) {
          if (typeof window !== 'undefined') window.__hereApiKey = ms.hereApiKey;
          const { seedHereApiKey } = await import('../utils/hereApiKeyStore');
          seedHereApiKey(ms.hereApiKey);
        }
        if (ms.polylineProvider) {
          const { seedPolylineConfig } = await import('../utils/polylineKeyStore');
          seedPolylineConfig({ provider: ms.polylineProvider, apiKey: ms.polylineApiKey });
        }
        // Seed the polyline routing preferences (traffic awareness + route
        // preference) so the very first polyline generation on this device uses
        // the admin's choice instead of the defaults.
        import('../utils/polylineRoutePrefs').then(({ loadPolylineRoutePrefs }) => {
          loadPolylineRoutePrefs().catch(() => {});
        }).catch(() => {});
        // Seed the route_optimization slot key (HERE) used by the client engine
        // for findsequence2 stop sequencing. Distinct from the map_tiles key above.
        if (ms.routeOptimizationKey) {
          const { seedRoutingKey } = await import('../utils/routingKeyStore');
          seedRoutingKey(ms.routeOptimizationKey);
        }

        if (userHasRole(fetchedUser, 'dispatcher') && fetchedUser.status === 'inactive' && !userHasRole(fetchedUser, 'admin')) {
          // Full cleanup — matches AuthContext.logout() to prevent stale
          // encryption keys or breadcrumb caches from persisting after
          // the inactive dispatcher is kicked out.
          clearAllBreadcrumbCaches();
          destroyKey();
          sessionStorage.clear();clearUserCache();clearSettingsCache();
          alert('Access Denied: Your dispatcher account is currently inactive. Please contact an administrator.');
          // LOGOUT FIX (Oct 23 2026): clear the IDB auth-token bridge too — its
          // boot-restore was resurrecting the session right after a forced logout.
          try { const { clearTokenBridge } = await import('@/lib/authTokenBridge'); await clearTokenBridge(); } catch (e) {}
          if (isCapacitorNativeApp()) { try { localStorage.removeItem('base44_access_token'); localStorage.removeItem('token'); sessionStorage.removeItem('rxdeliver_env_redirect_done'); } catch (e) {} } else { try { await base44.auth.logout(); } catch (e) {} }
          window.location.href = '/';return;
        }
        setCurrentUser(fetchedUser);setHasAccess(true);

        // DISPLAY NAME FIX (Oct 22 2026): after Base44's auth-service change the
        // platform accounts return the raw login name (e.g. 'beverly.shoppers') as
        // full_name, so dispatcher profiles fell back to platform usernames. The
        // AppUser record is the canonical display name ('Beverly') — patch it in
        // IDB-first (fast, offline-safe), API filter only as fallback. Never blocks
        // the loading gate; skips silently when no AppUser record is found.
        (async () => {
          try {
            let appUser = null;
            try {
              const { offlineDB } = await import('../utils/offlineDatabase');
              const cached = await offlineDB.getAll(offlineDB.STORES.APP_USERS).catch(() => []);
              appUser = (cached || []).find((au) => au?.user_id === fetchedUser.id) || null;
            } catch {}
            if (!appUser?.user_name) {
              const recs = await _withTimeout(
                base44.entities.AppUser.filter({ user_id: fetchedUser.id }),
                10000, 'display-name AppUser.filter'
              ).catch(() => []);
              appUser = recs?.[0] || null;
            }
            if (appUser?.user_name && appUser.user_name !== fetchedUser.user_name) {
              setCurrentUser((prev) => (prev?.id === fetchedUser.id
                ? { ...prev, user_name: appUser.user_name, full_name: appUser.user_name }
                : prev));
            }
          } catch { /* non-critical — profile falls back to platform name */ }
        })();

        // Apply cached branding IMMEDIATELY from localStorage (survives Android recreate)
        const _cached = getCachedBranding();
        if (_cached?.logo_url) {
          setBranding(_cached);
          const { applyBrandingStyles } = await import('../utils/brandingManager');
          applyBrandingStyles(_cached);
        }
        // BOOT STALL FIX (Oct 5 2026): the heartbeat AppUser lookup and the
        // fresh branding fetch were BLOCKING the loading gate. On a degraded
        // connection each hung to its full timeout (10s + 15s) BEFORE the app
        // painted — while offline both reject instantly, which is exactly why
        // offline boots fine but weak Wi-Fi "refuses to load". Both are
        // non-critical cosmetics vs. the gate: heartbeat is a repeating ping
        // service (starting it a minute late is harmless) and branding has a
        // localStorage cache applied above. Both now start AFTER the gate
        // releases, and only once connectionMonitor reports the network stable
        // (online, not degraded, past the 429 hold) — no more stalling boot on
        // a link that can't carry the requests.
        let _brandingFallback = false;
        // Branding fallback alone does NOT trigger a full entity reload.
        // The Company entity may simply be empty or the company_id may not match —
        // this doesn't mean other entities (cities, stores, app users) are broken.
        // The criticalDataMissing check below already handles genuinely missing data.
        // Previously, branding fallback set window.__forceDataReload AND dispatched
        // a brandingFallbackDetected event, causing TWO redundant full data loads
        // (one in useLayoutInit, one in Layout.jsx) — this was the boot loop.

        // ── STEP 2: Apply offline data to UI immediately ──
        setSquareLocationConfigs(sqConfigs || []);
        // Immediately seed the window cache so StopCardActionButtons doesn't flash "disabled"
        // before React state propagates through the useEffect in Layout.jsx
        if (sqConfigs?.length && typeof window !== 'undefined') {
          window.__squareLocationConfigCache = sqConfigs;
        }
        setCatalogItems(sqCatalog || []);
        setSquareTransactions(sqTx || []);

        if (offlineDels?.length) setDeliveries(offlineDels);
        if (offlinePats?.length) setPatients(offlinePats);

        // Seed inter-store location in-memory cache from offline DB immediately
        if (offlineInterStoreLocations?.length) {
          resetInterStoreLocationsCache(); // clear stale promise so getAllLocations() uses fresh data
          offlineInterStoreLocations.forEach(indexInterStoreLocation);
          console.log(`✅ [Init] Seeded ${offlineInterStoreLocations.length} inter-store locations from offline DB`);
        }

        let resolvedAppUsers = offlineAppUsers || [];
        let resolvedStores   = offlineStores   || [];
        let citiesData       = offlineCities?.length
          ? offlineCities.sort((a, b) => (a.sort_order ?? Infinity) - (b.sort_order ?? Infinity))
          : [];

        // ── PRIORITY FETCH: If critical bootstrap data is missing from IndexedDB,
        // fetch it directly from the backend NOW (before releasing the loading gate).
        // This handles first-ever sessions and corrupted / partially-wiped offline DBs.
        const _forceReload = !!window.__forceDataReload;
        if (_forceReload) {
          console.warn('🔄 [Init] Force-reloading ALL critical entities from server');
          window.__forceDataReload = false; // consume the flag
        }
        const criticalDataMissing = !citiesData.length || !resolvedStores.length || !resolvedAppUsers.length;
        const squareConfigsMissing = !sqConfigs?.length;
        // IDB READ FAILED ≠ CACHE EMPTY (owner report Nov 15 2026): a slow or
        // timed-out offline read looked exactly like an empty cache, so every
        // refresh fired the full City/Store/AppUser/SquareLocationConfig priority
        // fetch — the burst behind the RATE LIMIT tooltip. When the read itself
        // failed the offline data is still intact, so the gated background sync
        // catches up instead of re-pulling everything from the server now.
        const needsPriorityFetch = _forceReload || (!bootstrapReadFailed && (criticalDataMissing || squareConfigsMissing));
        if (needsPriorityFetch) {
          console.warn('⚠️ [Init] Critical bootstrap data missing from IndexedDB — fetching from server immediately...');
          try {
            // Wrap the priority fetch in a timeout — if any entity.list()/filter()
            // call hangs (not rejects), the boot would hang here forever, trapping
            // the user on the cycling loading screen and preventing the patient
            // priority sync (5s timer below) from ever repopulating patient records.
            let freshCities = null, freshStores = null, freshAppUsers = null, freshSqConfigs = null;
            // CRITICAL: fetch each entity with its OWN timeout — previously a single
            // 20s timeout wrapped Promise.all, so a hanging City.list() call would
            // also throw away already-resolved Stores/AppUsers and send the boot into
            // the empty-cities deadlock (city = "waiting-for-selection" with no way
            // to show the selection popup). Per-entity timeouts isolate the failure.
            const _fetchOrNull = async (shouldFetch, fn, ms, label) =>
              !shouldFetch ? null : _withTimeout(fn(), ms, label).catch((e) => { console.warn(`⚠️ [Init] ${label} failed:`, e.message); return null; });
            try {
              [freshCities, freshStores, freshAppUsers, freshSqConfigs] = await Promise.all([
                _fetchOrNull(!citiesData.length || _forceReload,        () => base44.entities.City.list(), 10000, 'City.list'),
                _fetchOrNull(!resolvedStores.length || _forceReload,    () => base44.entities.Store.list(), 12000, 'Store.list'),
                _fetchOrNull(!resolvedAppUsers.length || _forceReload,  () => base44.entities.AppUser.list(), 12000, 'AppUser.list'),
                _fetchOrNull(squareConfigsMissing || _forceReload,     () => base44.entities.SquareLocationConfig.filter({ status: 'active' }), 10000, 'SquareLocationConfig.filter'),
              ]);
            } catch {
              // Should not reach here (each fetch swallows its own errors), but guard anyway.
            }

            if (freshCities?.length) {
              citiesData = freshCities.sort((a, b) => (a.sort_order ?? Infinity) - (b.sort_order ?? Infinity));
              await offlineDB.bulkSave(offlineDB.STORES.CITIES, freshCities).catch(() => {});
              console.log(`✅ [Init] Priority-fetched ${freshCities.length} cities`);
            }
            if (freshStores?.length) {
              resolvedStores = freshStores;
              await offlineDB.bulkSave(offlineDB.STORES.STORES, freshStores).catch(() => {});
              console.log(`✅ [Init] Priority-fetched ${freshStores.length} stores`);
            }
            if (freshAppUsers?.length) {
              resolvedAppUsers = freshAppUsers;
              await offlineDB.bulkSave(offlineDB.STORES.APP_USERS, freshAppUsers).catch(() => {});
              console.log(`✅ [Init] Priority-fetched ${freshAppUsers.length} appUsers`);
            }
            if (freshSqConfigs?.length) {
              await offlineDB.bulkSave(offlineDB.STORES.SQUARE_LOCATION_CONFIGS, freshSqConfigs).catch(() => {});
              setSquareLocationConfigs(freshSqConfigs);
              if (typeof window !== 'undefined') window.__squareLocationConfigCache = freshSqConfigs;
              console.log(`✅ [Init] Priority-fetched ${freshSqConfigs.length} Square location configs`);
            }
          } catch (priorityErr) {
            console.warn('⚠️ [Init] Priority fetch failed:', priorityErr?.message);
          }
        }

        // ALWAYS mark bootstrap sync as fresh after init — whether we fetched or not.
        // This prevents bootstrapBackgroundSync from firing City/Store/AppUser calls
        // 3 seconds later on top of the filterChangeSync delivery fetch.
        localStorage.setItem('rxdeliver_bootstrap_sync_ts', String(Date.now()));

        if (resolvedAppUsers.length) setAppUsers(dedupeAppUsers(resolvedAppUsers));
        if (resolvedStores.length) setStores(resolvedStores.sort((a, b) => (a.sort_order ?? Infinity) - (b.sort_order ?? Infinity)));
        if (citiesData.length) setCities(citiesData);

        console.log(`✅ [Init] Offline DB loaded: ${offlineDels?.length || 0} deliveries, ${offlinePats?.length || 0} patients, ${citiesData.length} cities`);

        // Determine initial city for global filters
        let initialCityId = citiesData.find((c) => c && c.id === fetchedUser.city_id)?.id || null;
        if (!initialCityId && userHasRole(fetchedUser, 'admin') && citiesData.length > 0) initialCityId = citiesData[0].id;
        // TRANSIENT-FAILURE GUARD (owner report Oct 8 2026): drivers with a SAVED
        // city_id were being re-prompted to reselect a city whenever the City
        // fetch failed or came back empty on a bad cellular boot. The saved
        // city_id is authoritative — only a user with NO city at all should see
        // the selection popup.
        if (!initialCityId && fetchedUser?.city_id) initialCityId = fetchedUser.city_id;
        // REMEMBERED CITY FIRST (owner report Dec 7 2026): CitySelectionPopup re-applies
        // rxdeliver_city_id the moment its list loads and then closes itself, so on a fresh
        // device the picker appeared for a few hundred milliseconds and vanished before he
        // could tap a city, leaving him on the device chooser. Consuming the remembered id
        // here means the picker is never shown at all when the device already knows the city.
        if (!initialCityId) {
          try {
            const rememberedCityId = localStorage.getItem('rxdeliver_city_id');
            if (rememberedCityId && (!citiesData.length || citiesData.some((c) => c?.id === rememberedCityId))) {
              initialCityId = rememberedCityId;
            }
          } catch (_) { /* storage blocked */ }
        }
        if (!initialCityId) {setShowCitySelectionPopup(true);globalFilters.setSelectedCityId('waiting-for-selection');setIsLoadingLayout(false);return;}
        globalFilters.setSelectedCityId(initialCityId);

        if (!globalFilters.getSelectedDate()) globalFilters.setSelectedDate(format(new Date(), 'yyyy-MM-dd'));
        if (!globalFilters.getSelectedDriverId()) globalFilters.setSelectedDriverId('all');

        const { markOfflineDBLoadComplete } = await import('../utils/dataManager');
        markOfflineDBLoadComplete();
        setInitialGlobalFiltersSet(true);setDataLoaded(true);
        setIsLoadingLayout(false); // Release loading gate ONLY after all prerequisites confirmed

        // ── POST-GATE: network-dependent tasks that used to stall boot ─────────
        // All of these start only once the network is stable (per owner spec
        // Oct 5 2026: check online state before pinging, don't stall boot). Each
        // polls connectionMonitor and retries — none can hold the loading gate.
        const _waitForStableNetwork = (onStable, pollMs = 15000, maxWaitMs = 30 * 60 * 1000) => {
          const _startedAt = Date.now();
          const _tick = () => {
            if (Date.now() - _startedAt > maxWaitMs) return; // give up silently — service retries next boot
            if (connectionMonitor.canAttemptNetwork()) {
              onStable();
              return;
            }
            setTimeout(_tick, pollMs);
          };
          _tick();
        };

        // Heartbeat: find this user's AppUser record id — IDB FIRST (AppUsers are
        // mirrored offline), API filter only as fallback for a fresh install.
        _waitForStableNetwork(async () => {
          try {
            let appUserRecord = null;
            try {
              const { offlineDB } = await import('../utils/offlineDatabase');
              const cachedAppUsers = await offlineDB.getAll(offlineDB.STORES.APP_USERS).catch(() => []);
              appUserRecord = (cachedAppUsers || []).find((au) => au?.user_id === fetchedUser.id) || null;
            } catch {}
            if (!appUserRecord?.id) {
              const appUserRecords = await _withTimeout(
                base44.entities.AppUser.filter({ user_id: fetchedUser.id }),
                10000, 'heartbeat AppUser.filter'
              );
              appUserRecord = appUserRecords?.[0];
            }
            if (appUserRecord?.id) {
              const isDispatcherRole = userHasRole(fetchedUser, 'dispatcher') && !userHasRole(fetchedUser, 'driver');
              heartbeatService.start(appUserRecord.id, isDispatcherRole, fetchedUser.id);
            }
          } catch { /* non-critical */ }
        }, 15000);

        // Fresh branding fetch (cached branding already applied above)
        if (fetchedUser?.company_id) {
          _waitForStableNetwork(async () => {
            try {
              const b = await _withTimeout(
                getCompanyBranding(fetchedUser.company_id),
                15000, 'getCompanyBranding'
              );
              setBranding((prev) => ({
                ...prev,
                ...b,
                logo_url: b?.logo_url || prev?.logo_url || ''
              }));
              const { applyBrandingStyles } = await import('../utils/brandingManager');
              applyBrandingStyles(b);
              if (b?._fallback) {
                _brandingFallback = true;
                console.warn('🟢 [Init] Branding fallback triggered (post-gate)');
              }
            } catch {
              _brandingFallback = true;
            }
          }, 20000);
        }

        // UserSettings WS subscription — settings changed on another device (or
        // by this user from a different browser) push in real time. The handler
        // diffs only GLOBAL_SETTINGS keys (refreshGlobalSettings), so this is a
        // "what changed" check, never a full sync (owner spec Oct 5 2026).
        subscribeToUserSettingsUpdates(fetchedUser.id);

        // ── STEP 0: Load initial unread message count (non-blocking) ──
        setTimeout(async () => {
          try {
            if (!fetchedUser?.id) return;
            const unreadMessages = (await queueEntityRequest(
              () => base44.entities.Message.filter({ receiver_id: fetchedUser.id, read: false }),
              'Message.unread'
            ) || [])
              .filter((m) => m.sender_id !== fetchedUser.id); // self-messages never count as unread
            if (unreadMessages?.length > 0 && setInitialGlobalFiltersSet) {
              // Reuse the setUnreadMessageCount via a custom event so we don't need to thread the setter
              window.dispatchEvent(new CustomEvent('unreadMessageCountLoaded', { detail: { count: unreadMessages.length } }));
            }
          } catch { /* non-critical */ }
        }, 2000);

        // ── STEP 3a: Patient DB priority sync — runs if offline DB < 3000 patients or any store has zero offline patients ──
        // Non-blocking. Prioritises stores relevant to the current user's role.
        setTimeout(() => {
          runPatientDbPrioritySync(fetchedUser).catch(() => {});
        }, 5000); // 5s delay — let deliveries + initial render settle first

        // ── STEP 3b: Background sync — update IndexedDB + UI from server (non-blocking) ──
        // Fires after UI is visible. Skipped if data was synced within the last 4 hours.
        setTimeout(() => {
          runBootstrapBackgroundSync({
            setCities: (fresh) => setCities(fresh),
            setStores: (fresh) => setStores(fresh),
            // CRITICAL: Merge — never replace. Full replacement wipes drivers absent from
            // this bootstrap fetch payload, breaking header/bottom-nav conditionals.
            setAppUsers: (fresh) => setAppUsers((prev) => {
              const m = new Map((prev || []).map((u) => [u.id, u]));
              (fresh || []).forEach((u) => { if (u?.id) m.set(u.id, u); });
              return Array.from(m.values());
            }),
            setAdminImportEnabled,
            setAppVersion,
            setSquareLocationConfigs: (fresh) => {
              setSquareLocationConfigs(fresh);
              if (typeof window !== 'undefined') window.__squareLocationConfigCache = fresh;
            },
          });
        }, 3000); // 3s delay — let the UI settle first

        // ── STEP 2: Priority sync — 6s after full load ──
        // Runs once after the UI renders from the offline snapshot. Skipped
        // automatically if a priority sync for the selected date completed within
        // the last 5 minutes (freshness guard in loadPriorityData). Merge-only:
        // existing offline records are upserted, never cleared.
        setTimeout(() => {
          // PRIORITY SYNC ALWAYS USES TODAY — past dates are covered by historical sync
          // (background backfill) and on-demand filterChangeSync (when the user navigates
          // to a past date). Using the saved/selected date here made priority sync waste
          // its one fast-path call on yesterday when a stale date was saved in localStorage.
          const todayStr = format(new Date(), 'yyyy-MM-dd');
          const selectedCityId = globalFilters.getSelectedCityId();
          const cityIdForSync = selectedCityId && selectedCityId !== 'all' && selectedCityId !== 'waiting-for-selection' ? selectedCityId : null;
          // Oct 13 2026: abort-on-429 left the dashboard stale for hours when a
          // device booted into a rate-limit storm (no retry + no UI dispatch).
          // Now: rate-limited passes retry with backoff, and a successful pass
          // pushes the merged IDB slice to the UI via pullToSyncDataReady.
          import('../utils/offlineSync').then(async ({ loadPriorityDataWithRetry, applyPrioritySyncResultToUI }) => {
            try {
              const { isSecondaryOwnerInstance } = await import('@/components/utils/deviceManager');
              const secondary = await isSecondaryOwnerInstance(currentUser).catch(() => false);
              const res = await loadPriorityDataWithRetry(todayStr, cityIdForSync, secondary ? { skipFutureDates: true } : {});
              if (res?.success) {
                await applyPrioritySyncResultToUI(todayStr, res, 'bootPrioritySync');
              } else if (res?.skipped) {
                console.log(`⏭️ [Init] Boot priority sync skipped: ${res.fresh ? 'fresh (<5min)' : 'paused'}`);
              } else {
                console.warn('⚠️ [Init] Boot priority sync did not complete:', res?.error || 'unknown');
              }
            } catch (e) {
              console.warn('⚠️ [Init] Boot priority sync failed:', e?.message || e);
            }
          }).catch(() => {});
        }, 6000); // 6s — after UI settle, before the 5-min historical sync
      } catch (error) {
        const isAuth = error.response?.status === 401 || error.response?.status === 403 || error.message?.includes('Unauthorized') || error.message?.includes('Forbidden');
        if (isAuth) {setHasAccess(false);} else {console.warn('⚠️ Init error:', error.message);setHasAccess(true);}
        setIsLoadingLayout(false);setDataLoaded(true);
      }
    };
    initRef.current = init;
    init();
    return () => heartbeatService.stop();
  }, []);

  // Resume the bootstrap in-place after the user selects/creates a device in the
  // DeviceRegistration modal (no page reload). DeviceRegistration.completeRegistration
  // dispatches this event once the new device identifier is in localStorage and the
  // identifier cache is invalidated, so re-running init picks up the registered
  // device and the manifest gate passes.
  useEffect(() => {
    const handleResume = () => {
      if (!initRef.current) return;
      waitingForDeviceRegistrationRef.current = false;
      try { setAwaitingDeviceChooser && setAwaitingDeviceChooser(false); } catch (_) {}
      initRef.current();
    };
    window.addEventListener('deviceRegistrationCompleted', handleResume);
    return () => window.removeEventListener('deviceRegistrationCompleted', handleResume);
  }, []);

  // Initialize daily message cleanup
  useEffect(() => {
    initializeDailyCleanup();
  }, []);

  useEffect(() => {
    // Don't arm the 60s auto-reload while the boot is intentionally paused
    // waiting for the user to register/reselect a device — the modal is the
    // recovery path, and reloading would trap the user in a loop.
    if (isLoadingLayout && !waitingForDeviceRegistrationRef.current) {
      setShowInitRetryHint(false);
      initRetryHintTimerRef.current = setTimeout(() => setShowInitRetryHint(true), 15000);
      // OWNER REPORT Dec 28 2026: offline, "the shell loads but no offline data and
      // it keeps reloading every few seconds". This timer reloaded the page after
      // 60s of a stuck boot with NO offline check and NO cap, so a device with no
      // signal restarted its boot from scratch forever and never got far enough to
      // read the IndexedDB it already had. A reload cannot fix a dead link, and it
      // throws away the boot progress. Now: never reload while offline (the retry
      // hint stays up and the reconnect resumes the boot), and cap it at ONE
      // automatic reload per tab session so a bad boot can never loop.
      const _bootReloadKey = 'rx_boot_stall_autoreload_at';
      const _armBootReload = () => {
        try {
          if (typeof navigator !== 'undefined' && navigator.onLine === false) {
            console.warn('⏸️ [Init] Boot stalled while offline — NOT reloading (a reload cannot restore the link); waiting for reconnect');
            return;
          }
          const last = Number(sessionStorage.getItem(_bootReloadKey) || 0);
          if (last && Date.now() - last < 30 * 60 * 1000) {
            console.warn('⏸️ [Init] Boot stalled again after an automatic reload — leaving the retry hint up instead of looping');
            return;
          }
          sessionStorage.setItem(_bootReloadKey, String(Date.now()));
        } catch (_) { /* storage blocked: fall through to a single reload */ }
        window.location.reload();
      };
      initAutoRefreshTimerRef.current = setTimeout(_armBootReload, 60000);
    } else {
      setShowInitRetryHint(false);
      if (initRetryHintTimerRef.current) clearTimeout(initRetryHintTimerRef.current);
      if (initAutoRefreshTimerRef.current) clearTimeout(initAutoRefreshTimerRef.current);
    }
    return () => {
      if (initRetryHintTimerRef.current) clearTimeout(initRetryHintTimerRef.current);
      if (initAutoRefreshTimerRef.current) clearTimeout(initAutoRefreshTimerRef.current);
    };
  }, [isLoadingLayout]);

  // Initialize background sync manager — the historical delivery check & sync.
  // The first Dashboard view this boot waits 5 minutes before starting (lets the
  // UI and priority sync settle); subsequent returns to Dashboard start
  // immediately since the one-shot delay already served its purpose. Role-aware
  // idle/duty gating is enforced inside backgroundSyncManager.runSyncCycle.
  useEffect(() => {
    if (!currentUser || !dataLoaded || currentPageName !== 'Dashboard') return backgroundSyncManager.stop();
    const startBackgroundSync = async () => {
      try {
        backgroundSyncManager.setCurrentUser(currentUser);
        await backgroundSyncManager.loadConfig();
        backgroundSyncManager.start();
      } catch (error) {
        console.warn('⚠️ [Layout] Failed to start background sync:', error);
      }
    };
    const delay = historicalSyncStartedRef.current ? 0 : 300000; // 5 min on first view, 0 thereafter
    historicalSyncStartedRef.current = true;
    const timer = setTimeout(startBackgroundSync, delay);
    return () => { clearTimeout(timer); backgroundSyncManager.stop(); };
  }, [currentUser, dataLoaded, currentPageName]);
}