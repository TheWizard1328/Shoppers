/**
 * serverOptimizationMode.js — owner-toggleable SERVER-SIDE route optimization
 * (owner plan, Oct 16 2026). The app owner can switch between the client-side
 * engine (default, battle-tested) and the server-side duplicate
 * (rxServerRouteOptimizer backend function) for testing, and fall back anytime.
 *
 * ONE SETTING, EVERY DRIVER (owner directive, Dec 11 2026): "whatever path I have
 * set for the route optimization be it server side or client side that is the
 * path everybody will be using. But if the device detects an extremely weak
 * signal then it should fall back to the client side."
 *
 * So `serverSideOptimization` in the 'route_optimization' AppSettings is now the
 * ROLLOUT SWITCH, not an owner-only test: whoever is signed in resolves the same
 * armed value and runs the same engine. The owner still owns the switch itself
 * (toggleActiveOptimizationEngine and the settings panel stay owner-only), which
 * doubles as the global kill switch back to the client engine.
 *
 * The one exception is the device's own connection: a dead or barely-there
 * network falls back to the client engine for THAT RUN (getWeakNetworkReason),
 * because a server run would only time out and fall back anyway. The decision is
 * never sticky, so the next optimize on a recovered connection tries the server
 * again.
 *
 * UI contract (owner spec): when SERVER side is active the manual re-optimize
 * FAB turns BLUE and shows an 'S' corner badge (same corner as the map cycle
 * FAB's 1/2/3); CLIENT side keeps GREEN + 'C'. The stop-card Navigate button
 * and the immersive-mode Navigate FAB follow the same scheme.
 */

import { edmontonNowMinutes, edmontonTodayKey } from './albertaTime';
import { WEB_VERSION } from '@/version';
import { useEffect, useState } from 'react';
import { inheritPickupWindows as sharedInheritPickupWindows } from '../../../base44/functions/rxServerRouteOptimizer/routeRules.js';
import { getPolylineRoutePrefs } from '@/components/utils/polylineRoutePrefs';
import { getAppSettingRows, refreshAppSetting } from './appSettingsCache';
import { getWinterModeSettings } from './winterModeSettings';
import { base44 } from '@/api/base44Client';
import { isAppOwner } from './userRoles';
import { getDeliveryCoords, getLatestFinishedDelivery } from './clientRouteEngine';
import { pickPolylineOrigin, polylineEndPoint, seedNearestNeighborOrder as sharedSeedNearestNeighborOrder } from '../../../base44/functions/rxServerRouteOptimizer/routeRules.js';
import { runSharedOrderingPasses as sharedRunOrderingPasses } from '../../../base44/functions/rxServerRouteOptimizer/routeRules.js';

const MODE_CACHE_TTL_MS = 60 * 1000;

// ── THREE ENGINES (owner request Dec 22 2026) ──────────────────────────────
// "give me the option to have a third phase of the tap and hold on the map cycle
// Fab to switch between client side server side and AI model. But until it's
// fully tested I would need the AI model to only be app owner accessible while I
// test."
//
// The stored value is `optimizationEngine` on the same 'route_optimization' row;
// `serverSideOptimization` is kept in step so every older reader (and the
// settings panel) still sees a sane boolean.
// OWNER DIRECTIVE (Dec 23 2026): "make the AI optimizer active for all users if I
// set it as active on my end. Currently it is gated to just me the app owner. If I
// select the AI then it should also be the one used for other users and not
// bypassed." So the stored value is now the single source of truth for everyone:
// 'ai' resolves to 'ai' for every signed-in user, drivers and dispatchers
// included. The AI path used to fall back to 'server' for non-owners, which meant
// arming it changed only the owner's own route. Only the OWNER can still CHANGE
// the engine (setActiveOptimizationEngine / cycleActiveOptimizationEngine stay
// owner-gated) — everyone else follows whatever he last selected.
export const OPTIMIZATION_ENGINES = ['client', 'server', 'ai'];

export const resolveOptimizationEngine = (value, user) => {
  const raw = String(value?.optimizationEngine || '').toLowerCase();
  if (raw === 'ai') return 'ai';
  if (raw === 'server') return 'server';
  if (raw === 'client') return 'client';
  return value?.serverSideOptimization === true ? 'server' : 'client';
};

/** Badge letter + colour for the FABs and the Navigate buttons. */
export const getEngineBadge = (mode) => (
  mode === 'ai'
    ? { letter: 'A', label: 'AI model', fab: 'bg-violet-600 hover:bg-violet-700', tone: 'violet' }
    : mode === 'server'
      ? { letter: 'S', label: 'Server engine', fab: 'bg-blue-600 hover:bg-blue-700', tone: 'blue' }
      : { letter: 'C', label: 'Client engine', fab: 'bg-emerald-600 hover:bg-emerald-700', tone: 'emerald' }
);

/**
 * WEAK-SIGNAL FALLBACK (owner directive, Dec 11 2026). The server engine costs a
 * round trip to the Deno function plus a server-side HERE call; on a dead or
 * barely-there connection that is a long wait followed by a client fallback
 * anyway. Read the platform's own Network Information rather than guessing, and
 * only for genuinely extreme cases - offline, data saver, slow-2g, 2g - so a
 * normal 3g or flaky-but-usable connection still gets the armed engine.
 * Returns a short reason string, or null when the connection is good enough.
 * Per run only: nothing here is cached or remembered.
 */
export const getWeakNetworkReason = () => {
  try {
    if (typeof navigator === 'undefined') return null;
    if (navigator.onLine === false) return 'offline';
    const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection || null;
    if (!conn) return null;
    if (conn.saveData === true) return 'save_data';
    const type = String(conn.effectiveType || '').toLowerCase();
    if (type === 'slow-2g' || type === '2g') return `effective_type_${type.replace('-', '_')}`;
    return null;
  } catch (_) {
    return null;
  }
};
let _cachedMode = { mode: 'client', at: 0, checked: false };

/**
 * Resolve the ACTIVE engine ('server' | 'client') for THIS user's device.
 * Server mode requires BOTH the setting to be armed AND the user to be the app
 * owner (owner-only rollout phase).
 */
let _cachedAuthUser = null;

// Resolve the authenticated platform user when no explicit user object is
// handed in (the coordinator runs outside React tree). role === 'admin' is the
// App Owner check (userRoles.isAppOwner). Cached 5 min.
const resolveAuthUser = async () => {
  if (_cachedAuthUser) return _cachedAuthUser;
  try {
    const { base44 } = await import('@/api/base44Client');
    const me = await base44.auth.me();
    if (me?.id) {
      _cachedAuthUser = me;
      setTimeout(() => { _cachedAuthUser = null; }, 5 * 60 * 1000);
    }
    return me || null;
  } catch (_) {
    return null;
  }
};

// ── ONE SETTINGS ROW WINS (owner report Dec 1 2026) ────────────────────────
// "Both should be using these route optimization settings from within the app's
// route optimization settings." Two 'route_optimization' rows existed (one
// 'best', one stale 'fastest' with serverSideOptimization true), and every
// reader took rows[0] — whichever the API happened to return — so the engine
// choice and the HERE search could differ between two runs of the same route.
// The duplicate is gone; this picker keeps it that way: the MOST RECENTLY
// UPDATED row is the one the settings panel last saved, so a stray duplicate
// can never win again.
const pickRouteOptimizationRow = (rows) => {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  return rows.slice().sort((a, b) => {
    const ta = Date.parse(a?.updated_date || a?.created_date || 0) || 0;
    const tb = Date.parse(b?.updated_date || b?.created_date || 0) || 0;
    return tb - ta;
  })[0];
};

export const getActiveOptimizationEngine = async (currentUser = null) => {
  const user = currentUser || (await resolveAuthUser());
  // Must be signed in - the server engine needs an authenticated caller.
  if (!user) return 'client';
  // Extremely weak signal: this device runs the client engine for this pass, so
  // the badge tells the truth about what will actually sequence the route.
  if (getWeakNetworkReason()) return 'client';
  if (_cachedMode.checked && Date.now() - _cachedMode.at < MODE_CACHE_TTL_MS) {
    return _cachedMode.mode;
  }
  try {
    const rows = await getAppSettingRows('route_optimization');
    const value = pickRouteOptimizationRow(rows)?.setting_value || {};
    const mode = resolveOptimizationEngine(value, user);
    _cachedMode = { mode, at: Date.now(), checked: true };
    return _cachedMode.mode;
  } catch (_) {
    return 'client';
  }
};

/** Invalidate the cached mode (called after the settings panel saves). */
/**
 * Flip the owner's engine without opening the settings panel - used by the
 * 3-second press-and-hold on the manual re-optimize FAB (owner request,
 * Nov 16 2026). Writes the SAME two places the panel writes (the
 * 'route_optimization' AppSettings row and the device cache), then clears the
 * mode cache so the blue/green S/C badges flip immediately.
 */
const readEngineFresh = async (user) => {
  try {
    const rows = await refreshAppSetting('route_optimization');
    const value = pickRouteOptimizationRow(rows)?.setting_value || {};
    return resolveOptimizationEngine(value, user);
  } catch (_) {
    return 'client';
  }
};

