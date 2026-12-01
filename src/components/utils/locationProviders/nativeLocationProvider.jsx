import { BackgroundGeolocation as CapGoGeolocation } from '@capgo/background-geolocation';
import {
  isCapacitorNativeApp,
  ensureBackgroundNotificationPermission,
  getCapacitorPlatform,
} from './capacitorRuntime';

const isValidCoord = (lat, lon) =>
  typeof lat === 'number' && typeof lon === 'number' &&
  isFinite(lat) && isFinite(lon) &&
  !(Math.abs(lat) < 0.0001 && Math.abs(lon) < 0.0001);

const normalizeNativePosition = (location) => ({
  coords: {
    latitude: Number(location.latitude),
    longitude: Number(location.longitude),
    accuracy: Number(location.accuracy ?? 0),
  },
  timestamp: Number(location.time ?? Date.now()),
});

const normalizeNativeError = (error) => {
  if (error?.code === 'NOT_AUTHORIZED' || error?.code === 'PERMISSION_DENIED') {
    return { code: 1, message: error.message || 'Location permission denied' };
  }
  if (error?.code === 'TIMEOUT') {
    return { code: 3, message: error.message || 'Location request timed out' };
  }
  return { code: 2, message: error?.message || 'Native location error' };
};

// ── ASK FOR ALWAYS-ON GPS ONCE, NOT ON EVERY RESTART (owner report Dec 1 2026) ──
// "Every time the app restarts it keeps asking me to reactivate the always-on
// GPS." Every start passed requestPermissions: true, so the plugin re-ran its
// permission flow on each launch even when location was already granted.
// Now the CURRENT grant is read first (checkPermissions never prompts):
//   - already granted      -> requestPermissions:false, the service just starts
//   - not asked / prompt   -> ask once
//   - denied               -> remembered for this install, no re-prompt loop;
//                             the tracker keeps running on web GPS instead.
// An explicit options.requestPermissions (e.g. the Enable GPS button) still wins.
const PERM_DENIED_KEY = 'rxdeliver_native_gps_perm_denied';

const _readDenied = () => { try { return localStorage.getItem(PERM_DENIED_KEY) === '1'; } catch (_) { return false; } };
const _writeDenied = (v) => { try { if (v) localStorage.setItem(PERM_DENIED_KEY, '1'); else localStorage.removeItem(PERM_DENIED_KEY); } catch (_) {} };

const resolveRequestPermissions = async (explicit) => {
  if (typeof explicit === 'boolean') return explicit; // the user pressed a button
  try {
    const cur = await CapGoGeolocation.checkPermissions();
    const loc = String(cur?.location || '').toLowerCase();
    if (loc === 'granted') { _writeDenied(false); return false; }
    if (loc === 'denied' && _readDenied()) return false; // already refused once: do not nag
    return true; // never asked (prompt) -> ask once
  } catch (_) {
    return !_readDenied();
  }
};

/**
 * NativeLocationProvider — wraps @capgo/background-geolocation (Capacitor 8).
 *
 * CapGo uses a singleton start()/stop() API (no watchIds). This provider
 * normalizes the interface to match the web Geolocation API shape so the
 * LocationTracker can use it as a drop-in replacement.
 *
 * IMPORTANT: Because CapGo is singleton, only ONE tracking session can be
 * active at a time. The provider tracks an internal _active flag. Call
 * stop() before start() to switch between off-duty and on-duty tracking.
 */
class NativeLocationProvider {
  constructor() {
    this.name = 'native';
    this.backgroundCapable = true;
    this._active = false;
    this._callback = null;
  }

  isAvailable() {
    // OWNER HOURLY CHECK (Dec 1 2026): Robert's APK predates the background-GPS
    // plugin, so the JS object exists but the native side is not registered and
    // every start threw "BackgroundGeolocation plugin is not implemented on
    // android". Ask Capacitor whether the native plugin is really registered, and
    // remember a failure so the tracker uses web GPS without a throw per start.
    try {
      if (window?.__rxBgGeoUnimplemented === true) return false;
      const cap = window?.Capacitor;
      if (cap && typeof cap.isPluginAvailable === 'function' && !cap.isPluginAvailable('BackgroundGeolocation')) {
        window.__rxBgGeoUnimplemented = true;
        console.warn('📱 [NativeProvider] BackgroundGeolocation is not registered in this APK build — using web GPS (install the latest APK for background tracking)');
        return false;
      }
    } catch (_) {}
    return (
      isCapacitorNativeApp() &&
      !!CapGoGeolocation &&
      typeof CapGoGeolocation.start === 'function' &&
      typeof CapGoGeolocation.stop === 'function'
    );
  }

  /**
   * Check and request background location permissions using CapGo's built-in API.
   */
  async checkPermissions() {
    if (!this.isAvailable()) return { location: 'unknown' };
    try {
      return await CapGoGeolocation.checkPermissions();
    } catch (e) {
      console.warn('📱 [NativeProvider] checkPermissions failed:', e?.message);
      return { location: 'unknown' };
    }
  }

