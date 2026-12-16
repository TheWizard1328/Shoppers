import { base44 } from '@/api/base44Client';
import { getDeviceIdentifier } from '@/components/utils/userSettingsManager';
import { getUserAgentInfo, getAppShell } from '@/components/utils/deviceUtils';
import { getCurrentDevice } from '@/components/utils/deviceManager';
import { getRemoteLoggingSettings } from '@/components/utils/configCache';
import { isCapacitorNativeApp } from '@/components/utils/locationProviders/capacitorRuntime';

const STORAGE_KEY = 'rxdeliver_remote_log_buffer';
const SESSION_KEY = 'rxdeliver_remote_log_session_id';
const SETTINGS_STORAGE_KEY = 'rxdeliver_remote_log_settings';
const MAX_BUFFER = 200;

let initialized = false;
let flushTimer = null;
let activeSettings = null;
let settingsPromise = null;
let mePromise = null;
let isFlushing = false;
let suppressConsoleCapture = false;

// ── 429 WRITE-COOLDOWN (owner spec Oct 15 2026) ───────────────────────────
// When the app hits the account-wide entity-write limit, every RemoteLogEntry
// bulkCreate also 429s. Without a cooldown the flush timer retries the same
// batch every 15s — competing for the very pool that's exhausted. Parse the
// server's "Retry after N seconds" and pause ALL remote log writes until it
// passes. Logs stay in the local buffer (localStorage) during cooldown and
// flush once it lifts. Cap consecutive failures so a permanently-stuck batch
// is eventually dropped rather than blocking the queue forever.
let writeCooldownUntil = 0;
let consecutiveWriteFailures = 0;
const MAX_CONSECUTIVE_FAILURES = 5;

const is429Error = (err) => {
  if (!err) return false;
  const msg = String(err?.message || err?.detail || err);
  return /\b429\b|traffic volume limit exceeded|rate limit exceeded/i.test(msg);
};

const parseRetryAfterSeconds = (err) => {
  const detail = String(err?.detail || '');
  const msg = String(err?.message || '');
  const m = (detail || msg).match(/retry after (\d+)\s*seconds?/i);
  if (m) return Math.max(2, Number(m[1]) + 2); // small buffer past the server's ask
  return 25; // safe default if the server didn't specify
};
let lastLogFingerprint = null;
let lastLogTimestamp = 0;

const getSessionId = () => {
  const existing = sessionStorage.getItem(SESSION_KEY);
  if (existing) return existing;
  const created = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  sessionStorage.setItem(SESSION_KEY, created);
  return created;
};

const readBuffer = () => {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
  } catch {
    return [];
  }
};

const writeBuffer = (items) => {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(items.slice(-MAX_BUFFER)));
};

// OWNER-APPROVED FIX (Dec 7 2026, from the 9:02-10:02 AM hourly report): both
// errors that hour arrived as "connect_error {}" and "error {}", which told us
// nothing about what broke. Cause: JSON.stringify of an Error (or of any object
// with no enumerable own properties) returns "{}", so name, message, code and
// stack were all discarded before the row was written. Errors and error-like
// payloads are unwrapped FIRST, so the next one says what actually failed.
const describeError = (err) => {
  const parts = [];
  const push = (k, v) => {
    if (v === undefined || v === null) return;
    const s = String(v).trim();
    if (s) parts.push(`${k}=${s}`);
  };
  try {
    if (err && typeof err === 'object') {
      const ctor = err.constructor && err.constructor.name;
      if (ctor && ctor !== 'Object') push('type', ctor);
      push('name', err.name);
      push('message', err.message);
      push('code', err.code);
      push('status', err.status);
      push('description', err.description);
      push('reason', err.reason);
      push('context', err.context);
      const inner = err.error;
      if (inner && typeof inner === 'object') push('error', inner.message || inner.name || '');
      else push('error', inner);
      // One stack frame is enough to name the call site without bloating the row.
      if (typeof err.stack === 'string') {
        const frame = err.stack.split('\n')[1];
        if (frame) push('at', frame.trim().replace(/^at\s+/, '').slice(0, 160));
      }
    } else if (err !== undefined && err !== null) {
      push('value', err);
    }
  } catch { /* formatting must never throw */ }
  return parts.join(' ');
};