/** Write one engine (client | server | ai) to the settings row + device cache. */
export const setActiveOptimizationEngine = async (mode, currentUser = null) => {
  const user = currentUser || (await resolveAuthUser());
  if (!user || !isAppOwner(user)) return null;
  const next = OPTIMIZATION_ENGINES.includes(String(mode || '').toLowerCase())
    ? String(mode).toLowerCase()
    : 'client';
  try {
    const rows = await refreshAppSetting('route_optimization');
    const row = pickRouteOptimizationRow(rows);
    if (!row?.id) return null;
    const value = { ...(row.setting_value || {}) };
    value.optimizationEngine = next;
    value.serverSideOptimization = next !== 'client';
    await base44.entities.AppSettings.update(row.id, { setting_value: value });
    try {
      const raw = localStorage.getItem('rxdeliver_route_optimization_settings');
      const cached = raw ? (JSON.parse(raw) || {}) : {};
      cached.optimizationEngine = next;
      cached.serverSideOptimization = next !== 'client';
      localStorage.setItem('rxdeliver_route_optimization_settings', JSON.stringify(cached));
    } catch (_) {}
    invalidateOptimizationModeCache();
    // The engine just WRITTEN is the answer. It used to be re-read through
    // forceResolveOptimizationMode, which short-circuits to 'client' on a weak
    // connection, so the bubble could name an engine that was never stored.
    const resolved = next;
    _cachedMode = { mode: next, at: Date.now(), checked: true };
    _publishEngine(next, Date.now());

    // FITTING THE AI MODEL (owner request Dec 22 2026): switching to the AI
    // engine is the moment its model should be current, so the fit runs here,
    // owner-only and fire-and-forget — the switch never waits on it. The fit
    // reads the app's own delivery history and calls no provider at all.
    if (next === 'ai') {
      Promise.resolve()
        .then(async () => {
          const { base44: sdk } = await import('@/api/base44Client');
          const res = await sdk.functions.invoke('rxRouteLearner', { days: 60 });
          const model = res?.data?.model;
          if (model?.samples) {
            console.log(`[AiOptimizer] model fitted from ${model.samples.legs} legs / ${model.samples.stops} stops: ETA offset ${model.ladderOffsetMinutesGlobal} min, service ${model.serviceMinutesGlobal} min, speed ${model.speedKmhGlobal} km/h`);
          } else {
            console.warn('[AiOptimizer] model fit returned no samples:', res?.data?.reason || res?.data?.error || 'unknown');
          }
        })
        .catch((err) => console.warn('[AiOptimizer] model fit failed (AI mode still on):', err?.message || err));
    }

    try { window.dispatchEvent(new CustomEvent('optimizationEngineChanged', { detail: { mode: resolved } })); } catch (_) {}
    return resolved;
  } catch (err) {
    console.warn('[serverOptimizationMode] setActiveOptimizationEngine failed:', err?.message || err);
    return null;
  }
};

/**
 * Owner press-and-hold cycle (owner request Dec 22 2026): client -> server -> AI
 * -> client. The current value is read fresh (never the 60s cache and never the
 * weak-network short-circuit) so a slow connection cannot make the cycle skip a
 * state or start over.
 */
let _cycleInFlight = null;
export const cycleActiveOptimizationEngine = async (currentUser = null) => {
  const user = currentUser || (await resolveAuthUser());
  if (!user || !isAppOwner(user)) return null;
  // Single flight: a second hold that lands while the first write is still going
  // joins it and gets the SAME engine back, so two holds can never both read the
  // old value and write the same "next" (which looked like the cycle stayed put).
  if (_cycleInFlight) return _cycleInFlight;
  _cycleInFlight = (async () => {
    try {
      const current = await readEngineFresh(user);
      const idx = OPTIMIZATION_ENGINES.indexOf(current);
      const next = OPTIMIZATION_ENGINES[(idx + 1) % OPTIMIZATION_ENGINES.length];
      return await setActiveOptimizationEngine(next, user);
    } finally {
      _cycleInFlight = null;
    }
  })();
  return _cycleInFlight;
};

/** Kept for older bundles that still call the two-state name. */
export const toggleActiveOptimizationEngine = (currentUser = null) => cycleActiveOptimizationEngine(currentUser);

export const invalidateOptimizationModeCache = () => {
  _cachedMode = { mode: 'client', at: 0, checked: false };
};

/**
 * Authoritative re-resolve: skips the shared settings cache (memory/IDB can
 * serve rows up to 10 min old — the Oct 16 badge bug: toggling the switch
 * didn't flip the S/C badges until an app restart because the 60s memory
 * cache kept returning the pre-toggle value). Also refreshes the shared
 * cache so every other consumer sees the new value immediately.
 */
export const forceResolveOptimizationMode = async (currentUser = null) => {
  const user = currentUser || (await resolveAuthUser());
  if (!user) return 'client';
  if (getWeakNetworkReason()) return 'client';
  try {
    const rows = await refreshAppSetting('route_optimization');
    const value = pickRouteOptimizationRow(rows)?.setting_value || {};
    const mode = resolveOptimizationEngine(value, user);
    _cachedMode = { mode, at: Date.now(), checked: true };
    return mode;
  } catch (_) {
    return 'client';
  }
};

// ── ONE SOURCE OF TRUTH FOR THE ENGINE (owner report Dec 29 2026) ───────────
// "there's times where I'll tap and hold on the Fab when it's in AI mode and it
// switches to client side mode and it says the wrong mode when it switches to
// each mode." His video shows the badge on S while the bubble read "AI model ON".
// CAUSE: the bubble text came from cycleActiveOptimizationEngine's return value,
// while the badge letter, the button colour and the bubble's own colour came from
// a per-component hook that only caught up on a 30 s poll (nothing listened for
// optimizationEngineChanged), and four components each ran their own copy. So the
// pieces of one FAB could name different engines, and the next hold could start
// from a state the badge was not showing.
// FIX: one module-level store. Every reader (hook, badge, colour, bubble) reads it;
// the cycle is the only writer and it publishes the engine it WROTE, so the
// display can never disagree with the stored value. A poll or a websocket echo
// can still correct it, but never backwards past a newer local write.
const _engineListeners = new Set();
let _engineStore = { mode: 'client', writtenAt: 0 };
const _publishEngine = (mode, writtenAt = 0) => {
  if (!OPTIMIZATION_ENGINES.includes(mode)) return;
  // A poll/echo that started BEFORE the latest local write must not undo it.
  if (writtenAt && writtenAt < _engineStore.writtenAt) return;
  if (_engineStore.mode === mode && (!writtenAt || writtenAt === _engineStore.writtenAt)) return;
  _engineStore = { mode, writtenAt: writtenAt || _engineStore.writtenAt };
  _engineListeners.forEach((fn) => { try { fn(mode); } catch (_) { /* listener error is not ours */ } });
};
/** The engine the display shows right now (synchronous). */
export const getDisplayedOptimizationEngine = () => _engineStore.mode;

/** React hook for badge/button rendering: shared store plus a quiet refresh. */
export const useOptimizationEngineMode = (currentUser) => {
  const [mode, setMode] = useState(_engineStore.mode);
  useEffect(() => {
    let cancelled = false;
    const listener = (m) => { if (!cancelled) setMode(m); };
    _engineListeners.add(listener);
    // Catch up to whatever the store already holds (another component may have
    // resolved or written since this one rendered).
    setMode(_engineStore.mode);
    const resolve = async () => {
      const startedAt = Date.now();
      const active = await getActiveOptimizationEngine(currentUser);
      _publishEngine(active, startedAt);
    };
    resolve();
    const interval = setInterval(resolve, 30 * 1000);
    const onSettingsSaved = async () => {
      const startedAt = Date.now();
      const freshMode = await forceResolveOptimizationMode(currentUser);
      _publishEngine(freshMode, startedAt);
    };
    // WS cross-device path: another owner device flipped the stored engine.
    const onAppSettingsUpdated = async (event) => {
      const updated = event?.detail?.data || event?.detail;
      if (updated?.setting_key !== 'route_optimization') return;
      invalidateOptimizationModeCache();
      const startedAt = Date.now();
      const m = await getActiveOptimizationEngine(currentUser);
      _publishEngine(m, startedAt);
    };
    // The cycle itself announces the engine it wrote.
    const onEngineChanged = (event) => {
      const m = event?.detail?.mode;
      if (m) _publishEngine(m, Date.now());
    };
    window.addEventListener('routeOptimizationSettingsSaved', onSettingsSaved);
    window.addEventListener('appSettingsUpdated', onAppSettingsUpdated);
    window.addEventListener('optimizationEngineChanged', onEngineChanged);
    return () => {
      cancelled = true;
      _engineListeners.delete(listener);
      clearInterval(interval);
      window.removeEventListener('routeOptimizationSettingsSaved', onSettingsSaved);
      window.removeEventListener('appSettingsUpdated', onAppSettingsUpdated);
      window.removeEventListener('optimizationEngineChanged', onEngineChanged);
    };
  }, [currentUser?.id]);
  return mode;
};

// ─── Request builder ──────────────────────────────────────────────────────────
// Builds the rxServerRouteOptimizer request from the coordinator's resolved
// live data. ALL waypoint/origin resolution happens HERE on the client (fresh
// IDB/local state) — the server function performs ZERO route-data reads, which
// is the freshness safeguard for the previous server-side attempt's failure.


const FINISHED_STATUSES = ['completed', 'failed', 'cancelled'];
const isInterStoreDeliveryId = (deliveryId) =>
  String(deliveryId || '').startsWith('ISP') || String(deliveryId || '').startsWith('ISD');

const parseTimeToMinutesLocal = (timeStr) => {
  if (!timeStr || typeof timeStr !== 'string') return null;
  const parts = timeStr.split(':');
  if (parts.length < 2) return null;
  const h = parseInt(parts[0], 10);
  const m = parseInt(parts[1], 10);
  if (isNaN(h) || isNaN(m)) return null;
  return h * 60 + m;
};

