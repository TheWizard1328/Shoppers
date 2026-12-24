import { useState, useEffect, useCallback, useRef } from "react";
import { base44 } from "@/api/base44Client";
import { locationTracker } from "../utils/locationTracker";
import { liveDistanceTracker } from "../utils/liveDistanceTracker";
import { cn } from "@/lib/utils";
import { toast } from "sonner";
import { useAppData } from "../utils/AppDataContext";
import { fabControlEvents } from "../utils/fabControlEvents";
import { loadUserSettings } from "../utils/userSettingsManager";
import { reconcilePendingBreadcrumbsOnDuty } from "../utils/pendingBreadcrumbReconciliation";
import { seedHomeAnchorOnDuty } from "../utils/locationBreadcrumbService";
import { globalFilters } from "../utils/globalFilters";
import { readStatusSince, writeStatusSince } from "../utils/statusSince";
import {
  showTrackingNotification,
  hideTrackingNotification,
  updateTrackingNotification,
  onStopTrackingFromNotification,
} from "../utils/trackingNotification";
import resolveNextStopDisplayName from "./nextStopDisplayName";
import { connectionMonitor } from '../utils/connectionMonitor';
import { hasPendingDriverStatusMutation } from '../utils/pendingAppUserMutations';
import { edmontonTodayKey } from '@/components/utils/albertaTime';

// Lazy load broadcastMutation to avoid circular dependency issues
const broadcastMutation = async (entity, action, id, data) => {
  try {
    const { broadcastMutation: broadcast } = await import('../utils/realtimeSync');
    return broadcast(entity, action, id, data);
  } catch (error) {
    console.warn('[DriverStatusToggle] Could not broadcast mutation:', error.message);
  }
};

const getEdmontonDateString = (value = Date.now()) => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Edmonton',
    year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date(value));
  return `${parts.find(p => p.type === 'year').value}-${parts.find(p => p.type === 'month').value}-${parts.find(p => p.type === 'day').value}`;
};

const getTodayStr = () => getEdmontonDateString();

const buildUpdatePayload = (newStatus, currentLat, currentLng, includeLocation) => {
  const nowTimestamp = new Date().toISOString();
  if (newStatus === 'on_duty') {
    // Only stamp the DB coordinates when the toggle originates from the driver's
    // own primary device — admin/dispatcher toggles must NOT relocate the marker.
    const base = { driver_status: newStatus, location_tracking_enabled: true };
    return includeLocation
      ? { ...base, location_updated_at: nowTimestamp, current_latitude: currentLat, current_longitude: currentLng }
      : base;
  }
  if (newStatus === 'on_break') {
    // Keep tracking enabled but do NOT write coordinates on a break toggle.
    return { driver_status: newStatus, location_tracking_enabled: true };
  }
  // off_duty — stop tracking. Leave existing coordinates untouched in the DB.
  return { driver_status: newStatus, location_tracking_enabled: false };
};

// Use the locationTracker's getFreshPosition — it has a cached fallback
// (lastPosition) so it never returns null after backgrounding, unlike a
// bare getCurrentPosition that times out while GPS is re-acquiring.
const getFreshGPS = async (timeout = 8000) => {
  const pos = await locationTracker.getFreshPosition({ timeout, maximumAge: 0, enableHighAccuracy: true });
  if (pos) return { lat: pos.latitude, lng: pos.longitude };
  return null;
};

/**
 * 3-way driver status toggle.
 * targetUser: optional — admin toggling a specific driver. Falls back to currentUser.
 * effectiveUser is always the driver being toggled; isOwnUser gates location tracker calls.
 */
