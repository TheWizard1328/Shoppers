import { userHasRole, isAppOwner } from './userRoles';
import { locationTracker } from './locationTracker';
import { isUIHidden, deferOrRunUI } from './uiGate';

class DriverLocationPoller {
  constructor() {
    this.pollingInterval = null;
    this.subscribers = new Set();
    this.lastLocations = new Map();
    this.isPolling = false;
    this.isPaused = false; // Pause flag for imports
    this.requestDataRefresh = null; // Callback to request data refresh from parent
    this.currentUser = null;
    this._lastNotifiedKey = null; // CRITICAL: Track last notification to prevent duplicates
    this._lastNotifyTs = 0; // Throttle broadcast to reduce UI churn
    this.lastNotifiedLocations = null; // Last broadcast payload — replayed to late subscribers (change-detection can suppress repeats)
  }

  /**
   * Pause location processing (e.g., during imports)
   */
  pause() {
    this.isPaused = true;
  }

  /**
   * Resume location processing
   */
  resume() {
    this.isPaused = false;
  }

  /**
   * Initialize the poller with current user context
   * @param {Function} requestDataRefresh - Callback to trigger data refresh in parent (deprecated)
   * @param {Object} currentUser - The current authenticated user
   */
  start(requestDataRefresh, currentUser) {
    if (this.isPolling) {
      return;
    }

    this.requestDataRefresh = requestDataRefresh;
    this.currentUser = currentUser;
    this.isPolling = true;
  }

  stop() {
    this.isPolling = false;
    this.lastLocations.clear();
  }