// Minutes -> 'HH:MM' (client engine parity for the past-window clamp).
const formatMinutesToTimeLocal = (minutes) => {
  const total = Math.max(0, Math.min(23 * 60 + 59, Math.round(Number(minutes) || 0)));
  const h = Math.floor(total / 60);
  const m = total % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
};

// SHARED Alberta rule (albertaTime) - Intl America/Denver is an hour behind
// after the Nov 1 2026 fall-back Alberta did not take, and the server request's
// currentMinutes drives window clamping + band sort.
const edmontonNowMinutesLocal = () => {
  try {
    return edmontonNowMinutes();
  } catch (_) {
    return 0;
  }
};

const edmontonTodayStr = () => {
  try {
    return edmontonTodayKey();
  } catch (_) {
    return '';
  }
};

// Per-stop deviation vias (client routePolylineGenerator parity): valid GPS
// points recorded while the driver strayed off the planned leg, newest last,
// capped at 3. STALE GUARD (client dropStaleVias): points recorded BEFORE
// the current leg's origin completed belong to older legs — routing through
// them bends the leg backward.
const _stopDeviationVias = (delivery, latestFinished) => {
  const raw = Array.isArray(delivery?.deviation_waypoints) ? delivery.deviation_waypoints : [];
  const originMs = latestFinished?.actual_delivery_time ? new Date(latestFinished.actual_delivery_time).getTime() : null;
  const valid = raw
    .filter((pt) => pt && Number.isFinite(Number(pt.lat)) && Number.isFinite(Number(pt.lng)))
    .filter((pt) => {
      // A missing timestamp is NEVER a reason to drop a via (the array is stored
      // chronologically) — only a timestamp KNOWN to predate this leg's origin
      // disqualifies a point.
      if (!Number.isFinite(originMs)) return true;
      const t = pt?.timestamp ? new Date(pt.timestamp).getTime() : NaN;
      return !Number.isFinite(t) || t >= originMs;
    });
  // Re-order by timestamp ONLY when every point carries one; otherwise keep the
  // stored order (an unstamped point must not jump to the front of the chain).
  const _allStamped = valid.every((pt) => {
    const t = pt?.timestamp ? new Date(pt.timestamp).getTime() : NaN;
    return Number.isFinite(t);
  });
  const ordered = _allStamped
    ? [...valid].sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime())
    : valid;
  // No cap (owner rule Dec 11 2026): every point of the leg is a via.
  return ordered.map((pt) => ({ lat: Number(pt.lat), lng: Number(pt.lng) }));
};

const crowFliesKmLocal = (lat1, lng1, lat2, lng2) => {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
};