const stringifyArg = (arg) => {
  if (typeof arg === 'string') return arg;
  const isErrorish = arg instanceof Error
    || (arg && typeof arg === 'object' && (arg.message || arg.stack || arg.name === 'Error'));
  if (isErrorish) {
    const d = describeError(arg);
    if (d) return `{${d}}`;
  }
  try {
    const json = JSON.stringify(arg);
    // A payload that serializes to "{}" is useless in a log row: fall back to
    // the constructor name and any readable error fields it does carry.
    if (json === '{}') {
      const d = describeError(arg);
      const ctor = arg && arg.constructor && arg.constructor.name;
      const label = ctor && ctor !== 'Object' ? `${ctor} ` : '';
      if (d) return `{${label}${d}}`;
      if (label) return `{${ctor}}`;
      const keys = arg && typeof arg === 'object'
        ? Object.getOwnPropertyNames(arg).filter((k) => k !== 'stack')
        : [];
      if (keys.length) return `{${keys.join(',')}}`;
      return '{}';
    }
    return json === undefined ? String(arg) : json;
  } catch {
    try { return String(arg); } catch { return '[unprintable]'; }
  }
};

// ── FINGERPRINT RATE LIMITER ──────────────────────────────────────────────
// The back-to-back dedup above only catches identical lines printed
// consecutively. Render-loop spam (e.g. AdminUtilities logging 4 lines per
// re-render of a 20k-deliveries table) alternates between different messages,
// so each slips through the dedup — that spam grew RemoteLogEntry to 500k+
// rows and made sorted queries time out. Cap each unique message at 5
// occurrences per 60s window per device.
const REMOTE_LOG_CAPTURE_BLACKLIST = [
  /\[BackgroundSync\] .+ already synced/,   // 365-day backfill: 1 line/date/device
  /\[HistoricalSync\] .+ already synced/,  // same walk, different manager
];

// ── iOS PWA GPS + BREADCRUMB QUIET (owner directive Nov 26 2026) ──────────
// "I think we can forgo logging any errors in regards to GPS lock failures and
// missing breadcrumb sections when it comes to Aaron's phone and Matthew's
// phone since they are both running on iPhones on the PWA … the moment they
// exit out of the app to Google maps or to the square or just minimizing the
// app we're going to lose GPS and bread crumbs so it's pointless to be logging
// any of these errors."
// On iOS the PWA loses location the instant it leaves the foreground, so a lost
// lock, a fix timeout and a breadcrumb gap are the platform working as designed,
// not a fault. These rows are dropped for the named PWA drivers only; everyone
// else (Robert, Sharuk) runs the Android APK where a lost lock is real.
const IOS_PWA_QUIET_USERS = ['aaron', 'matthew', 'mathew'];
const IOS_PWA_QUIET_GPS_RX = /GPS_LOST|no GPS lock|Breadcrumb Gap|gap detected between breadcrumbs|GPS fix (?:failed|timeout)|Fresh GPS fix failed|fix timeouts?|Breadcrumb Watchdog|GPS_LOCK|LOC_LOST/i;

const isIosPwaDevice = () => {
  try {
    // The iOS APP (Capacitor) keeps location via the native provider, so only the
    // browser PWA is exempt.
    if (isCapacitorNativeApp()) return false;
    const ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
    if (/iPhone|iPod|iPad/i.test(ua)) return true;
    return /Macintosh/i.test(ua) && (navigator.maxTouchPoints || 0) > 1;
  } catch {
    return false;
  }
};