export default function DriverStatusToggle({ currentUser, targetUser, onStatusChange, vertical = false }) {
  const effectiveUser = targetUser || currentUser;
  const isOwnUser = !targetUser;

  const [status, setStatus] = useState(null);
  const [isUpdating, setIsUpdating] = useState(false);
  const [pendingStatus, setPendingStatus] = useState(null);
  const [appUserId, setAppUserId] = useState(null);
  const [savedPhaseBeforeBreak, setSavedPhaseBeforeBreak] = useState(null);

  const appDataContext = useAppData();
  const setIsEntityUpdating = appDataContext?.setIsEntityUpdating || (() => {});

  const isTogglingRef = useRef(false);
  const lastRequestedStatusRef = useRef(null);
  const lastWebSocketUpdateRef = useRef(0);
  const lastWsStatusRef = useRef(null);
  const pendingStatusMutationRef = useRef(null);

  // ── Listen for "Go Off Duty" from the persistent tracking notification ──
  useEffect(() => {
    const cleanup = onStopTrackingFromNotification(() => {
      console.log('[DriverStatusToggle] Stop tracking requested from notification');
      window.dispatchEvent(new CustomEvent('triggerOffDutyFromNotification'));
    });
    return cleanup;
  }, []);



  // ── Init: load AppUser from offline DB (or API fallback), set status + start tracking ──
  useEffect(() => {
    const init = async () => {
      if (!effectiveUser?.id) return;
      try {
        const { offlineDB } = await import('../utils/offlineDatabase');
        let resolvedAppUser = null;

        const offlineResults = await offlineDB.getByIndex(offlineDB.STORES.APP_USERS, 'user_id', effectiveUser.id);
        if (offlineResults?.length > 0) {
          resolvedAppUser = offlineResults[0];
        } else {
          const apiResults = await base44.entities.AppUser.filter({ user_id: effectiveUser.id });
          if (apiResults?.length > 0) {
            resolvedAppUser = apiResults[0];
            await offlineDB.save(offlineDB.STORES.APP_USERS, resolvedAppUser);
          }
        }

        if (!resolvedAppUser) return;

        const loadedStatus = resolvedAppUser.driver_status || 'off_duty';
        setAppUserId(resolvedAppUser.id);
        setStatus(loadedStatus);
        if (await hasPendingDriverStatusMutation(resolvedAppUser.id)) {
          pendingStatusMutationRef.current = 'persisted';
          lastRequestedStatusRef.current = loadedStatus;
        }

        // Location tracking only applies to the logged-in user's own device
        if (!isOwnUser) return;

        locationTracker.setDriverStatus(loadedStatus);
        const userWithId = { ...currentUser, appUserId: resolvedAppUser.id };

        // CRITICAL: Boot liveDistanceTracker immediately on app load so duty-segment
        // writes work regardless of GPS / isPrimaryDevice status.
        // This must run before startTracking so the segment is captured even if GPS fails.
        if (!liveDistanceTracker.isTracking) {
          liveDistanceTracker.start(userWithId).catch(e => console.warn('[DriverStatusToggle] liveDistanceTracker boot failed:', e?.message));
        }

        if (!locationTracker.isTracking) {
          if (loadedStatus === 'on_duty' || loadedStatus === 'on_break') {
            await locationTracker.startTracking(userWithId).catch(async () => {
              await locationTracker.startWebOnlyTracking(userWithId).catch(() => {});
            });
          } else {
            await locationTracker.startWebOnlyTracking(userWithId).catch(() => {});
          }
        }

        setTimeout(() => {
          if (locationTracker.isPrimaryDevice && locationTracker.isTracking) {
            locationTracker.refreshNow({ source: 'app-load' }).catch(() => {});
          } else if (!locationTracker.isPrimaryDevice) {
            offlineDB.getAll(offlineDB.STORES.APP_USERS).then(users => {
              if (users?.length > 0) {
                window.dispatchEvent(new CustomEvent('driverLocationsUpdated', { detail: { appUsers: users, fromOfflineDB: true, mergeMode: 'merge' } }));
              }
            }).catch(() => {});
          }
        }, 2000);
      } catch (error) {
        console.error('[DriverStatusToggle] Init failed:', error);
      }
    };
    init();
  }, [effectiveUser?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Sync from prop (skips if WS update was recent or a toggle is pending) ──
  useEffect(() => {
    if (!effectiveUser?.driver_status || status === effectiveUser.driver_status) return;
    if (lastRequestedStatusRef.current && effectiveUser.driver_status !== lastRequestedStatusRef.current) return;
    if (!isTogglingRef.current && Date.now() - lastWebSocketUpdateRef.current < 5000) return;

    setStatus(effectiveUser.driver_status);
    if (isOwnUser) locationTracker.setDriverStatus(effectiveUser.driver_status);
    if (effectiveUser.driver_status === lastRequestedStatusRef.current) lastRequestedStatusRef.current = null;
  }, [effectiveUser?.driver_status, status]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Listen for AppUser updates from WS / mutation broadcast ──
  useEffect(() => {
    const applyStatusUpdate = (newDriverStatus) => {
      if (isTogglingRef.current) return;
      if (lastWsStatusRef.current === newDriverStatus) return;
      // While a local duty mutation is queued, stale server/WS snapshots must not
      // overwrite the driver's latest offline intent.
      if (pendingStatusMutationRef.current && lastRequestedStatusRef.current && newDriverStatus !== lastRequestedStatusRef.current) return;
      if (!pendingStatusMutationRef.current && newDriverStatus === lastRequestedStatusRef.current) lastRequestedStatusRef.current = null;

      lastWebSocketUpdateRef.current = Date.now();
      lastWsStatusRef.current = newDriverStatus;

      setStatus(prev => {
        if (prev === newDriverStatus) return prev;
        if (isOwnUser) locationTracker.setDriverStatus(newDriverStatus);
        return newDriverStatus;
      });
    };

    const handleAppUserUpdated = (event) => {
      const { appUser } = event.detail || {};
      if (!appUser || typeof appUser.driver_status === 'undefined') return;
      const isMatch = (appUserId && appUser.id === appUserId) || appUser.user_id === effectiveUser?.id;
      if (isMatch) applyStatusUpdate(appUser.driver_status);
    };

    const handleEntityMutationBroadcast = (event) => {
      const { entity, id, data } = event.detail || {};
      if (entity !== 'AppUser' || !data || typeof data.driver_status === 'undefined') return;
      const isMatch = (appUserId && (id === appUserId || data.id === appUserId)) || data.user_id === effectiveUser?.id;
      if (isMatch) applyStatusUpdate(data.driver_status);
    };

    const handleOfflineDriverStatusSynced = (event) => {
      const detail = event.detail || {};
      const isMatch = (appUserId && detail.appUserId === appUserId) || detail.userId === effectiveUser?.id;
      if (!isMatch) return;
      if (detail.hasPendingStatus) return;
      pendingStatusMutationRef.current = null;
      if (detail.status === lastRequestedStatusRef.current) lastRequestedStatusRef.current = null;
      if (detail.status) {
        setStatus(detail.status);
        if (isOwnUser) locationTracker.setDriverStatus(detail.status);
      }
    };

    window.addEventListener('appUserUpdated', handleAppUserUpdated);
    window.addEventListener('entityMutationBroadcast', handleEntityMutationBroadcast);
    window.addEventListener('offlineDriverStatusSynced', handleOfflineDriverStatusSynced);
    return () => {
      window.removeEventListener('appUserUpdated', handleAppUserUpdated);
      window.removeEventListener('entityMutationBroadcast', handleEntityMutationBroadcast);
      window.removeEventListener('offlineDriverStatusSynced', handleOfflineDriverStatusSynced);
    };
  }, [appUserId, effectiveUser?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Main toggle handler ──
  // OWNER SPEC (Dec 7 2026): ending a break inside 15 minutes asks first.
  const [earlyBreakPrompt, setEarlyBreakPrompt] = useState(null);

  const handleStatusChange = useCallback(async (newStatus) => {
    if (isUpdating || pendingStatus || isTogglingRef.current) return;
    if (newStatus === status) return;
    if (!appUserId) { console.error('[DriverStatusToggle] No AppUser ID'); return; }

    // ── OWNER SPEC (Dec 7 2026) ───────────────────────────────────────────────
    // 1) A flip in EITHER direction inside 60 s of the last status change is an
    //    accidental tap: ignore it and leave the driver where he was.
    // 2) Ending a break inside 15 minutes asks the driver to confirm first:
    //    yes ends the break as normal, no keeps him on break.
    // Keyed by USER id, the same key the idle detector writes with. appUserId is
    // the AppUser RECORD id, so keying on it made the two writers disagree and the
    // guard read "0 minutes" for a break the detector had started (owner report
    // Dec 7 2026: 42 minutes on break, dialog said 0). Declared out here because
    // the success path below stamps the same key - keeping it inside the guard's
    // try block made it a ReferenceError on every confirmed status change, which
    // is the failed status update Sharuk hit at 1:2x PM (hourly report fix).
    const statusUserId = effectiveUser?.id || appUserId;
    try {
      const since = readStatusSince(statusUserId);
      if (since && since.status !== newStatus && (Date.now() - since.at) < 60 * 1000) {
        toast.info(`Ignored — status changed less than a minute ago. Still ${String(since.status).replace('_', ' ')}.`);
        return;
      }
      // Only ask when the break start is actually known. An unknown start must
      // never be reported as "0 minutes".
      if (newStatus === 'on_duty' && status === 'on_break' && since && since.status === 'on_break') {
        const breakStartedAt = since.startedAt || since.at;
        const breakMinutes = Math.max(0, Math.floor((Date.now() - breakStartedAt) / 60000));
        if (breakMinutes < 15) {
          const confirmed = await new Promise((resolve) => setEarlyBreakPrompt({ minutes: breakMinutes, resolve }));
          if (!confirmed) return;
        }
      }
    } catch { /* never let a guard block a status change */ }

    isTogglingRef.current = true;

    const today = getTodayStr();
    // Use the globally selected date (what the admin/driver has selected in the UI) as the authoritative route date
    const selectedRouteDate = globalFilters.getSelectedDate() || today;
    const optimizerDate = newStatus === 'on_duty' ? today : selectedRouteDate;

    // Block going off_duty only if the route has already started (has finished stops) AND
    // still has active stops in progress — i.e. the driver is mid-route.
    // If there are only pending/en_route/in_transit stops but none finished, the route
    // hasn't started yet and going off-duty is allowed.
    if (newStatus === 'off_duty') {
      try {
        const { offlineDB } = await import('../utils/offlineDatabase');
        const localDeliveries = await offlineDB.getByCompoundIndex(offlineDB.STORES.DELIVERIES, 'date_driver', [selectedRouteDate, effectiveUser.id]).catch(() => []);
        let todayDeliveries = (localDeliveries || []).filter((delivery) =>
          delivery?.driver_id === effectiveUser.id && delivery?.delivery_date === selectedRouteDate
        );
        if (todayDeliveries.length === 0 && connectionMonitor.canAttemptNetwork()) {
          todayDeliveries = await base44.entities.Delivery.filter({ driver_id: effectiveUser.id, delivery_date: selectedRouteDate });
        }
        const finishedStatuses = ['completed', 'failed', 'cancelled'];
        const hasFinished = todayDeliveries.some(d => finishedStatuses.includes(d.status));
        const activeStops = todayDeliveries.filter(d => d.status === 'en_route' || d.status === 'in_transit' || d.status === 'pending');
        const midRoute = hasFinished && activeStops.length > 0;
        if (midRoute) {
          toast.error(`Cannot go off duty — route is in progress with ${activeStops.length} remaining stop${activeStops.length !== 1 ? 's' : ''}`);
          isTogglingRef.current = false;
          return;
        }
      } catch (error) {
        console.error('[DriverStatusToggle] Could not check active stops:', error);
      }
    }

    setIsUpdating(true);
    setPendingStatus(newStatus);
    setIsEntityUpdating(true);
    sessionStorage.setItem('driver_status_change_in_progress', Date.now().toString());
    await new Promise(resolve => setTimeout(resolve, 100));

    const previousStatus = status;
    let updatePayload = null;
    let pendingMutationId = null;
    let serverStatusConfirmed = false;
    let queuedForReconnect = false;

    try {
      lastRequestedStatusRef.current = newStatus;
      lastWsStatusRef.current = null;
      setStatus(newStatus); // optimistic

      let deviceId = localStorage.getItem('rxdeliver_device_id');
      if (!deviceId) {
        deviceId = `device_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
        localStorage.setItem('rxdeliver_device_id', deviceId);
      }

      const { smartRefreshManager } = await import('../utils/smartRefreshManager');
      smartRefreshManager.registerPendingAppUserUpdate(appUserId, 'driver_status');
      smartRefreshManager.pause();

      // Only fetch + persist GPS when going on_duty from the driver's own (primary)
      // device. Off-break / off-duty / admin toggles never relocate the DB marker.
      // CRITICAL: Must also check isPrimaryDevice — non-primary devices (tablets,
      // secondary phones) must NEVER write GPS coordinates to AppUser, even on
      // the on_duty toggle. Only the primary device owns the authoritative GPS record.
      const shouldUpdateLocation = newStatus === 'on_duty' && isOwnUser && locationTracker.isPrimaryDevice;
      let gps = { lat: effectiveUser?.current_latitude, lng: effectiveUser?.current_longitude };
      if (shouldUpdateLocation) {
        const freshGps = await getFreshGPS(8000);
        if (freshGps) gps = freshGps;
      }

      updatePayload = buildUpdatePayload(newStatus, gps.lat, gps.lng, shouldUpdateLocation);

      if (newStatus === 'on_duty') {
        try { localStorage.setItem('rxdeliver_show_routes', 'true'); } catch (_) {}
        try { window.dispatchEvent(new CustomEvent('forceEnableRoutes')); } catch (_) {}
        // Show persistent tracking notification (helps keep PWA alive on Android)
        if (isOwnUser) {
          showTrackingNotification({
            status: 'on_duty',
            driverName: effectiveUser?.user_name || effectiveUser?.full_name,
            canStopTracking: true,
          }).catch(() => {});
        }
      }

      // LOCAL-FIRST: commit the full AppUser record and durable mutation before
      // attempting the network. This makes the duty toggle survive weak signal,
      // reconnect sync, app backgrounding and a full process restart.
      const { offlineDB } = await import('../utils/offlineDatabase');
      const transitionAt = new Date().toISOString();
      const existingRecord = await offlineDB.getById(offlineDB.STORES.APP_USERS, appUserId).catch(() => ({})) || {};
      const localRecord = { ...existingRecord, ...updatePayload, id: appUserId, user_id: effectiveUser.id, updated_date: transitionAt };
      await offlineDB.save(offlineDB.STORES.APP_USERS, localRecord);
      // OWNER DIRECTIVE (Oct 30 2026): "when the driver toggles on duty / off
      // duty / on break it's supposed to update the IDB, sync to the server and
      // broadcast so every device is the same for that user." The IDB + server
      // writes were there, but the in-memory appUsers React state was never
      // told — so every LOCAL consumer (Time On Duty clock, duty badges, driver
      // markers) kept reading the previous status on the device that toggled,
      // which is exactly how a phone and tablet both showed a break clock still
      // running. Push the record into the shared app data context and fire the
      // AppUser update event (same shape the WS handler produces) so the
      // toggling device converges instantly, while remote devices converge on
      // the WS broadcast of the same server write.
      const _publishDutyStatus = (rec) => {
        if (!rec) return;
        try { appDataContext?.updateAppUsersLocally?.([rec], false); } catch (_) { /* non-fatal */ }
        try {
          window.dispatchEvent(new CustomEvent('appUserUpdated', {
            detail: { appUser: rec, fromRealtime: false, locationOnly: false },
          }));
        } catch (_) { /* non-fatal */ }
      };
      _publishDutyStatus(localRecord);
      const hadPendingStatusBefore = await hasPendingDriverStatusMutation(appUserId);
      pendingMutationId = await offlineDB.addPendingMutation({
        operation: 'update',
        entity: 'AppUser',
        recordId: appUserId,
        payload: updatePayload,
        _userInitiated: true,
        notBefore: connectionMonitor.canAttemptNetwork() ? Date.now() + 30000 : 0,
        driverStatusTransition: {
          newStatus,
          deviceId,
          selectedDate: optimizerDate,
          disableLocationTracking: newStatus === 'off_duty',
          targetUserId: effectiveUser.id,
          previousStatus,
          anchorTime: transitionAt,
          // Keep the audit source with the queued mutation so a replay after a
          // reconnect still records WHY the change happened (owner request Dec 3 2026).
          source: 'manual_toggle',
          reason: 'queued offline by the toggle, replayed on reconnect',
        },
      });
      pendingStatusMutationRef.current = pendingMutationId || 'queued';

      if (!connectionMonitor.canAttemptNetwork()) {
        queuedForReconnect = true;
        if (isOwnUser) {
          locationTracker.setDriverStatus(newStatus);
          if (newStatus === 'off_duty') {
            if (!locationTracker._webOnlyMode) locationTracker.stopTracking();
            hideTrackingNotification().catch(() => {});
          } else if (newStatus === 'on_duty') {
            if (locationTracker._webOnlyMode) {
              locationTracker.upgradeToFullTracking({ ...currentUser, appUserId }).catch(() => {});
            } else if (!locationTracker.isTracking) {
              locationTracker.startTracking({ ...currentUser, appUserId }).catch(() => {});
            }
          }
        }
        if (onStatusChange) onStatusChange(newStatus);
        toast.info('Status saved offline. It will sync when your connection returns.');
        return;
      }

      // If earlier offline duty transitions exist, replay the whole ordered
      // chain before proceeding. Sending only the newest transition directly
      // could record activity segments out of order and allow an older queued
      // status to overwrite it later.
      if (hadPendingStatusBefore) {
        const { processPendingMutations } = await import('../utils/offlineSync');
        const replayResult = await processPendingMutations();
        const stillPending = await hasPendingDriverStatusMutation(appUserId);
        if (replayResult?.failed || stillPending) {
          throw new Error('Driver status replay is still pending');
        }
        serverStatusConfirmed = true;
        pendingMutationId = null;
        pendingStatusMutationRef.current = null;
        lastRequestedStatusRef.current = null;
        if (isOwnUser) locationTracker.setDriverStatus(newStatus);
        if (onStatusChange) onStatusChange(newStatus);
        return;
      }

      const updatedAppUser = await base44.entities.AppUser.update(appUserId, updatePayload);
      const safeRecord = { ...localRecord, ...updatedAppUser, ...updatePayload, id: appUserId };
      await offlineDB.save(offlineDB.STORES.APP_USERS, safeRecord);
      _publishDutyStatus(safeRecord);

      // Clear isNextDelivery flags when going off_duty ONLY.
      // OWNER RULE (Dec 24 2026): "let's remove the clearing of the next delivery
      // flag prior to Route optimization when returning from a break. Once the
      // driver returns back to on duty from a break just start the route back up
      // no road optimization no clearing and resetting of the next delivery flag."
      // A break is a pause, not the end of the route: the driver comes back to
      // the same stop he was heading to, so the flag (and the polyline drawn from
      // it) must survive the break untouched. Going off duty still clears, because
      // that ends the route.
      if (newStatus === 'off_duty') {
        // OWNER REPORT (Dec 17 2026 12:45): "my issue today was the fact that I
        // manually put myself on break and the current leg polyline cleared but the
        // next delivery state on the marker did not." The manual toggle DID clear the
        // flag, but on `optimizerDate` — the date selected in the dashboard filter,
        // not necessarily the route he is standing on. When those differ the API read
        // found nothing flagged, the local write never happened, and only the server
        // copy (cleared by setDriverStatus) moved; the map drew the leg off the status
        // change while the stop kept its yellow badge until a refresh. Clear on the
        // device FIRST for every plausible route date — IDB, one silent commit and a
        // UI push — then keep the server read for rows the mirror does not hold.
        const _breakDates = [...new Set([today, selectedRouteDate, optimizerDate].filter(Boolean).map(String))];
        try {
          const { clearNextFlagsLocally } = await import('../utils/nextFlagLocal');
          const _localCleared = await clearNextFlagsLocally({ driverId: effectiveUser.id, deliveryDate: _breakDates });
          if (_localCleared.length > 0) {
            console.warn(`[DriverStatusToggle] ${newStatus}: cleared the next-delivery flag on ${_localCleared.length} stop(s) on this device (${_breakDates.join(', ')})`);
          }
        } catch (_localErr) {
          console.warn('[DriverStatusToggle] local break flag clear skipped:', _localErr?.message || _localErr);
        }
        try {
          // Fetch fresh from API — local cache may be stale or filtered differently
          const _apiRows = (await Promise.all(_breakDates.map((d) =>
            base44.entities.Delivery.filter({ driver_id: effectiveUser.id, delivery_date: d }).catch(() => [])
          ))).flat().filter(Boolean);
          const routeDeliveries = _apiRows;
          const flagged = (routeDeliveries || []).filter(d => d?.isNextDelivery === true);
          if (flagged.length > 0) {
            // REMEMBER WHOSE FLAG THIS WAS (owner rule Nov 27 2026): going on
            // break clears isNextDelivery on purpose, and the on-duty sync used
            // to hand it to the FIRST active stop instead — Maria Budman lost the
            // flag to a stop three positions earlier and the whole route was
            // re-optimized around the wrong stop. The pre-break holder is stored
            // here and restored when the driver comes back on duty.
            try {
              localStorage.setItem('rxdeliver_next_flag_before_break', JSON.stringify({
                driverId: String(effectiveUser.id),
                date: String(optimizerDate || ''),
                deliveryId: String(flagged[0].id),
                at: Date.now(),
              }));
            } catch (_) { /* storage blocked — fall back to the first active stop */ }
            await Promise.all(flagged.map(d =>
              base44.entities.Delivery.update(d.id, { isNextDelivery: false }).catch(() => null)
            ));
            if (appDataContext?.updateDeliveriesLocally) {
              appDataContext.updateDeliveriesLocally(flagged.map(d => ({ ...d, isNextDelivery: false })), false);
            }
            console.log(`[DriverStatusToggle] Cleared isNextDelivery on ${flagged.length} stops for driver ${effectiveUser.id} on ${optimizerDate}`);
          }
        } catch (e) { console.warn('[DriverStatusToggle] Could not clear isNextDelivery flags:', e?.message); }
      }

      // Call backend (handles isNextDelivery clearing, single-device enforcement, etc.)
      // CRITICAL: Pass previousStatus so the backend's recordActivitySegment can
      // correctly detect the transition. The frontend already wrote the new
      // driver_status to the AppUser record above (line ~258), so the backend
      // CANNOT read the true previous status from the DB — it would see the
      // already-updated value. This is why manual toggle wasn't recording
      // DriverDailyActivity segments (on_break wasn't closing the on_duty segment,
      // and returning on_duty from break wasn't opening a new segment).
      const result = await base44.functions.invoke('setDriverStatus', {
        newStatus,
        deviceId,
        selectedDate: optimizerDate,
        disableLocationTracking: newStatus === 'off_duty',
        targetUserId: effectiveUser.id,
        previousStatus,
        // Duty status audit trail (owner request Dec 3 2026).
        source: 'manual_toggle',
        reason: effectiveUser.id === currentUser?.id ? 'driver flipped the toggle' : 'admin/dispatcher flipped the toggle for the driver',
      });

      const confirmedStatus = result?.data?.driver_status || newStatus;

      // OWNER REPORT (Oct 30 2026): duty time drifted 2 minutes between devices.
      // The server now returns the authoritative DriverDailyActivity row it just
      // wrote; adopt it here so THIS device is exact immediately (and rebroadcast
      // the event for the stats card) instead of recomputing from a possibly
      // stale local copy.
      try {
        const activityRecord = result?.data?.dailyActivity || result?.dailyActivity || null;
        if (activityRecord?.id) {
          const { offlineDB: _odb } = await import('../utils/offlineDatabase');
          await _odb.save(_odb.STORES.DRIVER_DAILY_ACTIVITY, activityRecord);
          const { invalidateDriverDailyActivityCache } = await import('../utils/driverDailyActivityCache');
          invalidateDriverDailyActivityCache(activityRecord.driver_id, activityRecord.activity_date);
          window.dispatchEvent(new CustomEvent('driverActivityUpdated', {
            detail: { record: activityRecord, fromToggle: true },
          }));
        }
      } catch (_) { /* non-fatal — the record still arrives via the WS broadcast */ }

      // The backend is the final authority (it may normalize the status), so
      // publish the confirmed value too — local state, IDB and server can never
      // disagree after a toggle.
      if (String(confirmedStatus) !== String(newStatus)) {
        _publishDutyStatus({ ...safeRecord, driver_status: confirmedStatus });
      }
      serverStatusConfirmed = true;
      if (pendingMutationId) await offlineDB.removePendingMutation(pendingMutationId);
      pendingStatusMutationRef.current = null;
      setStatus(confirmedStatus);
      // Stamp when this status began so the 60 s and 15 min guards stay accurate.
      writeStatusSince(statusUserId, confirmedStatus, { startedAt: Date.now() });
      if (isOwnUser) locationTracker.setDriverStatus(confirmedStatus);
      if (confirmedStatus === lastRequestedStatusRef.current) lastRequestedStatusRef.current = null;

      // After going on_duty, determine the next stop, set isNextDelivery=true on it
      // immediately (frontend-driven), write to IDB + server, and push to UI.
      // We do NOT wait for the backend's setNextDeliveryFlag because it may not have
      // committed by the time we fetch — the log shows "next=none" when we rely on it.
      if (newStatus === 'on_duty') {
        try {
          const { offlineDB } = await import('../utils/offlineDatabase');
          const INCOMPLETE_STATUSES = new Set(['in_transit', 'en_route', 'pending', 'arrived']);
          const FINISHED_STATUSES = new Set(['completed', 'failed', 'cancelled']);

          // OWNER REPORT (Oct 30 2026): returning from a break left the route
          // with NO next stop, so the driver had to press Start — which runs the
          // whole optimizer (HERE + Google routing calls) just to re-flag one
          // stop. Two fixes: the server now restores the flag inline in
          // setDriverStatus (its cross-function invoke never had auth), and this
          // local path no longer starts with a network read that can 429 and
          // silently abandon the whole restore.
          //
          // IDB-FIRST: the local mirror already holds this driver's route, so
          // resolve the next stop from it and only fall back to the server when
          // the mirror is empty (fresh device).
          let allRouteDeliveries = [];
          try {
            // 30-day indexed read (owner directive Dec 1 2026): the row we want
            // is this driver's stop on optimizerDate, so read that date's bucket.
            const rows = optimizerDate
              ? await offlineDB.getByDate(offlineDB.STORES.DELIVERIES, optimizerDate)
              : await offlineDB.getRecentDeliveries(30);
            allRouteDeliveries = (rows || []).filter(
              (d) => d && d.driver_id === effectiveUser.id && d.delivery_date === optimizerDate
            );
          } catch (_) { /* IDB degraded — fall through to the server */ }
          if (allRouteDeliveries.length === 0) {
            allRouteDeliveries = (await base44.entities.Delivery.filter({
              driver_id: effectiveUser.id,
              delivery_date: optimizerDate,
            }).catch(() => [])) || [];
          }

          // ── DUTY RESUME: OPTIMIZE FIRST, THEN ELECT (owner directive Dec 17 2026 13:32) ──
          // "it reset the next delivery flag before the route optimization. The route
          // optimization needs to happen first and then when the new order has been made
          // then it picks the next stop in line for the next stop flag."
          // The election below used to run BEFORE the optimizer, which pinned the pre-break
          // stop as position 1 (the coordinator honours a locked next stop), so the new
          // order was built around the old stop and the closer stop never won. Now: clear
          // every flag, optimize in contest mode from the driver's live GPS, and let the
          // election further down run on the NEW order.
          const _isDutyResume = previousStatus === 'on_break' || previousStatus === 'off_duty';
          // OWNER RULE (Dec 24 2026): returning from a BREAK is a resume, never a
          // re-optimization. The pre-break order was built for this route and the
          // flag was never cleared, so there is nothing to re-solve and nothing to
          // re-elect — the driver simply carries on to the stop he was already
          // heading to. An off_duty -> on_duty return still re-optimizes, because
          // that is the start of a route day, not a pause.
          const _isBreakResume = previousStatus === 'on_break';
          let _dutyResumeReoptimized = false;
          if (_isDutyResume && !_isBreakResume && allRouteDeliveries.length > 0) {
            const _resumeDates = [...new Set([today, selectedRouteDate, optimizerDate].filter(Boolean).map(String))];
            try {
              const { clearNextFlagsLocally, clearActiveDeviationPoints } = await import('../utils/nextFlagLocal');
              const _cleared = await clearNextFlagsLocally({ driverId: effectiveUser.id, deliveryDate: _resumeDates });
              const _clearedDevs = await clearActiveDeviationPoints({ driverId: effectiveUser.id, deliveryDate: _resumeDates });
              console.warn(`[DriverStatusToggle] duty-resume: cleared ${_cleared.length} next flag(s) and deviations on ${_clearedDevs.length} stop(s) before optimizing`);
              const _clearedIds = new Set(_cleared.map((d) => d.id));
              if (_clearedIds.size > 0) {
                allRouteDeliveries = allRouteDeliveries.map((d) => (_clearedIds.has(d.id) ? { ...d, isNextDelivery: false, next_flag_owner: null } : d));
              }
            } catch (_clrErr) {
              console.warn('[DriverStatusToggle] duty-resume: pre-optimization clear skipped:', _clrErr?.message || _clrErr);
            }
            try {
              const { performRouteOptimization } = await import('../utils/routeOptimizationCoordinator');
              const _reopt = await performRouteOptimization({
                driverId: effectiveUser.id,
                deliveryDate: optimizerDate,
                deliveries: allRouteDeliveries,
                patients: appDataContext?.patients || [],
                stores: appDataContext?.stores || [],
                appUsers: appDataContext?.appUsers || [],
                source: 'dutyResumeReopt',
                bypassDriverStatus: true,
                // Contest mode: no stop is pinned, every active stop competes for position 1.
                clearNextDeliveryLock: true,
                awaitServerWrite: true,
              });
              _dutyResumeReoptimized = !!_reopt?.success;
              if (_dutyResumeReoptimized && Array.isArray(_reopt?.freshDeliveries) && _reopt.freshDeliveries.length > 0) {
                allRouteDeliveries = _reopt.freshDeliveries;
              }
              console.warn(`[DriverStatusToggle] duty-resume: optimizer ${_dutyResumeReoptimized ? 'reordered the route' : 'did not succeed (' + (_reopt?.reason || _reopt?.error || 'unknown') + ')'} — electing from the new order next`);
            } catch (_reoptErr) {
              console.warn('[DriverStatusToggle] duty-resume optimization failed:', _reoptErr?.message || _reoptErr);
            }
          }

          if (allRouteDeliveries?.length > 0) {
            // Find the next stop: lowest stop_order among incomplete, non-cycling, non-pending-only
            // Priority: in_transit/en_route first, then pending
            const activeStops = allRouteDeliveries
              .filter(d => d && (d.status === 'in_transit' || d.status === 'en_route') && !d.is_cycling_marker)
              .sort((a, b) => Number(a.stop_order || 0) - Number(b.stop_order || 0));

            const pendingStops = allRouteDeliveries
              .filter(d => d && d.status === 'pending' && !d.is_cycling_marker)
              .sort((a, b) => Number(a.stop_order || 0) - Number(b.stop_order || 0));

            // RESTORE THE PRE-BREAK FLAG HOLDER (owner rule Nov 27 2026): the
            // stop that held isNextDelivery before the break wins, as long as it
            // is still unfinished. Only when that stop is gone/finished does the
            // old first-active-stop pick apply.
            let _remembered = null;
            try {
              if (_isDutyResume) throw new Error('resume uses the new order');
              const raw = localStorage.getItem('rxdeliver_next_flag_before_break');
              const mem = raw ? JSON.parse(raw) : null;
              const fresh = mem && String(mem.driverId) === String(effectiveUser.id)
                && String(mem.date || '') === String(optimizerDate || '')
                && Date.now() - Number(mem.at || 0) < 24 * 60 * 60 * 1000;
              if (fresh && mem.deliveryId) {
                _remembered = allRouteDeliveries.find((d) => String(d?.id) === String(mem.deliveryId)
                  && !['completed', 'failed', 'cancelled'].includes(String(d?.status || '').toLowerCase())) || null;
              }
            } catch (_) { _remembered = null; }
            // OWNER RULE (Dec 24 2026): on a break resume the stop that already
            // holds the flag IS the next stop. Re-electing here was the "resetting"
            // half of the report: it could hand the flag to a different stop (and
            // rewrite every row) the moment the driver came back on duty.
            const _stillFlagged = _isBreakResume
              ? allRouteDeliveries.filter((d) => d?.isNextDelivery === true
                  && !['completed', 'failed', 'cancelled'].includes(String(d?.status || '').toLowerCase()))
              : [];
            const nextStop = (_stillFlagged.length === 1 ? _stillFlagged[0] : null)
              || _remembered || activeStops[0] || pendingStops[0] || null;
            if (_isDutyResume) {
              try { localStorage.removeItem('rxdeliver_next_flag_before_break'); } catch (_) {}
            }
            if (_remembered) {
              try { localStorage.removeItem('rxdeliver_next_flag_before_break'); } catch (_) {}
              console.log('[DriverStatusToggle] on-duty sync: restored the pre-break next stop', _remembered.id);
            }

            // Build the updated deliveries: set isNextDelivery=true on nextStop, false on all others
            // MASS-CLEAR GUARD (owner report Oct 30 2026): with no resolvable next
            // stop the old mapping wrote isNextDelivery:false onto EVERY stop —
            // wiping the flag the driver is actively working to. Unresolvable now
            // PRESERVES whatever each stop already had.
            if (!nextStop) {
              console.warn('[DriverStatusToggle] on-duty flag sync: no active/pending stop resolved for', effectiveUser?.id, optimizerDate, '— existing flags preserved');
            }
            const updatedDeliveries = allRouteDeliveries.map(d => ({
              ...d,
              isNextDelivery: nextStop ? d.id === nextStop.id : d.isNextDelivery === true,
            }));

            // Write full set to offline DB immediately
            await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, updatedDeliveries);

            // Persist the flag to the server for the next stop (fire-and-forget)
            if (nextStop) {
              // Clear any stale flags first, then set the correct one
              const staleFlags = allRouteDeliveries.filter(d => d?.isNextDelivery === true && d.id !== nextStop.id);
              await Promise.all([
                ...staleFlags.map(d => base44.entities.Delivery.update(d.id, { isNextDelivery: false }).catch(() => null)),
                base44.entities.Delivery.update(nextStop.id, { isNextDelivery: true }).catch(() => null),
              ]);
            }

            // Push to React state immediately
            if (appDataContext?.applyDeliveryChangesLocally) {
              appDataContext.applyDeliveryChangesLocally({ upserts: updatedDeliveries });
            } else if (appDataContext?.updateDeliveriesLocally) {
              appDataContext.updateDeliveriesLocally(updatedDeliveries, false);
            }

            // Dispatch event — trustIsNextDelivery bypasses the stale-flag guard
            window.dispatchEvent(new CustomEvent('deliveriesUpdated', {
              detail: {
                triggeredBy: 'onDutyFlagSync',
                deliveryDate: optimizerDate,
                driverId: effectiveUser.id,
                freshDeliveries: updatedDeliveries,
                fullReplacement: false,
                preserveLocalState: true,
                trustIsNextDelivery: true,
              }
            }));

            // Scroll to the next stop card
            if (nextStop) {
              setTimeout(() => window.dispatchEvent(new CustomEvent('centerNextDeliveryCard')), 300);
              // Refresh the persistent notification with the real next-stop name + count
              updateTrackingNotification({
                status: 'on_duty',
                stopCount: allRouteDeliveries.filter(d => !['completed', 'failed', 'cancelled'].includes(d?.status)).length,
                nextStop: resolveNextStopDisplayName(nextStop, appDataContext?.patients, appDataContext?.stores),
                canStopTracking: true,
              }).catch(() => {});
            }

            console.log(`[DriverStatusToggle] on_duty sync: ${updatedDeliveries.length} deliveries, nextStop=${nextStop?.id || 'none'} (${nextStop?.status || '-'})`);

            // ── DUTY-RESUME RE-OPTIMIZATION (owner directive Nov 13 2026) ──
            // Going on break / off duty clears isNextDelivery, and a break can
            // move the driver far away from the stop the pre-break order was
            // built around. Coming back on duty therefore re-optimizes the
            // REMAINING route from the driver's CURRENT position instead of
            // resuming the old stop_order. Runs before the deviation check: the
            // optimizer rebuilds the legs, so the scoped current-leg regen below
            // is skipped when this succeeds.
            // The Nov 13 re-optimization is the fallback for the paths that did not
            // already optimize above; on a resume the optimizer has already run on the
            // new order, so running it again would only churn.
            if (!_dutyResumeReoptimized && !_isBreakResume && (previousStatus === 'on_break' || previousStatus === 'off_duty')
              && Number.isFinite(Number(gps?.lat)) && Number.isFinite(Number(gps?.lng))) {
              const _TERMINAL_FOR_REOPT = new Set(['completed', 'failed', 'cancelled']);
              const _remainingForReopt = (allRouteDeliveries || []).filter(
                (d) => d && d.id && !_TERMINAL_FOR_REOPT.has(String(d.status || '').toLowerCase())
              );
              if (_remainingForReopt.length > 1) {
                try {
                  const { performRouteOptimization } = await import('../utils/routeOptimizationCoordinator');
                  const _reopt = await performRouteOptimization({
                    driverId: effectiveUser.id,
                    deliveryDate: optimizerDate,
                    deliveries: allRouteDeliveries,
                    patients: appDataContext?.patients || [],
                    stores: appDataContext?.stores || [],
                    appUsers: appDataContext?.appUsers || [],
                    source: 'dutyResumeReopt',
                    bypassDriverStatus: true,
                    awaitServerWrite: true,
                  });
                  _dutyResumeReoptimized = !!_reopt?.success;
                  console.log(`[DriverStatusToggle] duty-resume re-optimization ${_dutyResumeReoptimized ? 'complete' : 'did not succeed (' + (_reopt?.reason || _reopt?.error || 'unknown') + ')'} for ${_remainingForReopt.length} remaining stop(s)`);
                  // OWNER DIRECTIVE (Dec 17 2026 12:40): the flag was elected BEFORE
                  // the optimizer re-sequenced the route, so it can point at a stop
                  // that is no longer first. Re-elect from the new order (never a
                  // pending stop) and repaint the cards and markers with it.
                  if (_dutyResumeReoptimized) {
                    try {
                      const { electFirstIncompleteNext } = await import('../utils/nextFlagReset');
                      const { pushFlagRowsToUi } = await import('../utils/nextFlagLocal');
                      const _rows = Array.isArray(_reopt?.freshDeliveries) && _reopt.freshDeliveries.length
                        ? _reopt.freshDeliveries
                        : null;
                      const _elect = await electFirstIncompleteNext({ driverId: effectiveUser.id, deliveryDate: optimizerDate, rows: _rows });
                      if (Array.isArray(_elect?.rows) && _elect.rows.length > 0) {
                        pushFlagRowsToUi(_elect.rows, effectiveUser.id, optimizerDate);
                      }
                      if (_elect?.nextStopId) {
                        setTimeout(() => window.dispatchEvent(new CustomEvent('centerNextDeliveryCard')), 300);
                      }
                    } catch (_electErr) {
                      console.warn('[DriverStatusToggle] duty-resume re-election skipped:', _electErr?.message || _electErr);
                    }
                  }
                } catch (reoptErr) {
                  console.warn('[DriverStatusToggle] duty-resume re-optimization failed:', reoptErr?.message || reoptErr);
                }
              }
            }

            // ── On-duty route deviation check (owner rule Sep 18 2026) ──────
            // The driver may be re-entering the route far from the current leg's
            // stored polyline (break stop, off-duty errand). Measure deviation
            // against the current leg NOW; if beyond the admin threshold, run the
            // scoped current-leg regen (bends the leg through the driver's
            // position) instead of waiting for the next GPS-tick detection.
            if (!_dutyResumeReoptimized && nextStop && Number.isFinite(Number(gps?.lat)) && Number.isFinite(Number(gps?.lng))) {
              try {
                const { checkCurrentLegDeviationOnDuty } = await import('../dashboard/useRouteDeviationMonitor');
                const devResult = await checkCurrentLegDeviationOnDuty({
                  driverId: effectiveUser.id,
                  lat: Number(gps.lat),
                  lng: Number(gps.lng),
                  deliveries: allRouteDeliveries,
                  patients: appDataContext?.patients || [],
                  stores: appDataContext?.stores || [],
                  appUsers: appDataContext?.appUsers || [],
                  updateDeliveriesLocally: appDataContext?.updateDeliveriesLocally,
                });
                if (devResult?.regenerated) {
                  console.log(`[DriverStatusToggle] on-duty deviation check: current leg regenerated (was ${devResult.deviatedMeters}m off-path)`);
                } else if (devResult?.checked && devResult?.deviated) {
                  console.log(`[DriverStatusToggle] on-duty deviation check: ${devResult.deviatedMeters}m off-path, regen skipped (${devResult.reason || 'unknown'})`);
                }
              } catch (devErr) {
                console.warn('[DriverStatusToggle] on-duty deviation check failed:', devErr?.message || devErr);
              }
            }

            // ── Immediate ETA refresh on duty resume (owner rules, Sep 29 2026 +
            // Oct 16 2026) ──
            // While off duty or on break the ETAs froze (locationTracker only
            // refreshes ETAs while on_duty AND after enough movement). Coming
            // back on_duty — from a break OR from off_duty — must immediately
            // re-anchor the next stop's ETA to now + travel time from the
            // driver's current position, then mathematically chain the remaining
            // stops' ETAs from each leg's estimated travel time. The backend HERE
            // projection does it in ONE router call for the whole chain; the
            // force flag bypasses the movement / drift / cooldown guards.
            if (previousStatus === 'on_break' || previousStatus === 'off_duty') {
              // OWNER SPEC (Oct 16 2026): POLYLINE FIRST — project the driver's
              // position onto the next stop's current-leg polyline and derive the
              // arrival from the REMAINING polyline distance (zero API calls),
              // then chain ALL remaining stops via the ETA calculator. ONLY when
              // the driver is off-path (> 200m) or the leg polyline is missing
              // do we fall back to the full path: current-leg regeneration (the
              // deviation check above) + the routing-call ETA projection below.
              let _polylineEtaDone = false;
              try {
                if (nextStop && Number.isFinite(Number(gps?.lat)) && Number.isFinite(Number(gps?.lng))) {
                  const _TERMINAL_DUTY = ['completed', 'failed', 'cancelled'];
                  const _remainingStops = (allRouteDeliveries || [])
                    .filter((d) => d && d.id !== nextStop.id && d.status !== 'pending' && !_TERMINAL_DUTY.includes(String(d.status || '').toLowerCase()))
                    .sort((a, b) => (Number(a?.stop_order) || 0) - (Number(b?.stop_order) || 0));
                  const _orderedStops = [nextStop, ..._remainingStops].filter(Boolean);
                  const { computeDutyResumeEtas } = await import('../utils/onDutyPolylineEta');
                  const { commitDeliveryUpdatesSilently, fireRouteCommitMarker } = await import('../utils/routeCommitMarker');
                  const _nowD = new Date();
                  const _proj = computeDutyResumeEtas({
                    orderedStops: _orderedStops,
                    currentLocation: { lat: Number(gps.lat), lng: Number(gps.lng) },
                    nowMinutes: _nowD.getHours() * 60 + _nowD.getMinutes(),
                  });
                  if (_proj?.mode === 'polyline') {
                    // SINGLE SILENT COMMIT pattern (Accept All, Oct 13): local
                    // event + IDB bulkSave + one silent commit + one marker.
                    const _etaById = new Map(_proj.etaUpdates.map((u) => [u.id, u.delivery_time_eta]));
                    const _etaRecords = _orderedStops
                      .map((st) => ({ ...st, delivery_time_eta: _etaById.get(st.id) || st.delivery_time_eta }))
                      .filter((st) => _etaById.has(st.id));
                    window.dispatchEvent(new CustomEvent('etaUpdated', { detail: { driverId: effectiveUser.id, updates: _proj.etaUpdates.map((u) => ({ deliveryId: u.id, newEta: u.delivery_time_eta })) } }));
                    await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, _etaRecords).catch(() => {});
                    for (const _u of _proj.etaUpdates) {
                      if (!window.__localDeliveryWrites) window.__localDeliveryWrites = new Map();
                      window.__localDeliveryWrites.set(_u.id, Date.now() + 90 * 1000);
                    }
                    if (appDataContext?.applyDeliveryChangesLocally) {
                      appDataContext.applyDeliveryChangesLocally({ upserts: _etaRecords });
                    } else if (appDataContext?.updateDeliveriesLocally) {
                      appDataContext.updateDeliveriesLocally(_etaRecords, false);
                    }
                    const _committed = await commitDeliveryUpdatesSilently(_proj.etaUpdates.map((u) => ({ id: u.id, data: { delivery_time_eta: u.delivery_time_eta } })));
                    await fireRouteCommitMarker(nextStop.id, _committed);
                    console.log(`[DriverStatusToggle] duty-resume polyline ETAs: ${_proj.etaUpdates.length} stop(s), first leg ${_proj.remainingMinutes}min, ${_proj.deviatedMeters}m off-path`);
                    _polylineEtaDone = true;
                  } else {
                    console.log(`[DriverStatusToggle] duty-resume polyline projection unavailable (${_proj?.reason}) — full ETA refresh fallback`);
                  }
                }
              } catch (_projErr) {
                console.warn('[DriverStatusToggle] duty-resume polyline ETAs failed (non-blocking):', _projErr?.message || _projErr);
              }
              if (!_polylineEtaDone) {
              try {
                const _dutyResumeSrc = previousStatus === 'off_duty' ? 'duty_resume' : 'break_return';
                const etaResult = await base44.functions.invoke('refreshDriverEtasOnLocationUpdate', {
                  driverId: effectiveUser.id,
                  deliveryDate: optimizerDate,
                  routeChangeSource: _dutyResumeSrc,
                  forceEtaRefresh: true,
                });
                const etaUpdated = Number(etaResult?.total_updated_deliveries || 0);
                console.log(`[DriverStatusToggle] ${_dutyResumeSrc} ETA refresh: ${etaUpdated} stop${etaUpdated !== 1 ? 's' : ''} updated`);
                if (etaUpdated > 0) {
                  // The backend writes are service-role (no WebSocket echo), so
                  // pull the fresh ETAs into local state + IDB right away instead
                  // of waiting for the next smart-refresh cycle.
                  const freshEtaDeliveries = await base44.entities.Delivery.filter({
                    driver_id: effectiveUser.id,
                    delivery_date: optimizerDate,
                  });
                  if (freshEtaDeliveries?.length > 0) {
                    await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, freshEtaDeliveries).catch(() => {});
                    if (appDataContext?.applyDeliveryChangesLocally) {
                      appDataContext.applyDeliveryChangesLocally({ upserts: freshEtaDeliveries });
                    } else if (appDataContext?.updateDeliveriesLocally) {
                      appDataContext.updateDeliveriesLocally(freshEtaDeliveries, false);
                    }
                    window.dispatchEvent(new CustomEvent('deliveriesUpdated', {
                      detail: {
                        triggeredBy: 'breakReturnEtaRefresh',
                        deliveryDate: optimizerDate,
                        driverId: effectiveUser.id,
                        freshDeliveries: freshEtaDeliveries,
                        fullReplacement: false,
                        preserveLocalState: true,
                      }
                    }));
                  }
                }
              } catch (etaErr) {
                console.warn('[DriverStatusToggle] break-return ETA refresh failed:', etaErr?.message || etaErr);
              }
              }
            }
          }
        } catch (e) {
          console.warn('[DriverStatusToggle] Could not sync isNextDelivery after on_duty:', e?.message);
        }
      }

      // NOTE: Do NOT invalidate caches here — it triggers full data reloads that wipe
      // the dashboard. The optimistic update and broadcastMutation at the end of this
      // handler are sufficient to sync all UI for a simple status change.

      // ── Location tracker side-effects (own device only) ──
      if (isOwnUser) {
        if (newStatus === 'off_duty') {
          locationTracker.setDriverStatus(newStatus);
          if (!locationTracker._webOnlyMode) {
            locationTracker.stopTracking();
            await locationTracker.startWebOnlyTracking({ ...currentUser, appUserId }).catch(() => {});
          }
          hideTrackingNotification().catch(() => {});
          window.dispatchEvent(new CustomEvent('locationSharingDisabled'));
        } else if (newStatus === 'on_break') {
          locationTracker.setDriverStatus(newStatus);
          hideTrackingNotification().catch(() => {});
          window.dispatchEvent(new CustomEvent('locationSharingDisabled'));
          try {
            const settings = await loadUserSettings(currentUser.id);
            const currentPhase = settings?.fab_map_cycle_phase || 1;
            setSavedPhaseBeforeBreak(currentPhase);
            fabControlEvents.notifyBreakStart(currentPhase);
          } catch (e) { console.error('[DriverStatusToggle] Break phase save failed:', e); }
        } else if (newStatus === 'on_duty') {
          await reconcilePendingBreadcrumbsOnDuty({
            driverUserId: currentUser.id,
            appUsers: [{ id: appUserId, user_id: currentUser.id }],
            currentDateStr: today
          });

          // ── Home anchor seed (owner-defined Sep 17 2026) ─────────────────
          // Only on the driver's own PRIMARY device (same guard as the GPS
          // write above): if the driver toggles on duty MORE than 50m from
          // home, home coords become the very first point of the master
          // breadcrumb trail. Pre-duty stray crumbs are cleared when no stops
          // are finished yet; a mid-route master (stops finished) is untouched.
          if (shouldUpdateLocation && Number.isFinite(gps?.lat) && Number.isFinite(gps?.lng)) {
            try {
              const { offlineDB } = await import('../utils/offlineDatabase');
              const TERMINAL = new Set(['completed', 'failed', 'cancelled']);
              const allIdbDeliveries = await offlineDB.getByCompoundIndex(offlineDB.STORES.DELIVERIES, 'date_driver', [today, currentUser.id]).catch(() => []);
              const hasFinishedStops = (allIdbDeliveries || []).some((dl) =>
                dl && dl.driver_id === currentUser.id && dl.delivery_date === today && TERMINAL.has(String(dl.status || '').toLowerCase())
              );
              const seedResult = await seedHomeAnchorOnDuty({
                driverId: currentUser.id,
                deliveryDate: today,
                homeLat: effectiveUser?.home_latitude,
                homeLng: effectiveUser?.home_longitude,
                currentLat: gps.lat,
                currentLng: gps.lng,
                hasFinishedStops,
              });
              if (seedResult?.seeded) {
                console.log(`🍞 [DriverStatusToggle] Home anchor seeded (${seedResult.distance}m from home${seedResult.cleared ? ', pre-duty crumbs cleared' : ''})`);
              }
            } catch (seedErr) {
              console.warn('⚠️ [DriverStatusToggle] Home anchor seed failed:', seedErr?.message || seedErr);
            }
          }

          locationTracker.setDriverStatus(newStatus);
          if (locationTracker._webOnlyMode) {
            await locationTracker.upgradeToFullTracking({ ...currentUser, appUserId });
          } else if (!locationTracker.isTracking) {
            await locationTracker.startTracking({ ...currentUser, appUserId });
          }

          // Restore FAB phase
          if (savedPhaseBeforeBreak) {
            fabControlEvents.notifyBreakEnd(savedPhaseBeforeBreak);
            setSavedPhaseBeforeBreak(null);
          } else {
            fabControlEvents.notifyBreakEnd(1);
          }

          // Trigger the manual FAB reoptimize flow — it correctly assigns isNextDelivery
          // and updates stop order via the proven optimization path.
          fabControlEvents.notifyOnDutyFromToggle();
        }
      }

      if (onStatusChange) onStatusChange(newStatus);

    } catch (error) {
      console.error('[DriverStatusToggle] Failed to update status:', error);
      const errorText = String(error?.message || '').toLowerCase();
      const isConnectivityFailure =
        !connectionMonitor.canAttemptNetwork() ||
        error?.code === 'ECONNABORTED' ||
        errorText.includes('timeout') ||
        errorText.includes('network') ||
        errorText.includes('fetch');

      if ((pendingMutationId && isConnectivityFailure) || serverStatusConfirmed) {
        // Keep the optimistic local state and durable queue entry. Reconnect
        // processing pushes this mutation before any server pull is applied.
        queuedForReconnect = !serverStatusConfirmed;
        setStatus(newStatus);
        if (isOwnUser) locationTracker.setDriverStatus(newStatus);
        if (queuedForReconnect) toast.info('Status saved offline. It will sync when your connection returns.');
      } else {
        lastRequestedStatusRef.current = null;
        pendingStatusMutationRef.current = null;
        setStatus(previousStatus);
        if (isOwnUser) locationTracker.setDriverStatus(previousStatus);
        if (pendingMutationId) {
          try {
            const { offlineDB } = await import('../utils/offlineDatabase');
            await offlineDB.removePendingMutation(pendingMutationId);
            const existingAppUser = await offlineDB.getById(offlineDB.STORES.APP_USERS, appUserId);
            if (existingAppUser && existingAppUser.driver_status !== previousStatus) {
              await offlineDB.save(offlineDB.STORES.APP_USERS, { ...existingAppUser, driver_status: previousStatus });
            }
          } catch (_) {}
        }
        toast.error('Failed to update status. Please try again.');
      }
      try {
        const { smartRefreshManager } = await import('../utils/smartRefreshManager');
        smartRefreshManager.resume();
      } catch (_) {}
    } finally {
      setIsUpdating(false);
      setIsEntityUpdating(false);
      setPendingStatus(null);
      sessionStorage.removeItem('driver_status_change_in_progress');
      isTogglingRef.current = false;

      // Broadcast UI updates NOW — isTogglingRef is cleared so listeners won't drop them
      if (appUserId && updatePayload) {
        // CRITICAL: Read the full offline DB record and merge the status payload into it
        // before dispatching events. The updatePayload only carries driver_status + location
        // fields — dispatching a partial object causes updateAppUsersLocally to inject a
        // partial record into the in-memory appUsers map, which then gets saved to IDB via
        // flushRealtimeBatch as a partial record, wiping app_roles, user_name, store_ids, etc.
        const nowIso = new Date().toISOString();
        let fullAppUserRecord = { id: appUserId, user_id: effectiveUser.id, updated_date: nowIso, ...updatePayload };
        try {
          const { offlineDB } = await import('../utils/offlineDatabase');
          const existingRecord = await offlineDB.getById(offlineDB.STORES.APP_USERS, appUserId).catch(() => null);
          if (existingRecord) {
            fullAppUserRecord = { ...existingRecord, ...updatePayload, id: appUserId, user_id: effectiveUser.id, updated_date: nowIso };
          }
        } catch (_) {}

        if (appDataContext?.updateAppUsersLocally) {
          appDataContext.updateAppUsersLocally([fullAppUserRecord], false);
        }
        window.dispatchEvent(new CustomEvent('appUserUpdated', { detail: { appUser: fullAppUserRecord } }));
        window.dispatchEvent(new CustomEvent('driverLocationsUpdated', { detail: { appUsers: [fullAppUserRecord], mergeMode: 'merge' } }));
        window.dispatchEvent(new CustomEvent('driverStatusChanged', { detail: { userId: effectiveUser.id, newStatus: updatePayload.driver_status } }));
        // Ensure other devices receive the update via WS broadcast
        broadcastMutation('AppUser', 'update', appUserId, fullAppUserRecord);
      }

      setTimeout(async () => {
        try {
          const { smartRefreshManager } = await import('../utils/smartRefreshManager');
          smartRefreshManager.resume();
        } catch (_) {}
      }, 500);
    }
  }, [status, isUpdating, appUserId, effectiveUser, isOwnUser, currentUser, onStatusChange, setIsEntityUpdating, savedPhaseBeforeBreak, appDataContext]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── RxAssist bridge (owner request Dec 10 2026) ──────────────────────────
  // The assistant can ask for a duty change, but it must go through THIS
  // handler so every guard still applies: the 60-second accidental-flip ignore,
  // the 15-minute break-end question, and the mid-route off-duty block. The
  // promise resolves true only when the app actually flipped the status, which
  // is what `driverStatusChanged` proves, so the panel never claims a change the
  // guards refused.
  useEffect(() => {
    const bridge = (newStatus) => new Promise((resolve) => {
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        window.removeEventListener('driverStatusChanged', onChanged);
        clearTimeout(timer);
        resolve(result);
      };
      const onChanged = (e) => {
        if (e?.detail?.newStatus === newStatus) finish({ ok: true, status: newStatus });
      };
      const timer = setTimeout(() => finish({ ok: false, reason: 'no_change' }), 5000);
      window.addEventListener('driverStatusChanged', onChanged);
      try {
        Promise.resolve(handleStatusChange(newStatus)).catch(() => finish({ ok: false, reason: 'error' }));
      } catch (_) {
        finish({ ok: false, reason: 'error' });
      }
    });
    window.__rxDriverStatusChange = bridge;
    return () => {
      if (window.__rxDriverStatusChange === bridge) delete window.__rxDriverStatusChange;
    };
  }, [handleStatusChange]);

  const statusConfig = {
    off_duty:  { label: 'Off', activeColor: 'bg-red-600' },
    on_duty:   { label: 'On',  activeColor: 'bg-emerald-600' },
    // On break is BLUE everywhere (owner decision Dec 12 2026). Blue reads as
    // paused rather than a warning, and on the map orange already means a stale
    // heartbeat that overrides the status colour, so orange would misread.
    on_break:  { label: 'Br',  activeColor: 'bg-blue-500' },
  };

  const currentConfig = statusConfig[status] || statusConfig.off_duty;
  const pendingConfig = pendingStatus ? statusConfig[pendingStatus] : null;

  // ── Handle "Go Off Duty" from persistent notification ──
  useEffect(() => {
    const handler = () => {
      // Only trigger if currently on_duty or on_break
      if (status === 'on_duty' || status === 'on_break') {
        handleStatusChange('off_duty');
      }
    };
    window.addEventListener('triggerOffDutyFromNotification', handler);
    return () => window.removeEventListener('triggerOffDutyFromNotification', handler);
  }, [status, handleStatusChange]);

  // ── Continue Route from the long-break idle push (owner request, Sep 28 2026) ──
  // The notification's Continue Route button dispatches this event; run the FULL
  // on-duty flow so tracking resumes and FAB phase is restored exactly like a
  // manual toggle. Guarded to on_break so a stale notification can't start duty
  // after the driver already went off duty.
  useEffect(() => {
    const handler = () => {
      if (status === 'on_break') {
        handleStatusChange('on_duty');
      }
    };
    window.addEventListener('triggerOnDutyFromNotification', handler);
    return () => window.removeEventListener('triggerOnDutyFromNotification', handler);
  }, [status, handleStatusChange]);

  // ── Update tracking notification when delivery status changes ──
  // Shows remaining stop count so the notification is a useful progress indicator
  useEffect(() => {
    if (!isOwnUser || (status !== 'on_duty' && status !== 'on_break')) return;
    const handler = async (event) => {
      try {
        const detail = event?.detail || {};
        const driverId = detail.driverId;
        if (!driverId || driverId !== effectiveUser?.id) return;
        // Fetch remaining stops for today
        const today = edmontonTodayKey();
        const routeDate = detail.deliveryDate || today;
        const deliveries = await base44.entities.Delivery.filter({
          driver_id: effectiveUser.id,
          delivery_date: routeDate,
        });
        const TERMINAL = new Set(['completed', 'failed', 'cancelled']);
        const remaining = (deliveries || []).filter(d => !TERMINAL.has(d.status));
        const nextStop = remaining
          .filter(d => d.status === 'in_transit' || d.status === 'en_route' || d.status === 'pending')
          .sort((a, b) => Number(a.stop_order || 999) - Number(b.stop_order || 999))[0];
        updateTrackingNotification({
          status,
          stopCount: remaining.length,
          nextStop: resolveNextStopDisplayName(nextStop, appDataContext?.patients, appDataContext?.stores),
          canStopTracking: true,
        }).catch(() => {});
      } catch (e) { /* non-critical */ }
    };
    window.addEventListener('deliveryStatusChanged', handler);
    return () => window.removeEventListener('deliveryStatusChanged', handler);
  }, [status, isOwnUser, effectiveUser?.id]);



  return (
    <div className="flex items-center">
      <div
        className={cn(
          "relative flex items-center rounded-full p-0.5 transition-all duration-200",
          vertical ? "flex-col w-8 h-24" : "flex-row h-8 w-24",
          isUpdating && "pointer-events-none"
        )}
        style={{ background: 'var(--bg-slate-200)' }}
      >
        {/* Sliding indicator */}
        <div className={cn(
          "absolute rounded-full transition-all duration-300 ease-out shadow-sm flex items-center justify-center overflow-hidden",
          isUpdating ? (pendingConfig?.activeColor || currentConfig.activeColor) : currentConfig.activeColor,
          vertical ? "w-7 h-8" : "h-7 w-8",
          vertical && (pendingStatus || status) === 'off_duty'  && 'top-0.5',
          vertical && (pendingStatus || status) === 'on_duty'   && 'top-[calc(33.33%-2px)]',
          vertical && (pendingStatus || status) === 'on_break'  && 'top-[calc(66.66%-4px)]',
          !vertical && (pendingStatus || status) === 'off_duty' && 'left-0.5',
          !vertical && (pendingStatus || status) === 'on_duty'  && 'left-[calc(33.33%-2px)]',
          !vertical && (pendingStatus || status) === 'on_break' && 'left-[calc(66.66%-4px)]'
        )}>
          {isUpdating && (
            <svg className="animate-spin w-3 h-3 text-white" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
              <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
              <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
            </svg>
          )}
        </div>

        {Object.entries(statusConfig).map(([key, cfg]) => (
          <button
            key={key}
            onClick={() => handleStatusChange(key)}
            disabled={isUpdating}
            className={cn(
              "relative z-10 flex flex-1 items-center justify-center rounded-full font-bold leading-none transition-all duration-200 min-h-0",
              vertical ? "h-1/3 w-full text-[9px]" : "h-full text-[10px]",
              (pendingStatus || status) === key ? 'text-white' : '',
              isUpdating && key === pendingStatus ? 'opacity-0' : ''
            )}
            style={(pendingStatus || status) !== key ? { color: 'var(--text-slate-500)' } : {}}
          >
            {cfg.label}
          </button>
        ))}
      </div>
      {earlyBreakPrompt && (
        <div className="fixed inset-0 z-[10200] flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true">
          <div className="w-full max-w-sm rounded-xl bg-white dark:bg-slate-900 p-5 shadow-xl">
            <p className="text-base font-semibold text-slate-900 dark:text-slate-100">End your break?</p>
            <p className="mt-2 text-sm text-slate-600 dark:text-slate-300">
              You have only been on break for {earlyBreakPrompt.minutes} minute{earlyBreakPrompt.minutes === 1 ? '' : 's'}. Are you sure you want to end the break now?
            </p>
            <div className="mt-4 flex gap-2">
              <button
                type="button"
                onClick={() => { const r = earlyBreakPrompt.resolve; setEarlyBreakPrompt(null); r(false); }}
                className="flex-1 h-10 rounded-lg border border-slate-300 dark:border-slate-600 text-sm font-semibold text-slate-700 dark:text-slate-200"
              >
                No, stay on break
              </button>
              <button
                type="button"
                onClick={() => { const r = earlyBreakPrompt.resolve; setEarlyBreakPrompt(null); r(true); }}
                className="flex-1 h-10 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-sm font-semibold text-white"
              >
                Yes, end break
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}