export const buildServerOptimizeRequest = async ({
  deliveries, patients = [], stores = [], appUsers = [],
  driverId, deliveryDate, preserveExistingOrder = false,
  clearNextDeliveryLock = false, startingStopOrder = null,
  forceRegenerate = false,
  preserveDeviationStopIds = [],
}) => {
  const patientMap = new Map((patients || []).map(p => [p.id, p]));
  const storeMap = new Map((stores || []).map(s => [s.id, s]));
  const driverDeliveries = (deliveries || []).filter(d =>
    d && String(d.driver_id) === String(driverId) && d.delivery_date === deliveryDate);
  if (driverDeliveries.length === 0) return { supported: false, reason: 'no_deliveries' };

  // OWNER REPORT (Dec 2 2026, w30): stop 12 (patient 6a30239dd3b780be8deec9cf,
  // 18524 77 Ave NW) entered the server payload carrying the CALLINGWOOD STORE's
  // coordinates because that patient was missing from this device's cached
  // patients array, and getDeliveryCoords used to fall back to the store for a
  // stop that HAS a patient_id. The server then routed marker -> store (4 m),
  // stamped a 1-minute ETA and stored an 8 m current leg, so the blue current
  // leg collapsed to a dot at Robert's parked position. Hydrate every patient the
  // route needs before building the payload: a stale cache can no longer
  // re-address a patient stop.
  const _neededPatientIds = [...new Set(driverDeliveries.map((d) => d?.patient_id).filter(Boolean))];
  const _missingPatientIds = _neededPatientIds.filter((id) => !patientMap.has(id)).slice(0, 8);
  if (_missingPatientIds.length) {
    // DEMO MODE (Dec 22 2026): a demo route's patients are DemoPatient rows, so the
    // hydration read has to follow the same entity the dashboard reads from —
    // otherwise every demo stop stays coordinate-less and the engine drops it.
    let _patientEntity = base44.entities.Patient;
    try {
      const { getEntityFor } = await import('./dataManagerEntities');
      _patientEntity = (await getEntityFor('Patient')) || _patientEntity;
    } catch (_) { /* keep the real entity */ }
    await Promise.all(_missingPatientIds.map(async (id) => {
      try {
        const rows = await _patientEntity.filter({ id });
        if (rows?.[0]) patientMap.set(rows[0].id, rows[0]);
        console.warn(`[serverOptimizationMode] hydrated missing patient ${id} before building the payload`);
      } catch (_) {
        // Offline: getDeliveryCoords now returns null for an unresolvable patient
        // stop instead of silently using the store's address.
      }
    }));
  }

  const completed = driverDeliveries.filter(d => FINISHED_STATUSES.includes(String(d.status || '').toLowerCase()));
  // ── STOP-POOL PARITY (owner report Nov 3 2026: 'two separate thorough
  // optimizations between the server and client side optimizers, they're both
  // different with the same active stops') ────────────────────────────────────
  // The client engine sequences ONLY in_transit / en_route / pending
  // (ACTIVE_STATUSES + pending in clientRouteEngine). The server used to take
  // EVERY non-finished delivery, so any other status (staged, assigned, …)
  // entered the server's waypoint list and silently changed the sequence.
  // Same pool or the two engines can never agree.
  const SEQUENCED_STATUSES = ['in_transit', 'en_route', 'pending'];
  const IN_FLIGHT_STATUSES = ['in_transit', 'en_route'];
  const _inFlight = driverDeliveries.filter(d =>
    IN_FLIGHT_STATUSES.includes(String(d.status || '').toLowerCase()));
  const _pendingStops = driverDeliveries.filter(d =>
    String(d.status || '').toLowerCase() === 'pending');
  let active = [..._inFlight, ..._pendingStops];
  if (active.length === 0) return { supported: false, reason: 'no_active_stops' };

  let driverAppUser = (appUsers || []).find(au => au?.user_id === driverId || au?.id === driverId) || {};
  // IDENTITY GUARD (Oct 22 2026, parity with clientRouteEngine): reject a
  // locally-found record whose user_id belongs to a different driver —
  // stale/foreign data must never set another driver's home as this route's
  // origin.
  if (driverAppUser && driverAppUser.user_id && String(driverAppUser.user_id) !== String(driverId)) {
    console.warn(`[serverOptimizationMode] AppUser match REJECTED (user_id=${driverAppUser.user_id} != driverId=${driverId}) — treating as not found`);
    driverAppUser = {};
  }
  // ── SEQUENCER INPUT SEED (owner rule Dec 1 2026) ──────────────────────────
  // The sequencer keeps the INPUT order of stops that share a window floor, so a
  // tied group (three stops all at 18:00) comes back in whatever order this list
  // was in — the dashboard's stop_order — and a wrong order is never repaired.
  // Seed the list nearest-first from the driver's current location and let the
  // sequencer's answer stand: no distance-from-store ordering (Accept All only),
  // and no post-sequencing tie-break.
  try {
    if (active.length > 1) {
      // OWNER RULE (Dec 18 2026): "when optimizing or poly lining routes that are
      // on future dates it should ignore the driver's location". A future-dated
      // route is not driven from where the driver stands today, so the seed falls
      // back to their home instead of their live fix.
      const _seedIsToday = String(deliveryDate || '').slice(0, 10) === edmontonTodayStr();
      const _seedLat = _seedIsToday ? Number(driverAppUser?.current_latitude) : NaN;
      const _seedLng = _seedIsToday ? Number(driverAppUser?.current_longitude) : NaN;
      const _seedOrigin = Number.isFinite(_seedLat) && Number.isFinite(_seedLng)
        ? { lat: _seedLat, lng: _seedLng } : null;
      const _homeLat = Number(driverAppUser?.home_latitude);
      const _homeLng = Number(driverAppUser?.home_longitude);
      const _seedHome = Number.isFinite(_homeLat) && Number.isFinite(_homeLng) ? { lat: _homeLat, lng: _homeLng } : null;
      const _seeded = sharedSeedNearestNeighborOrder(active, _seedOrigin, (d) => getDeliveryCoords(d, patientMap, storeMap), _seedHome);
      if (_seeded.length === active.length) {
        const _moved = _seeded.some((d, i) => d !== active[i]);
        active = _seeded;
        if (_moved) console.log(`[serverOptimizationMode] sequencer input seeded nearest-first from ${_seedOrigin ? 'the driver position' : 'the first stop'} (${active.length} stop(s))`);
      }
    }
  } catch (_seedErr) {
    console.warn(`[serverOptimizationMode] sequencer seed skipped (non-fatal):`, _seedErr?.message || _seedErr);
  }

  // OWNER REPORT (Oct 27 2026): the server builder had NO DB fallback — a
  // stale/empty appUsers array left home=null, polylineOrigin=null, and the
  // server anchored the current leg at the driver's LIVE GPS (parking-lot
  // stub instead of the home->stop leg). Mirror the client engine's capped
  // DB fallback so the HOME always resolves.
  const _homeMissing = !driverAppUser
    || !(Number.isFinite(Number(driverAppUser.home_latitude)) && Number.isFinite(Number(driverAppUser.home_longitude)));
  if (_homeMissing) {
    try {
      const { base44 } = await import('@/api/base44Client');
      const dbRows = await Promise.race([
        base44.entities.AppUser.filter({ user_id: driverId }).catch(() => []),
        new Promise((res) => setTimeout(() => res([]), 8000)),
      ]);
      const fresh = Array.isArray(dbRows) && dbRows.length > 0 ? dbRows[0] : null;
      if (fresh && Number.isFinite(Number(fresh.home_latitude)) && Number.isFinite(Number(fresh.home_longitude))) {
        driverAppUser = { ...driverAppUser, ...fresh };
        console.warn(`[serverOptimizationMode] AppUser home resolved via DB fallback (home=${fresh.home_latitude},${fresh.home_longitude}) — local appUsers array was stale/incomplete (owner Oct 27)`);
      } else if (driverAppUser && !driverAppUser.user_id) {
        driverAppUser = fresh || driverAppUser;
      }
    } catch (_) { /* keep local value */ }
  }
  const home = Number.isFinite(Number(driverAppUser.home_latitude)) && Number.isFinite(Number(driverAppUser.home_longitude))
    ? { lat: Number(driverAppUser.home_latitude), lng: Number(driverAppUser.home_longitude) }
    : null;

  // SEQUENCING-ORIGIN PARITY (owner report Oct 21 2026: server and client
  // produced completely different orders on the same route). The CLIENT
  // engine anchors HERE sequencing at the LOCKED next stop (routeOriginStop
  // — the stop the driver is currently driving to) and keeps that stop
  // pinned first, excluded from resequencing. The server previously
  // anchored at the LAST FINISHED stop — a different point on the map, so
  // HERE sequenced from there and produced a different order. Now BOTH
  // engines anchor identically: locked next stop → last finished → home →
  // first active.
  // ── PINNED NEXT-STOP PARITY (owner report Nov 3 2026) ────────────────────
  // The CLIENT locks a next stop even when NOTHING is flagged isNextDelivery:
  // it falls back to the first IN-FLIGHT stop (in_transit / en_route) and pins
  // it at position 1, excluding it from HERE sequencing. The server only ever
  // pinned a real isNextDelivery flag, so on a fresh batch (nothing flagged)
  // the server resequenced that stop freely while the client held it first —
  // two different orders for the same stops. Same rule now, including the
  // preserveExistingOrder / clearNextDeliveryLock exemptions.
  const _explicitNextRaw = active.find(d => d?.isNextDelivery === true) || null;
  const _explicitNextIsInFlight = !!_explicitNextRaw
    && IN_FLIGHT_STATUSES.includes(String(_explicitNextRaw.status || '').toLowerCase());
  const _implicitNext = !_explicitNextRaw
    ? (active.find(d => IN_FLIGHT_STATUSES.includes(String(d.status || '').toLowerCase())) || null)
    : null;
  const explicitNext = (!preserveExistingOrder && !clearNextDeliveryLock)
    ? (_explicitNextIsInFlight ? _explicitNextRaw : (_implicitNext || null))
    : null;
  // OWNER SPEC (Oct 26 2026): manual reorders / force-regenerate runs
  // repolyline ALL active stops in the caller's order, chained from the
  // most recent completed stop through the driver's live GPS — the dragged
  // stop is NOT a sequencing origin here (it was moved INTO the chain and
  // must get its own regenerated leg like every other stop). The pre-write
  // in the panel handler has already set isNextDelivery on it; we pass that
  // id so the server stamps the same flag.
  // OWNER RULE (Nov 27 2026): "clicking Start should run a full route
  // optimization from that point forward." forceRegenerate only means
  // "redraw every leg" — it is NOT a request to keep the caller's order. It
  // used to count as quickReorder, which dropped the explicit next stop and
  // anchored the tour at the LAST COMPLETED stop, so a Start re-sequenced the
  // route from where the driver had already been instead of from the stop he
  // just started. Only preserveExistingOrder keeps an order now (Quick Adjust
  // and every other keep-my-order caller passes it explicitly), so a Start
  // pins the started stop and sequences the rest FROM it.
  const quickReorder = preserveExistingOrder;
  let origin = null;
  if (quickReorder) {
    const latestFinished = getLatestFinishedDelivery(completed);
    if (latestFinished) {
      const c = getDeliveryCoords(latestFinished, patientMap, storeMap);
      if (c) origin = c;
    }
  }
  if (!origin && !quickReorder && explicitNext) {
    const c = getDeliveryCoords(explicitNext, patientMap, storeMap);
    if (c) origin = c;
  }
  // A finished PICKUP is not "the route has started" for anchoring purposes: the
  // driver who completed the Hamptons pickup is still standing in that lot, and
  // anchoring at the pickup's pin must not pre-empt the live GPS fix below.
  const _finishedDeliveries = completed.filter((d) => !!d.patient_id);
  if (!origin) {
    const latestFinished = getLatestFinishedDelivery(_finishedDeliveries);
    if (latestFinished) {
      const c = getDeliveryCoords(latestFinished, patientMap, storeMap);
      if (c) origin = c;
    }
  }
  // LIVE ARRIVAL ANCHOR (owner report Nov 30 2026): "the optimizer only takes the
  // driver's home to the first stop on a route that has not been started instead of
  // the driver's location to the current stop — Hamptons says 10:49 while I am
  // sitting in its parking lot." With nothing finished yet the tour really starts
  // where the driver IS. On duty + a fresh (<10 min) GPS fix + today's route =>
  // sequence and time from the live fix. The POLYLINE origin below keeps its own
  // home rule, so drawn geometry never jumps with a ping.
  // Edmonton wall-clock comparison for a zone-less GPS stamp (see _pickLive).
  const _isFreshEdmontonFix = (ts) => {
    const raw = String(ts || '').trim();
    if (!raw) return false;
    if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(raw)) {
      const t = Date.parse(raw);
      return Number.isFinite(t) && Math.abs(Date.now() - t) <= 10 * 60 * 1000;
    }
    const toMin = (str) => {
      const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/.exec(str);
      return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) / 60000 : null;
    };
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Edmonton', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false,
    }).formatToParts(new Date());
    const g = (t) => parts.find((x) => x.type === t)?.value;
    const nowMin = toMin(`${g('year')}-${g('month')}-${g('day')}T${g('hour')}:${g('minute')}`);
    const fixMin = toMin(raw);
    if (!Number.isFinite(nowMin) || !Number.isFinite(fixMin)) return false;
    return Math.abs(nowMin - fixMin) <= 10;
  };
  let _liveArrivalOrigin = null;
  if (!origin && _finishedDeliveries.length === 0 && deliveryDate === edmontonTodayStr()) {
    // OWNER REPORT (Nov 30 2026): "it's still optimizing Hamptons to 11:10, the
    // exact time I would arrive leaving from home — yet I am sitting in the
    // parking lot." The gate read current_latitude/location_updated_at off the
    // LOCAL appUsers array, which is an IDB snapshot: it carried a home fix (or a
    // stale one), so the live anchor never opened and origin fell back to home.
    // A missing/stale fix now triggers ONE capped DB read of this driver's AppUser
    // before giving up on the live anchor.
    const _pickLive = (u) => {
      const dutyOk = ['on_duty', 'online'].includes(String(u?.driver_status || '').toLowerCase());
      const glat = Number(u?.current_latitude);
      const glng = Number(u?.current_longitude);
      // FRESHNESS ON WALL CLOCK (owner report Nov 30 2026): location_updated_at is
      // written as Edmonton local time with NO zone ("2026-11-30T10:47:00"), so
      // Date.parse reads it in the DEVICE's zone. On a device set to UTC that is a
      // 6-hour-old fix, the anchor silently failed, and the route timed from home.
      // Compare the wall clock in Edmonton instead, whichever zone the device uses.
      const fresh = _isFreshEdmontonFix(u?.location_updated_at);
      if (dutyOk && fresh && Number.isFinite(glat) && Number.isFinite(glng)
        && Math.abs(glat) > 0.0001 && Math.abs(glng) > 0.0001) return { lat: glat, lng: glng };
      return null;
    };
    let _live = _pickLive(driverAppUser);
    if (!_live) {
      try {
        const { base44 } = await import('@/api/base44Client');
        const dbRows = await Promise.race([
          base44.entities.AppUser.filter({ user_id: driverId }).catch(() => []),
          new Promise((res) => setTimeout(() => res([]), 6000)),
        ]);
        const freshRow = Array.isArray(dbRows) && dbRows.length > 0 ? dbRows[0] : null;
        if (freshRow) {
          driverAppUser = { ...driverAppUser, ...freshRow };
          _live = _pickLive(driverAppUser);
          if (_live) console.warn(`[serverOptimizationMode] LIVE ARRIVAL ANCHOR: live GPS resolved via DB fallback (local appUsers snapshot had no fresh fix)`);
        }
      } catch (_) { /* keep home */ }
    }
    if (_live) {
      origin = { lat: _live.lat, lng: _live.lng };
      _liveArrivalOrigin = { lat: _live.lat, lng: _live.lng };
      console.warn(`[serverOptimizationMode] LIVE ARRIVAL ANCHOR: sequencing origin = live GPS (${_live.lat.toFixed(5)},${_live.lng.toFixed(5)}) instead of home`);
    }
  }
  if (!origin && home) origin = home;
  if (!origin) {
    const firstActive = active.slice().sort((a, b) => (Number(a?.stop_order) || 99999) - (Number(b?.stop_order) || 99999))[0];
    const c = firstActive ? getDeliveryCoords(firstActive, patientMap, storeMap) : null;
    if (c) origin = c;
  }
  if (!origin) return { supported: false, reason: 'no_origin' };

  // ── POLYLINE ORIGIN — DETERMINISTIC (owner directive, Nov 16 2026) ────────
  // Same single rule as the client engine: the origin is the finished stop with
  // the HIGHEST stop_order (everything downstream is drawn in stop order), or
  // the driver's home when nothing has been finished yet. The old
  // getLatestFinishedDelivery() pick sorted by timestamps and could disagree
  // with the stop order the route is actually drawn in; it is gone from here.
  // Same repair as the client engine (owner bug Nov 20 2026): a finished stop with
  // an unresolvable patient/store lookup must NOT be dropped from the origin race -
  // it is repaired from the end of its own stored polyline instead.
  const _originCoordsOfSrv = (d) => {
    if (!d) return null;
    const patientMissing = !!d.patient_id && !patientMap?.get?.(d.patient_id);
    const direct = patientMissing ? null : getDeliveryCoords(d, patientMap, storeMap);
    if (direct) return direct;
    const fromPoly = polylineEndPoint(d);
    if (fromPoly) return fromPoly;
    return getDeliveryCoords(d, patientMap, storeMap);
  };
  // OWNER RULE (Dec 28 2026, corrected the same evening): the opening leg IS
  // still generated on a future date — "home to the first stop should be
  // generated just not shown until the driver's on duty" — so home stays the
  // origin here. What a future date must never do is bend that leg through the
  // driver's live position (the via gate below handles that).
  const _sharedOrigin = pickPolylineOrigin({
    finishedWithCoords: completed.map((d) => {
      const c = _originCoordsOfSrv(d);
      return {
        lat: c ? Number(c.lat) : null,
        lng: c ? Number(c.lon ?? c.lng) : null,
        stop_order: d.stop_order,
        record: d,
      };
    }),
    home,
    resolveMissingCoords: (rec) => polylineEndPoint(rec),
  });
  let polylineOrigin = _sharedOrigin ? { lat: _sharedOrigin.lat, lng: _sharedOrigin.lng } : null;
  // HARD GUARD (owner report Nov 16 2026): an origin that IS the first active stop
  // can only draw a closed loop (stop -> vias -> GPS -> same stop). If the pick
  // lands on or beside the first active stop, send no origin at all; the server
  // then draws no inbound leg instead of a loop.
  if (polylineOrigin && active.length) {
    const _kmToFirst = crowFliesKmLocal(polylineOrigin.lat, polylineOrigin.lng, Number(active[0].lat), Number(active[0].lng));
    if (Number.isFinite(_kmToFirst) && _kmToFirst < 0.05) {
      console.warn(`[ServerPolyOrigin] origin rejected: it is the first active stop (${_kmToFirst.toFixed(3)}km) - sending none`);
      polylineOrigin = null;
    }
  }
  const latestFinishedForOrigin = _sharedOrigin?.record || null;
  const _polyOriginSource = _sharedOrigin?.source || 'none';

  // ── Live-GPS via (client viaPointAfterOrigin parity)
  // Gates mirror clientRouteEngine: driver on duty + an in-flight stop exists
  // + fresh finite GPS + GPS sits >0.1km from the polyline origin (driver has
  // left the anchor). Passed to the server; the polyline chain then runs
  // origin → GPS → new manual order.
  let viaPoint = null;
  {
    // FUTURE DATES IGNORE THE DRIVER'S LOCATION (owner rule Dec 18 2026,
    // re-reported Dec 28 2026: "I just moved a stop from today till tomorrow and
    // it correctly created all of my default pickups for tomorrow and
    // successfully moved the stop but what it forgot to do was ignore the
    // driver's current location when generating the poly lines for a future
    // date."). The nearest-first SEED above already honours that rule, but this
    // via point did not: a stop moved to tomorrow keeps its in_flight status, the
    // driver is still on duty TODAY, his fix is >0.1km from the origin, so his
    // current position was spliced into TOMORROW's chain (origin -> where he is
    // standing today -> tomorrow's stops). A future route is not driven from
    // today's parking lot.
    const _viaIsToday = String(deliveryDate || '').slice(0, 10) === edmontonTodayStr();
    const _onDuty = ['on_duty', 'online'].includes(String(driverAppUser?.driver_status || '').toLowerCase());
    const _gpsLat = Number(driverAppUser?.current_latitude);
    const _gpsLng = Number(driverAppUser?.current_longitude);
    const _hasInFlight = active.some(d => ['en_route', 'in_transit'].includes(String(d.status || '').toLowerCase()));
    if (_viaIsToday && _onDuty && _hasInFlight && Number.isFinite(_gpsLat) && Number.isFinite(_gpsLng) && polylineOrigin
      && crowFliesKmLocal(polylineOrigin.lat, polylineOrigin.lng, _gpsLat, _gpsLng) > 0.1) {
      viaPoint = { lat: _gpsLat, lng: _gpsLng };
    }
  }

  // One compact line per run so the drawn legs can be traced from the log:
  // which point the chain was anchored at, and what the first active stop was.
  try {
    console.warn(`[ServerPolyOrigin] src=server origin=${_polyOriginSource}`
      + (polylineOrigin ? ` (${Number(polylineOrigin.lat).toFixed(5)},${Number(polylineOrigin.lng).toFixed(5)})` : ' none')
      + ` via=${viaPoint ? `(${Number(viaPoint.lat).toFixed(5)},${Number(viaPoint.lng).toFixed(5)})` : 'none'}`
      + ` firstActive=${active.length ? `#${active[0].stop_order ?? '?'} (${Number(active[0].lat).toFixed(5)},${Number(active[0].lng).toFixed(5)})` : 'none'}`);
  } catch (_) {}
  // IN-FLIGHT (owner report Dec 23 2026). Declared at THIS scope, not inside the
  // viaPoint block above: w615 read a block-scoped `_hasInFlight` from the future
  // -route gate below and threw "ReferenceError: _hasInFlight is not defined" on
  // every server run, so the engine silently fell back to the client on every
  // optimize (seen on the owner's delete at 07:57:22). Rollup builds free
  // variables green, so this only ever shows up at runtime.
  const _routeHasInFlight = (active || []).some((d) =>
    ['en_route', 'in_transit'].includes(String(d?.status || '').toLowerCase()));
  const isToday = deliveryDate === edmontonTodayStr();
  const currentMinutes = isToday ? edmontonNowMinutesLocal() : 8 * 60; // future routes anchor at 08:00
  const routeInProgress = completed.length > 0;

  // FUTURE-ROUTE PARITY (owner report Oct 20 2026): the client engine has a
  // dedicated future-route fast path (_handleFutureRoute: chronological
  // delivery_time_start sort, pickup-window inheritance, PUID grouping,
  // planned home polylines, NO HERE sequencing — also covering pre-9am today
  // routes that haven't started, owner rule Oct 1 2026). The server pipeline
  // is NOT that algorithm and on future routes produced owner-rejected orders
  // (windowless pending stops banded at the 08:00 anchor, sorting BEFORE
  // morning-window pickups). Skip the server round-trip entirely for these
  // shapes so the client fast-path owns future routes. Mirrors the identical
  // server-side gate in entry.ts (defense in depth).
  const _isFutureRoute = isToday
    ? edmontonNowMinutesLocal() < 9 * 60
    : String(deliveryDate) > edmontonTodayStr();
  // MARKER IDENTITY (Dec 4 2026): the flag alone is not safe — a lighter local
  // record can drop it — so the marker's own note counts too, exactly like both
  // engines' _isMarkerStop.
  const _isCyclingMarkerRow = (d) => !!d && (d.is_cycling_marker === true
    || /cycling\s+route\s+(start|end)/i.test(String(d.delivery_notes || '')));
  const _hasCyclingMarkers = active.some(_isCyclingMarkerRow);
  // OWNER REPORT (Dec 9 2026): "it's supposed to be running two route sequencing
  // and two polyline generations whenever there is an active cycling loop... it
  // is sequencing the route into passes first from the driver's current location
  // through to the cycling route start marker then all of the cycling stops with
  // the cycling route end marker as the destination for the first pass, then the
  // second pass runs from the cycling end marker through to the driver's home."
  // The locked next stop was excluded from the payload on every cycling route, so
  // when the driver is parked ON the loop's only cycling stop (the Londonderry
  // pickup), the bicycle pass had no waypoint to sequence at all: the server ran
  // ONE driving pass and let the driving stops sit between the pickup and the end
  // marker. A locked CYCLING stop is the bicycle pass's own first waypoint, so it
  // ships like any other cycling stop; only a locked DRIVING stop stays out.
  const _pinIsCyclingStop = !!explicitNext
    && !_isCyclingMarkerRow(explicitNext)
    && String(explicitNext.transport_mode || '').toLowerCase() === 'cycling';
  // IN-FLIGHT ROUTES ARE NOT FUTURE ROUTES (owner report Dec 23 2026).
  // "for the accept all path, it is still clearing and resetting the next delivery
  // flag." He tested at 01:43, i.e. before 09:00, so _isFutureRoute was true and
  // this gate handed today's route to the client future planner — the AI/server
  // engine never ran at all. That planner orders chronologically by
  // delivery_time_start, and accepting a stop stamps its start with the current
  // time (01:46), so the seven stops he accepted sorted to 1..6 AHEAD of the 10:00
  // Hamptons pickup that has to feed them, and the flag followed the planner's
  // first stop. A stop already en_route/in_transit means the route has started:
  // the fast path owns planned routes only, so it now yields to the real engine.
  if (_isFutureRoute && !routeInProgress && !_routeHasInFlight && !preserveExistingOrder && !_hasCyclingMarkers) {
    return { supported: false, reason: 'future_route_client_fastpath' };
  }
  const startOrder = startingStopOrder != null ? startingStopOrder
    : quickReorder
      ? completed.reduce((max, d) => Math.max(max, Number(d?.stop_order) || 0), 0)
      : Math.max(
          completed.reduce((max, d) => Math.max(max, Number(d?.stop_order) || 0), 0),
          // A cycling pin now SHIPS as the bicycle pass's first waypoint, so the
          // server numbers it like any other stop (startOrder + 1) and its own
          // slot must not be reserved twice — that would shift the whole route
          // by one. Only a pin that stays out of the payload keeps its slot.
          (explicitNext && !_pinIsCyclingStop) ? (Number(explicitNext?.stop_order) || 0) : 0
        );

  const stops = [];
  for (const d of active) {
    // The locked next stop stays PINNED first (client engine parity): it is
    // the sequencing origin, never resequenced. Skipping it from the pool
    // and reserving its stop_order in startOrder keeps the final numbering
    // identical to the client engine's output.
    // OWNER FIX (Oct 26 2026): the locked next stop now SHIPS to the server
    // (it needs its inbound leg regenerated like every other stop — owner
    // report: current leg was only GPS->next, missing prev-stop->GPS, and no
    // deviation markers). entry.ts pins it first for sequencing. CYCLING
    // routes keep the old exclusion (entry's mixed-mode branch has no pin
    // step — the locked stop would get resequenced by the bicycle/car legs).
    if (explicitNext && d?.id === explicitNext.id && d?.is_cycling_marker !== true
      && String(d?.transport_mode || '').toLowerCase() !== 'cycling'
      && _hasCyclingMarkers) continue;
    const coords = getDeliveryCoords(d, patientMap, storeMap);
    if (!coords) continue; // unmappable stops stay untouched server-side
    const patient = d.patient_id ? patientMap.get(d.patient_id) : null;
    // THE DELIVERY'S OWN WINDOW IS AUTHORITATIVE (repo rule Sep 30 2026) —
    // EXCEPT when that own value is only the pickup's time + 5. OWNER FIX
    // (Nov 4 2026): Staged -> pending stamped care-pro stops with the
    // Callingwood ETA + 5 (12:05) instead of their patient's 4:00 p.m. start,
    // which reordered Beverly and Londonderry. Pickup-derived values defer to
    // the patient window here so the SERVER path sequences identically to the
    // client (engine parity rule).
    const _ownWinStart = String(d.delivery_time_start || '').trim().slice(0, 5);
    const _pickupRow = active.find((x) => x && !x.patient_id && d.puid && x.puid === d.puid);
    const _pickupDerived = (() => {
      if (!_ownWinStart) return true;
      if (!_pickupRow) return false;
      const cands = [_pickupRow.delivery_time_start, _pickupRow.delivery_time_eta, _pickupRow.estimated_arrival]
        .filter(Boolean)
        .map((t) => formatMinutesToTimeLocal(parseTimeToMinutesLocal(t) + 5));
      return cands.includes(_ownWinStart);
    })();
    // OWNER RULE (Nov 26 2026): a stop TRANSFERRED to another date has a BLANK
    // start and must NOT fall back to the patient's standing window when the
    // route is optimized. The server payload carried that fallback too.
    const _transferredOtherDate = String(d.delivery_notes || '').includes('Delivery Transferred')
      && !String(d.delivery_time_start || '').trim();
    // OWNER RULE (Nov 30 2026): a BLANK start no longer falls back to the
    // patient's standing window — in memory it becomes its OWN PICKUP's
    // delivery start + 5 min (never persisted). The patient fallback handed
    // windowless pending stops a later window (e.g. 11:30), and the sequencer
    // dutifully parked every other pending stop behind that one.
    const _pickupStartPlus5 = (() => {
      if (!_pickupRow) return null;
      const mins = [_pickupRow.delivery_time_start, _pickupRow.delivery_time_eta, _pickupRow.estimated_arrival]
        .map((t) => parseTimeToMinutesLocal(t))
        .filter((m) => Number.isFinite(m) && m > 0);
      return mins.length ? formatMinutesToTimeLocal(Math.min(...mins) + 5) : null;
    })();
    const _blankOwnStart = !_ownWinStart && !String(d.time_window_start || '').trim();
    const _usePickupFloor = !_transferredOtherDate && _blankOwnStart && !!_pickupStartPlus5;
    let windowStart = _transferredOtherDate ? null
      : _usePickupFloor ? _pickupStartPlus5
      : ((patient?.time_window_start && _pickupDerived)
        ? patient.time_window_start
        : (d.delivery_time_start || d.time_window_start || patient?.time_window_start || null));
    let windowEnd = _transferredOtherDate ? null
      : _usePickupFloor ? null
      : ((patient?.time_window_end && _pickupDerived)
        ? patient.time_window_end
        : (d.delivery_time_end || d.time_window_end || patient?.time_window_end || null));
    // ── PAST-WINDOW CLAMP + EXPIRED-END DROP (client parity, owner report
    // Nov 3 2026). clientRouteEngine collapses a past windowStart to 'now' on
    // today's routes and DROPS a windowEnd that has already passed ('fully
    // expired — deliver ASAP'). The server shipped the raw values, so an
    // expired end (09:00 end on a 13:00 route) became an acc window HERE could
    // never satisfy — the request came back infeasible, the server reported
    // unsupported and the client engine re-optimized: two different orders for
    // the same stops, exactly what the owner saw.
    // OWNER FIX (Nov 4 2026): do NOT overwrite the expired start — that erased
    // the ladder before sequencing and made the two engines break the tie
    // differently. Ship the ORIGINAL start as windowStartRaw with an expired
    // flag; the server re-anchors the whole expired group with ONE shift,
    // exactly like the client engine now does.
    let windowStartExpired = false;
    if (isToday && windowStart) {
      const _wsMin = parseTimeToMinutesLocal(windowStart);
      if (Number.isFinite(_wsMin) && _wsMin < currentMinutes) {
        windowStartExpired = true;
        if (windowEnd) {
          const _weMin = parseTimeToMinutesLocal(windowEnd);
          if (!Number.isFinite(_weMin) || _weMin <= currentMinutes) windowEnd = null;
        }
      }
    }
    const isInterStore = isInterStoreDeliveryId(d.delivery_id);
    // PICKUP definition — client parity: the CLIENT treats any delivery with
    // no patient_id as a pickup (clientRouteEngine `isPickup: !patient_id`),
    // which also covers InterStore runs. Only the window GATING and dwell use
    // this, and an InterStore leg is a transport, never a patient appointment.
    // OWNER REPORT (Dec 4 2026): an inter-store leg has no patient_id but is NOT a
    // pickup. A pickup with no window END is never gated, so an ISD/ISP shipped as
    // a pickup lost its own 18:00 start and HERE placed it by geography, right
    // after the next-flagged stop.
    const isPickup = !d.patient_id && !isInterStore;
    stops.push({
      id: d.id,
      deliveryId: d.delivery_id,
      stopId: d.stop_id || d.delivery_id || d.id,
      puid: d.puid || null,
      lat: coords.lat,
      lng: coords.lng,
      status: d.status,
      isPickup,
      isInterStore,
      // OWNER REPORT (Dec 4 2026): "that single pass on the route optimizer is
      // working great except for the fact that it's ignoring cycling marker
      // loop." The flag alone is not a safe signal: a lighter delivery payload
      // merged into the local store can arrive without is_cycling_marker, and
      // AppDataContext only re-preserves it when the in-memory copy still had
      // it. A marker whose flag went missing was then shipped as an ordinary
      // driving stop, the server read the route as "stale cycling flags" and
      // sequenced ONE driving pool, which is exactly what drops driving stops
      // into the middle of the bike loop. The marker's own note is the durable
      // signal, so either one marks the stop.
      isCyclingMarker: !!(d.is_cycling_marker || /cycling\s+route\s+(start|end)/i.test(String(d.delivery_notes || ''))),
      deliveryNotes: d.delivery_notes || null,
      transportMode: d.transport_mode || 'driving',
      extraTime: d.extra_time || (isPickup ? 15 : 5),
      windowStart,
      windowStartRaw: windowStart,
      windowStartExpired,
      windowEnd,
      deliveryTimeStart: d.delivery_time_start || null,
      // OWNER RULE (Dec 30 2026): an app-stamped start (time_window_inferred) is
      // INITIAL ORDERING, not an appointment, so the sequencer must not gate on it.
      windowInferred: d.time_window_inferred === true,
      currentStopOrder: Number(d.stop_order) || null,
      estimatedDurationMinutes: Number(d.estimated_duration_minutes) || null,
      patientId: d.patient_id || null,
      // UNIT MICRO-SORT inputs (owner spec Nov 2 2026): the server engine sorts
      // clustered stops (same address / same GPS) by unit number, so it needs
      // the address and the unit. Address falls back to the patient record.
      address: d.patient_address || patient?.address || null,
      unitNumber: d.unit_number || patient?.unit_number || null,
      deviationWaypoints: _stopDeviationVias(d, latestFinishedForOrigin),
    });
  }
  if (stops.length === 0) return { supported: false, reason: 'no_mappable_stops' };

  // SHARED RULE (routeRules.js inheritPickupWindows — the single rule base,
  // Oct 21 2026 'one set of rules, two engines'): a patient delivery with NO
  // window of its own inherits its pickup's window START + 5 min. Without
  // this, windowless pending stops stay 'servable now' (nowBand) and sort
  // BEFORE morning-window pickups (owner report Oct 21 2026). The server
  // engine re-applies the same rule idempotently (defense in depth).
  sharedInheritPickupWindows(stops, {
    pickupWindowOf: (s) => s.deliveryTimeStart || s.windowStart || null,
  });

  let winterPadFactor = null;
  let winterModeEnabled = false;
  try {
    const winter = await getWinterModeSettings();
    winterModeEnabled = winter?.enabled === true;
    if (winter?.enabled && Number(winter.eta_factor) > 0) winterPadFactor = Number(winter.eta_factor);
  } catch (_) { winterPadFactor = null; winterModeEnabled = false; }

  return {
    supported: true,
    request: {
      driverId,
      driverName: driverAppUser?.user_name || null,
      deliveryDate,
      currentMinutes,
      // Winter-mode ETA pad, same value the client ladder applies, so the two
      // engines produce identical ETAs (owner report Nov 16 2026).
      winterPadFactor: winterPadFactor ?? null,
      // WINTER MODE (owner rule Dec 1 2026): tells the server engine to sequence
      // and draw every cycling leg as walking, matching the client engine.
      winterMode: winterModeEnabled,
      origin: { lat: origin.lat, lng: origin.lng },
      ...(_liveArrivalOrigin ? { liveArrivalOrigin: _liveArrivalOrigin } : {}),
      ...(polylineOrigin ? { polylineOrigin: { lat: polylineOrigin.lat, lng: polylineOrigin.lng } } : {}),
      home,
      startOrder,
      stops,
      // Route preference parity (owner directive Oct 30 2026): the server
      // sequences with the SAME Fastest / Shortest / Best search the client
      // uses. Passed explicitly so a server run can never differ from a client
      // run for the same route; the server also has an AppSettings fallback.
      routePrefs: (() => {
        try {
          const prefs = getPolylineRoutePrefs();
          return { routePreference: prefs?.routePreference || 'fastest', trafficAware: prefs?.trafficAware === true };
        } catch (_) {
          return { routePreference: 'fastest', trafficAware: false };
        }
      })(),
      options: {
        // POLYLINE ORIGIN IN BOTH PLACES (owner report Nov 19 2026): the server
        // function used to read polylineOrigin out of `options`, so the
        // top-level copy never reached it and the first leg of the chain
        // (last finished stop -> first active stop, i.e. the drive INTO a
        // cycling loop's start marker) had no anchor and was never drawn. The
        // server now reads either location; sending both means this client also
        // works against an older deployed server, so the fix lands on the first
        // side that updates instead of needing both.
        ...(polylineOrigin ? { polylineOrigin: { lat: polylineOrigin.lat, lng: polylineOrigin.lng } } : {}),
        ...(viaPoint ? { viaPoint } : {}),
        preserveExistingOrder,
        forceRegenerate,
        explicitNextDeliveryId: explicitNext?.id || null,
        // OWNER REPORT (Dec 9 2026): "why is the route optimizer ignoring the 2 pass
        // on the route optimizer for cycling loops... 7 or 8 other non cycling stops
        // are sequenced between Londonderry and the Cycling end marker." The locked
        // next stop is deliberately NOT shipped as a waypoint on cycling routes (see
        // the exclusion at the top of the stop loop), so when that pinned stop was
        // itself the only cycling stop left on the loop, the server's payload held no
        // cycling stop at all: hasPendingCyclingLoop() said "no loop left to ride",
        // the two-leg split was skipped, and the end marker was sequenced like any
        // other waypoint — by its own 16:30 window, i.e. AFTER the 16:15 driving
        // stops. Its transport mode travels with the id so the server keeps the split;
        // the pinned stop is never resequenced, so this cannot move it.
        explicitNextTransportMode: explicitNext?.transport_mode || null,
        clearNextDeliveryLock,
        routeInProgress,
        // ADDRESS-EDIT PROTECTION (owner report Nov 19 2026): the server used
        // to clear deviation_waypoints on every active stop that was not
        // flagged next — including the stop the driver was already driving to.
        // Correcting a patient's address demotes that flag for a moment, so the
        // driven path was wiped. These ids keep their vias.
        preserveDeviationStopIds: (Array.isArray(preserveDeviationStopIds) ? preserveDeviationStopIds : []).map(String),
      },
    },
  };
};