const isIosPwaQuietUser = async () => {
  try {
    const me = await getMe();
    if (!me) return false;
    const tokens = [me.user_name, me.full_name, me.email]
      .map((v) => String(v || '').toLowerCase())
      .flatMap((v) => v.split(/[\s@._-]+/))
      .filter(Boolean);
    return IOS_PWA_QUIET_USERS.some((name) => tokens.includes(name));
  } catch {
    return false;
  }
};

// ── RATE-LIMIT NOISE SUPPRESSION (owner spec Oct 14 2026) ──────────────────
// Every 429 used to ship to RemoteLogEntry as 2+ log writes per device per
// error (SDK error line + Error data line) — and log writes are API calls
// competing for the very account-wide pool that is exhausted. A storm on any
// device multiplied itself across every logging device. Rate-limit lines now
// stay in the LOCAL console (UI flag + Issue Balloon + RequestQueue all still
// see them) and ship remotely at most ONCE per 5 minutes per device, enough
// for the App Issue Monitor + Issue Balloon to see a real storm without
// feeding it. One-shot per device (not per message): a burst of mixed 429
// variants still counts as the same noise event.
const RATE_LIMIT_NOISE_RX = /rate limit exceeded|traffic volume limit exceeded|\b429\b|\[RequestQueue\] Rate-limited|\[UserSettings\] Rate limited|server compute unavailable|publish failed/i;
let lastRateLimitNoiseSentAt = 0;
const RATE_LIMIT_NOISE_MIN_INTERVAL_MS = 5 * 60 * 1000;

// GPS / diagnostic traffic noise (owner spec Oct 14 2026): per-tick [LOC] log
// lines embed FRESH COORDINATES and per-check deviation lines embed changing
// distances — unique text defeats the fingerprint dedup (5/60s per EXACT
// message), so every one shipped as its own RemoteLogEntry API write. Driver
// phones were burning several API writes/min on success chatter alone
// ([LOC] UPLOAD-SUCCESS rides every 15s GPS tick; [RouteDeviation] ok/gate
// lines ride every 10s deviation check; breadcrumb jump/gap warns ride every
// GPS outage). These stay LOCAL (console/sniffer unchanged) and ship remotely
// at most once per 5 min per device (storm heartbeat). REAL events are NOT
// matched and still ship immediately: [LOC] UPLOAD-FAILED,
// [RouteDeviation] regen / regen_failed / regen failed / regen lock / current-leg
// regen lines.
const GPS_NOISE_RX = /\[LOC\] UPLOAD-SUCCESS|\[LOC\] DISPATCHER-HEARTBEAT|\[LOC\] SKIP-NON-PRIMARY|\[RouteDeviation\] (ok |gate:)|\[Breadcrumbs\] Large GPS jump|\[Breadcrumb Gap\]/;
let lastGpsNoiseSentAt = 0;
const GPS_NOISE_MIN_INTERVAL_MS = 5 * 60 * 1000;

// Native plugin noise (owner rule, Oct 16 2026): raw JSON plugin errors with no
// console prefix surface from the Android shell on every boot/reload cycle —
// ALREADY_STARTED (foreground service still running during a deploy-triggered
// reload) and FOREGROUND_SERVICE_START_NOT_ALLOWED (app backgrounded, GPS
// intentionally suspended, the breadcrumb timer retries each tick). Both are
// benign-by-design; they were flooding the App Issue Monitor's error counter
// and firing owner alerts on every deploy day. Keep locally, ship at most one
// per 5 min per device.
// OWNER REPORT (Dec 16 2026, the recurring "put, post errors" sweep): the plugin
// error arrives BOTH as JSON ('"code":"ALREADY_STARTED"') and as the console's
// own object rendering ('{message=Service already started code=ALREADY_STARTED}'),
// and only the quoted forms were filtered — 23 such rows landed in 40 hours from
// the unquoted shape. Match the bare words too.
const NATIVE_PLUGIN_NOISE_RX = /"code":"ALREADY_STARTED"|code=ALREADY_STARTED\b|"code":"FOREGROUND_SERVICE_START_NOT_ALLOWED"|code=FOREGROUND_SERVICE_START_NOT_ALLOWED\b|Service already started|Cannot start background location while the app is in the background/;
let lastNativeNoiseSentAt = 0;
// Nov 10 2026: 5 minutes still produced ~12 warn rows an hour across devices for
// a condition that is benign by design (service already running). One per half
// hour is enough to prove liveness without polluting the log.
const NATIVE_NOISE_MIN_INTERVAL_MS = 30 * 60 * 1000;