  /**
    * Process incoming location data from parent component
    * Filters drivers based on sharing settings and user permissions
    * CRITICAL: Loads appUsers from offline DB first to prevent rate limiting
    * CRITICAL: Skips processing if selected date is in past or not on Dashboard
    * @param {Object} currentUser - Current authenticated user
    * @param {Array} deliveries - Array of delivery objects
    * @param {Array} drivers - Array of driver objects
    * @param {Array} stores - Array of store objects
    * @param {Array} appUsers - Array of AppUser objects with location data (fallback if offline DB fails)
    * @param {Date} selectedDate - Currently selected date
    * @param {string} currentPageName - Current page name (to check if on Dashboard)
    * @param {boolean} showAllDrivers - Whether "show all" or "all drivers" mode is active
    */
  async processLocationData(currentUser, deliveries, drivers, stores, appUsers, selectedDate, forceNotify = false, currentPageName = null, showAllDrivers = false) {
   // Skip processing if paused (e.g., during imports)
   if (this.isPaused) {
     return;
   }

   // CRITICAL: Validate appUsers FIRST before any other checks
   if (!appUsers || !Array.isArray(appUsers) || appUsers.length === 0) {
     // Still notify with empty array to clear stale markers
     this.notifySubscribers([]);
     return;
   }

   // CRITICAL: Only poll/process automatic location updates on Dashboard while viewing today.
   // For past/future dates, rely on existing websocket-synced data and skip polling.
   const todayStr = `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}-${String(new Date().getDate()).padStart(2, '0')}`;
   const selectedDateKey = selectedDate instanceof Date
     ? `${selectedDate.getFullYear()}-${String(selectedDate.getMonth() + 1).padStart(2, '0')}-${String(selectedDate.getDate()).padStart(2, '0')}`
     : (selectedDate || todayStr);
   if (!forceNotify && (currentPageName !== 'Dashboard' || selectedDateKey !== todayStr)) {
     return;
   }

   // Count drivers with coordinates
   const driversWithCoords = appUsers.filter(u => u && u.current_latitude && u.current_longitude).length;

   // REMOVED: Stale coordinate cleanup was wiping ALL AppUser coordinates on every poll
   // because the offline DB contains thousands of non-driver AppUser records with no timestamps.
   // This was causing GPS markers to disappear immediately after being set.


   // Update internal current user reference
   this.currentUser = currentUser;

   // Use provided appUsers directly, but guard against stale offline overwrites by preferring newest timestamps
   // CRITICAL: Filter out junk records from offline DB (records with undefined/missing user_id or user_name)
   const isUsableAppUser = (u) => !!(u && u.id && u.user_id && u.user_id !== 'undefined' && u.user_name && u.user_name !== 'undefined');
   let usersData = (appUsers?.slice?.() || []).filter(isUsableAppUser);

   if (usersData.length < (appUsers?.length || 0)) {
     // SELF-HEAL (Oct 19 2026): junk AppUser rows (missing user_id/user_name)
     // live in the device's local IDB and were only rejected — every poll
     // re-read and re-warned about them forever (a store PC logged this every
     // minute for hours). Purge them from the local DB once; the server copy
     // is authoritative and only valid records get re-synced.
     // JUNK vs UNREADABLE (Nov 21 2026): a row with NO id is real junk from a
     // partial write. A row WITH a valid id but no user_id/user_name is an
     // UNREADABLE PHI shell - the whole roster came back undecrypted (28 of 28
     // on Kingsway PC). Deleting those wiped the good local roster and the next
     // sync rewrote it, so the warning repeated forever. Only true junk is
     // purged now; unreadable rows trigger a server mirror repair instead.
     const rejectedRows = (appUsers || []).filter((u) => !isUsableAppUser(u));
     const junkIds = rejectedRows.filter((u) => !u?.id).map((u) => u?.id).filter(Boolean);
     const unreadableIds = rejectedRows.filter((u) => !!u?.id).map((u) => u.id);
     if (unreadableIds.length) {
       try {
         const nowMs = Date.now();
         if (!window.__appUserUnreadableAt || nowMs - window.__appUserUnreadableAt > 10 * 60 * 1000) {
           window.__appUserUnreadableAt = nowMs;
           console.warn('[DriverLocationPoller] ' + unreadableIds.length + ' AppUser rows unreadable (PHI decrypt) - healing local store, then mirror repair');
           // HEAL FIRST (Nov 26 2026, owner hourly digest): only the repair ran,
           // so rows encrypted under a key this device no longer has were re-read
           // and re-warned about every cycle and the count never dropped. Purge
           // exactly those undecryptable rows, then let the mirror rewrite them.
           // REPAIR WITH A RESULT (owner report Nov 27 2026, londonderry.shoppers:
           // "28 AppUser rows unreadable (PHI decrypt)" every 12 minutes for a
           // day). The old chain swallowed every failure, so the repeat had no
           // cause in the log. repairUnreadableAppUsers heals, mirrors, retries
           // with the guard relaxed and reports what is left.
           import('./appUserMirror')
             .then((m) => m.repairUnreadableAppUsers({ reason: 'unreadable-appusers' }))
             .catch((err) => console.warn('[DriverLocationPoller] AppUser repair failed:', err?.message || err));
         }
       } catch (_) {}
     }
     // Count only TRUE junk here; unreadable shells were reported above.
    const rejected = junkIds.length;
     // SPAM FIX (owner report Nov 9 2026): londonderry.shoppers logged this line
     // every single minute for hours. Only warn when the shape of the rejection
     // actually changes (count + which records), so a device stuck with the same
     // junk rows stops filling the remote log while a NEW problem still shows up.
     try {
       const sig = `${rejected}:${(appUsers || []).map((u) => (u && (u.user_id || '-')) || '∅').join('|')}`;
       if (rejected > 0 && window.__junkAppUserWarnSig !== sig) {
         window.__junkAppUserWarnSig = sig;
         if (rejected > 0) console.warn(`⚠️ [DriverLocationPoller] Rejected ${rejected} junk AppUser records (no id)`);
       }
     } catch (_) {
       if (rejected > 0) console.warn(`⚠️ [DriverLocationPoller] Rejected ${rejected} junk AppUser records (no id)`);
     }
     // PERF (Oct 22 2026, owner report: 5s+ map gesture stalls): the local
     // app_users IDB store carries THOUSANDS of junk rows (missing
     // user_id/user_name). APP_USERS is a PHI store — every full-store read
     // AES-decrypts the WHOLE pile, and every readwrite tx on the bloated
     // store holds the IDB lock long enough to time out legit readers (the
     // chronic 'getAll/count(app_users) blocked/timed out' warns on all owner
     // devices). The old once-per-session purge let the backlog regrow; sweep
     // a bounded chunk EVERY pass instead so the store drains and stays
     // drained regardless of what keeps writing junk.
     if (junkIds.length && typeof window !== 'undefined') {
       if (!window.__junkAppUserPurgeSet) window.__junkAppUserPurgeSet = new Set();
       const purgeSet = window.__junkAppUserPurgeSet;
       const pending = junkIds.filter((id) => !purgeSet.has(id));
       const JUNK_PURGE_CHUNK = 40;
       if (pending.length && !window.__junkAppUserPurgeBusy) {
         window.__junkAppUserPurgeBusy = true;
         const batch = pending.slice(0, JUNK_PURGE_CHUNK);
         // Oct 22 2026: only mark an ID as purged AFTER its delete succeeds.
         // The old code added all IDs to the set up front, so a delete that
         // failed (IDB busy/locked — the chronic stall state) was never retried
         // and the SAME junk row was re-read and re-warned every pass forever.
         import('../utils/offlineDatabase').then(({ offlineDB }) => {
           return Promise.all(batch.map((id) =>
             offlineDB.deleteRecord(offlineDB.STORES.APP_USERS, id)
                           .then(() => { purgeSet.add(id); })
                           .catch(() => { purgeSet.delete(id); })));
         }).catch(() => {}).finally(() => { window.__junkAppUserPurgeBusy = false; });
       }
     }
   }

   // Last-write-wins: if duplicates by id exist with different timestamps, keep the freshest
   const byId = new Map();
   const ts = (u) => {
     const t = u?.last_seen_at || u?.location_updated_at || u?.updated_date || u?.created_date;
     return t ? new Date(t).getTime() : 0;
   };
   for (const u of usersData) {
     if (!u || !u.id) continue;
     const cur = byId.get(u.id);
     if (!cur || ts(u) >= ts(cur)) {
       byId.set(u.id, u);
     }
   }
   usersData = Array.from(byId.values());

    // Process location data silently

    const currentUserId = this.currentUser?.id;
    const currentUserUserId = this.currentUser?.user_id;
    
    // CRITICAL: Determine device type early
    const isMobileDevice = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);
    