/**
 * Run the server-side optimization. Returns an ENGINE-RESULT-shaped object
 * ({ success, supported, orderedDeliveryIds, optimizedCount, routeChanged,
 * writeBatch: [{id, data}] }) so the coordinator's downstream commit pipeline
 * (TR# recalc → single silent bulk → route_commit marker) is unchanged.
 * Any failure returns { supported: false, reason } — caller falls back to the
 * client engine.
 */
// CIRCUIT BREAKER (owner report Oct 20 2026): the function was missing from
// the platform's function registry, so EVERY optimization burned a failed
// invoke + client fallback. After SERVER_BACKOFF_AFTER consecutive failed
// attempts, stop trying for SERVER_BACKOFF_MS so normal flows stop paying the
// wasted round-trip; the next attempt after the window re-probes, and any
// success resets the breaker. The skip is visible in the coordinator's log as
// 'server-side engine skipped (server_engine_backoff)'.
let _consecutiveServerFailures = 0;
let _serverBackoffUntil = 0;
const SERVER_BACKOFF_AFTER = 3;
const SERVER_BACKOFF_MS = 30 * 60 * 1000;

export const runServerSideOptimization = async (buildArgs) => {
  // WEAK-SIGNAL FALLBACK (owner directive, Dec 11 2026): do not spend a 45 s
  // round trip on a connection that cannot carry it. Same per-run rule as the
  // badge above; the coordinator then sequences with the client engine.
  const weakReason = getWeakNetworkReason();
  if (weakReason) {
    try {
      window.dispatchEvent(new CustomEvent('optimizationEngineFallback', {
        detail: { reason: `weak_network:${weakReason}`, source: buildArgs?.source || 'coordinator', at: Date.now() }
      }));
    } catch (_) {}
    console.warn(`[serverOptimizationMode] weak network (${weakReason}) — using the client engine for this run`);
    return { supported: false, reason: `weak_network:${weakReason}` };
  }
  if (Date.now() < _serverBackoffUntil) {
    try {
      window.dispatchEvent(new CustomEvent('optimizationEngineFallback', {
        detail: { reason: 'server_engine_backoff', source: buildArgs?.source || 'coordinator', at: Date.now() }
      }));
    } catch (_) {}
    return { supported: false, reason: 'server_engine_backoff' };
  }
  const { supported, reason, request } = await buildServerOptimizeRequest(buildArgs);
  if (!supported) return { supported: false, reason };

  // THREE ENGINES (Dec 22 2026): name the engine in the payload so the AI path
  // can branch inside rxServerRouteOptimizer without another client release.
  try {
    request.optimizationEngine = (await getActiveOptimizationEngine()) === 'ai' ? 'ai' : 'server';
  } catch (_) {
    request.optimizationEngine = 'server';
  }
  if (request.optimizationEngine === 'ai') {
    console.log('[AiOptimizer] AI engine armed — asking rxServerRouteOptimizer for AI sequencing');
  }

  // ── ONE POLYLINE GENERATOR (owner directive, Dec 28 2026) ──────────────────
  // "there are three separate route sequencers, one for the client side one for
  // the server side and one for the AI optimizer but all of them call a single
  // polyline generator."
  // Both this call's engines (server and AI) are SEQUENCERS. The backend still
  // computes its chain because its ETA ladder reads the per-stop travel minutes,
  // but it must not write geometry: routeOptimizationCoordinator always runs the
  // client's full active-set pass afterwards, and that pass is the single
  // generator. One generator means the map, the mileage reader and the ETAs can
  // never be looking at two different road shapes.
  request.deferPolylineToClient = true;

  // HERE key (Oct 20 2026): tool-deployed functions don't get the app's
  // HERE_API_KEY env var, so the client passes its already-resolved
  // route-optimization key in the request; the server prefers its own env var.
  try {
    const { getOrFetchRoutingKey } = await import('@/components/utils/routingKeyStore');
    const key = await getOrFetchRoutingKey();
    if (key) request.hereApiKey = key;
  } catch (_) {}

  const { base44 } = await import('@/api/base44Client');
  // OWNER REPORT (Oct 23 2026): edit-form deferred optimization hangs forever.
  // functions.invoke has NO client-side timeout — when the server function
  // stalls (e.g. an unbounded HERE fetch hanging), the coordinator awaits it
  // indefinitely: KITT bar forever, no audit entry, and NO fallback because
  // the fallback paths only trigger on a THROW. Cap the wait: on timeout,
  // count into the circuit breaker and return not-supported so the
  // coordinator falls back to the CLIENT engine. Abandoning the late result
  // is safe: the server function performs ZERO route-data writes (returns a
  // writeBatch that only THIS client commits — never received, never applied).
  // ── ENGINE PARITY PROBE (owner report Dec 1 2026) ────────────────────────
  // "both engines produced two completely different route optimizations with
  // the exact same stops and time windows". Log the request signature and the
  // order the server came back with, in the same shape the client engine logs
  // ([SeqParity] client ...), so one double run can be diffed line for line.
  try {
    const _rqStops = Array.isArray(request?.stops) ? request.stops : [];
    const _rqSig = _rqStops.map((st) => `${String(st?.stopId || st?.id || '').slice(-4)}:${st?.windowStart || '-'}/${st?.windowEnd || '-'}`).join(' ');
    // OWNER REPORT (Dec 4 2026): "my phone got the 56 update between 12:12 and
    // 12:15". Whether the run that mis-sequenced the loop was running the new
    // bundle or a stale one could not be proven afterwards, so every parity line
    // now carries the build that produced it and how many markers the payload
    // actually shipped (flag / note / stops). One line settles it next time.
    const _markerFlagCount = (_rqStops || []).filter((s) => s?.isCyclingMarker === true).length;
    const _markerNoteCount = (_rqStops || []).filter((s) => /cycling\s+route\s+(start|end)/i.test(String(s?.deliveryNotes || ''))).length;
    console.warn(`[SeqParity] build=w${WEB_VERSION} markers flag=${_markerFlagCount} note=${_markerNoteCount} stops=${(_rqStops || []).length}`);
    console.warn(`[SeqParity] server-request now=${request?.currentMinutes} pref=${request?.routePrefs?.routePreference || 'unset'} traffic=${request?.routePrefs?.trafficAware === true ? 'on' : 'off'} n=${_rqStops.length} origin=${request?.origin?.lat?.toFixed?.(5) ?? '?'},${request?.origin?.lng?.toFixed?.(5) ?? '?'} date=${request?.deliveryDate} explicitNext=${request?.options?.explicitNextDeliveryId || 'none'}`);
    console.warn(`[SeqParity] server-request windows ${_rqSig}`);
  } catch (_) {}
  const SERVER_INVOKE_TIMEOUT_MS = 45000; // > server's own 25s HERE caps
  const invokePromise = Promise.resolve().then(() => base44.functions.invoke('rxServerRouteOptimizer', request));
  invokePromise.catch(() => {}); // suppress the late rejection when the race already timed out
  let rawResult;
  try {
    rawResult = await Promise.race([
      invokePromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('server_invoke_timeout')), SERVER_INVOKE_TIMEOUT_MS))
    ]);
  } catch (timeoutErr) {
    const _isTimeout = /timeout/i.test(String(timeoutErr?.message || timeoutErr));
    if (_isTimeout) {
      _consecutiveServerFailures++;
      if (_consecutiveServerFailures >= SERVER_BACKOFF_AFTER) _serverBackoffUntil = Date.now() + SERVER_BACKOFF_MS;
      try {
        window.dispatchEvent(new CustomEvent('optimizationEngineFallback', {
          detail: { reason: 'server_invoke_timeout', source: buildArgs?.source || 'coordinator', at: Date.now() }
        }));
      } catch (_) {}
      console.warn(`[serverOptimizationMode] server optimizer invoke timed out after ${SERVER_INVOKE_TIMEOUT_MS}ms — falling back to client engine`);
      return { supported: false, reason: 'server_invoke_timeout' };
    }
    throw timeoutErr; // real invoke error — coordinator's catch handles it
  }
  // SDK WRAPPER FIX (owner report Oct 20 2026: 'bad response' balloon while the
  // server function actually SUCCEEDS — verified live via a direct probe): the
  // client SDK returns the function's JSON body nested under `.data`. The old
  // validation read the WRAPPER object (supported===undefined passed the first
  // gate, success!==true then always failed with no reason → 'server_bad_response').
  // Unwrap first; tolerate both shapes.
  const result = rawResult?.data ?? rawResult;
  if (!result || result.supported === false) {
    _consecutiveServerFailures++;
    if (_consecutiveServerFailures >= SERVER_BACKOFF_AFTER) _serverBackoffUntil = Date.now() + SERVER_BACKOFF_MS;
    return { supported: false, reason: result?.reason || 'server_not_supported' };
  }
  if (result.success !== true || !Array.isArray(result.writeBatch)) {
    _consecutiveServerFailures++;
    if (_consecutiveServerFailures >= SERVER_BACKOFF_AFTER) _serverBackoffUntil = Date.now() + SERVER_BACKOFF_MS;
    // Pass the server's own failure detail through (e.g. 'server_error: ...')
    // so the coordinator's log names the real cause instead of a generic label.
    return { supported: false, reason: result?.reason || 'server_bad_response' };
  }
  _consecutiveServerFailures = 0;
  _serverBackoffUntil = 0;
  // ENGINE PARITY PROBE — the order the server actually returned.
  try {
    console.warn(`[SeqParity] server order=${(result.orderedDeliveryIds || []).join(',')} fallbackOrdering=${result.usedFallbackOrdering === true ? 'YES' : 'no'}`);
    // LOOP STRUCTURE WATCHDOG (owner report Dec 9 2026): the whole class of bug he
    // keeps hitting is "driving stops sequenced inside the bike loop". If the order
    // that comes back puts a non-cycling stop between the last cycling stop and the
    // END marker, say so in the logs instead of letting it be discovered on the road.
    try {
      const _ordIds = (result.orderedDeliveryIds || []).map(String);
      // _rqStops lives in the earlier parity-log scope; read the payload again here
      // (referencing it from this block threw a ReferenceError that the catch ate,
      // so the watchdog stayed silent on the very run it was written for).
      const _rqStopsLocal = Array.isArray(request?.stops) ? request.stops : [];
      const _byId = new Map(_rqStopsLocal.map((st) => [String(st.id), st]));
      const _endIdx = _ordIds.findIndex((id) => {
        const st = _byId.get(id);
        return st && st.isCyclingMarker === true && /end/i.test(String(st.deliveryNotes || ''));
      });
      if (_endIdx > 0) {
        const _intruders = _ordIds.slice(0, _endIdx).filter((id) => {
          const st = _byId.get(id);
          if (!st) return false;
          if (st.isCyclingMarker === true) return false;
          return String(st.transportMode || '').toLowerCase() !== 'cycling';
        });
        if (_intruders.length > 0) {
          console.warn(`[SeqParity] LOOP SPLIT: ${_intruders.length} non-cycling stop(s) sequenced before the cycling end marker (${_intruders.map((id) => String(id).slice(-4)).join(',')}) — pinnedNextMode=${request?.options?.explicitNextTransportMode || 'unset'}`);
        }
      }
    } catch (_) {}
  } catch (_) {}
  // ── THE CLIENT RE-APPLIES THE SHARED RULES TO THE SERVER'S ANSWER ──────────
  // OWNER DIRECTIVE (Dec 24 2026, mid-shift): "See that's the whole point of the
  // preview path we make these changes to things like the optimizer I can test
  // them on my end without affecting the other drivers. Just build the fixes to
  // the optimizer so that I can test it on my phone."
  //
  // Testing on preview is only meaningful if the preview bundle's rules are the
  // ones that decide the order. The server path wins over the client engine, and a
  // backend function trails a push by 3-5 minutes (and once lagged long enough
  // that a shipped ordering fix was invisible while the client had already been
  // updated), so an order that predates the bundle he is testing on would be
  // written over it. The pipeline is idempotent - running it on an order it
  // produced changes nothing - so re-applying it here costs one pass and makes the
  // bundle he is testing authoritative, whichever backend is deployed.
  try {
    const _stopsForRules = Array.isArray(request?.stops) ? request.stops : [];
    if (_stopsForRules.length >= 2) {
      const _serverIds = (result.orderedDeliveryIds || []).map(String);
      const _rulesOrder = sharedRunOrderingPasses(_stopsForRules.map((st) => ({ ...st })), {
        nowMinutes: Number.isFinite(Number(request?.currentMinutes)) ? Number(request.currentMinutes) : null,
        routeIsToday: true,
        pinnedId: request?.options?.explicitNextDeliveryId || null,
      }).map((st) => String(st.id));
      const _changed = _rulesOrder.length === _serverIds.length
        && _rulesOrder.some((id, i) => id !== _serverIds[i]);
      if (_changed) {
        console.warn('[SeqParity] shared rules changed the server order — using the rules order (server backend may predate this bundle)');
        result.orderedDeliveryIds = _rulesOrder;
        // The written order comes from writeBatch stop_order (the coordinator
        // re-stamps it contiguously in that order), so the batch is re-sequenced
        // to the rules order. Rows the batch does not carry (the locked pinned
        // stop) keep their own numbers and are reserved at the head by the
        // coordinator's renumber.
        const _batch = Array.isArray(result.writeBatch) ? result.writeBatch : [];
        if (_batch.length > 0) {
          const _pos = new Map(_rulesOrder.map((id, i) => [id, i]));
          const _nums = _batch.map((w) => Number(w?.data?.stop_order)).filter((n) => Number.isFinite(n) && n > 0);
          const _base = _nums.length > 0 ? Math.min(..._nums) : 1;
          const _sorted = _batch
            .map((w, i) => ({ w, i, p: _pos.has(String(w?.id)) ? _pos.get(String(w?.id)) : Number.MAX_SAFE_INTEGER }))
            .sort((a, b) => (a.p - b.p) || (a.i - b.i));
          _sorted.forEach(({ w }, i) => {
            if (w?.data && typeof w.data === 'object') w.data.stop_order = _base + i;
          });
          result.writeBatch = _sorted.map(({ w }) => w);
        }
      }
    }
  } catch (_rulesErr) {
    console.warn('[SeqParity] shared-rules re-apply skipped:', _rulesErr?.message || _rulesErr);
  }
  return {
    supported: true,
    success: true,
    serverSide: true,
    orderedDeliveryIds: result.orderedDeliveryIds || [],
    optimizedCount: result.optimizedCount || 0,
    routeChanged: !!result.routeChanged,
    usedFallbackOrdering: !!result.usedFallbackOrdering,
    usedFallbackPolyline: !!result.usedFallbackPolyline,
    // SINGLE POLYLINE PASS (owner directive Dec 14 2026): the server drew the
    // whole active set in one Google chain per mode group, so the coordinator
    // skips its own full repolyline instead of buying the same legs twice.
    polylinesDrawn: result.polylines_drawn === true,
    writeBatch: result.writeBatch,
  };
};