// ── REALTIME TRANSPORT NOISE (owner report Nov 14 2026) ─────────────────────
// The realtime socket drops several times an hour on weak cell links. The SDK
// reports the drop as a console.error, so each one shipped to RemoteLogEntry at
// ERROR level (15 rows in one hour from two devices) and drowned the real
// failures in the hourly digest. Rule: transport/socket drop lines are capped
// at one row per 10 min per device, and are shipped as WARN whenever the device
// itself reports weak or absent connectivity. On a healthy connection a socket
// drop stays an error, because there it is a genuine fault.
const REALTIME_TRANSPORT_NOISE_RX = /TransportError|\[RealtimeSync\][^\n]*(Connection failed|Reconnecting|Max reconnection|reconnect budget|socket drop)|WebSocket[^\n]*(closed|disconnected|error|failed)|socket[^\n]*(closed|disconnected|error)/i;
let lastRealtimeNoiseSentAt = 0;
const REALTIME_NOISE_MIN_INTERVAL_MS = 10 * 60 * 1000;

const isWeakConnectivity = () => {
  try {
    if (typeof navigator === 'undefined') return false;
    if (navigator.onLine === false) return true;
    const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    const effectiveType = String(conn?.effectiveType || '').toLowerCase();
    if (effectiveType === 'slow-2g' || effectiveType === '2g' || effectiveType === '3g') return true;
    if (String(conn?.type || '').toLowerCase() === 'none') return true;
    const downlink = Number(conn?.downlink);
    if (Number.isFinite(downlink) && downlink > 0 && downlink < 1) return true;
  } catch {}
  return false;
};

const fingerprintWindow = new Map(); // fingerprint -> { windowStart, count }
const FINGERPRINT_MAX_PER_WINDOW = 5;
const FINGERPRINT_WINDOW_MS = 60000;
const FINGERPRINT_MAP_MAX = 500;

const shouldSkipDuplicateLog = (level, message) => {
  const fingerprint = `${level}:${message}`;
  const now = Date.now();
  if (lastLogFingerprint === fingerprint && now - lastLogTimestamp < 5000) {
    return true;
  }
  lastLogFingerprint = fingerprint;
  lastLogTimestamp = now;

  const entry = fingerprintWindow.get(fingerprint);
  if (!entry || now - entry.windowStart >= FINGERPRINT_WINDOW_MS) {
    if (fingerprintWindow.size >= FINGERPRINT_MAP_MAX) fingerprintWindow.clear();
    fingerprintWindow.set(fingerprint, { windowStart: now, count: 1 });
    return false;
  }
  entry.count += 1;
  return entry.count > FINGERPRINT_MAX_PER_WINDOW;
};

// TTL for the in-memory settings cache. Without this, a device that booted
// while logging was disabled (or before an included-user change) keeps its
// stale snapshot forever — the admin toggle never reaches running sessions.
const SETTINGS_TTL_MS = 5 * 60 * 1000;
let settingsCheckedAt = 0;

