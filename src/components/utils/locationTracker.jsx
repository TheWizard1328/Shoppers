import { base44 } from '@/api/base44Client';
import { appParams } from '@/lib/app-params';
import { format } from 'date-fns';
import { isMobileDevice as checkIsMobileDevice, getUserAgentInfo } from './deviceUtils';
// NOTE: getRouteOptimizationSettings is imported lazily inside loadSettings() to
// avoid a circular dependency — RouteOptimizationSettings.jsx imports the
// `locationTracker` singleton from THIS module. A static import here caused
// Rollup to bundle both modules into one chunk where the evaluation order
// triggered a TDZ ("Cannot access 'locationTracker' before initialization"),
// breaking the entire app bundle.
import { liveDistanceTracker } from './liveDistanceTracker';
import { getCurrentDevice, updateDeviceLastActive } from './deviceManager';
import { arrivalTimeDetector } from './arrivalTimeDetector';
import { checkAutoDutyOnArrival } from './autoDutyOnArrival';
import { proximityForegroundTrigger } from './proximityForegroundTrigger';
import { getLocationProvider } from './locationProviders';
import { getCapacitorPlatform, getNativeLocationAuthorization, isCapacitorNativeApp, requestNativeLocationAuthorization } from './locationProviders/capacitorRuntime';
import { getLocalDateString, getLocalTimestamp } from './localTimeHelper';
import { calculateDistance, calculateDistanceInMeters } from './locationTrackerMath';
import { syncUpdatedAppUser } from './locationTrackerBroadcast';
import { remoteLogger } from './remoteLogger';
import { collectBreadcrumbForTracker, clearBreadcrumbCache, clearAllBreadcrumbCaches, getLastCommittedCrumb } from './locationBreadcrumbService';
import { offlineDB } from './offlineDatabase';
import { selectChainCommitPoint, shouldDropByAccuracy } from './breadcrumbChainCommit';
import { errorText, isRateLimitError } from './errorText';
import { connectionMonitor } from './connectionMonitor';
import { markNativeHidden, isUIHidden } from './uiGate';
import * as driverIdleAlerts from './driverIdleAlerts';

// ── STALE FIX GATE (owner report Oct 25 2026 — Sharuk's app restarts) ────────
// After an app restart, Android's location stack can hand watchPosition its
// CACHED lastKnownLocation: a fix captured at an EARLIER point in the day by
// any provider. The tracker used to stamp it with Date.now() and append it to
// the master breadcrumb trail — producing the "master jumps from the restart
// point back along an earlier path, then forward to the driver's real
// location" artifact right at each restart. Fixes older than this threshold
// (by their OWN hardware timestamp, not the JS clock) are real GPS data but
// NOT the driver's current position: no breadcrumb, no DB upload, no
// lastPosition, no marker move. Fail-open for timestamps that aren't
// plausible epoch-ms (provider didn't send one).
const STALE_FIX_MAX_AGE_MS = 30 * 1000;
// A live watchPosition fix younger than this counts as a fresh fix for one-shot
// callers (no extra antenna/service request needed).
const TRACKER_LIVE_FIX_WINDOW_MS = 10 * 1000;

class LocationTracker {
    constructor() {
        this.watchId = null;
        this.heartbeatInterval = null; // Poll GPS every 15 seconds (drivers) or timestamp-only every 60s (dispatchers/admins)
        this._tokenWatchInterval = null; // Checks every 60s if access token changed → updateHeaders
        this._lastTokenUsed = null; // Last token sent to the native POST plugin
        this.isTracking = false;
        this.lastPosition = null;
        // OWNER REQUEST (Dec 24 2026): the automatic break detector must be driven
        // by the native background location fixes, not only by a JS timer that
        // Android throttles once the APK is backgrounded. Every delivered fix —
        // native foreground service included — notifies these listeners. They are
        // plain callbacks, never React state, so notifying them while hidden costs
        // nothing on the render path.
        this._fixListeners = new Set();
        this.lastUpdate = 0;
        this.lastCoordinateUpdate = 0;
        this.currentUser = null;
        this.appUserId = null;
        this.driverStatus = 'off_duty';
        this.userRoles = []; // Populated on startTracking — drives mode selection
        this.updateInterval = 15000; // 15 seconds GPS polling (drivers only)
        this.coordinateUpdateInterval = 15000; // 15 seconds between coordinate updates

        // Distance threshold - only upload if moved at least 100m
        this.minDistanceChange = 100; // 100 meters minimum movement to trigger upload

        // Deduplication - prevent duplicate updates within 2 seconds
        this.lastUploadTime = 0;
        this.minTimeBetweenUploads = 2000; // 2 second minimum between uploads

        // Heartbeat timestamp updates - keep location fresh even when stationary
        this.lastTimestampUpdate = 0;
        this.timestampUpdateInterval = 120000; // 2 minutes - balanced heartbeat to prevent stale mode

        this.failedUpdateCount = 0;
        this.maxFailedUpdates = 3;
        this.backoffTime = 0;
        this.lastSuccessfulUpdate = 0;
        // Arrival gating backup (Oct 8 2026): set true once the first GPS fix after
        // tracking start has run the immediate arrival check. Reset on every
        // startTracking so going on duty again re-runs the boot check.
        this._bootArrivalChecked = false;
        this.deviceCapabilities = null;
        this.locationProvider = getLocationProvider();
        this.isPrimaryDevice = false;
        this._gpsExpected = false;

        // Async overlap guards. GPS callbacks, heartbeat timers and watchdogs can
        // all fire together after a signal dropout or foreground resume. Only one
        // upload, heartbeat acquisition and breadcrumb write may run at a time.
        this._locationUploadInFlight = false;
        this._heartbeatTickInFlight = false;
        this._breadcrumbWriteInFlight = false;

        // ── Stop-settle snap (owner report Oct 22 evening) ──────────────────
        // The 5m distanceFilter delivers ZERO fixes while parked, so when the
        // driver stops at a light the blue dot stays at the last pre-stop fix —
        // several car lengths short of the real stopped position. State for a
        // budgeted one-shot "settle" fix that snaps the dot onto the true spot.
        this._stopSettleTimer = null;
        this._stopSettleCount = 0;   // max consecutive settles (~quiet after ~1 min parked)
        this._lastFixAt = 0;
        this._lastFixPos = null;

        // Event-driven updates tracking
        this._pendingEventUpdate = false;
        this._eventUpdateTime = 0;

        // Track current delivery date for arrival detection
        this.currentDeliveryDate = null;
        this.lastEtaRefreshPosition = null;
        this.lastEtaRefreshAt = 0;
        this.minEtaRefreshDistance = 500;
        this.minTimeBetweenEtaRefresh = 120000;
        this.lastBreadcrumbSavedAt = 0;
        this.breadcrumbSaveInterval = 2000; // OWNER SPEC Nov 9 2026: 2s local crumb capture
        this.breadcrumbInterval = null; // Independent 5s timer for breadcrumb collection (fallback)
        this.breadcrumbWatchdog = null; // Watchdog timer — detects missed breadcrumb ticks
        this.lastBreadcrumbTickAt = 0; // Updated on every successful breadcrumb collection
        this.lastHeartbeatAt = 0;
        this.lastFocusLostAt = 0;

        // ── Idle Kill System (Part C) ──
        // Force-close app after extended background + off-duty idle
        this._offDutyBackgroundedAt = null;
        this._idleKillInterval = null;
        this._idleKillLastPosition = null;
        this._webOnlyVisibilityHandler = null;

        // At-stop breadcrumb throttle — when driver is at a delivery location,
        // reduce breadcrumb frequency to 60s instead of 5s.
        this.isBreadcrumbSlowed = false;
        this._atStopBreadcrumbInterval = null;
        // Zone suppression state (owner spec Oct 22 evening): the stop whose
        // 100m zone silences all breadcrumb fix grabs until it's finished.
        this._breadcrumbSuppressedStopId = null;
        this._breadcrumbSuppressedTarget = null;

        // ── Conditional chain-commit buffer (250m) ──────────────────────────────
        // Holds the ~1s watchPosition fixes between 5s commit ticks. When the
        // latest fix at a tick would breach 250m from the last committed crumb,
        // selectChainCommitPoint walks this buffer and commits the furthest fix
        // strictly < 250m, carrying the rest forward (see breadcrumbChainCommit.js).
        this._breadcrumbFixBuffer = [];
        this._lastCommittedCrumb = null; // {lat, lng} of the last stored crumb

      // Load settings from RouteOptimizationSettings
      this.loadSettings();
    }

  /**
   * Load tracking settings from RouteOptimizationSettings
   */
  loadSettings() {
    try {
      // Lazy import breaks the circular dependency with RouteOptimizationSettings
      // (which imports the `locationTracker` singleton). Return value is unused —
      // the defaults below are what actually get applied.
      import('../dashboard/RouteOptimizationSettings')
        .then(({ getRouteOptimizationSettings }) => getRouteOptimizationSettings())
        .catch(() => {});
      this.updateInterval = 15000; // 15s GPS polling — drivers only
      this.minDistanceChange = 100;
      this.breadcrumbSaveInterval = 2000; // OWNER SPEC Nov 9 2026: 2s local crumb capture, on_duty drivers only
    } catch (error) {
      console.warn('⚠️ Could not load route optimization settings, using defaults');
      this.updateInterval = 15000;
      this.minDistanceChange = 100;
      this.breadcrumbSaveInterval = 2000; // OWNER SPEC Nov 9 2026: 2s local crumb capture
    }
  }

  /**
   * Returns true if the current user is a dispatcher or admin (but NOT a driver).
   * These roles get timestamp-only heartbeat — no GPS polling.
   */
  _isDispatcherOrAdminOnly() {
    const roles = this.userRoles || [];
    const isDriver = roles.includes('driver');
    const isDispatcherOrAdmin = roles.includes('dispatcher') || roles.includes('admin');
    return isDispatcherOrAdmin && !isDriver;
  }

  /**
   * Start a timestamp-only heartbeat for dispatchers/admins.
   * Fires once per 60 seconds — only updates location_updated_at, never coordinates.
   */
  async _startDispatcherHeartbeat() {
    if (!this.appUserId || !this.currentUser) return;
    this._clearHeartbeat();
    this.isTracking = true;
    this._dispatcherHeartbeatMode = true;

    const doHeartbeat = async () => {
      if (!this.isTracking || !this._dispatcherHeartbeatMode) return;
      if (!this.appUserId || !connectionMonitor.canAttemptNetwork() || this._heartbeatTickInFlight) return;
      this._heartbeatTickInFlight = true;
      try {
        const nowISO = getLocalTimestamp();
        await base44.entities.AppUser.update(this.appUserId, { location_updated_at: nowISO, last_seen_at: nowISO });
        this.lastHeartbeatAt = Date.now();
        this._logLocationRemote('info', 'DISPATCHER-HEARTBEAT', { latitude: null, longitude: null, accuracy: null, timestampOnly: true });
      } catch (err) {
        console.warn('⚠️ [LocationTracker] Dispatcher heartbeat failed:', err?.message);
      } finally {
        this._heartbeatTickInFlight = false;
      }
    };

    // Send immediately on start, then repeat every 60s
    await doHeartbeat();
    this.heartbeatInterval = setInterval(doHeartbeat, 60000);
  }

  /**
   * Set driver duty status - track for immediate GPS upload on status change
   */
  setDriverStatus(status) {
    const previousStatus = this.driverStatus;
    this.driverStatus = status;
    // Idle alerts (owner request, Sep 28 2026): break watcher starts/stops
    // here, and the off-duty heartbeat clock resets when duty resumes.
    try { driverIdleAlerts.noteDutyStatus(status, this.currentUser?.id, this.currentUser); } catch { }
    // CRITICAL: Keep currentUser.driver_status in sync so heartbeat broadcasts
    // include the correct status. Without this, every 15s heartbeat spreads
    // a stale driver_status (e.g. off_duty) to all connected devices via
    // broadcastMutation, causing marker color flicker between green/red.
    if (this.currentUser) this.currentUser.driver_status = status;
    
    
    
    // EVENT-DRIVEN: Mark for immediate update on next poll
    this._pendingEventUpdate = true;
    this._eventUpdateTime = Date.now();
    
    // CRITICAL: Only the primary device writes duty segments.
    // Non-primary devices must NOT open/close segments — see start() comment.
    if (this.isPrimaryDevice) {
      if (!liveDistanceTracker.isTracking && this.currentUser) {
        liveDistanceTracker.start(this.currentUser).catch(e => console.warn('⚠️ [LocationTracker] liveDistanceTracker lazy-start failed:', e?.message));
      }
      if (liveDistanceTracker.isTracking) {
        liveDistanceTracker.updateDriverStatus(status);
      }
    }
    
    return status === 'on_duty' || status === 'on_break';
  }


  /**
   * Breadcrumb recording rule — breadcrumbs are collected ONLY while the
   * driver is on duty or on break. Off-duty and "online" (non-driver) statuses
   * must NOT produce breadcrumb trails. Single source of truth for all gates.
   */
  _isBreadcrumbStatusActive() {
    return this.driverStatus === 'on_duty' || this.driverStatus === 'on_break';
  }


  // ── CENTRALIZED GPS ACCESS ──────────────────────────────────────────────
  // All non-breadcrumb GPS callers should use these methods instead of raw
  // navigator.geolocation.getCurrentPosition(). The tracker maintains a
  // continuously-updated lastPosition that survives backgrounding — it's the
  // most reliable source of "where am I" in the entire app.

  /**
   * Return the last known position from the tracker — INSTANT, no async, no
   * timeout. Perfect for "roughly where am I" lookups (nearest city, cycling
   * marker, demo autofill). Returns null if the tracker hasn't acquired a
   * fix yet (e.g. dispatcher/admin with no active tracking).
   * @returns {{latitude:number, longitude:number, accuracy:number}|null}
   */
  /**
   * STALE FIX GATE (see STALE_FIX_MAX_AGE_MS above).
   * @returns true when the fix's own timestamp is older than the threshold —
   *          an OS-cached location from an earlier moment, not the driver's
   *          current position. False when the timestamp is missing/not
   *          plausible epoch-ms (trusted, fail-open).
   */
  _isStaleFix(position) {
    const ts = Number(position?.timestamp);
    if (!Number.isFinite(ts) || ts < 1e12) return false; // epoch-ms plausibility (now ~1.77e12)
    return Date.now() - ts > STALE_FIX_MAX_AGE_MS;
  }

  getCachedPosition() {
    if (this.lastPosition && Number.isFinite(this.lastPosition.latitude) && Number.isFinite(this.lastPosition.longitude)) {
      return { ...this.lastPosition };
    }
    return null;
  }

  /**
   * Subscribe to every delivered fix. Fires regardless of app visibility, which
   * is what lets the break detector evaluate while the APK sits in the
   * background (the native foreground service keeps delivering fixes).
   * Returns an unsubscribe function.
   */
  onFix(listener) {
    if (typeof listener !== 'function') return () => {};
    if (!this._fixListeners) this._fixListeners = new Set();
    this._fixListeners.add(listener);
    return () => { try { this._fixListeners.delete(listener); } catch (_) {} };
  }

  _notifyFix(fix) {
    if (!this._fixListeners || this._fixListeners.size === 0) return;
    for (const listener of Array.from(this._fixListeners)) {
      try { listener(fix); } catch (_) { /* a listener must never break tracking */ }
    }
  }