    let users = Array.isArray(usersData) ? [...usersData] : [];
    
    const now = Date.now();
    const maxStaleTime = 5 * 60 * 1000; // 5 minutes - hide marker if no updates
    
    // Filter to only users with valid coordinates
    users = users.filter(user => {
      if (!user.current_latitude || !user.current_longitude) {
        return false;
      }
      return true;
    });
    
    // CRITICAL: Calculate staleness for each user (for visual indicators later)
    const currentTime = Date.now();
    users = users.map(user => {
      if (!user.location_updated_at) {
        return { ...user, _locationStale: true, _staleness: 'unknown', _ageSeconds: null };
      }
      
      const lastUpdate = new Date(user.location_updated_at).getTime();
      const ageMs = currentTime - lastUpdate;
      const ageSeconds = Math.floor(ageMs / 1000);
      const ageMinutes = Math.floor(ageMs / 60000);
      
      let staleness = 'fresh';
      if (ageSeconds > 60) staleness = 'heartbeat_stale';
      if (ageMinutes > 30) staleness = 'very_stale';
      else if (ageMinutes > 15) staleness = 'stale';
      else if (ageMinutes > 5) staleness = 'aging';
      
      return { ...user, _locationStale: ageSeconds > 60, _staleness: staleness, _ageMinutes: ageMinutes, _ageSeconds: ageSeconds };
    });
    
    if (users.length === 0) {
      // CRITICAL: Still notify subscribers with empty array to clear markers
      this.notifySubscribers([]);
      return;
    }
    const thirtyMinutesInMs = 30 * 60 * 1000;
    
    const isAdmin = this.currentUser && userHasRole(this.currentUser, 'admin');
    const isDispatcher = this.currentUser && userHasRole(this.currentUser, 'dispatcher');
    const isDriver = this.currentUser && userHasRole(this.currentUser, 'driver');
    const currentUserCityId = this.currentUser?.city_id;
    
    const selectedDateStr = selectedDate instanceof Date
      ? `${selectedDate.getFullYear()}-${String(selectedDate.getMonth() + 1).padStart(2, '0')}-${String(selectedDate.getDate()).padStart(2, '0')}`
      : selectedDate || `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}-${String(new Date().getDate()).padStart(2, '0')}`;

    // CRITICAL: Log if user is AppOwner for debugging
     const isUserAppOwner = isAppOwner(this.currentUser);