const loadSettings = async (force = false) => {
  if (window.__remoteLogSettingsCache) {
    activeSettings = window.__remoteLogSettingsCache;
    window.__remoteLogSettingsCache = null;
    settingsCheckedAt = Date.now();
  }
  if (!force && activeSettings) return activeSettings;
  if (!settingsPromise) {
    settingsPromise = getRemoteLoggingSettings(force)
      .then((settings) => {
        activeSettings = settings;
        settingsCheckedAt = Date.now();
        try { if (settings) localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings)); } catch {}
        return activeSettings;
      })
      .catch((error) => {
        try {
          const cached = JSON.parse(localStorage.getItem(SETTINGS_STORAGE_KEY) || 'null');
          if (cached) {
            activeSettings = cached;
            settingsCheckedAt = Date.now();
            return cached;
          }
        } catch {}
        throw error;
      })
      .finally(() => {
        settingsPromise = null;
      });
  }
  return settingsPromise;
};

const getMe = async () => {
  if (!mePromise) {
    mePromise = base44.auth.me().catch(() => null);
  }
  return mePromise;
};

// ── CANONICAL DISPLAY NAME (owner report Nov 13 2026) ───────────────────────
// Every log row was stamped with `me.full_name`, i.e. the PLATFORM login name,
// so dispatcher rows showed 'callingwood.shoppers', 'kingsway.shoppers',
// 'meadows.shoppers' instead of 'Callingwood', 'Kingsway', 'Meadows' and driver
// rows the same way (Sharuk, Anna). The AppUser record is the canonical display
// name, keyed by user_id === auth user id (NEVER AppUser.id — different id).
// Resolution order, cheapest and most trustworthy first:
//   1. the in-memory effective user (already an AppUser merge)
//   2. window.__appUsers (the live AppUser list the dashboard renders from)
//   3. the IDB AppUser store by user_id (offline-safe)
//   4. AppUser.filter({ user_id }) — cached once per session
//   5. the platform name, only when no AppUser record exists at all
// A blank AppUser user_name never wins over a real platform name; a real
// AppUser name always wins over the platform login name. When the resolved name
// is finally known we backfill it into rows already buffered this session, so a
// flush that ran before the AppUser store was warm does not persist the login
// name.
let appUserNamePromise = null;
const resolveAppUserDisplayName = async (authUserId) => {
  if (!authUserId) return null;
  try {
    const inMemory = (typeof window !== 'undefined' && Array.isArray(window.__appUsers))
      ? window.__appUsers.find((u) => u && String(u.user_id) === String(authUserId))
      : null;
    if (inMemory?.user_name) return String(inMemory.user_name);
  } catch {}
  try {
    const effective = (typeof window !== 'undefined' && window.__currentUser) || null;
    if (effective && String(effective.id || effective.user_id) === String(authUserId) && effective.user_name) {
      return String(effective.user_name);
    }
  } catch {}
  try {
    const { offlineDB } = await import('./offlineDatabase');
    const rows = await offlineDB.getByIndex(offlineDB.STORES.APP_USERS, 'user_id', authUserId);
    const hit = (rows || []).find((r) => r && String(r.user_id) === String(authUserId) && r.user_name);
    if (hit) return String(hit.user_name);
  } catch {}
  try {
    if (!appUserNamePromise) {
      appUserNamePromise = base44.entities.AppUser.filter({ user_id: authUserId })
        .then((rows) => (rows || []).find((r) => r && r.user_name)?.user_name || null)
        .catch(() => null)
        .finally(() => { setTimeout(() => { appUserNamePromise = null; }, 300000); });
    }
    const fetched = await appUserNamePromise;
    if (fetched) return String(fetched);
  } catch {}
  return null;
};

const backfillBufferedUserNames = (authUserId, displayName) => {
  if (!authUserId || !displayName) return;
  try {
    const rows = readBuffer();
    let changed = false;
    const next = rows.map((r) => {
      if (String(r?.user_id || '') !== String(authUserId)) return r;
      if (r?.user_name === displayName) return r;
      changed = true;
      return { ...r, user_name: displayName };
    });
    if (changed) writeBuffer(next);
  } catch {}
};