  /**
   * SINGLE-FLIGHT FRESH-FIX COORDINATOR (perf audit item 4, Oct 22 2026).
   * During GPS drops the watchPosition stream stops delivering and FOUR
   * independent timers (5s breadcrumb interval, 10s watchdog, 15s heartbeat,
   * 60s at-stop interval) each fired their OWN hardware fix request with
   * maximumAge:0 — bursts of overlapping antenna requests that all timed out
   * together, stacking error handlers and burning battery/CPU on weak-signal
   * devices. All fresh-antenna requests (maximumAge===0, requestPermissions
   * false) now share ONE in-flight request; a fix that succeeded less than
   * 2.5s ago is handed back without touching the antenna at all. Cached
   * native-source requests (maximumAge>0) and boot-time permission requests
   * pass through untouched.
   * @returns the RAW provider position (has .coords) — same shape call sites expect.
   */
  /**
   * True while a live continuous fix stream is feeding us (the CapGo foreground
   * service on the APK). While that stream is live the ONE-SHOT antenna path must
   * never be used: the native plugin answers it by trying to start its foreground
   * service a second time and rejecting with ALREADY_STARTED / "Service already
   * started" — the 5-per-hour warning Sharuk's phone produced, and part of the
   * 285-690s breadcrumb gaps that came with the stop/start churn.
   *
   * Web browsers tolerate a one-shot alongside a watch, so this is native-only.
   */
  _hasLiveWatch() {
    return this.isTracking === true && !!this.watchId && this.locationProvider?.name === 'native';
  }