  async requestPermissions() {
    if (!this.isAvailable()) return { location: 'unknown' };
    try {
      return await CapGoGeolocation.requestPermissions();
    } catch (e) {
      console.warn('📱 [NativeProvider] requestPermissions failed:', e?.message);
      return { location: 'unknown' };
    }
  }

  /**
   * One-shot position request. Uses start() → wait for first callback → stop().
   * If a watcher is already active, returns the last known position instead
   * of disrupting the active session.
   */
  async getCurrentPosition(options = {}) {
    if (!this.isAvailable()) {
      throw new Error('Native background geolocation is not available');
    }

    // If a watcher is already active, we can't start a new one (singleton).
    // Return the last known position if available, or start a one-shot.
    if (this._active) {
      if (this._lastPosition) {
        return normalizeNativePosition(this._lastPosition);
      }
      // Watcher is live but has not delivered a fix yet (e.g. right after a
      // reload): WAIT for its next callback rather than starting a second
      // session, which the OS rejects with ALREADY_STARTED.
      const waited = await this._waitForStreamedFix(options.timeout ?? 10000);
      if (waited) return waited;
      throw { code: 'ALREADY_STARTED', message: 'Service already started and no fix delivered yet' };
    }

    await ensureBackgroundNotificationPermission();
    const _oneShotRequestPerm = await resolveRequestPermissions(options.requestPermissions);

    return await new Promise((resolve, reject) => {
      let settled = false;
      const timeoutMs = options.timeout ?? 10000;

      const cleanup = async () => {
        try {
          await CapGoGeolocation.stop();
          this._active = false;
        } catch (_) { /* no-op */ }
      };

      const finish = async (callback) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutId);
        await cleanup();
        callback();
      };

      const timeoutId = setTimeout(() => {
        finish(() => reject({ code: 3, message: 'Location request timed out' }));
      }, timeoutMs);

      CapGoGeolocation.start(
        {
          requestPermissions: _oneShotRequestPerm,
          stale: true, // Allow stale for one-shot — faster than waiting for fresh
          distanceFilter: 0,
        },
        async (location, error) => {
          if (error) {
            await finish(() => reject(normalizeNativeError(error)));
            return;
          }
          if (!location) return;
          const lat = Number(location.latitude);
          const lon = Number(location.longitude);
          if (!isValidCoord(lat, lon)) {
            console.warn(`📱 [NativeProvider] Dropping invalid GPS fix [${lat}, ${lon}] — not yet locked`);
            return;
          }
          await finish(() => resolve(normalizeNativePosition(location)));
        }
      ).then(() => {
        this._active = true;
      }).catch(async (error) => {
        clearTimeout(timeoutId);
        await finish(() => reject(normalizeNativeError(error)));
      });
    });
  }

  /**
   * Deliberately restart the foreground service with the SAME options/callback.
   * Used by LocationTracker after a silence gap so the antenna re-locks: stop()
   * then start() is the only way to force a fresh hardware acquisition while a
   * singleton watcher is already live. Returns true when the service is running.
   */
  async kick() {
    if (!this.isAvailable() || !this._lastStartOpts || !this._lastCallback) return false;
    try {
      await CapGoGeolocation.stop();
    } catch (_) { /* already stopped */ }
    try {
      await CapGoGeolocation.start(this._lastStartOpts, this._lastCallback);
      this._active = true;
      return true;
    } catch (e) {
      const msg = String(e?.message || e || '');
      if (/ALREADY_STARTED|Service already started/i.test(msg)) {
        this._active = true;
        return true;
      }
      console.warn('📱 [NativeProvider] kick() failed:', msg);
      return false;
    }
  }

  /**
   * Wait up to `ms` for the already-running watcher to deliver a fix.
   * Returns a normalized position or null.
   */
  async _waitForStreamedFix(ms) {
    const deadline = Date.now() + Math.max(0, ms);
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      if (this._lastPosition) return normalizeNativePosition(this._lastPosition);
    }
    return null;
  }

  /**
   * Start continuous location tracking with Foreground Service.
   * Returns a sentinel (true) since CapGo is singleton — no watchId.
   * If a watcher is already active, stop it first.
   */
  async watchPosition(onSuccess, onError, options = {}) {
    if (!this.isAvailable()) {
      console.warn('📱 [NativeProvider] Not available — isCapacitorNativeApp or start/stop missing');
      throw new Error('Native background geolocation is not available');
    }

    // Singleton: stop any existing watcher before starting a new one
    if (this._active) {
      console.log('📱 [NativeProvider] Stopping existing watcher before starting new one');
      try {
        await CapGoGeolocation.stop();
      } catch (e) {
        console.warn('📱 [NativeProvider] Stop before re-start failed (non-fatal):', e?.message);
      }
      this._active = false;
    }

    console.log('📱 [NativeProvider] watchPosition called — starting Foreground Service GPS', {
      backgroundTitle: options.backgroundTitle,
      backgroundMessage: options.backgroundMessage,
      distanceFilter: options.distanceFilter,
    });

    // Ensure notification permission BEFORE starting the watcher.
    // Without this, the foreground service notification may be silently blocked
    // on Android 13+ (API 33+), which causes the OS to kill the service.
    const notifPermitted = await ensureBackgroundNotificationPermission();
    console.log('📱 [NativeProvider] Notification permission:', notifPermitted ? 'granted' : 'DENIED');

    // start() with backgroundMessage defined is what tells the plugin to
    // launch the ForegroundService and keep delivering updates in the background.
    console.log('📱 [NativeProvider] Calling CapGoGeolocation.start()...');
    this._callback = (location, error) => {
      if (error) {
        console.error('📱 [NativeProvider] watchPosition error:', error?.code, error?.message);
        if (error?.code === 'NOT_AUTHORIZED' || error?.code === 'PERMISSION_DENIED') _writeDenied(true);
        if (/not implemented|unimplemented/i.test(String(error?.message || ''))) { try { window.__rxBgGeoUnimplemented = true; } catch (_) {} }
        onError?.(normalizeNativeError(error));
        return;
      }
      if (location) {
        const lat = Number(location.latitude);
        const lon = Number(location.longitude);
        if (!isValidCoord(lat, lon)) {
          console.warn(`📱 [NativeProvider] Dropping invalid GPS fix [${lat}, ${lon}] — not yet locked`);
          return;
        }
        this._lastPosition = location;
        onSuccess?.(normalizeNativePosition(location));
      }
    };

    // ── Build the full options object, forwarding native POST config ──────────
    // CRITICAL: url, headers, and minIntervalMs must be forwarded to the native
    // plugin. Without these, the plugin runs GPS in the foreground service but
    // has no native HTTP POST target — so when the WebView is throttled in the
    // background, GPS callbacks queue up in the Capacitor bridge but never reach
    // the server. With url+headers, the plugin POSTs each fix directly from
    // native code, bypassing the WebView entirely.
    const startOpts = {
      requestPermissions: await resolveRequestPermissions(options.requestPermissions),
      stale: false,
      distanceFilter: options.distanceFilter ?? 10, // Sep 18 2026: 10m default — no fixes while parked (battery)
      backgroundTitle: options.backgroundTitle || 'RxDeliver — Active Delivery',
      backgroundMessage: options.backgroundMessage || 'Location is being tracked for your active deliveries.',
    };
    // Forward native POST configuration if provided
    if (options.url) startOpts.url = options.url;
    if (options.headers) startOpts.headers = options.headers;
    if (options.minIntervalMs) startOpts.minIntervalMs = options.minIntervalMs;

    console.log('📱 [NativeProvider] start() options:', {
      ...startOpts,
      url: startOpts.url ? startOpts.url.replace(/\/functions\/.*$/, '/functions/***') : undefined,
      headers: startOpts.headers ? { ...startOpts.headers, Authorization: 'Bearer ***' } : undefined,
    });

    // Remember the exact start config + callback so kick() can restart the
    // service identically after a silence gap (LocationTracker._kickLiveWatch).
    this._lastStartOpts = startOpts;
    this._lastCallback = this._callback;

    try {
      await CapGoGeolocation.start(
        startOpts,
        this._callback
      );
    } catch (startError) {
      const msg = String(startError?.message || startError || '');
      // A WebView reload (every web deploy) leaves the native FOREGROUND SERVICE
      // running while this fresh JS module starts with _active = false, so CapGo
      // rejects the duplicate start with ALREADY_STARTED / "Service already
      // started" even though tracking is genuinely live. Treat it as success and
      // adopt the running service instead of tearing it down and restarting.
      if (/ALREADY_STARTED|Service already started/i.test(msg)) {
        console.log('📱 [NativeProvider] Foreground Service already running — reusing it (no restart)');
        this._active = true;
        return true;
      }
      throw startError;
    }

    this._active = true;
    console.log('✅ [NativeProvider] Foreground Service GPS started (CapGo singleton)');
    return true; // Sentinel — CapGo has no watchId
  }

  /**
   * Stop the Foreground Service and all location updates.
   * The watchId parameter is ignored (CapGo singleton).
   */
  async clearWatch(_watchId) {
    if (!this.isAvailable() || !this._active) return;
    try {
      await CapGoGeolocation.stop();
      console.log('📱 [NativeProvider] Foreground Service GPS stopped');
    } catch (e) {
      console.warn('📱 [NativeProvider] stop() failed:', e?.message);
    }
    this._active = false;
    this._callback = null;
    this._lastPosition = null;
  }
}

export const nativeLocationProvider = new NativeLocationProvider();