const shouldCapture = async () => {
  const settings = activeSettings || await loadSettings();
  if (!settings?.enabled) return false;
  const me = await getMe();
  const userId = me?.id || null;
  const included = Array.isArray(settings.included_user_ids) ? settings.included_user_ids : [];
  const excluded = Array.isArray(settings.excluded_user_ids) ? settings.excluded_user_ids : [];
  if (excluded.includes(userId)) return false;
  if (included.length > 0 && !included.includes(userId)) return false;
  return true;
};

// ── 24-HOUR RETENTION TRIM ────────────────────────────────────────────────
// Auto-purges RemoteLogEntry rows older than 24h via the clearRemoteLogs
// backend function (trim mode). Fired at most once per hour from the flush
// cycle of any actively-logging device, so retention is enforced without a
// scheduler. Fire-and-forget — failures never block log flushes.
const LOG_RETENTION_HOURS = 24;
const TRIM_INTERVAL_MS = 60 * 60 * 1000;
let lastTrimAt = 0;

const maybeTrimOldLogs = () => {
  const now = Date.now();
  if (now - lastTrimAt < TRIM_INTERVAL_MS) return;
  lastTrimAt = now;
  try {
    base44.functions.invoke('clearRemoteLogs', { retention_hours: LOG_RETENTION_HOURS }).catch(() => {});
  } catch (_) {}
};

const flushNow = async () => {
  if (isFlushing) return;
  // Skip remote writes entirely while in a 429 cooldown — logs stay in the
  // local buffer (localStorage) and flush once the cooldown lifts.
  if (Date.now() < writeCooldownUntil) return;
  isFlushing = true;
  try {
    const canCapture = await shouldCapture();
    if (!canCapture) return;
    const buffer = readBuffer();
    if (buffer.length === 0) return;

    const settings = activeSettings || await loadSettings();
    const batchSize = Math.max(1, Math.min(Number(settings?.batch_size) || 20, 100));
    const nextBatch = buffer.slice(0, batchSize);
    const remaining = buffer.slice(batchSize);

    try {
      await base44.entities.RemoteLogEntry.bulkCreate(nextBatch);
      consecutiveWriteFailures = 0;
      writeBuffer(remaining);
      maybeTrimOldLogs();
    } catch (err) {
      if (is429Error(err)) {
        // Account-wide write limit hit: pause all remote log writes for the
        // server's "Retry after" window (+ buffer). Keep the batch in the
        // buffer so it ships once the cooldown lifts.
        const waitMs = parseRetryAfterSeconds(err) * 1000;
        writeCooldownUntil = Date.now() + waitMs;
        consecutiveWriteFailures += 1;
        // If the same batch keeps failing across cooldowns, drop it so the
        // queue doesn't block forever behind a toxic payload.
        if (consecutiveWriteFailures >= MAX_CONSECUTIVE_FAILURES) {
          writeBuffer(remaining);
          consecutiveWriteFailures = 0;
        }
        // Suppress the console.error here so the logger's own 429 doesn't
        // re-enqueue itself into the buffer (noise filter already throttles
        // it, but this avoids the enqueue round-trip entirely).
        suppressConsoleCapture = true;
        console.warn('[remoteLogger] RemoteLogEntry write paused — account write-limit hit, retrying in', Math.round(waitMs / 1000) + 's');
        suppressConsoleCapture = false;
      } else {
        // Non-429 error: drop this batch (don't let a malformed record block
        // the flush timer forever) but keep logging new entries.
        writeBuffer(remaining);
      }
    }
  } finally {
    isFlushing = false;
  }
};

const scheduleFlush = (interval) => {
  if (flushTimer) clearInterval(flushTimer);
  flushTimer = setInterval(() => {
    // Periodically re-fetch settings so admin toggles/user-list changes
    // propagate to devices that have been running for a long time.
    if (Date.now() - settingsCheckedAt > SETTINGS_TTL_MS) {
      loadSettings(true).catch(() => {});
    }
    flushNow().catch(() => {});
  }, interval);
};