     // CRITICAL: Filter drivers based on NEW visibility rules
     const activeDriversWithLocation = users.filter(user => {
       if (!user) return false;

       const driverId = user.id || user.user_name;
       const isSelf = user.user_name === currentUserId || 
                        user.id === currentUserId || 
                        user.user_id === currentUserId ||
                        user.user_name === currentUserUserId ||
                        user.id === currentUserUserId ||
                        user.user_id === currentUserUserId;

       // Skip if no valid coordinates
       if (!user.current_latitude || !user.current_longitude) {
         return false;
       }

       // ========================================
       // GLOBAL: Heartbeat recency check — ALL non-self markers require a location
       // update within the last 5 minutes. This prevents ghost markers from inactive
       // or off-duty drivers whose stale coordinates linger in the database.
       // ========================================
       if (!isSelf) {
         const updatedAt = user.location_updated_at ? new Date(user.location_updated_at).getTime() : 0;
         // OWNER REPORT (Dec 12 2026): an on-break driver's marker vanished. An
         // ACTIVE-DUTY driver (on duty or on break) is exempt from this 5-minute
         // gate — the marker shows ORANGE when stale instead of disappearing, per
         // the Oct 16 owner rule. Break is active duty and a backgrounded WebView
         // throttles the heartbeat, so this gate was deleting the marker first.
         const _activeDutyDriver = user.driver_status === 'on_duty' || user.driver_status === 'on_break';
         if (!updatedAt || ((currentTime - updatedAt) > maxStaleTime && !_activeDutyDriver)) {
           return false;
         }
       }

       // ========================================
       // RULE 1: Own location marker - drivers on primary device DON'T see their own shared location
       // ========================================
       if (isSelf) {
         if (isDriver && !isDispatcher && !isAdmin && locationTracker.isTracking === true) {
           return false;
         }
         return true;
       }

       // ========================================
       // RULE 2: App Owner — sees ANY driver with a recent heartbeat. No gate on
       // driver_status, location_tracking_enabled, or city. Inactive users are
       // still filtered. Marker COLOR (not visibility) reflects duty status / staleness.
       // ========================================
       if (isUserAppOwner) {
         if (user.status === 'inactive') return false;
         return true; // heartbeat recency already verified above
       }

       // Skip inactive users for non-app-owner roles
       if (user.status === 'inactive') return false;

       // ========================================
       // RULE 3: Admins (non-AppOwners) — see all on_duty drivers for selected city
       // ========================================
       if (isAdmin) {
         if (user.driver_status !== 'on_duty' && user.driver_status !== 'on_break') return false;
         // City filter: admins see drivers in their selected city
         if (currentUserCityId) {
           const userCityIds = user.city_ids && user.city_ids.length > 0 ? user.city_ids : (user.city_id ? [user.city_id] : []);
           if (!userCityIds.includes(currentUserCityId)) return false;
         }
         return true;
       }

       // ========================================
       // RULE 4: Dispatchers — see all on_duty drivers in their same city. No Share
       // Location gate needed, and no delivery/store matching required.
       // ========================================
       if (isDispatcher && !isDriver) {
         if (user.driver_status !== 'on_duty' && user.driver_status !== 'on_break') return false;

         if (currentUserCityId) {
           const userCityIds = user.city_ids && user.city_ids.length > 0 ? user.city_ids : (user.city_id ? [user.city_id] : []);
           if (!userCityIds.includes(currentUserCityId)) return false;
         }
         return true;
       }

       // ========================================
       // RULE 5: Drivers — see same-city drivers with Share Location ON. No On Duty
       // gate — location sharing auto-turns off when off duty/break, but can be left
       // manually ON, so the toggle alone is the source of truth. NOTE: peer visibility
       // is intentionally independent of the "showAllDrivers" (Binoculars) UI toggle —
       // that toggle controls the delivery-route overlay feature, not location dots.
       // ========================================
       if (isDriver) {
         if (!user.location_tracking_enabled) return false;
         // Same-city check
         if (currentUserCityId) {
           const userCityIds = user.city_ids && user.city_ids.length > 0 ? user.city_ids : (user.city_id ? [user.city_id] : []);
           if (!userCityIds.includes(currentUserCityId)) return false;
         }
         return true;
       }

       return false;
     });

    // Change detection: broadcast ONLY when something actually changed.
    // Fingerprint = id + coords + driver_status + staleness bucket. Previously this
    // broadcast a fresh array on EVERY call (any driver's GPS heartbeat / smart-refresh
    // tick), re-rendering the entire Dashboard + map tree for identical data.
    // Marker-safety is preserved: drivers appearing/disappearing changes the map SIZE
    // (which notifies), and empty batches still notify via the direct
    // notifySubscribers([]) calls above. Targeted single-driver WS updates also
    // notify (size mismatch vs the previous full-set fingerprint).
    const newLocations = new Map();
    activeDriversWithLocation.forEach(user => {
      const locationKey = `${user.id}_${user.current_latitude}_${user.current_longitude}_${user.driver_status}_${user._staleness || 'fresh'}`;
      newLocations.set(user.id, locationKey);
    });

    const prevLocations = this.lastLocations;
    if (prevLocations && prevLocations.size === newLocations.size) {
      let unchanged = true;
      for (const [id, locationKey] of newLocations) {
        if (prevLocations.get(id) !== locationKey) { unchanged = false; break; }
      }
      if (unchanged) return; // Identical payload — subscribers already hold this state.
    }