  /**
   * Wait up to `ms` for the live stream to deliver a fix newer than `sinceAt`.
   * Returns a flat { latitude, longitude, accuracy } or null. The stream ticks
   * every 1-5s, so this normally resolves in about one tick.
   */
  async _awaitWatchFix(sinceAt, ms) {
    const deadline = Date.now() + Math.max(0, ms);
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      if (Number(this._lastFixAt) > sinceAt) {
        const cached = this.getCachedPosition();
        if (cached) return cached;
      }
    }
    return null;
  }

  async _requestSharedFix({ enableHighAccuracy = true, timeout = 4000, maximumAge = 0, requestPermissions = false, forceAntenna = false } = {}) {
    if (maximumAge !== 0 || requestPermissions) {
      return this.locationProvider.getCurrentPosition({ enableHighAccuracy, timeout, maximumAge, requestPermissions });
    }
    // LIVE-STREAM GUARD (owner fix Nov 14 2026): with the foreground service
    // already streaming, a one-shot request is what triggers ALREADY_STARTED and
    // interrupts the stream. Take the next streamed fix instead, and only fall
    // back to the cached position if the stream is silent.
    if (!forceAntenna && this._hasLiveWatch()) {
      const sinceAt = Number(this._lastFixAt) || 0;
      const live = await this._awaitWatchFix(sinceAt, Math.min(4000, Math.max(1200, timeout)));
      if (live) return { coords: { latitude: live.latitude, longitude: live.longitude, accuracy: live.accuracy } };
      const cachedWhileLive = this.getCachedPosition();
      if (cachedWhileLive) {
        return { coords: { latitude: cachedWhileLive.latitude, longitude: cachedWhileLive.longitude, accuracy: cachedWhileLive.accuracy } };
      }
      // Nothing to hand back yet — a benign, silently-filtered rejection beats
      // restarting the foreground service.
      throw new Error('ALREADY_STARTED: live watch has not produced a fix yet');
    }

    if (!this._sharedFixState) this._sharedFixState = { inflight: null, lastResult: null, lastAt: 0 };
    const now = Date.now();
    if (this._sharedFixState.lastResult && now - this._sharedFixState.lastAt < 2500) {
      return this._sharedFixState.lastResult;
    }
    if (this._sharedFixState.inflight) return this._sharedFixState.inflight;
    const req = this.locationProvider.getCurrentPosition({ enableHighAccuracy, timeout, maximumAge: 0, requestPermissions: false })
      .then((pos) => {
        if (pos?.coords) {
          this._sharedFixState.lastResult = pos;
          this._sharedFixState.lastAt = Date.now();
        }
        this._sharedFixState.inflight = null;
        return pos;
      })
      .catch((err) => {
        this._sharedFixState.inflight = null;
        this._sharedFixState.lastResult = null; // never hand out a stale fix after a confirmed drop
        throw err;
      });
    this._sharedFixState.inflight = req;
    return req;
  }


  /**
   * Acquire a fresh GPS fix from the hardware antenna, with a generous timeout
   * and a cached fallback. This is for callers that need a reasonably fresh
   * position (on-duty toggle, patient GPS pin) but should still return
   * *something* if GPS is still re-acquiring after the app returns from
   * background — instead of returning null like a bare getCurrentPosition.
   *
   * @param {Object} [options]
   * @param {number} [options.timeout=8000] — ms to wait for a fresh fix
   * @param {number} [options.maximumAge=0] — max age of cached fix from the OS
   * @param {boolean} [options.enableHighAccuracy=true]
   * @returns {Promise<{latitude:number, longitude:number, accuracy:number}|null>}
   */
  async getFreshPosition(options = {}) {
    // OWNER FIX (Dec 2 2026): requireFresh gives the caller a real antenna fix or
    // nothing. The live-stream shortcut below hands back a fix up to
    // TRACKER_LIVE_FIX_WINDOW_MS old and the catch block returns lastPosition, so
    // an "Update GPS" write could store a stale point (the driver's position
    // minutes ago, or the previous stop). Callers that must not write a stale
    // point pass requireFresh and treat null as "no fix, do not write".
    const { timeout = 8000, maximumAge = 0, enableHighAccuracy = true, requireFresh = false } = options;

    // If the tracker isn't running at all (dispatcher/admin or off-duty), fall
    // through to a bare getCurrentPosition so the caller still gets a fix.
    if (!this.isTracking || !this.locationProvider) {
      if (typeof navigator === 'undefined' || !navigator.geolocation) return null;
      try {
        const pos = await new Promise((resolve, reject) =>
          navigator.geolocation.getCurrentPosition(resolve, reject, { enableHighAccuracy, timeout, maximumAge })
        );
        return { latitude: pos.coords.latitude, longitude: pos.coords.longitude, accuracy: pos.coords.accuracy };
      } catch {
        return null;
      }
    }

    // LIVE-STREAM SHORTCUT (owner fix Nov 8 2026): while watchPosition is
    // streaming, asking the native provider for a one-shot fix makes the Android
    // plugin try to start its foreground service again and reject with
    // ALREADY_STARTED / "Service already started" — that fired ~15 error rows an
    // hour on the owner's phone. A fix the live stream delivered moments ago IS
    // a fresh fix, so hand it back without touching the antenna.
    if (!requireFresh && Number(this._lastFixAt) > 0 && (Date.now() - Number(this._lastFixAt)) < TRACKER_LIVE_FIX_WINDOW_MS) {
      const liveFix = this.getCachedPosition();
      if (liveFix) return liveFix;
    }

    // Try a fresh fix from the provider (same provider the tracker uses).
    try {
      const pos = await this._requestSharedFix({
        enableHighAccuracy,
        timeout,
        maximumAge,
        requestPermissions: false,
      });
      const result = { latitude: pos.coords.latitude, longitude: pos.coords.longitude, accuracy: pos.coords.accuracy };
      // Keep lastPosition in sync — a side benefit of routing through the tracker.
      this.lastPosition = result;
      return result;
    } catch (err) {
      // The Android shell reports a one-shot fix during an active watch as
      // ALREADY_STARTED / "Service already started". That is benign by design —
      // stay quiet instead of logging an error row every retry.
      const _benignOneShot = /ALREADY_STARTED|Service already started|FOREGROUND_SERVICE_START_NOT_ALLOWED|background location while the app is in the background/i.test(String(err?.message || err || ''));
      if (!_benignOneShot) console.warn(`📍 [LocationTracker] getFreshPosition failed (${err?.message})${requireFresh ? ' (requireFresh: no fix, caller must not write)' : ', falling back to cached position'}`);
      // requireFresh: a cached/last-known point is exactly what the caller is
      // trying to avoid, so report "no fix" instead of writing it.
      if (requireFresh) return null;
      // CRITICAL: Fall back to the last known position instead of returning null.
      // This is the whole point — after backgrounding, the fresh fix might time
      // out, but lastPosition is still valid (it was updated by the visibilitychange
      // resume handler or the last watchPosition tick before backgrounding).
      return this.getCachedPosition();
    }
  }

  /**
   * Breadcrumb GPS fix with consecutive-failure backoff (owner report Nov 20 2026).
   * Erin's iPhone logged 37 "Fresh GPS fix failed" rows plus 12 watchdog gap
   * warnings in one hour: the 5s collector AND the 3s watchdog both asked the
   * antenna for a zero-age fix, and on a device whose lock keeps dropping every
   * request burned its full 4s timeout and logged a row. Repeated timeouts are
   * one hardware condition, not a new error every 3 seconds.
   * After 3 consecutive failures the fresh antenna grab pauses for 30s and the
   * OS is asked for a recent cached fix instead (maximumAge 60s) so crumbs keep
   * flowing, and logging drops to one row per cooldown.
   * @returns {Promise<Object|null>} position or null when nothing usable
   */
  async _breadcrumbFixWithBackoff() {
    const now = Date.now();
    if (now < Number(this._breadcrumbFixCooldownUntil || 0)) {
      try {
        return await this._requestSharedFix({
          enableHighAccuracy: false,
          timeout: 2500,
          maximumAge: 60000,
          requestPermissions: false,
        });
      } catch {
        return null;
      }
    }
    try {
      const pos = await this._requestSharedFix({
        enableHighAccuracy: true,
        timeout: 4000,
        maximumAge: 0,
        requestPermissions: false,
      });
      this._breadcrumbFixFailures = 0;
      return pos;
    } catch (e) {
      this._breadcrumbFixFailures = Number(this._breadcrumbFixFailures || 0) + 1;
      if (this._breadcrumbFixFailures >= 3) {
        this._breadcrumbFixCooldownUntil = Date.now() + 30000;
        this._breadcrumbFixFailures = 0;
        console.warn('🍞 [Breadcrumb] GPS lock unstable — 3 consecutive fix timeouts. Pausing fresh antenna grabs for 30s and using recent cached fixes.');
      }
      return null;
    }
  }

  /**
   * Slow down breadcrumb collection to 60s when driver is at a delivery stop.
   * Called by arrivalTimeDetector after confirming arrival at isNextDelivery stop.
   */
  slowBreadcrumbsForStop(stopId = null, stopLat = null, stopLon = null) {
    // OWNER SPEC Oct 22 2026: ZERO breadcrumb GPS fix grabs while parked at
    // a stop. The old behavior kept a 60s at-stop interval trickling crumbs
    // all visit; now the final crumb is the stop-settle fix (see
    // _armStopSettle / _collectFinalBreadcrumbAtStop) and everything else
    // tears down. Resumes when the stop is finished
    // (breadcrumbResumeAfterAction) or when a fix lands >100m from the
    // suppressed target (driver left the zone without completing).
    this.isBreadcrumbSlowed = true;
    this._breadcrumbSuppressedStopId = stopId || null;
    this._breadcrumbSuppressedTarget = (Number.isFinite(Number(stopLat)) && Number.isFinite(Number(stopLon)))
      ? { lat: stopLat, lng: stopLon }
      : null;
    this._breadcrumbFixBuffer = []; // held intermediates are redundant — the final crumb anchors the stop

    if (this.breadcrumbInterval) { clearInterval(this.breadcrumbInterval); this.breadcrumbInterval = null; }
    if (this.breadcrumbWatchdog) { clearInterval(this.breadcrumbWatchdog); this.breadcrumbWatchdog = null; }
    if (this._atStopBreadcrumbInterval) { clearInterval(this._atStopBreadcrumbInterval); this._atStopBreadcrumbInterval = null; }
  }

  /**
   * Final-crumb commit for the stop-settle fix (owner spec Oct 22): force-commits
   * the parked position directly — bypasses the 5s gate and the 250m chain-commit
   * selection (a parked fix <250m from the last approach crumb must still land).
   * The service's own stationary dedup still applies: a final fix within meters
   * of the last crumb is redundant and skipped harmlessly.
   */
  async _collectFinalBreadcrumbAtStop(latitude, longitude, accuracy) {
    if (shouldDropByAccuracy(accuracy)) return; // garbage fix shouldn't pin the stop
    if (Math.abs(latitude) < 0.0001 && Math.abs(longitude) < 0.0001) return;
    try {
      const { collectBreadcrumbForTracker } = await import('./locationBreadcrumbService');
      const ts = Date.now();
      const result = await collectBreadcrumbForTracker({
        driverStatus: this.driverStatus,
        appUserId: this.appUserId,
        currentUser: this.currentUser,
        currentDeliveryDate: this.currentDeliveryDate,
        latitude,
        longitude,
        timestamp: ts,
        outage: false,
      });
      if (result && !result.deduped) {
        this._lastCommittedCrumb = { lat: latitude, lng: longitude };
        this.lastBreadcrumbPosition = { latitude, longitude, timestamp: ts };
        this.lastBreadcrumbSavedAt = ts;
      }
    } catch (e) {
      console.warn('🍞 [FinalCrumb] failed:', e?.message);
    }
  }

    /**
   * Resume normal 5s breadcrumb collection after a stop is completed/failed/cancelled.
   * Called from the breadcrumbResumeAfterAction listener.
   */
  resumeNormalBreadcrumbs() {
    if (!this.isBreadcrumbSlowed) return; // already normal
    this.isBreadcrumbSlowed = false;
    this._breadcrumbSuppressedStopId = null;
    this._breadcrumbSuppressedTarget = null;

    if (this._atStopBreadcrumbInterval) {
      clearInterval(this._atStopBreadcrumbInterval);
      this._atStopBreadcrumbInterval = null;
    }

    // Restart the normal 2s breadcrumb interval
    if (this.breadcrumbInterval) clearInterval(this.breadcrumbInterval);
    this.breadcrumbInterval = setInterval(async () => {
      if (!this.isTracking || !this._isBreadcrumbStatusActive() || this.isBreadcrumbSlowed) return;
      try {
        const freshPos = await this._requestSharedFix({
          enableHighAccuracy: true, timeout: 4000, maximumAge: 0, requestPermissions: false
        });
        this.lastPosition = { latitude: freshPos.coords.latitude, longitude: freshPos.coords.longitude, accuracy: freshPos.coords.accuracy };
        await this.collectBreadcrumb(freshPos.coords.latitude, freshPos.coords.longitude, Date.now(), freshPos.coords.accuracy);
      } catch (e) {
        console.warn('⚠️ [Breadcrumb Timer] GPS fix failed:', e?.message);
        this._emitGpsHealth('lost', { error: e?.message || 'GPS fix unavailable' });
      }
    }, this.breadcrumbSaveInterval);

    // Restart watchdog
    if (this.breadcrumbWatchdog) clearInterval(this.breadcrumbWatchdog);
    this.breadcrumbWatchdog = setInterval(async () => {
      if (!this.isTracking || !this._isBreadcrumbStatusActive() || this.isBreadcrumbSlowed) return;
      const now = Date.now();
      const timeSinceLastCrumb = now - (this.lastBreadcrumbTickAt || this.lastBreadcrumbSavedAt || 0);
      if (timeSinceLastCrumb > 7000) {
        try {
          const freshPos = await this._requestSharedFix({ enableHighAccuracy: true, timeout: 4000, maximumAge: 0, requestPermissions: false });
          this.lastPosition = { latitude: freshPos.coords.latitude, longitude: freshPos.coords.longitude, accuracy: freshPos.coords.accuracy };
          this.lastBreadcrumbSavedAt = 0;
          await this.collectBreadcrumb(freshPos.coords.latitude, freshPos.coords.longitude, now, freshPos.coords.accuracy);
        } catch (e) {}
      }
    }, 5000); // watchdog re-check only; it still acts only when the last crumb is >7s old
  }

  /**
   * Signal that a stop event occurred (completion, failure, cancellation)
   * Triggers immediate GPS upload on next poll
   */
  signalStopEvent(eventType = 'completion') {
    this._pendingEventUpdate = true;
    this._eventUpdateTime = Date.now();
  }


  /**
   * Signal that location sharing was toggled
   * Triggers immediate GPS upload on next poll
   */
  signalLocationSharingToggle(enabled) {
    this._pendingEventUpdate = true;
    this._eventUpdateTime = Date.now();
  }

  shouldKeepNativeTrackingAlive() {
    // Web-only mode (off-duty) should also survive upload failures — the heartbeat
    // is lightweight and the driver's shared location marker depends on it.
    if (this._webOnlyMode) return this.isPrimaryDevice;
    return this.isPrimaryDevice && (this.driverStatus === 'on_duty' || this.driverStatus === 'on_break');
  }

  /**
   * Check if tracking should be active
   * CRITICAL: Always returns true - we track as long as app is open
   */
  shouldTrack() {
    return true;
  }

  /**
   * Start web-only location tracking (heartbeat interval, no native background GPS).
   * Used when driver is off_duty — keeps shared location marker fresh on other devices
   * without draining battery via background tracking.
   */
  async startWebOnlyTracking(user) {
    if (!user) return;
    if (this.isTracking) return; // already tracking (e.g. on_duty)

    this.currentUser = user;
    this.driverStatus = user.driver_status || 'off_duty';
    this.userRoles = Array.isArray(user.app_roles) ? user.app_roles : [];

    // CRITICAL: Check primary device status from the database — do NOT assume primary
    try {
      const currentDevice = await getCurrentDevice(user.id);
      this.isPrimaryDevice = currentDevice !== null && currentDevice?.status !== 'inactive' && currentDevice?.is_primary_tracker === true;
    } catch (_) {
      this.isPrimaryDevice = false;
    }

    // CRITICAL: Non-primary devices must not run the web-only heartbeat
    if (!this.isPrimaryDevice) {
      // Safety: Stop any lingering native foreground service from a previous session
      try {
        const { BackgroundGeolocation } = await import('./locationProviders/capacitorRuntime');
        if (BackgroundGeolocation?.stop) {
          await BackgroundGeolocation.stop();
        }
      } catch (_) { /* not native or already stopped */ }
      return;
    }

    // Dispatcher/Admin: timestamp-only heartbeat, no GPS
    if (this._isDispatcherOrAdminOnly()) {
      try {
        const appUsers = await base44.entities.AppUser.filter({ user_id: user.id });
        if (appUsers && appUsers.length > 0) this.appUserId = user.appUserId || appUsers[0].id;
      } catch (_) {}
      if (!this.appUserId) return;
      await this._startDispatcherHeartbeat();
      return;
    }

    try {
      const appUsers = await base44.entities.AppUser.filter({ user_id: user.id });
      if (appUsers && appUsers.length > 0) {
        this.appUserId = user.appUserId || appUsers[0].id;
      }
    } catch (_) {}

    if (!this.appUserId) return;

    // Get an initial GPS fix
    try {
      const provider = getLocationProvider();
      if (provider.isAvailable()) {
        const pos = await provider.getCurrentPosition({
          enableHighAccuracy: true,
          timeout: 8000,
          maximumAge: 30000,
          requestPermissions: true
        });
        this.lastPosition = {
          latitude: pos.coords.latitude,
          longitude: pos.coords.longitude,
          accuracy: pos.coords.accuracy
        };
        // Upload initial fix immediately
        await this.updateLocationInDatabase(
          pos.coords.latitude, pos.coords.longitude, pos.coords.accuracy,
          true, false, true
        );
      }
    } catch (_) {}

    // Start a lightweight heartbeat — same 15s interval, no watchPosition / native watcher
    this._clearHeartbeat(); // Guard: ensure no stale interval before starting a new one
    this.isTracking = true;
    this._webOnlyMode = true;
    const providerName = 'WEB-ONLY';
    this.failedUpdateCount = 0; // Reset failure count on web-only start
    this._startWebOnlyHeartbeatInterval();

    // ── Part A+B: Visibility-based heartbeat pause + idle kill timer ──
    // When the app goes to background while off duty, pause the heartbeat
    // (stops phantom heartbeats). After 30 min of background inactivity,
    // force-close the app via App.exitApp() to free device resources.
    this._setupWebOnlyVisibilityHandler();

  }

  /**
   * Enhanced mobile device detection using centralized utility
   */
  isMobileDevice() {
    // Allow Mobile AND Tablet devices (both use touch GPS on phones/tablets).
    // Also allow native app providers regardless of UA detection.
    try {
      const { deviceType } = getUserAgentInfo();
      if (deviceType === 'Mobile' || deviceType === 'Tablet') return true;
    } catch (_) {}
    return checkIsMobileDevice() || this.locationProvider?.backgroundCapable === true;
  }

  /**
   * Check if device has GPS capabilities with high accuracy
   */
  async checkGPSCapabilities() {
    if (this.deviceCapabilities !== null) {
      return this.deviceCapabilities;
    }

    const provider = getLocationProvider();
    this.locationProvider = provider;

    if (!provider.isAvailable()) {
      this.deviceCapabilities = {
        hasGeolocation: false,
        hasHighAccuracy: false,
        error: 'Location provider not available'
      };
      return this.deviceCapabilities;
    }

    try {
      const position = await provider.getCurrentPosition({
        enableHighAccuracy: true,
        timeout: 5000,
        maximumAge: 0,
        requestPermissions: true
      });
      const accuracy = position.coords.accuracy;
      const hasHighAccuracy = accuracy && accuracy < 100;

      this.deviceCapabilities = {
        hasGeolocation: true,
        hasHighAccuracy,
        accuracy,
        error: null,
        provider: provider.name
      };
    } catch (error) {
      this.deviceCapabilities = {
        hasGeolocation: true,
        hasHighAccuracy: false,
        error: error.message,
        provider: provider.name
      };
    }

    return this.deviceCapabilities;
  }

  calculateDistance(lat1, lon1, lat2, lon2) {
    return calculateDistance(lat1, lon1, lat2, lon2);
  }

  // CRITICAL: Clears any running heartbeat interval and nulls the ref.
  // Always call this before setting a new interval to prevent double-interval overlap.
  _clearHeartbeat() {
    if (this.heartbeatInterval !== null) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
  }

  _currentDeviceName = null;

  _emitGpsHealth(status, details = {}) {
    if (typeof window === 'undefined') return;
    if (!this._gpsExpected && status !== 'disabled') return;
    window.dispatchEvent(new CustomEvent('gpsHealthChanged', {
      detail: {
        status,
        accuracy: Number.isFinite(Number(details.accuracy)) ? Number(details.accuracy) : null,
        error: details.error || null,
        code: details.code ?? null,
        source: details.source || this.locationProvider?.name || 'web',
        timestamp: new Date().toISOString(),
        trackingExpected: this._gpsExpected,
      }
    }));
  }

  _logLocationRemote(level, source, opts = {}) {
    const userName = this.currentUser?.user_name || this.currentUser?.full_name || 'Unknown';
    const isPrimary = this.isPrimaryDevice;
    const platform = isCapacitorNativeApp() ? 'Native-' + getCapacitorPlatform() : 'Web/PWA';
    const deviceName = this._currentDeviceName || 'Unknown';
    const lat = opts.latitude;
    const lng = opts.longitude;
    const acc = opts.accuracy;
    const msg = '[LOC] ' + source + ' | ' + userName + ' | ' + platform + ' | ' + deviceName +
      ' | isPrimary=' + isPrimary +
      ' | lat=' + (lat != null ? lat.toFixed(6) : 'N/A') +
      ' lng=' + (lng != null ? lng.toFixed(6) : 'N/A') +
      ' acc=' + (acc != null ? Math.round(acc) + 'm' : 'N/A') +
      ' | tsOnly=' + (!!opts.timestampOnly) +
      ' | force=' + (!!opts.forceUpdate) +
      (opts.distance != null ? ' | moved=' + Math.round(opts.distance) + 'm' : '') +
      (opts.error ? ' | error=' + opts.error : '');
    remoteLogger[level](msg);
  }

  async updateLocationInDatabase(latitude, longitude, accuracy, forceUpdate = false, timestampOnly = false, isPrimaryDevice = false) {
    const now = Date.now();

    // Check if we're in backoff period (unless forced)
    if (!forceUpdate && !timestampOnly && this.backoffTime > 0 && (now - this.lastUpdate) < this.backoffTime) {
      return;
    }

    // CRITICAL: Strict 15s gate — only the heartbeat interval or an explicit forceUpdate may write.
    // watchPosition fires on every GPS hardware lock (can be every 1s); we must throttle here.
    // timestampOnly=true comes exclusively from the 15s heartbeat setInterval — allow it through.
    // forceUpdate=true is reserved for the very first GPS fix on tracking start.
    if (!forceUpdate && !timestampOnly && (now - this.lastUploadTime) < this.updateInterval) {
      const msRemaining = this.updateInterval - (now - this.lastUploadTime);
      return;
    }

    // Background throttle: when app is not visible, limit coordinate uploads (battery saver)
    // SKIP this throttle on native — the BackgroundGeolocationService manages its own delivery
    // rate natively and we should not discard positions it worked hard to obtain.
    const isNativeBackground = this.locationProvider?.backgroundCapable === true;
    if (!isNativeBackground && typeof document !== 'undefined' && document.hidden && !forceUpdate && !timestampOnly) {
      if (now - this.lastCoordinateUpdate < 60000) { // at most once per 60s while hidden
        return;
      }
    }

    // CRITICAL: On-duty drivers always upload coordinates every poll cycle.
    // Distance is still calculated for logging/analytics only.
    let distance = 0;
    if (this.lastPosition) {
      distance = this.calculateDistance(
        this.lastPosition.latitude,
        this.lastPosition.longitude,
        latitude,
        longitude
      );
    }

    // CRITICAL: Non-primary devices must not write ANYTHING to AppUser — no coordinates, no timestamps.
    // The primary device is the sole owner of the authoritative GPS record.
    if (!this.isPrimaryDevice) {
      this._logLocationRemote('warn', 'SKIP-NON-PRIMARY', { latitude, longitude, accuracy, timestampOnly });
      return;
    }
    // CRITICAL: Even if isPrimaryDevice was somehow set to true before this check,
    // double-check the native provider's _active flag — if a non-primary device somehow
    // has a running native watcher, we should not be processing its GPS callbacks.

    if (!this.appUserId || !this.currentUser || !connectionMonitor.canAttemptNetwork()) {
      return;
    }

    // A weak connection can leave one upload pending across multiple 15s ticks.
    // Skip overlapping attempts; the next heartbeat retries after this one settles.
    if (this._locationUploadInFlight) return;
    this._locationUploadInFlight = true;

    // Set before attempting upload for deduplication.
    this.lastUpdate = now;
    this.lastUploadTime = now;

    try {

      const nowISO = getLocalTimestamp();

      const userName = this.currentUser?.user_name || this.currentUser?.full_name || 'Unknown';
      const userIdLast4 = this.currentUser?.id ? this.currentUser.id.slice(-4) : '????';

      // CRITICAL: Debug timestamp to detect future timestamps
      const now = new Date();
      const timestampDate = new Date(nowISO);
      const timeDiffMs = timestampDate.getTime() - now.getTime();
      const timeDiffSec = Math.round(timeDiffMs / 1000);


      // Primary device always writes full coordinates + timestamp at 7dp precision (~1cm)
      const updateData = {
        current_latitude: Math.round(latitude * 1e7) / 1e7,
        current_longitude: Math.round(longitude * 1e7) / 1e7,
        location_updated_at: nowISO
      };

      // Step 1: Upload this driver's location to API
      const savedAppUser = await base44.entities.AppUser.update(this.appUserId, updateData);
      this._logLocationRemote('info', 'UPLOAD-SUCCESS', { latitude, longitude, accuracy, timestampOnly, forceUpdate, distance });

      // Step 2: Build the broadcast record from what we just wrote (no extra fetch round-trip).
      // Merge with cached currentUser fields so the record is complete for offline DB + WebSocket.
      const updatedAppUser = {
        ...(this.currentUser || {}),
        id: this.appUserId,
        user_id: this.currentUser?.id,
        ...savedAppUser,
        // Always ensure our freshly-written coordinates + timestamp are authoritative
        current_latitude: latitude,
        current_longitude: longitude,
        location_updated_at: nowISO,
      };

      await syncUpdatedAppUser({ updatedAppUser, currentUser: this.currentUser });

      // Update currentUser reference
      if (this.currentUser) {
        this.currentUser.current_latitude = latitude;
        this.currentUser.current_longitude = longitude;
        this.currentUser.location_updated_at = nowISO;

        // Update liveDistanceTracker's currentUser reference
        if (liveDistanceTracker.isTracking && liveDistanceTracker.currentUser) {
          liveDistanceTracker.currentUser.current_latitude = latitude;
          liveDistanceTracker.currentUser.current_longitude = longitude;
        }
      }

      // NOTE: lastUpdate already set BEFORE upload to prevent double-uploads
      this.lastSuccessfulUpdate = now;
      this.lastCoordinateUpdate = now;
      this.lastPosition = { latitude, longitude, accuracy };
      this.lastTimestampUpdate = now;
      this.lastHeartbeatAt = now;
      this.failedUpdateCount = 0;
      this.backoffTime = 0;

      // Breadcrumbs are collected on their own independent 5s timer — not here.

      // CRITICAL: Check for arrival at delivery locations on every GPS/heartbeat update while on duty.
      // Derive today's delivery date inline (Edmonton timezone) — do NOT rely on this.currentDeliveryDate
      // which is never set from external callers.
      if (this.driverStatus === 'on_duty' && this.currentUser?.id) {
        const _todayEdmonton = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Edmonton' }); // yyyy-MM-dd
        // Arrival gating backup (Oct 8 2026): the app may have been (re)loaded WHILE
        // the driver was already parked at their next stop — the 30s-stationary timer
        // only starts on this first fix, so the gate would hold an extra 30s, and if
        // GPS jitter keeps resetting the 20m move threshold it can hold indefinitely.
        // checkImmediateArrival (isNextDelivery + within geofence, no stationary
        // requirement) stamps arrival instantly on that first fix. The footer-level
        // useArrivalRecheck hook covers any later missed stamps.
        if (!this._bootArrivalChecked) {
          this._bootArrivalChecked = true;
          arrivalTimeDetector
            .checkImmediateArrival(latitude, longitude, this.currentUser.id, _todayEdmonton)
            .catch((bErr) => console.warn('⚠️ [LocationTracker] Boot immediate arrival check failed:', bErr?.message));
        }
        await arrivalTimeDetector.processLocationUpdate(
          latitude,
          longitude,
          this.currentUser.id,
          _todayEdmonton
        );

        // ── Native APK: auto-foreground when approaching the next stop ──
        // Runs on the same GPS pipeline (also while the app is backgrounded on
        // native — the CapGo foreground service keeps delivering positions).
        // All gating (platform, hidden state, enabled, radius, cooldown) is done
        // inside the trigger module; this call is fire-and-forget on purpose so
        // a slow IDB read can never stall the upload path.
        proximityForegroundTrigger
          .processLocationUpdate(latitude, longitude, this.currentUser.id, _todayEdmonton)
          .catch((pfErr) => console.warn('⚠️ [LocationTracker] Proximity foreground trigger failed:', pfErr?.message || pfErr));
      }

      // ── OFF-DUTY / ON-BREAK ARRIVAL → AUTO ON DUTY (owner request Dec 1 2026) ──
      // The block above only runs while on duty, so an off-duty or on-break driver
      // got no arrival stamp, no immersive exit and no duty change. This is the same
      // arrival detection, widened: it evaluates ONLY the single flagged
      // isNextDelivery stop, requires proof of arrival (arrival_time already stamped,
      // or a 30s dwell inside the geofence so driving past never clocks them in), and
      // then flips on duty through the real setDriverStatus backend.
      // Runs on the first fix after boot, on every heartbeat, and after a foreground
      // resume (the web-only refresh also lands here via updateLocationInDatabase).
      if (this.driverStatus !== 'on_duty' && this.currentUser?.id && this.isPrimaryDevice) {
        const _dutyDate = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Edmonton' });
        checkAutoDutyOnArrival({
          latitude,
          longitude,
          driverId: this.currentUser.id,
          deliveryDate: _dutyDate,
          trigger: this._autoDutyCheckedOnce ? 'heartbeat' : 'boot',
        })
          .then((res) => {
            if (!res?.flipped) return;
            // Snap this tracker to on duty so the on-duty arrival, ETA refresh and
            // breadcrumb paths resume on the very next tick without a reload.
            this.driverStatus = 'on_duty';
            if (this.currentUser) this.currentUser.driver_status = 'on_duty';
          })
          .catch((adErr) => console.warn('⚠️ [LocationTracker] Auto on-duty check failed:', adErr?.message || adErr))
          .finally(() => { this._autoDutyCheckedOnce = true; });
      }

      // Type 1 polyline regeneration is handled by explicit route-change flows only.

      if (this.driverStatus === 'on_duty' && this.currentUser?.id) {
        const previousEtaPosition = this.lastEtaRefreshPosition;
        const distanceSinceEtaRefresh = previousEtaPosition
          ? this.calculateDistanceInMeters(
              previousEtaPosition.latitude,
              previousEtaPosition.longitude,
              latitude,
              longitude
            )
          : Infinity;
        const enoughTimePassed = now - this.lastEtaRefreshAt >= this.minTimeBetweenEtaRefresh;
        const movedEnough = !previousEtaPosition || distanceSinceEtaRefresh >= this.minEtaRefreshDistance;

        if (this.isPrimaryDevice && movedEnough && enoughTimePassed) {
          this.lastEtaRefreshPosition = { latitude, longitude };
          this.lastEtaRefreshAt = now;
          base44.functions.invoke('refreshDriverEtasOnLocationUpdate', {
            driverId: this.currentUser.id,
            deliveryDate: this.currentDeliveryDate,
            isPrimaryDevice: this.isPrimaryDevice,
            routeChangeSource: 'poll',
            data: {
              ...updatedAppUser,
              previous_latitude: previousEtaPosition?.latitude ?? null,
              previous_longitude: previousEtaPosition?.longitude ?? null
            },
            old_data: previousEtaPosition ? {
              current_latitude: previousEtaPosition.latitude,
              current_longitude: previousEtaPosition.longitude
            } : null
          }).catch((etaError) => {
            // Server's own message beats the generic axios one (Oct 16: recurring
            // 500s needed the real cause, e.g. HERE key missing vs rate limit).
            const serverMsg = etaError?.response?.data?.error || etaError?.response?.data?.message;
            console.warn('⚠️ [LocationTracker] ETA refresh skipped:', serverMsg || etaError?.message || etaError);
          });
        }

        // GPS-triggered polyline refresh REMOVED.
        // The only thing that should update polylines/ETAs from locationTracker is
        // route deviation detection (not yet implemented — pending discussion).
        // All other polyline regeneration is handled by explicit route-change flows
        // (handleBatchSave, entityMutations, accept/complete/cancel actions).
      }

      // NOTE: driverPositionUpdated is dispatched in handleLocationSuccess (live GPS callback)
      // for the blue dot on the primary device. We do NOT re-dispatch a location event here
      // after the DB write — that path leads to shared marker updates on all devices.

    } catch (error) {
      // OWNER REPORT (Nov 17 2026): My-Phone logged 'timeout of 15000ms exceeded'
      // several times a day. The SDK gives every AppUser.update 15s, and on a slow
      // cellular link the write often lands server-side AFTER the client gives up
      // (nativeLocationUpdate throttles to 15s anyway), so the fix is to stop
      // treating a timeout as a hard failure: warn instead of error, do not count
      // it toward maxFailedUpdates (which can stop tracking), and retry on the
      // next tick with a short backoff.
      const _isTimeout = /timeout of \d+ms exceeded/i.test(String(error?.message || ''))
        || error?.code === 'ECONNABORTED';
      if (_isTimeout) {
        this._logLocationRemote('warn', 'UPLOAD-TIMEOUT', { latitude, longitude, accuracy, error: error?.message });
        this.backoffTime = 5000;
        return;
      }
      this.failedUpdateCount++;
      this._logLocationRemote('error', 'UPLOAD-FAILED', { latitude, longitude, accuracy, error: error?.message });

      // Implement exponential backoff
      // errorText() first: optional chaining does NOT protect a non-string
      // error.message, and calling .includes on it threw (Nov 19 2026).
      const _uploadErrText = errorText(error, '').toLowerCase();
      if (isRateLimitError(error)) {
        this.backoffTime = Math.min(60000 * Math.pow(2, this.failedUpdateCount), 300000);
        console.warn(`⏰ Rate limited. Backing off for ${this.backoffTime / 1000}s`);
      } else if (_uploadErrText.includes('network error') || !navigator.onLine) {
        this.backoffTime = 30000;
        console.warn(`🔌 Network error. Backing off for ${this.backoffTime / 1000}s`);
      } else {
        this.backoffTime = 10000;
      }

      // If too many upload failures, keep native tracking alive on the primary device.
      if (this.failedUpdateCount >= this.maxFailedUpdates) {
        const keepTrackingAlive = this.shouldKeepNativeTrackingAlive();
        console.error(`❌ Too many failed updates, ${keepTrackingAlive ? 'keeping native tracking alive' : 'stopping location tracking'}`);

        if (!keepTrackingAlive) {
          this.stopTracking();
        }

        // Only disable location_tracking_enabled when actually stopping tracking.
        // If keepTrackingAlive is true (web-only or on-duty), the heartbeat continues
        // and the flag should remain enabled so other devices still show the marker.
        if (!keepTrackingAlive && this.appUserId && connectionMonitor.canAttemptNetwork()) {
          try {
            const updateData = {
              location_tracking_enabled: false
            };
            await base44.entities.AppUser.update(this.appUserId, updateData);

            try {
              const { offlineDB } = await import('./offlineDatabase');
              const appUser = await base44.entities.AppUser.filter({ id: this.appUserId });
              if (appUser && appUser.length > 0) {
                await offlineDB.bulkSave(offlineDB.STORES.APP_USERS, [appUser[0]]);
              }
            } catch (offlineError) {
              console.warn('⚠️ [LocationTracker] Failed to sync disabled tracking to offline DB:', offlineError.message);
            }
          } catch (dbError) {
            console.error('Failed to update database after tracking failure:', dbError);
          }
        }

        window.dispatchEvent(new CustomEvent('locationTrackingError', {
          detail: {
            message: keepTrackingAlive
              ? 'Location uploads failed multiple times. Tracking is still running on this primary device, but sharing was turned off.'
              : 'Location updates failed multiple times. Tracking has been stopped but last location preserved.',
            error: error.message
          }
        }));
      }
    } finally {
      this._locationUploadInFlight = false;
    }
  }

  _armStopSettle() {
    if (this._stopSettleTimer) clearTimeout(this._stopSettleTimer);
    const armedAt = this._lastFixAt;
    this._stopSettleTimer = setTimeout(async () => {
      this._stopSettleTimer = null;
      if (!this.isTracking) return;
      if (typeof document !== 'undefined' && document.hidden) return; // dot invisible; native service still uploads
      if (this._lastFixAt !== armedAt) return; // a newer fix landed — not stopped
      if (this._stopSettleCount >= 4) return;  // parked for a while — stop spending battery
      try {
        // Shared single-flight fresh antenna request. The 5s wait guarantees
        // the 2.5s shared-fix cache has expired, so this IS a fresh fix (it
        // may also join an in-flight request from another caller — fine).
        const pos = await this._requestSharedFix({ enableHighAccuracy: true, timeout: 6000, maximumAge: 0, requestPermissions: false });
        if (pos?.coords) {
          this._stopSettleCount += 1;
          // Breadcrumb stop-settle (owner spec Oct 22 evening): the same 5s
          // settle that snaps the blue dot doubles as the FINAL breadcrumb —
          // if the driver sat still within 100m of the current stop, commit
          // this fix as the approach's last crumb, then go fully silent
          // (zero breadcrumb fix grabs) until the stop is finished or the
          // driver leaves the zone.
          if (!this.isBreadcrumbSlowed && this._isBreadcrumbStatusActive() && this.appUserId && this.currentUser?.id) {
            try {
              const { arrivalTimeDetector } = await import('./arrivalTimeDetector');
              const target = await arrivalTimeDetector.getActiveStopTarget(
                pos.coords.latitude, pos.coords.longitude,
                this.currentUser.id, this.currentDeliveryDate
              );
              if (target?.within) {
                await this._collectFinalBreadcrumbAtStop(pos.coords.latitude, pos.coords.longitude, pos.coords.accuracy);
                this.slowBreadcrumbsForStop(target.id, target.lat, target.lng);
              }
            } catch (_) { /* zone lookup unavailable — plain dot settle only */ }
          }
          await this.handleLocationSuccess(pos); // normal path: marker ease, gated breadcrumb + 15s-gated upload
        }
      } catch (_) { /* antenna cold — the next fix re-arms and retries */ }
    }, 5000);
  }

  async handleLocationSuccess(position) {
    const { latitude, longitude, accuracy } = position.coords;
    const timestamp = position.timestamp || Date.now();

    // ── STALE FIX GATE ─────────────────────────────────────────────────────
    // A fix older than STALE_FIX_MAX_AGE_MS is an OS-cached location from an
    // earlier point in the day (restart artifact) — dropping it here keeps it
    // out of the breadcrumb master trail, the AppUser location DB record and
    // the local blue dot. GPS health stays 'searching' until a real fix.
    if (this._isStaleFix(position)) {
      const ageS = Math.round((Date.now() - Number(position.timestamp)) / 1000);
      if (!this._staleFixWarnAt || Date.now() - this._staleFixWarnAt > 60000) {
        this._staleFixWarnAt = Date.now();
        console.warn(`🍞 [LocationTracker] Stale GPS fix dropped (${ageS}s old) — OS-cached location from an earlier point, not the driver's current position`);
      }
      return;
    }

    // CRITICAL: Always update lastPosition so the heartbeat interval has a fresh fix.
    this.lastPosition = { latitude, longitude, accuracy };
    // Fix stream (background included) — the automatic break detector listens here.
    this._notifyFix({ latitude, longitude, accuracy, timestamp: Number(timestamp) || Date.now(), source: this.locationProvider?.name || 'web' });
    this._emitGpsHealth(Number.isFinite(Number(accuracy)) && Number(accuracy) > 100 ? 'weak' : 'good', {
      accuracy,
      source: this.locationProvider?.name || 'web'
    });

    // ── UI event dispatch — SKIP when app is backgrounded ──────────────────
    // When the app is hidden (document.hidden), nobody is looking at the marker.
    // Dispatching driverPositionUpdated triggers React state updates (setDriverLocation)
    // and map re-renders — pure waste of CPU/GPU when backgrounded. We still keep
    // lastPosition fresh (above) for the 15s heartbeat, breadcrumb collection, and
    // instant marker snap on foreground return (via _resumeAfterAbsence).
    //
    // The native foreground service (CapGo) continues POSTing to the server every ~1s
    // regardless of WebView visibility, so other devices/dispatchers still see live
    // coordinates. This throttle only affects the LOCAL UI on the driver's own device.
    // uiGate, not document.hidden: on the APK the native appStateChange listener
    // marks the UI hidden on screen off / app switch, while document.hidden stays
    // false (Android WebView does not fire visibilitychange for those). Gating on
    // document.hidden alone kept pushing driverPositionUpdated into React state
    // with the app minimized, which is how the deviation monitor kept running and
    // appending points during Sharuk's stop 8 -> 9 drive (owner report Dec 14 2026).
    if (typeof window !== 'undefined' && !isUIHidden()) {
      const detail = {
        userId: this.currentUser?.id,
        latitude,
        longitude,
        accuracy,
        timestamp: getLocalTimestamp(),
        source: this.locationProvider?.name || 'web'
      };
      window.dispatchEvent(new CustomEvent('driverPositionUpdated', { detail }));
    }

    if (!this.isTracking) return;

    // ── STOP-SETTLE SNAP ──────────────────────────────────────────────────────
    // On every delivered fix: (a) real movement (>8m from the previous fix)
    // restores the settle budget — the driver is driving; (b) arm a one-shot
    // settle. If NO newer fix lands within 5s, the driver has stopped (5m
    // distanceFilter suppresses stationary fixes) — grab ONE fresh antenna fix
    // and feed it through the normal path so the dot eases onto the REAL
    // parked spot instead of trailing several car lengths behind it.
    {
      const prevFix = this._lastFixPos;
      this._lastFixAt = Date.now();
      this._lastFixPos = { latitude, longitude };
      if (prevFix && this.calculateDistance(prevFix.latitude, prevFix.longitude, latitude, longitude) > 8) {
        this._stopSettleCount = 0;
      }
      this._armStopSettle();
    }

    // ── BREADCRUMB COLLECTION FROM watchPosition (PRIMARY SOURCE) ──────────────
    // Collect a breadcrumb on EVERY GPS hardware lock, not just the 5s setInterval.
    // watchPosition callbacks fire at the hardware level (1-5s) and are far more
    // resilient to JS timer throttling than setInterval. The collectBreadcrumb()
    // method has its own 5s gate via lastBreadcrumbSavedAt, so calling it on every
    // tick is safe — extra calls within the 5s window are simply skipped.
    // This is the fix for "entire leg missing" — the setInterval was being throttled
    // or killed by Android Chrome during backgrounding, but watchPosition survives.
    // Zone-exit resume (owner spec Oct 22): crumbs are suppressed while
    // parked within 100m of the current stop. If a fix now lands OUTSIDE that
    // zone (driver left without completing), normal collection resumes.
    if (this.isBreadcrumbSlowed && this._breadcrumbSuppressedTarget &&
        this._isBreadcrumbStatusActive() && this.appUserId && this.currentUser?.id) {
      const t = this._breadcrumbSuppressedTarget;
      if (this.calculateDistance(latitude, longitude, t.lat, t.lng) > 100) {
        this.resumeNormalBreadcrumbs();
      }
    }

    if (this._isBreadcrumbStatusActive() && this.appUserId && this.currentUser?.id) {
      this.collectBreadcrumb(latitude, longitude, Date.now(), accuracy).catch((e) => {
        console.warn('🍞 [LocationTracker] watchPosition breadcrumb failed:', e?.message);
      });
    }

    // CRITICAL: For web watchPosition, GPS callbacks can fire every 1-5s — far more
    // often than our intended 15s interval. Throttle DB uploads here so we only
    // upload once per updateInterval. The heartbeat setInterval is the authoritative
    // 15s upload clock; watchPosition callbacks just keep lastPosition fresh.
    // Exception: native background providers manage their own rate, pass through.
    const isNativeProvider = this.locationProvider?.backgroundCapable === true;
    const timeSinceLastUpload = Date.now() - this.lastUploadTime;
    if (!isNativeProvider && timeSinceLastUpload < this.updateInterval) {
      return;
    }

    await this.updateLocationInDatabase(
      latitude,
      longitude,
      accuracy,
      false,
      false,
      this.isPrimaryDevice
    );
  }

  handleLocationError(error) {
    console.error('❌ Location error:', error);

    let errorMessage = 'Unknown location error';
    const errorCode = error?.code;

    if (errorCode === 1 || errorCode === 'NOT_AUTHORIZED') {
      errorMessage = 'Location permission denied. Please enable location access on your device.';
      this.stopTracking();
    } else if (errorCode === 2 || errorCode === 'POSITION_UNAVAILABLE') {
      errorMessage = 'Location information unavailable. Please check your device GPS.';
    } else if (errorCode === 3 || errorCode === 'TIMEOUT') {
      errorMessage = 'Location request timed out. Retrying...';
    }

    this._emitGpsHealth('lost', { error: errorMessage, code: errorCode });
    window.dispatchEvent(new CustomEvent('locationTrackingError', {
      detail: { message: errorMessage, code: errorCode }
    }));

    return { success: false, message: errorMessage, code: errorCode };
  }

  async startTracking(user, deliveryDate = null) {
    if (!user) {
      throw new Error('User is required to start tracking');
    }

    // ── PERMISSION GATE (owner request Nov 20 2026) ──────────────────────────
    // Never open a GPS session on a device that has not granted location: on iOS
    // web/PWA the grant is effectively per-session, so a swipe-away relaunch was
    // re-triggering the OS prompt every cold start, and a denied device burned a
    // full fix timeout on every timer tick. Denied = refuse and let the modal
    // explain; prompt = let this call through only when it came from a gesture
    // (the duty toggle) and ask the OS first.
    try {
      const { getLocationPermission, requestLocationPermission, isLocationGranted } =
        await import('./locationPermission');
      const perm = await getLocationPermission();
      if (perm.state === 'denied') {
        console.warn('📍 [LocationTracker] startTracking refused — location permission is denied on this device.');
        return;
      }
      // 'unknown' means the native plugin could not report the permission (build
      // 413). Refusing here killed tracking on phones that already allow
      // location, so only a real prompt or denial blocks the start.
      if (!isLocationGranted(perm.state) && perm.state !== 'unknown') {
        const asked = await requestLocationPermission();
        if (!isLocationGranted(asked.state) && asked.state !== 'unknown') {
          console.warn(`📍 [LocationTracker] startTracking refused — location permission ${asked.state}.`);
          return;
        }
      }
    } catch { /* permission module unavailable — fall through to the old behaviour */ }

    // NOTE: isMobileDevice() gate intentionally removed.
    // GPS tracking is available on ANY device — iOS, Android, PWA, or desktop browser.
    // Whether this device actually WRITES coordinates to the backend is controlled
    // exclusively by isPrimaryDevice (set from the UserDevice DB record below).
    // Desktop browsers without GPS hardware fail gracefully at checkGPSCapabilities().

    if (isCapacitorNativeApp() && getCapacitorPlatform() === 'android') {
      // CapGo @capgo/background-geolocation (v8) exposes checkPermissions()/requestPermissions().
      // Permission prompting is handled by start(requestPermissions: true).
      // We do NOT block tracking here — the plugin will prompt inline when start() is called.
      // If the user denies, the watcher error callback fires with code NOT_AUTHORIZED.
    }

    if (this.isTracking) {
      return;
    }

    // Arrival gating backup (Oct 8 2026): fresh tracking session → re-arm the
    // boot immediate-arrival check (driver may be starting duty already parked
    // at their next stop, or the app was reloaded mid-route).
    this._bootArrivalChecked = false;

    // ── BOOT ARRIVAL FAST PATH (owner report Oct 27 2026) ────────────────────
    // A restart AT the stop previously armed the Complete/Update-GPS buttons
    // only after the first LOCAL GPS fix landed (cold fix latency, sometimes
    // tens of seconds). The driver's LAST UPLOADED position (this same device,
    // 15s upload cadence while driving) is on the AppUser record — if it is
    // fresh and inside the stop's geofence, stamp the arrival IMMEDIATELY at
    // tracking start instead of waiting for the first fix. The first-fix
    // check below stays as backup; checkImmediateArrival is idempotent.
    try {
      const _auRows = await offlineDB.getAll(offlineDB.STORES.APP_USERS).catch(() => []);
      const _self = (Array.isArray(_auRows) ? _auRows : []).find(
        (au) => au && (au.user_id === user.id || au.id === user.id)
      ) || null;
      const _lastLat = Number(_self?.current_latitude);
      const _lastLng = Number(_self?.current_longitude);
      const _gpsAt = _self?.location_updated_at ? Date.parse(String(_self.location_updated_at)) : NaN;
      const _gpsFresh = Number.isFinite(_gpsAt) && Date.now() - _gpsAt < 15 * 60 * 1000;
      if (Number.isFinite(_lastLat) && Number.isFinite(_lastLng) && _gpsFresh) {
        const _todayEdmontonBoot = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Edmonton' });
        arrivalTimeDetector
          .checkImmediateArrival(_lastLat, _lastLng, user.id, _todayEdmontonBoot)
          .then(() => { this._bootArrivalChecked = true; })
          .catch((bErr) => console.warn('⚠️ [LocationTracker] Boot last-known-position arrival check failed:', bErr?.message));
        console.log('[LocationTracker] boot arrival fast path: checking last uploaded GPS position for immediate arrival stamp');
      } else if (!_gpsFresh) {
        console.log('[LocationTracker] boot arrival fast path: last uploaded GPS is stale/off — waiting for first live fix');
      }
    } catch (bootErr) {
      console.warn('[LocationTracker] boot arrival fast path failed:', bootErr?.message);
    }

    // Set delivery date for arrival tracking
    if (deliveryDate) {
      this.currentDeliveryDate = deliveryDate;
    }

    const userName = user.user_name || user.full_name || 'Unknown';
    const userIdLast4 = user.id ? user.id.slice(-4) : '????';


    this.locationProvider = getLocationProvider();

    if (!this.locationProvider.isAvailable()) {
      throw new Error('Location services are not available on this device');
    }

    if (!navigator.onLine) {
      throw new Error('Device is offline. Please check your internet connection.');
    }

    this.currentUser = user;
    // Capture roles so _isDispatcherOrAdminOnly() works throughout tracking
    this.userRoles = Array.isArray(user.app_roles) ? user.app_roles : [];

    // CRITICAL: Check if this is the primary device BEFORE starting GPS
    try {
      const currentDevice = await getCurrentDevice(user.id);
      // CRITICAL: null device record (not registered yet) means this is the only/primary device.
      // Match the same logic used in DriverLocationMarkers: null → primary, inactive → not primary.
      // CRITICAL: Only devices explicitly set as is_primary_tracker=true in the DB are primary.
      // Unregistered devices (null) are NOT primary — they have no UserDevice record at all.
      this.isPrimaryDevice = currentDevice !== null && currentDevice?.status !== 'inactive' && currentDevice?.is_primary_tracker === true;

      this._currentDeviceName = currentDevice?.device_name || 'Unknown';
    } catch (error) {
      console.error('❌ [LocationTracker] Device check FAILED - aborting GPS start:', error.message);
      throw new Error('Failed to verify device status. Please try again.');
    }
    
    // Get or find AppUser ID
    if (user.appUserId) {
      this.appUserId = user.appUserId;
    } else {
      try {
        const appUsers = await base44.entities.AppUser.filter({ user_id: user.id });
        if (appUsers && appUsers.length > 0) {
          this.appUserId = appUsers[0].id;
        } else {
          throw new Error('User profile not properly configured. Please contact support.');
        }
      } catch (error) {
        throw new Error('Failed to load user profile. Please try again.');
      }
    }
    
    this.failedUpdateCount = 0;
    this.backoffTime = 0;
    this.lastCoordinateUpdate = 0;
    this.lastBreadcrumbSavedAt = 0;

    // Breadcrumb tracking
    this.lastBreadcrumbPosition = null;
    this.minBreadcrumbDistance = 100; // 100 meters

    // CRITICAL: Only the primary device writes duty segments to DriverDailyActivity.
    // Non-primary devices (e.g. a tablet viewing the dashboard) must NOT open/close
    // segments — doing so creates duplicate segments that inflate the time-on-duty
    // stat (e.g. tablet shows 33h vs phone's 3h because both opened segments).
    if (this.isPrimaryDevice && !liveDistanceTracker.isTracking) {
      liveDistanceTracker.start(user).catch(e => console.warn('⚠️ [LocationTracker] liveDistanceTracker.start failed:', e?.message));
    }

    // Test GPS capabilities
    const capabilities = await this.checkGPSCapabilities();
    if (!capabilities.hasGeolocation) {
      throw new Error('GPS is not available on this device');
    }
    
    if (!capabilities.hasHighAccuracy) {
      console.warn('⚠️ GPS accuracy may be limited on this device');
    }

    // CRITICAL: Non-primary devices must not start GPS tracking at all.
    // Abort here so no watchPosition, no heartbeat interval, and no DB writes ever happen.
    if (!this.isPrimaryDevice) {
      // Safety: Stop any lingering native foreground service from a previous session
      // where this device may have been primary. The CapGo singleton persists across
      // app restarts — if the service was started before and never explicitly stopped
      // (e.g. app killed while on_duty), it keeps delivering GPS callbacks that could
      // leak location data. Force-stop it here.
      try {
        const { BackgroundGeolocation } = await import('./locationProviders/capacitorRuntime');
        if (BackgroundGeolocation?.stop) {
          await BackgroundGeolocation.stop();
        }
      } catch (_) { /* not native or already stopped */ }
      return;
    }

    // Stamp the window global so useDriverLocationSync can immediately treat this
    // as a primary device even if Dashboard's async DB lookup hasn't resolved yet.
    // This prevents GPS ticks from silently bypassing the map-follow trigger during
    // the first few seconds after the tracker starts.
    if (typeof window !== 'undefined') window.__isPrimaryDevice = true;

    // DISPATCHER / ADMIN ONLY: Skip GPS entirely — just send a timestamp heartbeat once per minute.
    if (this._isDispatcherOrAdminOnly()) {
      await this._startDispatcherHeartbeat();
      return;
    }

    this._gpsExpected = true;
    this._emitGpsHealth('searching', { source: this.locationProvider?.name || 'web' });

    return new Promise(async (resolve, reject) => {
      try {
        const providerName = (this.locationProvider?.name || 'web').toUpperCase();

        this.watchId = await this.locationProvider.watchPosition(
          async (position) => {
            if (!this.isTracking) {
              this.isTracking = true;


              // STALE FIX GATE: the first callback after an app restart is the
              // prime suspect for an OS-cached lastKnownLocation from an earlier
              // point in the day — never write it to the location DB. The watch
              // continues; the first REAL fix writes the true position.
              if (this._isStaleFix(position)) {
                console.warn(`🍞 [LocationTracker] First GPS fix after start was stale (${Math.round((Date.now() - Number(position.timestamp)) / 1000)}s old) — location DB write skipped`);
              } else {
                await this.updateLocationInDatabase(
                  position.coords.latitude,
                  position.coords.longitude,
                  position.coords.accuracy,
                  true,
                  false,
                  true
                );
              }

              resolve();
              return;
            }

            await this.handleLocationSuccess(position);
          },
          (error) => {
            console.error('❌ watchPosition error callback triggered:', error);
            const result = this.handleLocationError(error);

            if (!this.isTracking) {
              reject(result);
            }
          },
          (() => {
            const startOpts = {
              enableHighAccuracy: true,
              timeout: 30000,
              maximumAge: 0,
              requestPermissions: true,
              // CRITICAL: @capgo/background-geolocation reads "minIntervalMs" (NOT "interval")
              // to set the native LocationManager polling interval. This controls BOTH
              // the GPS hardware firing rate AND the native POST throttle (shouldPost).
              //
              // Sep 18 2026 battery work: fixes every 1s were the #1 battery drain
              // (GPS hardware duty cycle + a native HTTP POST every second whose
              // radio wakeups keep the cellular modem out of sleep). 5s fixes cut
              // GPS duty cycle ~80% and POSTs 5x; the server only writes every 15s
              // anyway (nativeLocationUpdate throttle + the 15s JS upload gate).
              //
              // OWNER DIRECTIVE Oct 22 2026 (evening follow-up): raw-GPS blue dot
              // (interpolation retired) trails the driver by up to one fix
              // interval. Owner: GPS antenna fixes faster than 1/s, so the dot
              // should move at 1s cadence — minIntervalMs 2000 -> 1000 and
              // distanceFilter 10m -> 5m (at 10m, sub-36km/h driving starved the
              // 1s stream; 5m keeps 1s fixes down to ~18km/h). Server writes stay
              // 15s-throttled (server-side gate in nativeLocationUpdate); parked
              // cars still deliver ZERO fixes (distanceFilter). Battery cost of
              // the 1s duty cycle accepted by owner for display freshness.
              //
              // 10m distanceFilter: while parked (stores, lights, home) the plugin
              // delivers NO fixes at all — stationary time stops costing battery.
              // At city speed 10m elapses in <1s, so the 2s interval dominates
              // while moving.
              //
              // The driver's own blue dot now shows the RAW fix (quick ~0.8s glide
              // per fix — LiveDriverLocationMarker raw mode), so display freshness
              // == hardware freshness: ~2s worst case, ~1s average.
              distanceFilter: 5,
              minIntervalMs: 1000,
              backgroundTitle: 'RxDeliver location tracking',
              backgroundMessage: 'Tracking delivery location in the background.'
            };

            // ── NATIVE BACKGROUND GPS POST ──────────────────────────────────────
            // Configure the plugin to POST location updates directly from native
            // code to our backend function, bypassing the WebView entirely. This
            // is the fix for "driver location not updating while app is minimized":
            // when Android throttles/suspends the WebView's JS execution, the
            // native foreground service continues making HTTP requests on its own.
            //
            // The plugin persists these headers on Android (START_STICKY), so even
            // after the OS kills and restarts the app process, the foreground
            // service resumes POSTs with the stored URL + headers.
            try {
              const accessToken = localStorage.getItem('base44_access_token') || localStorage.getItem('token');
              const { serverUrl, appId } = appParams;
              if (accessToken && serverUrl && appId && this.appUserId) {
                const baseUrl = serverUrl.replace(/\/$/, '');
                startOpts.url = `${baseUrl}/api/apps/${appId}/functions/nativeLocationUpdate`;
                startOpts.headers = {
                  'Authorization': `Bearer ${accessToken}`,
                  'X-AppUser-Id': this.appUserId,
                };
              } else {
                console.warn('⚠️ [LocationTracker] Missing token/serverUrl/appId — native POST disabled, falling back to JS-only uploads');
              }
            } catch (cfgErr) {
              console.warn('⚠️ [LocationTracker] Native POST config failed:', cfgErr?.message);
            }

            return startOpts;
          })()
        );

        const useNativeBackgroundWatcher = this.locationProvider?.backgroundCapable === true;

        // CRITICAL: ALWAYS start the 15s heartbeat setInterval, even when the native
        // background watcher is active. When the app is backgrounded, Android throttles
        // the WebView's JS execution — native plugin callbacks (call.resolve()) are
        // queued and not delivered until the WebView resumes. The setInterval heartbeat
        // is also throttled (to ~1/min) but NOT killed, so it provides a critical
        // fallback that ensures at least one coordinate + timestamp upload per minute
        // even when the native→JS bridge is suspended.
        //
        // When the app is in the foreground, both paths fire but the 15s upload gate
        // in updateLocationInDatabase deduplicates them — whichever arrives first
        // within the 15s window wins, the other is suppressed.
        this._clearHeartbeat(); // Guard: ensure no stale interval before starting a new one
        this.heartbeatInterval = setInterval(async () => {
          if (!this.isTracking || this._heartbeatTickInFlight) return;
          this._heartbeatTickInFlight = true;
          try {
            // When native background watcher is active, getCurrentPosition returns
            // the last known position from the native service (no new GPS fix needed).
            // When web-only, it requests a fresh GPS fix from the antenna.
            const freshPos = await this._requestSharedFix({
              enableHighAccuracy: true,
              timeout: 8000,
              maximumAge: useNativeBackgroundWatcher ? 15000 : 0,
              requestPermissions: false
            });
            this.lastPosition = {
              latitude: freshPos.coords.latitude,
              longitude: freshPos.coords.longitude,
              accuracy: freshPos.coords.accuracy
            };
            this._pendingEventUpdate = false;
            await this.updateLocationInDatabase(
              freshPos.coords.latitude,
              freshPos.coords.longitude,
              freshPos.coords.accuracy,
              false,
              false,
              this.isPrimaryDevice
            );
          } catch (err) {
            // Even if GPS fails, upload a timestamp-only update so the marker
            // stays "fresh" and doesn't show as stale to dispatchers.
            if (this.isPrimaryDevice && this.appUserId && connectionMonitor.canAttemptNetwork()) {
              try {
                const nowISO = getLocalTimestamp();
                await base44.entities.AppUser.update(this.appUserId, { location_updated_at: nowISO });
              } catch (e) {
                console.warn(`⚠️ [${providerName} PROVIDER] Timestamp heartbeat failed:`, e?.message);
              }
            }
          } finally {
            this._heartbeatTickInFlight = false;
          }
        }, this.updateInterval);

        // Independent 5s breadcrumb collection timer — always grabs a fresh GPS fix
        if (this.breadcrumbInterval) {
          clearInterval(this.breadcrumbInterval);
          this.breadcrumbInterval = null;
        }
        this.breadcrumbInterval = setInterval(async () => {
          if (!this.isTracking || !this._isBreadcrumbStatusActive()) return;
          try {
            // Backoff-aware: a dropped lock no longer logs a row every 5s.
            const freshPos = await this._breadcrumbFixWithBackoff();
            if (!freshPos?.coords) {
              this._emitGpsHealth('lost', { error: 'GPS fix unavailable' });
              return;
            }
            // Keep lastPosition in sync so watchPosition callbacks have a recent baseline
            this.lastPosition = {
              latitude: freshPos.coords.latitude,
              longitude: freshPos.coords.longitude,
              accuracy: freshPos.coords.accuracy
            };
            await this.collectBreadcrumb(
              freshPos.coords.latitude,
              freshPos.coords.longitude,
              Date.now(),
              freshPos.coords.accuracy
            );
          } catch (e) {
            console.warn('⚠️ [Breadcrumb Timer] Fresh GPS fix failed:', e?.message);
            this._emitGpsHealth('lost', { error: e?.message || 'GPS fix unavailable' });
          }
        }, this.breadcrumbSaveInterval);

        // ── BREADCRUMB WATCHDOG (FALLBACK SAFETY NET) ──────────────────────────
        // A second 3s timer that checks if breadcrumbs are actually being collected.
        // If the last breadcrumb was >7s ago while on_duty, force a fresh GPS fix
        // and collect. This catches:
        //   1. setInterval throttling by Android Chrome (interval fires at 1/min)
        //   2. watchPosition callback suppression during heavy main-thread activity
        //   3. GPS re-acquisition delays after backgrounding
        // Two independent timers are more resilient than one — if either fires
        // and collects a breadcrumb, the watchdog resets its deadline.
        if (this.breadcrumbWatchdog) {
          clearInterval(this.breadcrumbWatchdog);
          this.breadcrumbWatchdog = null;
        }
        this.breadcrumbWatchdog = setInterval(async () => {
          if (!this.isTracking || !this._isBreadcrumbStatusActive()) return;
          const now = Date.now();
          // OWNER FIX (Dec 1 2026): Sharuk's phone logged a gap of
          // 1,796,140,329s (57 years). The reference timestamp was never set, so
          // the subtraction ran against 0 and reported the whole epoch as a
          // "gap". Only a real, sane reference may produce a gap: unset, zero,
          // future (clock skew) or older than 6h all mean "no usable reference",
          // which seeds the timer and forces ONE fix without pretending it is a
          // gap of any length.
          const _lastCrumbAt = Number(this.lastBreadcrumbTickAt || this.lastBreadcrumbSavedAt || 0);
          const _rawGap = _lastCrumbAt > 0 ? now - _lastCrumbAt : NaN;
          const _gapSane = Number.isFinite(_rawGap) && _rawGap >= 0 && _rawGap <= 6 * 60 * 60 * 1000;
          const timeSinceLastCrumb = _gapSane ? _rawGap : null;
          if (timeSinceLastCrumb === null || timeSinceLastCrumb > 7000) {
            // While the lock is known to be down, the gap warning is the same
            // condition the collector already reported once — stay quiet.
            const _lockDown = Date.now() < Number(this._breadcrumbFixCooldownUntil || 0);
            if (!_lockDown) {
              console.warn(timeSinceLastCrumb === null
                ? '🍞 [Breadcrumb Watchdog] No usable breadcrumb timestamp (unset or clock-skewed) — forcing one fresh fix and seeding the timer.'
                : `🍞 [Breadcrumb Watchdog] Gap detected — ${Math.round(timeSinceLastCrumb / 1000)}s since last breadcrumb. Forcing fresh GPS fix.`);
            }
            try {
              const freshPos = await this._breadcrumbFixWithBackoff();
              if (!freshPos?.coords) {
                this._emitGpsHealth('lost', { error: 'GPS fix unavailable' });
                return;
              }
              this.lastPosition = {
                latitude: freshPos.coords.latitude,
                longitude: freshPos.coords.longitude,
                accuracy: freshPos.coords.accuracy
              };
              // Reset the gate so collectBreadcrumb doesn't skip it
              this.lastBreadcrumbSavedAt = 0;
              await this.collectBreadcrumb(freshPos.coords.latitude, freshPos.coords.longitude, now, freshPos.coords.accuracy);
              // Seed the watchdog reference with a REAL timestamp so a missing
              // one can never turn into an epoch-sized "gap" again.
              this.lastBreadcrumbTickAt = now;
            } catch (e) {
              console.warn('🍞 [Breadcrumb Watchdog] Force fix failed:', e?.message);
            }
          }
        }, 5000); // watchdog re-check only; it still acts only when the last crumb is >7s old


        // ── Token-watch interval ──────────────────────────────────────────
        // The Base44 SDK refreshes access tokens internally via axios interceptors.
        // When the token in localStorage changes, we must update the native POST
        // headers so the @capgo foreground service keeps authenticating after the
        // old token expires. This is critical for background GPS: if the token
        // rotates while the app is backgrounded and the JS heartbeat is throttled,
        // the native POSTs would silently fail with 401 until the app foregrounds.
        if (useNativeBackgroundWatcher && !this._tokenWatchInterval) {
          this._lastTokenUsed = localStorage.getItem('base44_access_token') || localStorage.getItem('token');
          this._tokenWatchInterval = setInterval(() => {
            if (!this.isTracking) return;
            const currentToken = localStorage.getItem('base44_access_token') || localStorage.getItem('token');
            if (currentToken && currentToken !== this._lastTokenUsed) {
              this._lastTokenUsed = currentToken;
              this.updateNativePostHeaders().catch(() => {});
            }
          }, 60000); // Check every 60s
        }
      } catch (error) {
        console.error('❌ Failed to start location provider:', error);
        reject(this.handleLocationError(error));
      }
    });
  }

  /**
   * Update the Authorization header used by the native background GPS POST.
   * Call this after the user's auth token refreshes (e.g., after re-login,
   * token rotation, or page reload with a new session).
   *
   * The @capgo/background-geolocation plugin persists headers on Android,
   * so this update survives process death (START_STICKY restart).
   */
  async updateNativePostHeaders() {
    try {
      const { BackgroundGeolocation } = await import('./locationProviders/capacitorRuntime');
      if (!BackgroundGeolocation?.updateHeaders) return;

      const accessToken = localStorage.getItem('base44_access_token') || localStorage.getItem('token');
      if (!accessToken || !this.appUserId) return;

      await BackgroundGeolocation.updateHeaders({
        headers: {
          'Authorization': `Bearer ${accessToken}`,
          'X-AppUser-Id': this.appUserId,
        }
      });
    } catch (e) {
      console.warn('⚠️ [LocationTracker] Failed to update native POST headers:', e?.message);
    }
  }

  stopTracking() {
    this._gpsExpected = false;
    if (this._stopSettleTimer) { clearTimeout(this._stopSettleTimer); this._stopSettleTimer = null; }
    this._stopSettleCount = 0;
    this.isBreadcrumbSlowed = false;
    this._breadcrumbSuppressedStopId = null;
    this._breadcrumbSuppressedTarget = null;
    this._emitGpsHealth('disabled');
    // Stop native off-duty Foreground Service watcher if active
    if (this._nativeOffDutyWatcher && this.nativeWatchId != null) {
      const offDutyId = this.nativeWatchId;
      this.nativeWatchId = null;
      this._nativeOffDutyWatcher = false;
      const provider = getLocationProvider();
      Promise.resolve(provider?.clearWatch?.(offDutyId)).catch(() => {});
    }
    if (this.watchId !== null) {
      const activeWatchId = this.watchId;
      this.watchId = null;
      Promise.resolve(this.locationProvider?.clearWatch(activeWatchId)).catch((error) => {
        console.warn('⚠️ [LocationTracker] Failed to clear location watch:', error?.message || error);
      });
    }
    this._clearHeartbeat();
    // Stop the token-watch interval
    if (this._tokenWatchInterval) {
      clearInterval(this._tokenWatchInterval);
      this._tokenWatchInterval = null;
      this._lastTokenUsed = null;
    }
    if (this.breadcrumbInterval) {
      clearInterval(this.breadcrumbInterval);
      this.breadcrumbInterval = null;
    }
    if (this.breadcrumbWatchdog) {
      clearInterval(this.breadcrumbWatchdog);
      this.breadcrumbWatchdog = null;
    }
    if (this._atStopBreadcrumbInterval) {
      clearInterval(this._atStopBreadcrumbInterval);
      this._atStopBreadcrumbInterval = null;
    }
    this.isBreadcrumbSlowed = false;
    this.isTracking = false;
    this._webOnlyMode = false;
    this._nativeOffDutyWatcher = false;
    // ── Idle kill cleanup ──
    this._stopIdleKillTimer();
    this._teardownWebOnlyVisibilityHandler();
    this._offDutyBackgroundedAt = null;
    this._idleKillLastPosition = null;
    this.nativeWatchId = null;
    this._dispatcherHeartbeatMode = false;
    this.isPrimaryDevice = false;
    this.userRoles = [];
    this.lastPosition = null;
    this.lastUpdate = 0;
    this.lastCoordinateUpdate = 0;
    this.lastTimestampUpdate = 0;
    this.currentUser = null;
    this.appUserId = null;
    this.failedUpdateCount = 0;
    this.backoffTime = 0;
    this.currentDeliveryDate = null;
    this.lastBreadcrumbPosition = null;
    this.lastBreadcrumbSavedAt = 0;
    this.lastBreadcrumbTickAt = 0;
    this._breadcrumbFixBuffer = [];
    this._lastCommittedCrumb = null;
    this.lastEtaRefreshPosition = null;
    this.lastEtaRefreshAt = 0;
    this.lastHeartbeatAt = 0;
    this.lastFocusLostAt = 0;

        // ── Idle Kill System (Part C) ──
        // Force-close app after extended background + off-duty idle
        this._offDutyBackgroundedAt = null;
        this._idleKillInterval = null;
        this._idleKillLastPosition = null;
        this._webOnlyVisibilityHandler = null;
    
    // Clear arrival detection state
    arrivalTimeDetector.clearRecordedArrivals();

    // Stop liveDistanceTracker (closes any open duty segment)
    if (liveDistanceTracker.isTracking) {
      liveDistanceTracker.stop();
    }
  }

  /**
   * Upgrade from web-only (off-duty heartbeat) to full tracking (on_duty/on_break).
   * Stops the lightweight interval and starts the full watchPosition + heartbeat.
   */
  async upgradeToFullTracking(user, deliveryDate = null) {
    if (this._webOnlyMode) {
      // Stop the web-only heartbeat but preserve lastPosition and appUserId
      this._clearHeartbeat();
      // ── Idle kill cleanup — driver going on duty, cancel any pending kill ──
      this._stopIdleKillTimer();
      this._teardownWebOnlyVisibilityHandler();
      this._offDutyBackgroundedAt = null;
      this._idleKillLastPosition = null;
      this.isTracking = false;
      this._webOnlyMode = false;
    }
    await this.startTracking(user, deliveryDate);
  }

  async restartTracking(user, deliveryDate = null) {
    this.stopTracking();
    await new Promise(resolve => setTimeout(resolve, 500));
    
    try {
      await this.startTracking(user, deliveryDate);
    } catch (error) {
      console.error('❌ Failed to restart tracking:', error);
      throw error;
    }
  }

  /**
   * Toggle location sharing visibility
   * CRITICAL: This ONLY toggles location_tracking_enabled flag (visibility control)
   * It does NOT start/stop GPS tracking - that's handled by Dashboard auto-start
   * Primary mobile devices always track GPS, this just controls if others can see it
   */
  async toggleLocationSharing(user) {
    const newStatus = !user?.location_tracking_enabled;

    try {
      if (!navigator.onLine) {
        throw new Error('Device is offline. Please check your internet connection.');
      }

      // Get or find AppUser ID
      let appUserId = user.appUserId;
      if (!appUserId) {
        const appUsers = await base44.entities.AppUser.filter({ user_id: user.id });
        if (appUsers && appUsers.length > 0) {
          appUserId = appUsers[0].id;
        } else {
          throw new Error('User profile not found. Please contact support.');
        }
      }

      if (newStatus) {
        // TURNING ON: Make location visible to other drivers
        await base44.entities.AppUser.update(appUserId, {
          location_tracking_enabled: true
        });

        // Signal location tracker for immediate GPS upload
        this.signalLocationSharingToggle(true);

        return true;
      } else {
        // TURNING OFF: Hide location from other drivers only
        await base44.entities.AppUser.update(appUserId, {
          location_tracking_enabled: false
          // Keep coordinates and location_updated_at intact for stale marker display
        });

        // Signal location tracker
        this.signalLocationSharingToggle(false);

        if (this.currentUser) {
          this.currentUser.location_tracking_enabled = false;
        }

        window.dispatchEvent(new CustomEvent('driverLocationVisibilityChanged', {
          detail: { userId: user.id, visible: false }
        }));

        return false;
      }
    } catch (error) {
      console.error('❌ Failed to toggle location sharing:', error);
      throw error;
    }
  }

  /**
   * Calculate distance between two coordinates in meters (Haversine)
   */
  calculateDistanceInMeters(lat1, lon1, lat2, lon2) {
    return calculateDistanceInMeters(lat1, lon1, lat2, lon2);
  }

  /**
    * Collect GPS breadcrumbs (offline-first strategy)
    * CRITICAL: Only saves if driver is on duty or on break (never off duty / online)
    * Stores [lat, lng, timestamp_ms] in offline DB, associated with driver_id
    */
  async clearStalePendingBreadcrumbs() {
    this.lastBreadcrumbPosition = null;
  }

  async collectBreadcrumb(latitude, longitude, timestamp, accuracy = null) {
    if (!this._isBreadcrumbStatusActive() || !this.appUserId || !this.currentUser?.id) {
      return;
    }

    // When at a stop, only the explicit 60s at-stop interval should collect crumbs.
    // watchPosition and the watchdog should be suppressed.
    if (this.isBreadcrumbSlowed) {
      return;
    }

    // ── Accuracy gate (conservative, ≥ gate m dropped) ──────────────────────
    // Keeps multipath / low-confidence fixes out of the chain-commit buffer.
    // Tunable via Winter Mode (breadcrumb_accuracy_gate_m, default 100m).
    if (shouldDropByAccuracy(accuracy)) {
      return;
    }

    // Drop Null Island / invalid fixes before they enter the buffer.
    if (Math.abs(latitude) < 0.0001 && Math.abs(longitude) < 0.0001) {
      return;
    }

    // ── GAP DETECTION (diagnostic) ──────────────────────────────────────────
    // Log gaps >10s between consecutive watchPosition fixes. Common causes:
    // app backgrounding, main-thread blocking, GPS re-acquisition, or OS
    // setInterval throttling. Measured on the raw fix cadence (not commits).
    if (this.lastBreadcrumbTickAt > 0) {
      const gapMs = timestamp - this.lastBreadcrumbTickAt;
      if (gapMs > 10000) {
        console.warn(`🍞 [Breadcrumb Gap] ${Math.round(gapMs / 1000)}s gap detected between breadcrumbs. Last: ${new Date(this.lastBreadcrumbTickAt).toISOString()}, Now: ${new Date(timestamp).toISOString()}`);
      }
    }
    // A real GPS fix was observed this tick — keep the watchdog calm.
    this.lastBreadcrumbTickAt = timestamp;

    // ── Buffer every ~1s watchPosition fix ──────────────────────────────────
    // The 5s gate below decides when to run the chain-commit selection over
    // this buffer. Fixes that arrive between ticks accumulate here so the
    // chain walk has the intermediate points it needs to keep committed
    // crumb-to-crumb distances < 250m on highway sections.
    this._breadcrumbFixBuffer.push({ lat: latitude, lng: longitude, ts: timestamp });

    // 5s gate — only run the chain-commit selection once per tick window.
    if (this.lastBreadcrumbSavedAt && timestamp - this.lastBreadcrumbSavedAt < this.breadcrumbSaveInterval) {
      return;
    }

    // ── Resolve the last committed crumb (session-resume aware) ─────────────
    let lastCommitted = this._lastCommittedCrumb;
    if (!lastCommitted && this.currentUser?.id && this.currentDeliveryDate) {
      lastCommitted = getLastCommittedCrumb(this.currentUser.id, this.currentDeliveryDate);
      if (lastCommitted) this._lastCommittedCrumb = lastCommitted;
    }
    // Monotonic time source for the chain commit (owner rule Nov 9 2026).
    if (lastCommitted?.ts) this._lastCommittedCrumbTs = Number(lastCommitted.ts) || 0;
    if (this._lastCommittedCrumbTs && lastCommitted && !lastCommitted.ts) {
      lastCommitted = { ...lastCommitted, ts: this._lastCommittedCrumbTs };
    }

    // ── Conditional chain-commit (250m) ─────────────────────────────────────
    // Walk the buffered fixes and commit the furthest one strictly < 250m
    // from the last committed crumb, carrying the rest forward. When no
    // buffered fix is within the cap (genuine outage), force-commit the
    // latest fix and mark it as an outage point.
    const { commit, carryForward } = selectChainCommitPoint(this._breadcrumbFixBuffer, lastCommitted);
    this._breadcrumbFixBuffer = carryForward;

    if (!commit) {
      return;
    }

    if (this._breadcrumbWriteInFlight) return;
    this._breadcrumbWriteInFlight = true;

    try {
      const result = await collectBreadcrumbForTracker({
        driverStatus: this.driverStatus,
        appUserId: this.appUserId,
        currentUser: this.currentUser,
        currentDeliveryDate: this.currentDeliveryDate,
        latitude: commit.lat,
        longitude: commit.lng,
        timestamp: commit.ts,
        outage: commit.outage === true,
      });

      if (!result) {
        return;
      }

      if (result.deduped) {
        // Selected commit was within the stationary dedup radius — not stored.
        // Keep the carryForward buffer; don't advance the 5s gate so the next
        // tick re-evaluates as soon as the driver moves past the dedup radius.
        return;
      }

      this._lastCommittedCrumb = { lat: commit.lat, lng: commit.lng, ts: commit.ts };
      this._lastCommittedCrumbTs = Number(commit.ts) || this._lastCommittedCrumbTs;
      this.lastBreadcrumbPosition = { latitude: commit.lat, longitude: commit.lng, timestamp: commit.ts };
      this.lastBreadcrumbSavedAt = timestamp;
    } catch (error) {
      console.warn(`⚠️ [LocationTracker] Failed to collect breadcrumb:`, errorText(error));
    } finally {
      this._breadcrumbWriteInFlight = false;
    }
  }

  /**
   * Set current delivery date for arrival tracking
   * Call this from Dashboard when date changes
   */
  setDeliveryDate(deliveryDate) {
    // Clear the in-memory breadcrumb cache for the old date so the next breadcrumb
    // starts fresh from IDB for the new date (prevents stale trail from previous day).
    if (this.currentDeliveryDate && this.currentUser?.id && this.currentDeliveryDate !== deliveryDate) {
      clearBreadcrumbCache(this.currentUser.id, this.currentDeliveryDate);
      // Reset the chain-commit buffer + last-committed crumb for the new date so
      // the next breadcrumb starts a fresh chain (no stale cross-day references).
      this._breadcrumbFixBuffer = [];
      this._lastCommittedCrumb = null;
    }
    this.currentDeliveryDate = deliveryDate;
  }

  async refreshNow(options = {}) {
    if (!this.isTracking || !this.currentUser || !this.appUserId) return false;

    try {
      const position = await this._requestSharedFix({
        enableHighAccuracy: true,
        timeout: 5000,
        maximumAge: 0,
        requestPermissions: false
      });

      const latitude = position.coords.latitude;
      const longitude = position.coords.longitude;
      const accuracy = position.coords.accuracy;

      this.lastPosition = { latitude, longitude, accuracy };

      await this.updateLocationInDatabase(
        latitude,
        longitude,
        accuracy,
        true,
        false,
        this.isPrimaryDevice
      );

      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('driverLocationFocusRefresh', {
          detail: {
            userId: this.currentUser?.id,
            latitude,
            longitude,
            accuracy,
            source: options.source || 'focus'
          }
        }));
      }

      return true;
    } catch (error) {
      console.warn('⚠️ [LocationTracker] Immediate refresh failed:', error?.message || error);
      return false;
    }
  }

  /**
   * Restart the live foreground service so the antenna re-locks after a silence
   * gap. Deliberate, gated stop/start — NOT the accidental duplicate start that
   * used to throw ALREADY_STARTED.
   */
  async _kickLiveWatch() {
    try {
      if (typeof this.locationProvider?.kick === 'function') {
        const ok = await this.locationProvider.kick();
        console.log(`📍 [LocationTracker] watch kick: ${ok ? 'service restarted' : 'no-op'}`);
        return ok;
      }
    } catch (e) {
      console.warn('📍 [LocationTracker] watch kick failed:', e?.message);
    }
    return false;
  }

  /**
   * FOREGROUND-RESUME FRESH FIX (owner fix Nov 14 2026).
   *
   * The hourly digest showed 13 breadcrumb gaps on one device, worst 11.5 min,
   * plus 6 stale fixes dropped and 12 deviation regens that flowed from them.
   * Cause: on resume we asked the antenna for a fix through the normal path,
   * which either lost to the live stream or was answered with an OS-cached
   * (stale) position that the stale-fix gate then DROPPED — so nothing was
   * committed and the gap stayed open.
   *
   * This acquires a REAL fix before the next watchPosition tick is accepted:
   *   1. Take the next streamed fix if the stream is still delivering (fast).
   *   2. Otherwise KICK the foreground service (one gated stop/start) to force
   *      the antenna to re-lock, then wait for the fix it produces.
   *   3. No live watch at all (web / off duty) → plain one-shot request.
   * Returns a flat { latitude, longitude, accuracy } or null. Never throws, so
   * the resume path always continues to the timer resets below.
   */
  async _acquireResumeFix() {
    const sinceAt = Number(this._lastFixAt) || 0;

    if (this._hasLiveWatch()) {
      const streamed = await this._awaitWatchFix(sinceAt, 1500);
      if (streamed) return streamed;

      // Stream is silent — kick the service and wait for a genuine fix.
      const kicked = await this._kickLiveWatch();
      const afterKick = await this._awaitWatchFix(Date.now(), kicked ? 8000 : 3000);
      if (afterKick) return afterKick;
      console.warn('📍 [LocationTracker] Resume fix: stream silent after kick, falling back to cached position');
    }

    try {
      const pos = await this._requestSharedFix({
        enableHighAccuracy: true,
        timeout: 7000,
        maximumAge: 0,
        requestPermissions: false,
        forceAntenna: true
      });
      const c = pos?.coords;
      if (c && Number.isFinite(c.latitude) && Number.isFinite(c.longitude)) {
        return { latitude: c.latitude, longitude: c.longitude, accuracy: c.accuracy };
      }
    } catch (e) {
      console.warn('📍 [LocationTracker] Resume fix: one-shot failed:', e?.message);
    }
    return null;
  }

  /**
   * Called when the app returns to focus after being away long enough to potentially stale out.
   * 1. Immediately acquires a fresh GPS fix and uploads it.
   * 2. Resets the breadcrumb timer so the next 5s tick fires with a valid position.
   * 3. If away > 30s, fires a global event so the offline DB can resync deliveries.
   */
  async _resumeAfterAbsence(awayDurationMs = 0) {
    // Single fresh GPS acquisition from the hardware antenna.
    // We do ONE getCurrentPosition and use those coords for BOTH:
    //   (a) updating the driver's live location in AppUser (via updateLocationInDatabase)
    //   (b) saving an immediate breadcrumb (bypassing the interval gate via lastBreadcrumbSavedAt reset)
    // This ensures both the blue dot and the breadcrumb polyline jump to the real current
    // position instead of the stale pre-background position.
    try {
      // Owner fix Nov 14 2026: acquire a REAL fix before accepting the next watch
      // tick (see _acquireResumeFix). A null result keeps the old behaviour of
      // leaving lastPosition alone instead of writing back a fixed-over value.
      const resumeFix = await this._acquireResumeFix();
      if (!resumeFix) throw new Error('no resume fix available');

      const { latitude, longitude, accuracy } = resumeFix;
      const now = Date.now();


      // (a) Update lastPosition so everything downstream has current coords
      this.lastPosition = { latitude, longitude, accuracy };

      // (b) Upload to AppUser.current_latitude/longitude — updates live location dot
      await this.updateLocationInDatabase(
        latitude,
        longitude,
        accuracy,
        true,   // forceUpdate — bypass 15s upload gate
        false,
        this.isPrimaryDevice
      );

      // (c) Dispatch driverLocationFocusRefresh so StopCard range checks fire immediately
      window.dispatchEvent(new CustomEvent('driverLocationFocusRefresh', {
        detail: {
          userId: this.currentUser?.id,
          latitude,
          longitude,
          accuracy,
          source: 'resume'
        }
      }));

      // (c1) Dispatch driverPositionUpdated so the map marker (useDriverLocationSync)
      //      snaps to the fresh GPS position instantly on foreground return — don't
      //      wait ~1s for the next watchPosition callback.
      window.dispatchEvent(new CustomEvent('driverPositionUpdated', {
        detail: {
          userId: this.currentUser?.id,
          latitude,
          longitude,
          accuracy,
          timestamp: getLocalTimestamp(),
          source: 'resume'
        }
      }));

      // (c2) Immediate arrival check — driver may have navigated here via Google Maps and
      // returned to the app already parked at their next stop. The standard 30s-stationary
      // flow in processLocationUpdate won't trigger because the timer starts fresh on resume.
      // checkImmediateArrival fires instantly: isNextDelivery === true AND within 100m.
      // Derive today's date inline (Edmonton timezone) — do NOT rely on this.currentDeliveryDate.
      if (this.driverStatus === 'on_duty' && this.currentUser?.id) {
        const _resumeDate = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Edmonton' });
        arrivalTimeDetector.checkImmediateArrival(
          latitude,
          longitude,
          this.currentUser.id,
          _resumeDate
        ).catch(err => {
          console.warn('⚠️ [LocationTracker] Immediate arrival check failed on resume:', err?.message);
        });
      }

      // (d) Save an immediate breadcrumb at the fresh position.
      //     Reset the gate first so collectBreadcrumb doesn't skip it.
      this.lastBreadcrumbSavedAt = 0;
      await this.collectBreadcrumb(latitude, longitude, now, accuracy);

    } catch (err) {
      console.warn('⚠️ [LocationTracker] Resume GPS fix failed:', err?.message);
        this._emitGpsHealth('lost', { error: err?.message || 'GPS fix unavailable' });
      // Even if the fix fails, still reset breadcrumb timer so the next interval tick tries again
    }

    // (e) Reset + restart both the breadcrumb interval AND the 15s heartbeat interval.
    //     Both can be killed by Android Chrome's background timer throttling.
    if (this.breadcrumbInterval) {
      clearInterval(this.breadcrumbInterval);
      this.breadcrumbInterval = null;
    }
    this.breadcrumbInterval = setInterval(async () => {
      if (!this.isTracking || !this._isBreadcrumbStatusActive()) return;
      try {
        const freshPos = await this._requestSharedFix({
          enableHighAccuracy: true,
          timeout: 4000,
          maximumAge: 0,
          requestPermissions: false
        });
        this.lastPosition = {
          latitude: freshPos.coords.latitude,
          longitude: freshPos.coords.longitude,
          accuracy: freshPos.coords.accuracy
        };
        await this.collectBreadcrumb(freshPos.coords.latitude, freshPos.coords.longitude, Date.now(), freshPos.coords.accuracy);
      } catch (e) {
        console.warn('⚠️ [Breadcrumb Timer] GPS fix failed on interval tick:', e?.message);
        this._emitGpsHealth('lost', { error: e?.message || 'GPS fix unavailable' });
      }
    }, this.breadcrumbSaveInterval);

    // Also restart the 15s heartbeat (AppUser coordinate upload) — it can be killed too.
    // Only restart for web providers — native background providers manage their own interval.
    const isNativeProvider = this.locationProvider?.backgroundCapable === true;
    if (!isNativeProvider && !this._webOnlyMode && !this._dispatcherHeartbeatMode) {
      this._clearHeartbeat();
      const providerName = this.locationProvider?.name || 'web';
      this.heartbeatInterval = setInterval(async () => {
        if (!this.isTracking) return;
        try {
          const freshPos = await this._requestSharedFix({
            enableHighAccuracy: true,
            timeout: 8000,
            maximumAge: 0,
            requestPermissions: false
          });
          this.lastPosition = {
            latitude: freshPos.coords.latitude,
            longitude: freshPos.coords.longitude,
            accuracy: freshPos.coords.accuracy
          };
          this._pendingEventUpdate = false;
          await this.updateLocationInDatabase(
            freshPos.coords.latitude,
            freshPos.coords.longitude,
            freshPos.coords.accuracy,
            false,
            false,
            this.isPrimaryDevice
          );
        } catch (err) {
          console.warn(`⚠️ [${providerName} PROVIDER] Fresh GPS fix failed on resumed heartbeat:`, err?.message);
        }
      }, this.updateInterval);
    }


    // (f) Always signal useLiveBreadcrumbsSync to reload from DB so the polyline
    //     reflects the fresh breadcrumb immediately (not just on the next delivery event).
    window.dispatchEvent(new CustomEvent('driverResumedAfterAbsence', {
      detail: { awayDurationMs, userId: this.currentUser?.id }
    }));
  }

  getStatus() {
     return {
       isTracking: this.isTracking,
       driverStatus: this.driverStatus,
       lastUpdate: this.lastUpdate,
       lastSuccessfulUpdate: this.lastSuccessfulUpdate,
       lastCoordinateUpdate: this.lastCoordinateUpdate,
       lastLocation: this.lastPosition,
       hasPosition: this.lastPosition !== null,
       failedUpdateCount: this.failedUpdateCount,
       backoffTime: this.backoffTime,
       isOnline: navigator.onLine,
       deviceCapabilities: this.deviceCapabilities,
       providerName: this.locationProvider?.name || 'web',
       updateInterval: this.updateInterval,
       minDistanceChange: this.minDistanceChange
     };
   }

 
  // ═══════════════════════════════════════════════════════════════════════════
  // IDLE KILL SYSTEM — Force-close after extended background + off-duty idle
  // ═══════════════════════════════════════════════════════════════════════════
  // Part A: Pause web-only heartbeat when backgrounded + off duty
  // Part B: Force-close via App.exitApp() after 30 min of no movement
  // ═══════════════════════════════════════════════════════════════════════════

  _startWebOnlyHeartbeatInterval() {
    this._clearHeartbeat();
    this.heartbeatInterval = setInterval(async () => {
      if (!this.isTracking || !this._webOnlyMode) return;
      // Off-duty idle alert (owner request, Sep 28 2026): the heartbeat itself
      // proves the app is alive and consuming battery while off duty. Guarded to
      // off_duty — on-duty/on-break drivers can legitimately land in web-only mode
      // (startTracking fallback) and must NOT get "you're off duty" alerts.
      if (this.driverStatus === 'off_duty') {
        try { driverIdleAlerts.noteOffDutyHeartbeat(this.currentUser); } catch { }
      }
      try {
        const provider = getLocationProvider();
        if (provider.isAvailable()) {
          const pos = await provider.getCurrentPosition({
            enableHighAccuracy: true,
            timeout: 5000,
            maximumAge: 0,
            requestPermissions: false
          });
          this.lastPosition = {
            latitude: pos.coords.latitude,
            longitude: pos.coords.longitude,
            accuracy: pos.coords.accuracy
          };
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('driverPositionUpdated', {
              detail: {
                userId: this.currentUser?.id,
                latitude: pos.coords.latitude,
                longitude: pos.coords.longitude,
                accuracy: pos.coords.accuracy,
                timestamp: getLocalTimestamp(),
                source: 'web-only-heartbeat'
              }
            }));
          }
          await this.updateLocationInDatabase(
            pos.coords.latitude, pos.coords.longitude, pos.coords.accuracy,
            false, false, true
          );
        } else if (this.lastPosition) {
          await this.updateLocationInDatabase(
            this.lastPosition.latitude, this.lastPosition.longitude,
            this.lastPosition.accuracy, false, true, true
          );
        }
      } catch (err) {
        console.warn('📍 [Web-only heartbeat] GPS fix failed (non-fatal):', err?.message || err);
      }
    }, this.updateInterval);
  }

  _startIdleKillTimer() {
    this._offDutyBackgroundedAt = Date.now();
    this._idleKillLastPosition = this.lastPosition ? { ...this.lastPosition } : null;

    this._idleKillInterval = setInterval(async () => {
      if (!this._offDutyBackgroundedAt || !this._webOnlyMode) return;

      const elapsed = Date.now() - this._offDutyBackgroundedAt;
      if (elapsed < 30 * 60 * 1000) return; // 30 min notification threshold

      // 30-min threshold reached (owner request, Sep 28 2026): notify the
      // driver FIRST (Force Close button) instead of silently closing. The
      // silent force-close now only fires as a 90-min safety net if the
      // driver ignored the notification and hasn't moved.
      if (elapsed < 90 * 60 * 1000) {
        try { driverIdleAlerts.notifyOffDutyIdleKill(elapsed, this.currentUser); } catch { }
      }

      // Threshold reached — check if driver has moved
      let hasMoved = false;
      try {
        const provider = getLocationProvider();
        if (provider.isAvailable() && this._idleKillLastPosition) {
          const pos = await provider.getCurrentPosition({
            enableHighAccuracy: false,
            timeout: 5000,
            maximumAge: 60000,
            requestPermissions: false,
          });
          const moved = calculateDistanceInMeters(
            this._idleKillLastPosition.latitude, this._idleKillLastPosition.longitude,
            pos.coords.latitude, pos.coords.longitude
          );
          if (moved > 50) { // 50m movement threshold
            hasMoved = true;
            this._idleKillLastPosition = {
              latitude: pos.coords.latitude,
              longitude: pos.coords.longitude,
              accuracy: pos.coords.accuracy,
            };
          }
        }
      } catch (_) { /* GPS might fail in background — proceed with time-based close */ }

      if (hasMoved) {
        this._offDutyBackgroundedAt = Date.now();
      } else if (elapsed >= 90 * 60 * 1000) {
        const mins = Math.round(elapsed / 60000);
        this._forceCloseApp(`App closed after ${mins} min off duty in background to save battery.`);
      }
    }, 60 * 1000); // Check every 60s (throttled to ~1/min in background)

  }

  _stopIdleKillTimer() {
    if (this._idleKillInterval) {
      clearInterval(this._idleKillInterval);
      this._idleKillInterval = null;
    }
  }

  _setupWebOnlyVisibilityHandler() {
    this._teardownWebOnlyVisibilityHandler();

    this._webOnlyVisibilityHandler = () => {
      if (!this._webOnlyMode) return;

      if (document.hidden) {
        // ── App going to background while off duty ──
        // Part A: Pause heartbeat to stop phantom heartbeats
        this._clearHeartbeat();

        // Part B: Start idle kill timer
        this._startIdleKillTimer();
      } else {
        // ── App returning to foreground ──
        this._stopIdleKillTimer();

        // Check if was backgrounded beyond threshold
        if (this._offDutyBackgroundedAt) {
          const elapsed = Date.now() - this._offDutyBackgroundedAt;
          if (elapsed >= 30 * 60 * 1000) {
            const mins = Math.round(elapsed / 60000);
            this._forceCloseApp(`You've been off duty for ${mins} minutes. Closing app to save battery.`);
            return;
          }
        }

        this._offDutyBackgroundedAt = null;
        this._idleKillLastPosition = null;
        this._startWebOnlyHeartbeatInterval();
      }
    };

    document.addEventListener('visibilitychange', this._webOnlyVisibilityHandler);
  }

  _teardownWebOnlyVisibilityHandler() {
    if (this._webOnlyVisibilityHandler) {
      document.removeEventListener('visibilitychange', this._webOnlyVisibilityHandler);
      this._webOnlyVisibilityHandler = null;
    }
  }

  async _forceCloseApp(message) {
    try { remoteLogger.warn('[IDLE_KILL] FORCE_CLOSE | ' + message); } catch (_) {}

    // NEVER self-close inside the Base44 editor preview (owner report, Oct 29
    // 2026): on the Android APK the preview runs inside the Base44 app itself,
    // so App.exitApp() closed the editor and the Preview tab reported
    // "Preview unavailable". Battery saving only applies to real installs.
    try {
      const { isEditorPreview } = await import('@/lib/utils');
      if (isEditorPreview) {
        try { remoteLogger.warn('[IDLE_KILL] SKIPPED | editor preview host — not exiting'); } catch (_) {}
        return;
      }
    } catch (_) {}


    this._stopIdleKillTimer();
    this._teardownWebOnlyVisibilityHandler();
    this._clearHeartbeat();
    this.isTracking = false;
    this._webOnlyMode = false;

    try {
      if (typeof window !== 'undefined' && window.__toast) {
        window.__toast(message);
      }
    } catch (_) {}

    try {
      const { App } = await import('@capacitor/app');
      await App.exitApp();
    } catch (err) {
      console.warn('⚠️ [IdleKill] App.exitApp() failed:', err?.message);
      try { window.close(); } catch (_) {}
    }
  }

  reloadSettings() {
     this.loadSettings();
   }
}