const enqueue = async (level, args, extra = {}) => {
  if (suppressConsoleCapture) return;
  const settings = activeSettings || await loadSettings();
  if (!settings?.enabled) return;
  const levels = Array.isArray(settings?.capture_levels) && settings.capture_levels.length > 0 ? settings.capture_levels : ['log', 'info', 'warn', 'error', 'debug'];
  if (!levels.includes(level)) return;

  const message = args.map(stringifyArg).join(' ').slice(0, 5000);
  // ── EXPECTED 404 NOISE (owner report Nov 5 2026) ──────────────────────────
  // "SquareBalancesSnapshot with ID … not found" fires whenever a ping event
  // names a snapshot payload record another device already replaced or the dupe
  // cleanup removed. The caller (fetchLatestSharedSnapshot) catches it and falls
  // back to a list pull, so it is a normal race, not a fault — but the SDK's own
  // console.error wrote TWO rows per hit ("[Base44 SDK Error] 404:…" plus the
  // "Error data: {…}" echo) and they dominated the hourly digest. Dropped from
  // the remote buffer; the console line still prints for local debugging.
  if (/Entity SquareBalancesSnapshot with ID \S+ not found/.test(message)) return;
  // Capture blacklist — repetitive walk/scan messages that vary per iteration
  // (dates, stores) defeat fingerprint dedup and previously grew RemoteLogEntry
  // to 200k+ rows/day. Source-side aggregation is the primary fix; this stops
  // any stragglers from legacy cached bundles still emitting them.
  for (const rx of REMOTE_LOG_CAPTURE_BLACKLIST) {
    if (rx.test(message)) return;
  }
  // iOS PWA drivers: a lost lock or a breadcrumb gap is expected, not a fault.
  if (IOS_PWA_QUIET_GPS_RX.test(message) && isIosPwaDevice() && await isIosPwaQuietUser()) return;
  if (RATE_LIMIT_NOISE_RX.test(message)) {
    const _noiseNow = Date.now();
    if (_noiseNow - lastRateLimitNoiseSentAt < RATE_LIMIT_NOISE_MIN_INTERVAL_MS) return;
    lastRateLimitNoiseSentAt = _noiseNow; // this one ships as the device's storm heartbeat
  }
  if (GPS_NOISE_RX.test(message)) {
    const _gpsNoiseNow = Date.now();
    if (_gpsNoiseNow - lastGpsNoiseSentAt < GPS_NOISE_MIN_INTERVAL_MS) return;
    lastGpsNoiseSentAt = _gpsNoiseNow; // this one ships as the device's traffic heartbeat
  }
  let _effectiveLevel = level;
  if (NATIVE_PLUGIN_NOISE_RX.test(message)) {
    // OWNER DIRECTIVE (Nov 12 2026): stop shipping this at all. ALREADY_STARTED
    // and the background-location refusal are benign by design (the foreground
    // GPS service is still running during a reload), and even the one-per-30-min
    // heartbeat kept them in every hourly digest as warn rows, drowning the real
    // failures. Local console output is untouched; nothing reaches RemoteLogEntry.
    return;
  }
  if (REALTIME_TRANSPORT_NOISE_RX.test(message)) {
    const _rtNow = Date.now();
    if (_rtNow - lastRealtimeNoiseSentAt < REALTIME_NOISE_MIN_INTERVAL_MS) return;
    lastRealtimeNoiseSentAt = _rtNow; // this one ships as the device's socket-drop heartbeat
    if (isWeakConnectivity() && _effectiveLevel === 'error') {
      // Weak link: expected drop, not a fault. Keep it visible as a warning.
      _effectiveLevel = 'warn';
    }
  }
  // Hot-module swap (editor dev server only, never a production bundle).
  // OWNER ALERT, Dec 10 2026: two dashboard crashes on THE-DESKTOP(Editor) that
  // I reported as a hook-order bug. They were not. Each one landed inside a
  // minute of a push, and every row carried Vite's ?t=<epoch> hot-update marker:
  // editing a module while the dashboard is mounted changes that component's
  // hook list, so React warns about hook order and then reads a shifted effect
  // slot and throws "Cannot read properties of null (reading 'destroy')".
  // A reload clears it, so it ships as a warning and never pages the owner.
  const HOT_SWAP_RX = /[?&]t=\d{10,}/;
  if (_effectiveLevel === 'error' && HOT_SWAP_RX.test(message)
      && (/change in the order of Hooks/.test(message) || /reading 'destroy'/.test(message))) {
    _effectiveLevel = 'warn';
  }
  if (shouldSkipDuplicateLog(_effectiveLevel, message)) return;

  const me = await getMe();
  // Prefer the AppUser display name over the platform login name (see
  // resolveAppUserDisplayName above). Never blocks the log write: a miss falls
  // back to the platform name for this row only.
  let _displayName = me?.id ? await resolveAppUserDisplayName(me.id).catch(() => null) : null;
  if (!_displayName) _displayName = me?.full_name || null;
  if (_displayName && me?.id && _displayName !== me?.full_name) backfillBufferedUserNames(me.id, _displayName);
  const { deviceType, os, shell: agentShell } = getUserAgentInfo();
  // Shell this row came from (owner request Dec 12 2026): 'apk' | 'pwa' | 'browser'.
  const appShell = agentShell || getAppShell();
  const currentDevice = me?.id ? await getCurrentDevice(me.id).catch(() => null) : null;
  const current = readBuffer();
  current.push({
    level: _effectiveLevel,
    message,
    ...(extra.eventType ? { event_type: extra.eventType } : {}),
    timestamp: new Date().toISOString(),
    user_id: me?.id || null,
    user_name: _displayName || null,
    device_identifier: getDeviceIdentifier(),
    device_type: currentDevice?.device_info?.device_type || deviceType,
    os: currentDevice?.device_info?.os || os,
    page: window.location.pathname,
    session_id: getSessionId(),
    metadata: {
      device_name: currentDevice?.device_name || null,
      device_os: currentDevice?.device_info?.os || os || null,
      device_type: currentDevice?.device_info?.device_type || deviceType || null,
      // Runtime shell, not UA-derived: an installed Android PWA and a Chrome tab
      // are byte-identical in the user agent.
      device_shell: currentDevice?.device_info?.shell || appShell || null,
      // DOMAIN MIGRATION (owner request Oct 25 2026): record which URL this
      // bundle was served from so device→domain mapping is verifiable server-side.
      host: (typeof window !== 'undefined' && window.location?.hostname) ? window.location.hostname : null,
      ...(extra.metadata || {})
    }
  });
  writeBuffer(current);

  if (current.length >= (Number(settings?.batch_size) || 20)) {
    flushNow().catch(() => {});
  }
};

export const remoteLogger = {
  log: (...args) => enqueue('log', args),
  info: (...args) => enqueue('info', args),
  warn: (...args) => enqueue('warn', args),
  error: (...args) => enqueue('error', args),
  debug: (...args) => enqueue('debug', args),
  event: (eventType, message, metadata = {}, level = 'warn') =>
    enqueue(level, [`[DEVICE_HEALTH] ${eventType} | ${message}`], { eventType, metadata })
};

export const initRemoteLogger = async () => {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;

  const settings = await loadSettings();
  scheduleFlush(Number(settings?.flush_interval_ms) || 15000);

  const original = {
    log: console.log.bind(console),
    info: console.info.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console),
    debug: console.debug.bind(console)
  };

  ['log', 'info', 'warn', 'error', 'debug'].forEach((level) => {
    console[level] = (...args) => {
      if (!suppressConsoleCapture) {
        enqueue(level, args).catch(() => {});
      }
      original[level](...args);
    };
  });

  window.addEventListener('beforeunload', () => {
    flushNow().catch(() => {});
  });
};