    this.lastLocations = newLocations;
    this.notifySubscribers(activeDriversWithLocation, forceNotify);
    }

  notifySubscribers(activeDriversWithLocation, forceNotify = false) {
    // UI GATE: while backgrounded/screen-off, defer the subscriber broadcast —
    // the LATEST locations replay on resume. Server/IDB reads that produced this
    // payload have already happened; only the React state application waits.
    if (isUIHidden()) {
      deferOrRunUI('pollerNotify', () => this.notifySubscribers(activeDriversWithLocation, forceNotify));
      return;
    }
    // Throttle notifications to max ~4fps to reduce re-render churn
    const now = Date.now();
    if (!forceNotify && now - this._lastNotifyTs < 250) {
      return;
    }
    this._lastNotifyTs = now;
    const currentUserId = this.currentUser?.id;
    const currentUserUserId = this.currentUser?.user_id;

    const locationObjects = activeDriversWithLocation.map(user => {
      const isSelf = user.user_name === currentUserId || 
                     user.id === currentUserId ||
                     user.user_id === currentUserId ||
                     user.user_name === currentUserUserId ||
                     user.id === currentUserUserId ||
                     user.user_id === currentUserUserId;
      const isOnBreak = user.driver_status === 'on_break';

      // IDENTITY-KEY FIX (owner report Oct 20 2026: on-break driver markers frozen):
      // this poller shape previously set user_id/driver_id to the AppUser ROW id
      // (e.g. 6a4186103ccd...) while the WebSocket/prop channels carry User.id
      // (e.g. 6a41857fe036...). DriverLocationMarkers keys every marker by
      // user_id — so the poller's records landed under a DIFFERENT key than the
      // prop/WS records. The users-prop sync effect then DELETED the poller
      // marker's ref (its key was not in the prop list), and the rAF paint loop
      // can no longer setLatLng that marker: a duplicate dot frozen at its seed
      // position forever, while the WS-keyed dot keeps moving. Unify the key.
      return {
        id: user.id,
        user_id: user.user_id || user.id,
        driver_id: user.user_id || user.id,
        user_name: user.user_name || user.full_name,
        latitude: user.current_latitude,
        longitude: user.current_longitude,
        current_latitude: user.current_latitude,
        current_longitude: user.current_longitude,
        location_updated_at: user.location_updated_at,
        driver_status: user.driver_status,
        location_tracking_enabled: user.location_tracking_enabled,
        _isSelf: isSelf,
        _isOnBreak: isOnBreak && isSelf,
        _staleness: user._staleness || 'fresh',
        _ageMinutes: user._ageMinutes || 0,
        _ageSeconds: user._ageSeconds || 0
      };
    });

    this.lastNotifiedLocations = locationObjects;

    this.subscribers.forEach(callback => {
      try {
        callback(locationObjects);
      } catch (error) {
        console.error('Error notifying driver location subscriber:', error);
      }
    });

    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('driverLocationsUpdated', {
        detail: { 
          appUsers: activeDriversWithLocation,
          forceAll: forceNotify,
          singleUpdate: activeDriversWithLocation.length === 1 && !forceNotify,
          fromPoller: true
        }
      }));

      const selfLocation = activeDriversWithLocation.find((driver) => driver?._isSelf === true);
      if (selfLocation?.current_latitude && selfLocation?.current_longitude) {
        window.dispatchEvent(new CustomEvent('driverSharedSelfLocationUpdated', {
          detail: {
            driver: selfLocation,
            latitude: selfLocation.current_latitude,
            longitude: selfLocation.current_longitude,
            location_updated_at: selfLocation.location_updated_at
          }
        }));
      }
    }
  }

  subscribe(callback) {
    if (typeof callback !== 'function') {
      console.error('Subscriber callback must be a function');
      return () => {};
    }

    this.subscribers.add(callback);

    // Replay the last broadcast so late subscribers don't wait for the next CHANGE —
    // with fingerprint change-detection, identical data is no longer re-broadcast.
    if (this.lastNotifiedLocations) {
      try {
        callback(this.lastNotifiedLocations);
      } catch (error) {
        console.error('Error notifying driver location subscriber:', error);
      }
    }

    // Return unsubscribe function
    return () => {
      this.subscribers.delete(callback);
    };
  }

  getStatus() {
    return {
      isPolling: this.isPolling,
      subscriberCount: this.subscribers.size,
      trackedDriverCount: this.lastLocations.size
    };
  }
}

export const driverLocationPoller = new DriverLocationPoller();