export const locationTracker = new LocationTracker();

// Shared foreground-return logic for BOTH the visibilitychange listener (web +
// app-switch transitions) and the native Capacitor appStateChange listener
// (screen off/on — see below). A 3s dedupe guard prevents a double
// _resumeAfterAbsence when both listeners fire for the same transition.
let _lastForegroundReturnAt = 0;
const _handleForegroundReturn = () => {
    const now = Date.now();
    if (now - _lastForegroundReturnAt < 3000) return;
    _lastForegroundReturnAt = now;

    // Use lastFocusLostAt directly — Math.max with other timestamps caused false-short
    // awayDuration values when a background tick updated lastBreadcrumbSavedAt/lastHeartbeatAt
    // after the page was hidden, making the guard skip _resumeAfterAbsence entirely.
    const focusLostAt = locationTracker.lastFocusLostAt || 0;
    const awayDuration = focusLostAt > 0 ? now - focusLostAt : 0;

    if (
      locationTracker.isTracking &&
      locationTracker._isBreadcrumbStatusActive() &&
      focusLostAt > 0 &&
      awayDuration > 5000
    ) {
      locationTracker._resumeAfterAbsence(awayDuration);
      // _resumeAfterAbsence handles checkImmediateArrival after acquiring fresh GPS — no duplicate needed here.
    } else if (
      locationTracker.isTracking &&
      locationTracker.driverStatus === 'on_duty' &&
      locationTracker.lastPosition?.latitude &&
      locationTracker.currentUser?.id
    ) {
      // Short absence (< 5s) or first focus: still check arrival using last known position.
      // _resumeAfterAbsence won't run but driver may already be parked at their next stop.
      const _focusDate = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Edmonton' });
      arrivalTimeDetector.checkImmediateArrival(
        locationTracker.lastPosition.latitude,
        locationTracker.lastPosition.longitude,
        locationTracker.currentUser.id,
        _focusDate
      ).catch(() => {});

      // Snap the map marker to the last known position immediately — we suppressed
      // driverPositionUpdated while backgrounded, so the marker may be stale.
      window.dispatchEvent(new CustomEvent('driverPositionUpdated', {
        detail: {
          userId: locationTracker.currentUser.id,
          latitude: locationTracker.lastPosition.latitude,
          longitude: locationTracker.lastPosition.longitude,
          accuracy: locationTracker.lastPosition.accuracy,
          timestamp: getLocalTimestamp(),
          source: 'foreground_snap'
        }
      }));
    }

    // ── Web-only (off-duty) GPS refresh on foreground ──
    // The browser throttles setInterval when backgrounded. On foreground return,
    // immediately grab a fresh GPS fix and upload so the driver's shared location
    // marker is accurate right away — don't wait for the next 15s heartbeat tick.
    if (
      locationTracker.isTracking &&
      locationTracker._webOnlyMode &&
      locationTracker.isPrimaryDevice &&
      locationTracker.appUserId
    ) {
      (async () => {
        try {
          const provider = getLocationProvider();
          if (provider.isAvailable()) {
            const pos = await provider.getCurrentPosition({
              enableHighAccuracy: true,
              timeout: 8000,
              maximumAge: 0,
              requestPermissions: false
            });
            locationTracker.lastPosition = {
              latitude: pos.coords.latitude,
              longitude: pos.coords.longitude,
              accuracy: pos.coords.accuracy
            };
            await locationTracker.updateLocationInDatabase(
              pos.coords.latitude, pos.coords.longitude, pos.coords.accuracy,
              true, false, true  // forceUpdate=true to bypass gates
            );
          }
        } catch (e) {
          console.warn('📍 [LocationTracker] Web-only foreground refresh failed:', e?.message);
        }
      })();
    }
};

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      locationTracker.lastFocusLostAt = Date.now();
      return;
    }
    _handleForegroundReturn();
  });

  // ── Native APK lifecycle (Sep 23 2026) ────────────────────────────────────
  // Android WebView does NOT fire visibilitychange on screen off/on — only on
  // real activity transitions (app switch). Without this listener, turning the
  // screen back on NEVER ran the resume catch-up: lastFocusLostAt stayed 0
  // (no _resumeAfterAbsence, no fresh GPS fix, no resume resync) and uiGate
  // deferred units never replayed. This is why deviation updates/leg redraws
  // appeared ONLY when switching apps. appStateChange fires on BOTH screen
  // off/on AND app switches, so it covers every native transition; the 3s
  // dedupe guard above collapses the double-fire when visibilitychange runs too.
  if (isCapacitorNativeApp()) {
    import('@capacitor/app').then(({ App }) => {
      App.addListener('appStateChange', ({ isActive }) => {
        if (!isActive) {
          // Screen off / app switch. Mark UI hidden so render-driving work
          // defers (uiGate), and stamp the focus-loss time for awayDuration.
          markNativeHidden(true);
          // Always re-stamp (mirrors the visibilitychange-hidden path) so the
          // next return measures the away duration from THIS transition.
          locationTracker.lastFocusLostAt = Date.now();
          return;
        }
        // Screen on / app return. Replay deferred UI first, then run the same
        // resume path visibilitychange-visible uses (fresh GPS + resync).
        markNativeHidden(false);
        _handleForegroundReturn();
      });
    }).catch((e) => console.warn('📱 [LocationTracker] Native appStateChange listener unavailable:', e?.message));
  }

  // ── F: Breadcrumb resume after stop completion/fail/cancel ──────────────────
  // The completion chain in useStopCardActions can block the main thread for several
  // seconds, causing the 5s breadcrumb timer to miss ticks. When the chain finishes,
  // it dispatches 'breadcrumbResumeAfterAction'. We immediately collect a breadcrumb
  // at the current GPS position to bridge the gap.
  window.addEventListener('breadcrumbResumeAfterAction', () => {
    if (!locationTracker.isTracking || !locationTracker._isBreadcrumbStatusActive()) return;
    if (!locationTracker.appUserId || !locationTracker.currentUser?.id) return;

    // Resume normal 5s breadcrumb frequency — stop is done
    locationTracker.resumeNormalBreadcrumbs();

    // Reset the 5s gate so collectBreadcrumb doesn't skip this forced collection
    locationTracker.lastBreadcrumbSavedAt = 0;

    // Try to get a fresh GPS fix and collect immediately
    locationTracker.locationProvider?.getCurrentPosition({
      enableHighAccuracy: true,
      timeout: 4000,
      maximumAge: 0,
      requestPermissions: false
    }).then((pos) => {
      const { latitude, longitude, accuracy } = pos.coords;
      locationTracker.lastPosition = { latitude, longitude, accuracy };
      locationTracker.collectBreadcrumb(latitude, longitude, Date.now()).catch(() => {});
    }).catch((err) => {
      // OWNER RULE Nov 9 2026: a cached position must never be written as a new
      // crumb — that is how the stale 50m-behind points entered the master. If
      // the fresh fix fails, skip this crumb and let the next tick try.
      console.warn('🍞 [LocationTracker] Post-completion breadcrumb skipped — no fresh GPS fix', err?.message);
    });
  });
}