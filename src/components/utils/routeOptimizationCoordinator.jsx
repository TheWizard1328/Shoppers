/**
 * routeOptimizationCoordinator
 *
 * Single unified route optimization coordinator.
 *
 * This is the ONLY function that triggers route optimization + polyline regeneration.
 * All code paths (manual FAB, form save, start delivery, status update, accept all)
 * must go through this coordinator.
 *
 * Now uses the client-side engine (clientRouteEngine.js) instead of backend functions.
 * This eliminates the race condition where the backend optimizer reads stale data
 * before client-side writes have settled: the engine operates on fresh in-memory data,
 * then the coordinator writes results to the backend DB for other viewers.
 */

import { base44 } from '@/api/base44Client';
import { toValidRecordIds } from './recordIdUtils';
import { offlineDB } from '@/components/utils/offlineDatabase';
import { getOrFetchHereApiKey } from '@/components/utils/hereApiKeyStore';
import { getOrFetchRoutingKey } from '@/components/utils/routingKeyStore';
import { planContiguousStopOrder } from '@/components/utils/contiguousStopOrder';
import { getOrFetchPolylineConfig } from '@/components/utils/polylineKeyStore';
import { optimizeRouteClientSide } from '@/components/utils/clientRouteEngine';
import { recalculateTrackingNumbersLocal } from '@/components/utils/recalculateTrackingNumbersLocal';
import { getAllLocations, isInterStoreDelivery } from '@/components/utils/interStoreDisplayName';
import { cancelDeferredReoptimization } from '@/components/utils/deferredRouteReoptimization';
import { retryTrace, retryTraceRoute } from '@/components/utils/retryTrace';
import { notifyApiUsageChanged } from '@/components/utils/apiCountsCache';
import { normalizeNextFlagExclusive } from './nextFlagNormalize';

/**
 * Core route optimization engine (client-side).
 *
 * @param {Object} params
 * @param {string} params.driverId
 * @param {string} params.deliveryDate       - YYYY-MM-DD
 * @param {Array}  [params.deliveries]        - Local deliveries array (from React state/refs)
 * @param {Array}  [params.patients]          - Local patients array
 * @param {Array}  [params.stores]            - Local stores array
 * @param {Array}  [params.appUsers]          - Local appUsers array
 * @param {string[]} [params.orderedDeliveryIds] - Pre-computed ordered IDs (skip optimizer if provided)
 * @param {boolean} [params.skipOptimize=false]  - Skip optimization (use orderedDeliveryIds directly)
 * @param {boolean} [params.skipPolyline=false]  - Skip polyline generation entirely
 * @param {string}  [params.source='coordinator'] - Label for logging / events
 * @param {boolean} [params.bypassDriverStatus=true]
 * @param {boolean} [params.preserveExistingOrder=false]
 * @param {boolean} [params.cyclingSegmentOnly=false]
 * @param {Object}  [params.cyclingOrigin]
 * @param {Object}  [params.cyclingDestination]
 * @param {string[]} [params.cyclingStopIds]
 * @param {boolean} [params.drivingSegmentOnly=false]
 * @param {Object}  [params.drivingOrigin]
 * @param {string[]} [params.excludeStopIds]
 * @param {number}  [params.startingStopOrder]
 * @param {boolean} [params.recalcTrackingNumbers=false] — When true, recalculate TR#s into writeBatch before bulk DB write (Accept All only)
 * @param {boolean} [params.clearNextDeliveryLock=false] — Return-flow "contest mode": sweep flags first, let every active stop (incl. previous next) compete for position 1. See clientRouteEngine.
 * @param {boolean} [params.skipServerWrite=false] — When true, do NOT fire bulkUpdateDeliveries; the caller commits the writeBatch to the server itself (used by the Return flow's atomic client-first commit).
 * @param {string}  [params.recalcTrackingStoreId=null] — When set, only write TR#s for deliveries matching this store_id (prevents overwriting other stores' TR#s). All deliveries are still passed to the calculator for collision detection.
 * @param {boolean} [params.awaitServerWrite=false] — When true, AWAIT the bulkUpdateDeliveries server write (and its fallback) before returning. Used by paths that immediately resume sync managers after the coordinator returns (Start button, retry) — a fire-and-forget write would still be in flight when SmartRefresh/priority-sync re-pull from the server, and the pre-commit response would bounce the UI back to stale stop_order/isNextDelivery (the Start-button bouncing bug).
 * @returns {Promise<{success: boolean, optimizeData?: Object, freshDeliveries?: Array, orderedDeliveryIds?: string[], error?: string}>}
 */
// ── Fresh-order skip state (owner report Oct 29 2026) ────────────────────────
// A multi-delivery stop completes 2+ deliveries seconds apart. Each completion
// ran a FULL pass: fetch + HERE sequencing + a writeBatch over every remaining
// stop. The second pass re-wrote rows the first pass had just written and
// produced the same ORDER, which is exactly what piled onto the shared
// entity_update quota ("one rate limit per stop"). Remember the order each
// successful run committed; if the next run's remaining active order is that
// same sequence (only completed stops removed), skip the sequencing + write.

async function _performRouteOptimizationInner({
  driverId,
  deliveryDate,
  currentLocation = null,
  deliveries = null,
  patients = null,
  stores = null,
  appUsers = null,
  orderedDeliveryIds = null,
  skipOptimize = false,
  skipPolyline = false,
  source = 'coordinator',
  bypassDriverStatus = true,
  preserveExistingOrder = false,
  skipOrderingPasses = false,
  // OWNER DIRECTIVE (Dec 28 2026): "It shouldn't be hitting any of the optimizers just
  // the polyline generator using the order I created." polylineOnly runs NO engine at
  // all and drops straight to the full repolyline pass.
  polylineOnly = false,
  // Force the CLIENT engine even when the server engine is armed (owner report
  // Nov 27 2026: the Start button only reordered the started stop, while the
  // manual FAB — which runs the client engine — re-sequenced the whole route).
  forceClientEngine = false,
  preserveDeviationStopIds = [],
  cyclingSegmentOnly = false,
  cyclingOrigin = null,
  cyclingDestination = null,
  cyclingStopIds = [],
  drivingSegmentOnly = false,
  drivingOrigin = null,
  excludeStopIds = [],
  startingStopOrder = null,
  startDeliveryId = null,
  recalcTrackingNumbers = false,
  recalcTrackingStoreId = null,
  // Future routes: also generate planned polylines for PENDING stops (they are
  // normally polyline-free until accepted). Manual FAB passes true so the whole
  // future route path is visible before the driver starts the day.
  includePendingPolylines = false,
  // OWNER RULE (Nov 30 2026): retry/return runs sequence the ACTIVE stops only;
  // pending stops are appended after them and never influence the new stop.
  sequenceActiveOnly = false,
  // OWNER RULE (Nov 30 2026): only Accept All may persist delivery start times
  // onto pending stops; every other run floors them in memory only.
  allowPendingStartWrite = false,
  forceRegenerate = false,
  clearNextDeliveryLock = false,
  skipServerWrite = false,
  awaitServerWrite = false,
  // OWNER REPORT Nov 4 2026: "whenever I edit a delivery start time I see the
  // KITT bar appear for a fraction of a second and then disappear and no
  // optimization takes place." A start-time edit changes the window gates, so
  // the route MUST be re-sequenced even if a pass committed seconds earlier.
  // windowsChanged therefore (a) clears the fresh-order memo for this route and
  // (b) overrides the 45-second recent-commit skip, which was swallowing these
  // runs and returning success before the engine ever ran.
  windowsChanged = false,
}) {
  if (!driverId || !deliveryDate) {
    console.warn(`[RouteOptimization] ${source} — missing driverId or deliveryDate`);
    return { success: false, error: 'Missing driverId or deliveryDate' };
  }

  // OWNER REPORT (Nov 26 2026, move to today): a transfer re-sequenced the route
  // THREE times (#1, then #2 at 10:00, then #5 at 18:00) because the transfer's own
  // run, a realtime echo and the debouncer each optimized the same route. The
  // transfer owns that route for a short window; every other source stands down so
  // exactly one pass decides the order.
  const _routeKey = `${driverId}|${String(deliveryDate).slice(0, 10)}`;
  const _isTransferSource = String(source || '').startsWith('transferred_stop') || String(source || '').includes('transfer');
  if (_isTransferSource) {
    _transferQuietUntil.set(_routeKey, Date.now() + 45000);
  } else {
    const _until = _transferQuietUntil.get(_routeKey) || 0;
    if (_until > Date.now()) {
      console.log(`[RouteOptimization] ${source} — skipped: a transfer owns ${_routeKey} for another ${Math.ceil((_until - Date.now()) / 1000)}s`);
      return { success: true, skipped: true, reason: 'transfer_quiet_window' };
    }
  }

  // ── Early exit: if deliveries were provided and contain zero active stops, bail.
  // This prevents wasted HERE API calls when a delete leaves the route empty.
  // "Active" = not in a terminal status (completed/failed/cancelled).
  // EXCEPTION: forceRegenerate=true bypasses this gate (e.g. ResetPolylinesButton on a completed route).
  const TERMINAL_STATUSES = ['completed', 'failed', 'cancelled'];
  if (windowsChanged) {
    console.log(`[RouteOptimization] ${source} — window edit, running a full re-sequence`);
  }
  // ── NO SKIPS (owner directive, Nov 12 2026) ───────────────────────────────
  // "Anytime the route is optimized or the polyline generator is called from
  // anywhere, just re-optimize all active stops including the current leg."
  // The 45-second fresh-order shortcut and every condition around it are GONE.
  // It kept skipping runs whose remaining order "matched", which is exactly how
  // Robert's InterStore stop kept a leg drawn from its previous predecessor
  // after the return renumbered it (stamped 19 while sitting at 20), and why
  // stops that held their physical position never got a new leg when their
  // stop_order shifted. Every call now runs the full engine pass and rebuilds a
  // leg for every active stop, current leg included. No shortcuts, no guards.
  if (!forceRegenerate && Array.isArray(deliveries) && deliveries.length > 0) {
    const activeStops = deliveries.filter(
      (d) => d && !TERMINAL_STATUSES.includes(String(d.status || ''))
    );
    if (activeStops.length === 0) {
      console.log(`[RouteOptimization] ${source} — no active stops for driver ${driverId} on ${deliveryDate}, skipping`);
      return { success: true, skipped: true, reason: 'no_active_stops', freshDeliveries: [], optimizeData: { skipped: true, reason: 'no_active_stops' } };
    }
    // Diagnostic: log the status breakdown so we can see what's happening
    const _statusBreakdown = {};
    for (const d of deliveries) {
      const s = String(d?.status || 'unknown');
      _statusBreakdown[s] = (_statusBreakdown[s] || 0) + 1;
    }
    console.log(`[RouteOptimization] ${source} — ENTRY: ${deliveries.length} deliveries, ${activeStops.length} active. Status breakdown:`, _statusBreakdown);
  } else {
    console.log(`[RouteOptimization] ${source} — ENTRY: deliveries=${deliveries === null ? 'null (will fetch from backend)' : 'empty array'}, driverId=${driverId}, date=${deliveryDate}`);
  }

  // ── Fire KITT bar immediately so UI responds before any async work ────────
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('routeOptimizationStarted', { detail: { source, driverId, deliveryDate } }));
    window.dispatchEvent(new CustomEvent('optimizationRunning', { detail: { driverId, deliveryDate, active: true } }));
  }

  // ── Resolve HERE API key for ROUTE SEQUENCING (findsequence2) ─────────────
  // Uses the 'route_optimization' slot key — NOT the map_tiles key. The two slots
  // can point at different HERE secrets, and the client engine must respect the
  // route_optimization assignment so a dead map_tiles key doesn't poison routing.
  let hereApiKey = null;
  try {
    hereApiKey = await getOrFetchRoutingKey();
    console.log(`[RouteOptimization] ${source} — route-optimization HERE key resolved: ${hereApiKey ? '✅ available' : '❌ NULL'}`);
  } catch (e) {
    console.error(`[RouteOptimization] ${source} — failed to get route-optimization key:`, e?.message);
  }
  if (!hereApiKey) {
    // Last-resort fallback to the map-tiles key so routing degrades gracefully
    // instead of hard-failing when the route_optimization slot isn't configured.
    try { hereApiKey = await getOrFetchHereApiKey(); } catch (_) {}
  }
  if (!hereApiKey) {
    console.error(`[RouteOptimization] ${source} — BAILING: no HERE API key available for route optimization`);
    // SPINNER LEAK FIX (owner report Oct 24 2026 "optimizer hung"): every early
    // return after the KITT-bar `optimizationRunning:true` dispatch MUST clear
    // it — the KITT bar ONLY listens to optimizationRunning (not
    // routeOptimizationComplete), so a bare return leaves the bar up forever.
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('optimizationRunning', { detail: { driverId, deliveryDate, active: false } }));
      window.dispatchEvent(new CustomEvent('routeOptimizationComplete', { detail: { source, driverId, deliveryDate, optimizedCount: null, error: 'no_here_key' } }));
    }
    return { success: false, error: 'HERE API key not available' };
  }

  // ── CAPPED backend reads (owner freeze report Oct 23 2026) ─────────────────
  // Fetch-only runs (e.g. post_delivery_sync after a delivery-form save) re-read
  // route data from the backend with RAW entity queries that have NO timeout. A
  // hot account pool (429 storms) or weak network stalls these awaits for
  // minutes while the spinner hangs — and the 45s server-invoke race cap never
  // even runs because the flow is stuck BEFORE the gate. Cap every one of these
  // reads and fall back to LOCAL IDB data so the optimizer still proceeds and
  // the spinner always clears.
  const _ROUTE_FETCH_PRIMARY_CAP_MS = 20000;   // route data: local-IDB fallback window
  const _ROUTE_FETCH_FINAL_CAP_MS = 25000;     // route data: last-chance window (no local data)
  const _ROUTE_FETCH_MINOR_CAP_MS = 15000;     // patients/stores/appUsers/gap-fill

  const _routeFetchWithCap = (promise, capMs, label) => {
    const _sentinel = Symbol('route_fetch_timeout');
    const _capPromise = new Promise((res) => setTimeout(() => res(_sentinel), capMs));
    return Promise.race([Promise.resolve(promise).catch(() => []), _capPromise])
      .then((r) => ({ ok: r !== _sentinel, value: r }));
  };

  const _routeLocalDeliveries = async (drvId, date) => {
    try {
      const local = await offlineDB.getByCompoundIndex('deliveries', 'date_driver', [date, drvId]);
      return Array.isArray(local) ? local : [];
    } catch (_) { return []; }
  };

  // ── Resolve polylines-slot provider + key (HERE or Google) ────────────────
  // For HERE polylines, polylineApiKey stays null and the engine reuses hereApiKey.
  let polylineProvider = 'here';
  let polylineApiKey = null;
  try {
    const polyConfig = await getOrFetchPolylineConfig();
    polylineProvider = polyConfig?.provider || 'here';
    polylineApiKey = polyConfig?.apiKey || null;
    console.log(`[RouteOptimization] ${source} — polylines provider=${polylineProvider}, googleKey=${polylineApiKey ? 'set' : 'null'}`);
  } catch (e) {
    console.warn(`[RouteOptimization] ${source} — polyline config resolve failed, defaulting to HERE:`, e?.message);
  }

  // ── NOTE: the polyline origin is the most recent completed stop (or the
  // driver's home when none is completed). The engine NEVER uses the driver's
  // live GPS as the origin, so we deliberately do NOT resolve current_latitude
  // here. Keeping an AppUser lookup for location would be wasted work that
  // silently leaks back into the origin later if the engine regains the
  // "driver GPS" branch — see clientRouteEngine.js determine-current-position.
  let resolvedAppUsers = appUsers;

  // ── Fetch local data if not provided by caller ────────────────────────────
  // When the caller doesn't pass local data (e.g. legacy call sites), we fall back to
  // fetching from the backend. This is the old behavior and may still race, but it's
  // better than failing. New call sites should always pass local data.
  let resolvedDeliveries = deliveries;
  // A temp_ row is a local optimistic placeholder, never a server record. One that
  // outlived its create (owner report Dec 30 2026, duplicate Cycling Route Start)
  // used to enter the ordering and be committed, 404 on every attempt and block the
  // whole pass: '[RouteOptimization] manual_fab - 1/31 stop(s) NEVER committed after
  // retry; server still shows the old state for: temp_delivery_..._start'. It is
  // filtered out of everything this pass resolves.
  const _dropTempRows = (list) => (Array.isArray(list) ? list.filter((d) => d && !String(d.id || '').startsWith('temp_')) : list);
  resolvedDeliveries = _dropTempRows(resolvedDeliveries);

  // Owner report Oct 30 2026 (Sharuk, deleted stop still painted): the delete
  // handler soft-marks a delivery before its async work, but a stale array,
  // WS echo or refresh merge could still hand the optimizer the deleted row,
  // which then becomes a polyline target/anchor. Every path into the engine
  // now passes the deleted-delivery registry first.
  if (Array.isArray(resolvedDeliveries)) {
    try {
      const { filterDeleted } = await import('./deletedDeliveryRegistry');
      const _before = resolvedDeliveries.length;
      resolvedDeliveries = filterDeleted(resolvedDeliveries);
      if (resolvedDeliveries.length !== _before) {
        console.warn(`[RouteOptimization] ${source} — dropped ${_before - resolvedDeliveries.length} deleted delivery record(s) from the optimizer input`);
      }
    } catch (err) {
      console.warn(`[RouteOptimization] ${source} — deleted-delivery filter unavailable:`, err?.message);
    }
  }
  let resolvedPatients = patients;
  let resolvedStores = stores;

  if (!resolvedDeliveries) {
    console.warn(`[RouteOptimization] ${source} — no local deliveries provided, fetching from backend (may race)`);
    const _deliveryFetch = base44.entities.Delivery.filter({
      driver_id: driverId, delivery_date: deliveryDate
    }).catch(() => []);
    let _race = await _routeFetchWithCap(_deliveryFetch, _ROUTE_FETCH_PRIMARY_CAP_MS, 'delivery route data');
    if (_race.ok) {
      resolvedDeliveries = Array.isArray(_race.value) ? _race.value : [];
    } else {
      // Stalled >20s (hot pool / weak network — the Oct 23 freeze): use LOCAL
      // IDB data so the optimizer runs and the spinner clears instead of hanging.
      const _local = await _routeLocalDeliveries(driverId, deliveryDate);
      if (_local.length > 0) {
        console.warn(`[RouteOptimization] ${source} — backend route-data fetch stalled >${_ROUTE_FETCH_PRIMARY_CAP_MS / 1000}s; using LOCAL IDB data (${_local.length} stops)`);
        resolvedDeliveries = _local;
      } else {
        _race = await _routeFetchWithCap(_deliveryFetch, _ROUTE_FETCH_FINAL_CAP_MS, 'delivery route data (final)');
        if (_race.ok) {
          resolvedDeliveries = Array.isArray(_race.value) ? _race.value : [];
        } else {
          console.warn(`[RouteOptimization] ${source} — route-data fetch stalled ${(_ROUTE_FETCH_PRIMARY_CAP_MS + _ROUTE_FETCH_FINAL_CAP_MS) / 1000}s total with no local data; aborting run`);
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('optimizationRunning', { detail: { driverId, deliveryDate, active: false } }));
            window.dispatchEvent(new CustomEvent('routeOptimizationComplete', { detail: { source, driverId, deliveryDate, optimizedCount: null, error: 'route_data_fetch_timeout' } }));
          }
          return { success: false, error: 'route data fetch timed out' };
        }
      }
    }
    // FRESH-COMMIT GUARD (owner report Oct 21 2026: Start reverts seconds after
    // it runs + wasted HERE/Google calls). A fetch-only run has no local
    // snapshot; if another engine committed THIS route within the last 45s
    // (route_commit_at marker), this run is redundant at best and a STALE-SNAPSHOT
    // revert at worst (the fetch can predate the other device's commit). Skip:
    // the route is already sequenced, ordered, and polyline-complete.
    const _now = Date.now();
    let _newestCommit = 0;
    for (const d of (resolvedDeliveries || [])) {
      const t = Date.parse(d?.route_commit_at || '');
      if (Number.isFinite(t) && t > _newestCommit) _newestCommit = t;
    }
    if (!windowsChanged && _newestCommit > 0 && _now - _newestCommit < 45 * 1000) {
      console.log(`[RouteOptimization] ${source} — route committed ${Math.round((_now - _newestCommit) / 1000)}s ago by another engine; skipping redundant (possibly stale) run`);
      // SPINNER LEAK FIX (owner report Oct 24 2026 "optimizer hung"): this skip
      // is the most common early return — back-to-back form saves within 45s of
      // a commit. Each skipped run previously left the KITT bar up forever.
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('optimizationRunning', { detail: { driverId, deliveryDate, active: false } }));
        window.dispatchEvent(new CustomEvent('routeOptimizationComplete', { detail: { source, driverId, deliveryDate, skipped: true, reason: 'recent_route_commit' } }));
      }
      return { success: true, skipped: 'recent_route_commit', freshDeliveries: resolvedDeliveries };
    }
  }
  // ── DEMO MODE (owner request Dec 22 2026) ────────────────────────────────
  // "I need the demo mode to run just like the regular mode when it comes to the
  // Route optimizer and the Manual Route optimizer FAB too."
  // These three fetches are what the engine builds its coordinates from. In demo
  // mode the stops are DemoRoute rows whose patients/stores/drivers live in
  // DemoPatient/DemoStore/DemoAppUser, so reading the real tables returned nothing,
  // every stop lost its coordinates, and the FAB appeared to do nothing at all.
  // Resolve the same entity the dashboard reads from.
  let _demoPatients = base44.entities.Patient;
  let _demoStores = base44.entities.Store;
  let _demoAppUsers = base44.entities.AppUser;
  try {
    const { getEntityFor } = await import('./dataManagerEntities');
    _demoPatients = (await getEntityFor('Patient')) || _demoPatients;
    _demoStores = (await getEntityFor('Store')) || _demoStores;
    _demoAppUsers = (await getEntityFor('AppUser')) || _demoAppUsers;
  } catch (_) { /* keep the real entities */ }

  if (!resolvedPatients) {
    const patientIds = [...new Set((resolvedDeliveries || []).filter(d => d.patient_id).map(d => d.patient_id))];
    if (patientIds.length) {
      const _pRace = await _routeFetchWithCap(_demoPatients.filter({ id: { $in: toValidRecordIds(patientIds) } }), _ROUTE_FETCH_MINOR_CAP_MS, 'patients');
      if (_pRace.ok) {
        resolvedPatients = Array.isArray(_pRace.value) ? _pRace.value : [];
      } else {
        try { resolvedPatients = await offlineDB.getByIds('patients', toValidRecordIds(patientIds)); } catch (_) { resolvedPatients = []; }
        console.warn(`[RouteOptimization] ${source} — patient fetch stalled; local IDB fallback (${resolvedPatients.length})`);
      }
    } else resolvedPatients = [];
  }
  if (!resolvedStores) {
    const storeIds = [...new Set((resolvedDeliveries || []).map(d => d.store_id).filter(Boolean))];
    if (storeIds.length) {
      const _sRace = await _routeFetchWithCap(_demoStores.filter({ id: { $in: storeIds } }), _ROUTE_FETCH_MINOR_CAP_MS, 'stores');
      if (_sRace.ok) {
        resolvedStores = Array.isArray(_sRace.value) ? _sRace.value : [];
      } else {
        try { resolvedStores = await offlineDB.getByIds('stores', storeIds); } catch (_) { resolvedStores = []; }
        console.warn(`[RouteOptimization] ${source} — store fetch stalled; local IDB fallback (${resolvedStores.length})`);
      }
    } else resolvedStores = [];
  }
  // EMPTY-ARRAY GUARD (owner report Oct 21): a caller passing appUsers=[] is
  // not "provided" — the driver's record is guaranteed missing and the engine
  // falls into its capped 8s DB fallback (or, pool-hot, proceeds WITHOUT driver
  // home/travel mode = wrong origin). [] must refetch like undefined.
  if (!Array.isArray(resolvedAppUsers) || resolvedAppUsers.length === 0) {
    const _aRace = await _routeFetchWithCap(_demoAppUsers.filter({ user_id: driverId }), _ROUTE_FETCH_MINOR_CAP_MS, 'app user');
    if (_aRace.ok) {
      resolvedAppUsers = Array.isArray(_aRace.value) ? _aRace.value : [];
    } else {
      try { resolvedAppUsers = await offlineDB.getByIndex('app_users', 'user_id', driverId); } catch (_) { resolvedAppUsers = []; }
      console.warn(`[RouteOptimization] ${source} — app-user fetch stalled; local IDB fallback (${resolvedAppUsers.length})`);
    }
  }

  // ── GAP-FILL stores/patients ──────────────────────────────────────────────
  // The caller may pass PARTIAL arrays (e.g. a city-scoped stores list that
  // omits the pickup stores for a future route). The engine builds storeMap/
  // patientMap from these arrays; if a delivery's store_id/patient_id isn't in
  // them, getDeliveryCoords returns null, stopPoints comes up empty, and the
  // polyline block is silently SKIPPED — which is why future-route FAB clicks
  // produced stop_order but NO encoded_polyline (GoogleAPILog showed zero
  // 'Routes (HERE)' entries). Fetch any referenced store_ids/patient_ids
  // missing from the provided arrays so coords always resolve.
  if (Array.isArray(resolvedDeliveries) && resolvedDeliveries.length > 0) {
    const haveStoreIds = new Set((resolvedStores || []).map(s => s?.id).filter(Boolean));
    const missingStoreIds = [...new Set(
      resolvedDeliveries.map(d => d?.store_id).filter(Boolean).filter(id => !haveStoreIds.has(id))
    )];
    if (missingStoreIds.length > 0) {
      try {
        const _gRace = await _routeFetchWithCap(_demoStores.filter({ id: { $in: missingStoreIds } }), _ROUTE_FETCH_MINOR_CAP_MS, 'store gap-fill');
        const fetchedStores = _gRace.ok ? (_gRace.value || []) : [];
        if (Array.isArray(fetchedStores) && fetchedStores.length > 0) {
          resolvedStores = [...(resolvedStores || []), ...fetchedStores];
          console.log(`[RouteOptimization] ${source} — gap-filled ${fetchedStores.length} missing store(s) for coord resolution`);
        }
      } catch (e) { console.warn(`[RouteOptimization] ${source} — store gap-fill failed:`, e?.message); }
    }
    const havePatientIds = new Set((resolvedPatients || []).map(p => p?.id).filter(Boolean));
    const missingPatientIds = [...new Set(
      resolvedDeliveries.map(d => d?.patient_id).filter(Boolean).filter(id => !havePatientIds.has(id))
    )];
    if (missingPatientIds.length > 0) {
      try {
        const fetchedPatients = await _demoPatients.filter({ id: { $in: toValidRecordIds(missingPatientIds) } }).catch(() => []);
        if (Array.isArray(fetchedPatients) && fetchedPatients.length > 0) {
          resolvedPatients = [...(resolvedPatients || []), ...fetchedPatients];
          console.log(`[RouteOptimization] ${source} — gap-filled ${fetchedPatients.length} missing patient(s) for coord resolution`);
        }
      } catch (e) { console.warn(`[RouteOptimization] ${source} — patient gap-fill failed:`, e?.message); }
    }
  }

  // ── Warm the InterStoreLocation cache ───────────────────────────────────
  // ISP/ISD stops resolve their coordinates via getInterStoreLocationSync, a SYNC
  // lookup into the module-level locationCache (keyed by phone digits). If that
  // cache isn't warm when the engine runs, getDeliveryCoords returns null → the
  // stops are DROPPED from routeStops → HERE sequencing falls back to start-time
  // ordering AND the polyline block is skipped entirely (no polylines). Warming
  // the cache here covers every caller (Done flush, marker-prefill, manual FAB,
  // status updates) so InterStore coords always resolve.
  if (Array.isArray(resolvedDeliveries) && resolvedDeliveries.some((d) => isInterStoreDelivery(d?.delivery_id))) {
    try {
      await getAllLocations();
      console.log(`[RouteOptimization] ${source} — InterStoreLocation cache warmed for coord resolution`);
    } catch (e) { console.warn(`[RouteOptimization] ${source} — InterStoreLocation cache warm failed:`, e?.message); }
  }

  // ── Second active-stops check: after backend fetch (for callers that passed deliveries=null).
  // If the fetched data shows no active stops, bail before wasting HERE API calls.
  // EXCEPTION: forceRegenerate=true bypasses this gate.
  if (!forceRegenerate) {
    const activeStops = (resolvedDeliveries || []).filter(
      (d) => d && !TERMINAL_STATUSES.includes(String(d.status || ''))
    );
    if (activeStops.length === 0) {
      console.log(`[RouteOptimization] ${source} — no active stops found after backend fetch for driver ${driverId} on ${deliveryDate}, skipping`);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('optimizationRunning', { detail: { driverId, deliveryDate, active: false } }));
        window.dispatchEvent(new CustomEvent('routeOptimizationComplete', { detail: { source, driverId, deliveryDate, skipped: true } }));
      }
      return { success: true, skipped: true, reason: 'no_active_stops_after_fetch', freshDeliveries: [], optimizeData: { skipped: true, reason: 'no_active_stops' } };
    }
  }

  try {
    // ── Step 1: Run client-side optimization engine ──────────────────────────
    let optimizeData = null;
    let _serverCommitFailed = false;
    let optimizationServerCommit = Promise.resolve(false);
    // Legs redrawn by the full repolyline; committed last so no other writer wins.
    let _relinePatches = null;

    if (!skipOptimize) {
      let engineResult = null;

      // ── Step 1a: SERVER-SIDE optimization (owner toggle, Oct 16 2026) ──────
      // When the owner has armed server mode, EVERY signed-in user routes
      // through the rxServerRouteOptimizer backend function FIRST (owner
      // directive Dec 11 2026: one setting, everybody uses it). The device
      // falls back to the client engine on its own when the signal is
      // extremely weak, and any unsupported shape or failure falls through to
      // the client engine below. The server runs on ONLY the live data in the request (built
      // from this device's fresh resolved state — zero server-side reads), so
      // the old stale-data failure cannot repeat. Any unsupported shape,
      // failure, or toggle-off falls through to the client engine below.
      const { getActiveOptimizationEngine, runServerSideOptimization } = await import('./serverOptimizationMode');
      const _activeEngine = await getActiveOptimizationEngine();
      // OWNER DIRECTIVE (Oct 26 2026): quick-reorder shapes run on the CHOSEN
      // engine — the server optimizer now implements the full manual-reorder
      // spec (chain = last completed stop -> driver live GPS via -> new order,
      // every active stop's leg regenerated incl. the dragged stop, ETA
      // ladder, isNextDelivery stamp) so the client engine stays deletable.
      // A stop the driver just pressed Start on is the pinned next stop even
      // though its isNextDelivery flag has not been written yet (owner report
      // Nov 30 2026: Claudette, 2 min away, came back as stop 5 at 16:34).
      if (startDeliveryId) {
        resolvedDeliveries = (resolvedDeliveries || []).map((d) => {
          if (!d) return d;
          if (d.id === startDeliveryId) return { ...d, isNextDelivery: true };
          if (d.isNextDelivery) return { ...d, isNextDelivery: false };
          return d;
        });
      }
      // THREE ENGINES (Dec 22 2026): 'ai' runs through the same server call for
      // now, carrying optimizationEngine: 'ai' so the backend can branch. Both
      // states are server-shaped, so both take this gate.
      // OWNER REPORT (Dec 28 2026): a manual drag-reorder came back in the old order
      // on EVERY engine setting. His log showed '[SeqParity] server order=' and 'shared
      // rules changed the server order' for a Quick Adjust apply: with the engine on
      // server the run went to the backend, which re-sequences, and the client then
      // re-applied the shared rules to the answer. A manual order has nothing for a
      // sequencer to decide, so it never takes the server/AI route: it goes to the
      // client engine, where skipOrderingPasses keeps the list exactly as given.
      if ((_activeEngine === 'server' || _activeEngine === 'ai') && !forceClientEngine
        && skipOrderingPasses !== true
        && polylineOnly !== true
        && !cyclingSegmentOnly && !drivingSegmentOnly && !skipPolyline
        && !(excludeStopIds || []).length && !orderedDeliveryIds) {
        try {
          const serverResult = await runServerSideOptimization({
            deliveries: resolvedDeliveries,
            patients: resolvedPatients,
            stores: resolvedStores,
            appUsers: resolvedAppUsers,
            driverId,
            deliveryDate,
            preserveExistingOrder,
            skipOrderingPasses,
            forceRegenerate,
            clearNextDeliveryLock,
            startingStopOrder,
            // ADDRESS-EDIT PROTECTION (owner report Nov 19 2026): a stop the
            // driver is already travelling to keeps its deviation points even
            // while the patient's address is being corrected underneath it.
            preserveDeviationStopIds,
          });
          if (serverResult?.supported && serverResult?.success) {
            engineResult = serverResult;
            console.log(`[RouteOptimization] ${source} — SERVER-SIDE engine SUCCESS: ${serverResult.optimizedCount} stops, writeBatch=${serverResult.writeBatch?.length}, fallbackOrder=${serverResult.usedFallbackOrdering}, fallbackPolyline=${serverResult.usedFallbackPolyline}`);
          } else {
            console.warn(`[RouteOptimization] ${source} — server-side engine not used (${serverResult?.reason || 'unknown'}) — falling back to client engine`);
            try {
              window.dispatchEvent(new CustomEvent('optimizationEngineFallback', {
                detail: { reason: serverResult?.reason || 'unknown', source, driverId, at: Date.now() }
              }));
            } catch (_) {}
          }
        } catch (serverErr) {
          console.warn(`[RouteOptimization] ${source} — server-side engine FAILED (${serverErr?.message || serverErr}) — falling back to client engine`);
          try {
            window.dispatchEvent(new CustomEvent('optimizationEngineFallback', {
              detail: { reason: `invoke_error: ${serverErr?.message || serverErr}`, source, driverId, at: Date.now() }
            }));
          } catch (_) {}
        }
      }

      // ── Step 1b: client-side optimization engine (default path) ───────────
      if (!engineResult && polylineOnly !== true) {
      engineResult = await optimizeRouteClientSide({
        // A driver on break / off duty holds an EMPTY next flag; the engine must
        // not promote a fallback stop for him.
        suppressNextFlagPromotion: (() => {
          try {
            const rec = (resolvedAppUsers || []).find((au) => String(au?.user_id || '') === String(driverId) || String(au?.id || '') === String(driverId));
            const st = String(rec?.driver_status || '').toLowerCase();
            return st === 'on_break' || st === 'off_duty';
          } catch (_) { return false; }
        })(),
        deliveries: resolvedDeliveries,
        patients: resolvedPatients,
        stores: resolvedStores,
        appUsers: resolvedAppUsers,
        driverId,
        deliveryDate,
        hereApiKey,
        polylineProvider,
        polylineApiKey,
        clearNextDeliveryLock,
        source,
        preserveExistingOrder,
        skipOrderingPasses,
        forceRegenerate,
        cyclingSegmentOnly,
        cyclingOrigin,
        cyclingDestination,
        cyclingStopIds,
        drivingSegmentOnly,
        drivingOrigin,
        excludeStopIds,
        startingStopOrder,
        includePendingPolylines,
        sequenceActiveOnly,
        allowPendingStartWrite,
        preserveDeviationStopIds,
        // ONE DRAW PASS PER OPTIMIZATION (owner report Dec 17 2026 16:52):
        // "After accepting 5 new stops at Londonderry it went from 272 & 64 to
        // 276 & 66. Here did only 2 calls and google did 4. That's 2 google calls
        // too many." The engine's own passes drew a partial chain (the freshly
        // accepted stops still read pending to it) and then the full repolyline
        // repair below drew the complete set — two draws of the same route. The
        // engine now leaves all geometry to that single repair pass, so one
        // optimization costs exactly 1 drive + 1 loop provider call.
        deferPolylinePasses: true,
      }).catch((err) => {
        // Full message + stack head — remoteLogger JSON-stringifies Error
        // objects to '{}' (message/stack are non-enumerable), hiding the real
        // cause in RemoteLogEntry. Log the extracted text instead.
        console.error(`[RouteOptimization] ${source} — client engine error:`, (err?.stack || `${err?.message || String(err)}@${(err?.stack || '').split('\n')[1] || ''}`));

        return null;
      });
      }

      if (polylineOnly === true) {
        // The panel already wrote the admin's order to stop_order, so there is nothing for
        // a sequencer to decide. An EMPTY writeBatch is deliberate: it makes the anchor
        // block below a no-op and makes the leg gate count zero engine legs, which routes
        // straight into the full repolyline pass that chains the whole active set in
        // stop_order through the generator.
        engineResult = {
          success: true,
          routeChanged: true,
          optimizedCount: 0,
          orderedDeliveryIds: (resolvedDeliveries || []).slice()
            .sort((a, b) => (Number(a?.stop_order) || 99999) - (Number(b?.stop_order) || 99999))
            .map((d) => String(d?.id)),
          optimizedRoute: [],
          polylinesDrawn: false,
          writeBatch: [],
          polylineOnly: true,
        };
        console.warn(`[RouteOptimization] ${source} — POLYLINE-ONLY: no client, server or AI engine ran; the generator draws the admin's order`);
      }

      if (!engineResult?.success) {
        console.error(`[RouteOptimization] ${source} — engine FAILED:`, engineResult?.error || 'unknown');
        // Engine failed — return failure so the caller can show an error.
        // Previously this was "non-fatal" which caused silent optimization failures:
        // no stop_order updates, no polylines, no ETAs — and the caller had no idea.
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('optimizationRunning', { detail: { driverId, deliveryDate, active: false } }));
          window.dispatchEvent(new CustomEvent('routeOptimizationComplete', { detail: { source, driverId, deliveryDate, optimizedCount: null, error: engineResult?.error || 'engine_failed' } }));
        }
        return { success: false, error: engineResult?.error || 'Engine failed to optimize route', freshDeliveries: resolvedDeliveries || [] };
      } else {
        const _polyCount = (engineResult.writeBatch || []).filter(w => w.data?.encoded_polyline != null).length;
        console.log(`[RouteOptimization] ${source} — engine SUCCESS: ${engineResult.optimizedCount} stops, routeChanged=${engineResult.routeChanged}, writeBatch=${engineResult.writeBatch?.length}, withPolylines=${_polyCount}, usedFallbackOrdering=${engineResult.usedFallbackOrdering}`);
      }


      optimizeData = engineResult;

      // ── Step 1a: Anchor the generated sequence to the last finished stop ────
      // OWNER DIRECTION (Dec 9 2026): "the route optimizer confirms the stop order
      // matches the order it generated — if the last finished stop was 17, every
      // stop it just sequenced begins at 18." The engine numbers active stops in
      // its own space, so after a delete or a start its block could collide with a
      // finished stop's number (Cycling Route End read 18 while the stop after it
      // also read 18) or leave holes. Whatever the engine produced, the sequence
      // is re-stamped contiguously from the highest finished number + 1, in the
      // exact order the engine generated, before anything is written.
      if (optimizeData?.writeBatch?.length > 0) {
        try {
          const _TERMINAL = ['completed', 'failed', 'cancelled'];
          const _batchStatus = new Map(optimizeData.writeBatch.map((w) => [String(w.id), String(w.data?.status || '').toLowerCase()]));
          const _isTerminal = (d, id) => {
            const patched = _batchStatus.get(String(id));
            return _TERMINAL.includes(patched || String(d?.status || '').toLowerCase());
          };
          // Highest number already held by a FINISHED stop (batch rows included).
          let _lastFinished = 0;
          const _seen = new Set();
          for (const d of (resolvedDeliveries || [])) {
            if (!d?.id) continue;
            // Callers sometimes hand in the whole app list — only this route counts.
            if (driverId && d.driver_id && String(d.driver_id) !== String(driverId)) continue;
            if (deliveryDate && d.delivery_date && String(d.delivery_date) !== String(deliveryDate)) continue;
            _seen.add(String(d.id));
            if (!_isTerminal(d, d.id)) continue;
            const o = Number(d.stop_order);
            if (Number.isFinite(o) && o > _lastFinished) _lastFinished = o;
          }
          for (const w of optimizeData.writeBatch) {
            if (!w?.id || _seen.has(String(w.id))) continue;
            if (!_isTerminal(null, w.id)) continue;
            const o = Number(w.data?.stop_order);
            if (Number.isFinite(o) && o > _lastFinished) _lastFinished = o;
          }
          // The stops this run sequenced, in the engine's own order.
          const _sequenced = optimizeData.writeBatch
            .map((w, i) => ({ w, i }))
            .filter(({ w }) => w?.id && !_isTerminal(null, w.id))
            .sort((a, b) => {
              const ao = Number(a.w?.data?.stop_order);
              const bo = Number(b.w?.data?.stop_order);
              const af = Number.isFinite(ao) && ao > 0;
              const bf = Number.isFinite(bo) && bo > 0;
              if (af && bf && ao !== bo) return ao - bo;
              if (af && !bf) return -1;
              if (!af && bf) return 1;
              return a.i - b.i;
            })
            .map(({ w }) => w);
          // ── RESERVE THE SLOTS OF ACTIVE STOPS THIS RUN DID NOT SEQUENCE ─────
          // OWNER REPORT (Dec 15 2026): "after I just accepted my stops at
          // Callingwood there seems to be a numbering issue with the stop order
          // numbers, there is two stop order number sixes. Apparently the
          // Callingwood pickup which is a cycling stop along with Tammy Lyons
          // seems to have gotten the identical stop order number" and then "every
          // stop from that stop is all off by one stop order number now".
          // On a cycling route serverOptimizationMode deliberately keeps the
          // locked next DRIVING stop out of the payload (the bicycle pass has no
          // pin step) and reserves that stop's own stop_order in its startOrder,
          // so the order it returns already leaves the head slot free. This
          // anchor recomputed the start from the FINISHED stops alone, so it
          // stamped the sequenced stops 6..19 straight over the reserved 6: the
          // pickup (head of the route, still #6) shared #6 with Tammy Lyon and
          // every stop after them read one number low.
          // Rule: any active stop that is not in this batch keeps its place at the
          // head of the sequence (the pinned next stop first, then the rest by
          // their current number), and the sequenced stops are stamped after it.
          const _sequencedIds = new Set(_sequenced.map((w) => String(w.id)));
          const _offBatchActive = [];
          for (const d of (resolvedDeliveries || [])) {
            if (!d?.id) continue;
            if (driverId && d.driver_id && String(d.driver_id) !== String(driverId)) continue;
            if (deliveryDate && d.delivery_date && String(d.delivery_date) !== String(deliveryDate)) continue;
            if (_isTerminal(d, d.id)) continue;
            if (_sequencedIds.has(String(d.id))) continue;
            _offBatchActive.push(d);
          }
          // ── ONE CONTIGUOUS RENUMBER, ACTIVE FIRST, PENDING LAST ─────────────
          // OWNER RULE (Dec 24 2026): "It's supposed to renumber all the stops as
          // soon as the optimization is completed and before the polylines are
          // generated so that everything is in their order with the right stop
          // order numbers."
          //
          // OWNER REPORT (Dec 24 2026, Hamptons 12-delivery accept): "my stop
          // order numbers went from one skipped two then three four and onward.
          // Then it skips 12, and 13. Then jumped from 14 to 20." The live route
          // proved why: the accepted Hamptons stops sat at 1, 3-11, 14, 21, 23
          // while the PENDING Vsa and 3Nk stops held 2, 12, 13, 15-19 and 22 —
          // stops he had not collected were numbered INSIDE his live block, so
          // his own sequence read with holes in it. StopOrderManager already
          // numbers active stops first and pending stops after (owner rule
          // Dec 23 2026), but this anchor stamped the engine's order straight
          // back over it, and the engine sequences by windows.
          //
          // So the anchor now applies the same rule before anything is drawn:
          //   1. active stops this run did not sequence (pinned next first, then
          //      their current number) — the Dec 15 head-slot reservation,
          //   2. the stops the engine just sequenced, in the engine's order,
          //   3. every PENDING stop last, in its current order, grouped behind
          //      its own store by StopOrderManager's own pass.
          // The whole route ends up 1..N with no holes, and the polyline pass
          // below draws exactly that order.
          const _isPendingRecord = (d) => String(d?.status || '').toLowerCase() === 'pending';
          const _offBatchHead = _offBatchActive.filter((d) => !_isPendingRecord(d));
          const _offBatchPending = _offBatchActive.filter(_isPendingRecord);
          // Status comes from the record itself first: a batch entry usually carries
          // only the fields that changed, so reading status off the patch alone read
          // every pending stop as active and left it inside the live block.
          const _batchStatusById = new Map(optimizeData.writeBatch.map((w) => [String(w.id), String(w.data?.status || '').toLowerCase()]));
          const _recordStatusById = new Map((resolvedDeliveries || []).filter((d) => d?.id).map((d) => [String(d.id), String(d.status || '').toLowerCase()]));
          const _statusOfBatch = (w) => _recordStatusById.get(String(w.id)) || _batchStatusById.get(String(w.id)) || '';
          // OWNER REPORT (Dec 28 2026): a manual drag-reorder must keep the admin's list
          // exactly as set. A manual run (skipOrderingPasses) does not split pending stops
          // off into a tail block: the whole sequenced list stays in the panel's order.
          const _sequencedActive = skipOrderingPasses === true
            ? _sequenced
            : _sequenced.filter((w) => _statusOfBatch(w) !== 'pending');
          const _sequencedPending = skipOrderingPasses === true
            ? []
            : _sequenced.filter((w) => _statusOfBatch(w) === 'pending');
          _offBatchHead.sort((a, b) => {
            const ap = a?.isNextDelivery === true ? 0 : 1;
            const bp = b?.isNextDelivery === true ? 0 : 1;
            if (ap !== bp) return ap - bp;
            return (Number(a?.stop_order) || 0) - (Number(b?.stop_order) || 0);
          });
          const _pendingTail = [..._sequencedPending, ..._offBatchPending].sort(
            (a, b) => (Number(a?.data?.stop_order ?? a?.stop_order) || 0) - (Number(b?.data?.stop_order ?? b?.stop_order) || 0)
          );
          // ONE plan for the whole route: head actives, then the engine's
          // sequenced actives, then every pending stop. Contiguous, no holes.
          const _plan = planContiguousStopOrder({
            lastFinished: _lastFinished,
            orderedIds: [
              ..._offBatchHead.map((d) => d.id),
              ..._sequencedActive.map((w) => w.id),
              ..._pendingTail.map((entry) => (entry?.data ? entry.id : entry?.id)),
            ],
          });
          const _planById = new Map(_plan.map((row) => [String(row.id), row.target]));
          const _pendingIdSet = new Set(_pendingTail.map((entry) => String(entry?.data ? entry.id : entry?.id)));
          const _next = Math.floor(_lastFinished) + 1 + _plan.length;
          let _reserved = 0;
          for (const d of _offBatchHead) {
            const target = _planById.get(String(d.id));
            if (target == null) continue;
            if (Number(d.stop_order) !== target) {
              d.stop_order = target;
              optimizeData.writeBatch.push({ id: d.id, data: { stop_order: target } });
              _reserved++;
            }
          }
          if (_offBatchHead.length > 0) {
            console.warn(`[RouteOptimization] ${source} — reserved ${_offBatchHead.length} head slot(s) for active stop(s) outside the batch (${_reserved} renumbered, ${_offBatchHead.map((d) => `${String(d.id).slice(-4)}=${d.stop_order}`).join(',')}), sequenced stops follow from ${_plan[_offBatchHead.length]?.target ?? _next}`);
          }
          let _moved = 0;
          for (const w of _sequencedActive) {
            const target = _planById.get(String(w.id));
            if (target == null) continue;
            if (Number(w.data?.stop_order) !== target) {
              w.data = { ...(w.data || {}), stop_order: target };
              _moved++;
            }
          }
          // Pending stops take the tail, contiguously, in one block.
          let _pendingMoved = 0;
          for (const entry of _pendingTail) {
            const key = String(entry?.data ? entry.id : entry?.id);
            const target = _planById.get(key);
            if (target == null) continue;
            if (entry?.data) {
              if (Number(entry.data.stop_order) !== target) {
                entry.data = { ...entry.data, stop_order: target };
                _pendingMoved++;
              }
            } else if (Number(entry?.stop_order) !== target) {
              entry.stop_order = target;
              optimizeData.writeBatch.push({ id: entry.id, data: { stop_order: target } });
              _pendingMoved++;
            }
          }
          console.warn(`[RouteOptimization] ${source} — renumbered the whole route ${Math.floor(_lastFinished) + 1}..${_next - 1} before the polylines (last finished stop ${_lastFinished}): ${_offBatchHead.length} head active, ${_sequencedActive.length} sequenced active, ${_pendingIdSet.size} pending last (${_moved + _pendingMoved + _reserved} changed)`);
        } catch (_anchorErr) {
          console.warn(`[RouteOptimization] ${source} — stop-order anchor skipped:`, _anchorErr?.message || _anchorErr);
        }
      }

      // ── Settle the next flag BEFORE anything is drawn (owner report Dec 28 2026)
      // The chain treats the flagged stop as the current leg, so two flags draw
      // two legs off one origin and no flag leaves the chain without an anchor.
      // Normalizing here means the polylines below are always generated from
      // exactly one next stop.
      let _flagNormalizedDeliveries = resolvedDeliveries || [];
      try {
        const _preNorm = normalizeNextFlagExclusive({
          deliveries: resolvedDeliveries || [],
          writeBatch: optimizeData?.writeBatch || [],
          terminalStatuses: TERMINAL_STATUSES,
          clearNextDeliveryLock,
        });
        if (_preNorm.changed) {
          _flagNormalizedDeliveries = _preNorm.deliveries;
          console.warn(`[RouteOptimization] ${source} — next flag normalized before the polyline pass (${_preNorm.elected ? 'elected 1' : `cleared ${_preNorm.cleared} duplicate(s)`})`);
        }
      } catch (_) { /* never block the redraw */ }

      // ── Step 1a2: FULL ACTIVE-SET REPOLYLINE (owner rule Nov 27 2026) ──────
      // No staleness guessing. After every successful optimization the WHOLE
      // active set is re-drawn in one chain: most recent finished stop -> every
      // sequenced active stop in stop_order, with the current stop's deviation
      // points and the driver's live position (when he is not at a stop) folded
      // in by the generator. The fresh legs replace the engine's output so the
      // map always shows the route that was just sequenced.
      //
      // ORDER MATTERS: this runs AFTER Step 1a's anchor renumber, never before
      // (owner report Dec 14 2026). "When creating cycling route markers it
      // generated the polyline from my last finished stop to the cycling road but
      // did not update the polyline that was originally from that last finished
      // stop to the Callingwood pickup... it looks as though it is skipping the
      // full polyline regeneration for all active stops and only polylining the
      // newly added cycling route markers." The chain is built by sorting the
      // records by stop_order, and the engine's own numbers (what the records
      // still carried before the anchor) put the pickup BEFORE the markers that
      // the server had just sequenced ahead of it. So the pickup's leg was drawn
      // from the last finished stop, the start marker's leg from the pickup, and
      // the anchor then renumbered the batch to the server's order (marker 12,
      // pickup 13) with nobody re-drawing the legs: every leg ended up anchored
      // to the previous adjacency. Renumbering first makes the chain the exact
      // order that is about to be committed.
      // SINGLE POLYLINE PASS (owner directive Dec 14 2026): "on a normal route with
      // no cycling loop there should be one call to the Google API for everything —
      // sequencing, polyline generation, ETAs — and then we forgo calling the
      // polyline generator since the Google API did it already. The only reason we
      // are keeping the standalone polyline generator is because we've got other
      // features that call it without resequencing."
      //
      // Both engines now draw the WHOLE active set in one request: the server
      // chains one Google geometry call per mode group and its per-leg durations
      // feed the ETA ladder, and the client's single full-set generateRoutePolylines
      // pass covers origin -> vias -> live GPS -> every active stop. Running this
      // repair pass on top of that re-bought every leg (the owner's Callingwood
      // accept spent 2 server Google calls AND 2 client calls for one route), so it
      // now runs ONLY when the engine produced no geometry at all: an orderUnchanged
      // skip, a missing polyline origin, a provider fallback, or a partial pass.
      // Features that regenerate polylines without resequencing (completed-route
      // regenerator, deviation editor, breadcrumb edits) still call the standalone
      // generator directly and are untouched.
      // ── ONE FULL REDRAW, NO RULES (owner directive Dec 23 2026) ───────────
      // "the polyline redraw should just be a 'full' redraw of the current stops
      // new order. there should be no rules needed, just redraw all the polylines
      // for all active stops even if their order did not change compared to the
      // stop before it. Just repolyline all active stops."
      //
      // So the three rules that used to live here are gone: the "engine legs must
      // reach every active stop" count, the polyline_from_order stamp audit with
      // its restamp shortcut, and the orphan check that forced the repair. They
      // were all patches for a chain that the server drew BEFORE its own ordering
      // passes (4a1 pickup rescue, 4a2 floor chronology, 4a3 pickup re-assert, 4b
      // pin, 4c cycling, 4d window ladder, 4e band 2-opt). Robert's 11:30 window
      // edit: 4d's 15-minute inversion test moved Shirley from #3 to #2 after the
      // legs were bought, the two legs around her old slot were anchored at a stop
      // that was no longer her predecessor, the orphan rule saw them, and the whole
      // chain was bought a second time. Two Google calls for one edit; the same
      // edit at 11:45 tripped nothing and cost one.
      //
      // What replaces all of that is not a smarter check: it is the FULL pass,
      // every time (owner directive Dec 28 2026, below). Whatever the engine drew
      // is overwritten by one complete chain, so a half-drawn route cannot survive
      // a generation request no matter which engine answered or how far it got.
      const _newOrderById = new Map((optimizeData?.writeBatch || []).filter((w) => w?.id).map((w) => [w.id, w?.data?.stop_order]));

      // ── ALWAYS FULL REPOLYLINE (owner directive, Dec 28 2026) ───────────────
      // "when polylines are generated they need to be generated completely from
      // the first active stop through to the last active stop no skipping and no
      // checking to see if there is already an encoded polyline no checking to see
      // if that encoded polyline matches in any way to the one that was just
      // generated and in one pass unless there's a cycling loop present then it's
      // two passes for the polyline generator."
      //
      // The gate that used to sit here counted the legs the engine had already
      // produced and, if there were ANY, skipped this pass completely. A PARTIAL
      // chain therefore read as "covered": the cycling draw is two passes (driving
      // then the bicycle loop) and a provider hiccup can answer some hops and not
      // others, so later stops kept an old leg anchored at a stop that is no
      // longer their predecessor, and nothing ever redrew them. Coverage is not
      // something to measure: the whole active set is redrawn on EVERY generation
      // request, whether a stop already carries geometry and whether or not the
      // new geometry would come out identical.
      //
      // repolylineActiveRoute makes ONE chained request per transport mode
      // (origin -> deviation vias -> live GPS -> every active stop in stop_order),
      // so a normal route is one pass and a cycling route is two — the one-pass
      // rule as stated. Its result overwrites whatever the engine wrote, so the
      // map always draws the chain that was just sequenced.
      try {
        const { repolylineActiveRoute } = await import('./repolylineActiveRoute');
        const _reline = await repolylineActiveRoute({
            deliveries: _flagNormalizedDeliveries,
            writeBatch: optimizeData?.writeBatch || [],
            patients: resolvedPatients || [],
            stores: resolvedStores || [],
            appUsers: resolvedAppUsers || [],
            hereApiKey,
            polylineProvider,
            polylineApiKey,
            driverId,
            currentLocation,
            // OWNER RULE (Dec 18 2026): a future-dated route must not be poly lined
            // from the driver's live location — the first leg starts at the last
            // finished stop or home, never where the driver is standing today.
            deliveryDate,
            source,
        });
        _relinePatches = _reline.patches;
        if (_reline.patches.size > 0) {
          for (const [id, patch] of _reline.patches) {
            const entry = (optimizeData.writeBatch || []).find((w) => w?.id === id);
            if (entry) entry.data = { ...(entry.data || {}), ...patch };
            else (optimizeData.writeBatch = optimizeData.writeBatch || []).push({ id, data: { ...patch } });
            const rec = (resolvedDeliveries || []).find((d) => d?.id === id);
            if (rec) Object.assign(rec, patch);
          }
        }
        console.log(`[RouteOptimization] ${source} — full repolyline: ${_reline.patches.size} leg(s) redrawn for ${_reline.stops} active stop(s) (always complete, no leg reuse)`);
      } catch (_relineErr) {
        console.warn(`[RouteOptimization] ${source} — full repolyline failed:`, _relineErr?.message || _relineErr);
      }

      // Stamp every leg with the stop_order its stop now holds, so no later pass
      // reads fresh geometry as stale. Legs that could not be redrawn (a stop with
      // no resolvable coordinates keeps its stored leg) are stamped here too.
      let _stamped = 0;
      for (const w of (optimizeData?.writeBatch || [])) {
        const _ord = w?.id ? _newOrderById.get(w.id) : null;
        if (_ord == null || !w?.data || w.data.encoded_polyline == null) continue;
        if (Number(w.data.polyline_from_order) !== Number(_ord)) {
          w.data.polyline_from_order = _ord;
          _stamped += 1;
        }
      }
      if (_stamped > 0) console.log(`[RouteOptimization] ${source} — ${_stamped} leg stamp(s) refreshed at no API cost`);

      // ── BLANK-LEG AUDIT (owner report Dec 22 2026, 11:18) ────────────────
      // "all my polylines got cleared to the fallback straight lines including
      // stops that already had polylines ... everything else from stop 8 onward
      // failed to generate." Robert's records after adding the cycling loop had
      // every active stop past the end marker with encoded_polyline = null and
      // the stamp/distance/duration cleared with it — a leg that was CLEARED and
      // never redrawn, so the map painted its straight fallback.
      //
      // The gate above counts LEGS, and the repair silently drops stops whose
      // coordinates do not resolve, so a partial chain could still read as
      // "covered" and the repair never ran. This audit asks the exact question
      // instead — does every ACTIVE stop have a leg after this run? — and closes
      // the gap either way: a stop with no geometry gets a straight placeholder
      // from its real predecessor (so the map is never left blank) and the log
      // names every stop that needed one, so the next report comes with the
      // culprit named instead of a guess.
      try {
        const { fillBlankActiveLegs } = await import('./blankLegAudit');
        const _audit = fillBlankActiveLegs({
          deliveries: resolvedDeliveries || [],
          writeBatch: optimizeData?.writeBatch || [],
          patients: resolvedPatients || [],
          stores: resolvedStores || [],
          source,
        });
        if (_audit.patches.size > 0) {
          for (const [id, patch] of _audit.patches) {
            const entry = (optimizeData.writeBatch || []).find((w) => w?.id === id);
            if (entry) entry.data = { ...(entry.data || {}), ...patch };
            else (optimizeData.writeBatch = optimizeData.writeBatch || []).push({ id, data: { ...patch } });
            const rec = (resolvedDeliveries || []).find((d) => d?.id === id);
            if (rec) Object.assign(rec, patch);
          }
          console.log(`[RouteOptimization] ${source} — leg audit filled ${_audit.patches.size} blank active leg(s)`);
        }
      } catch (_auditErr) {
        console.warn(`[RouteOptimization] ${source} — leg audit skipped:`, _auditErr?.message || _auditErr);
      }

      // ── API CALL BUDGET (owner spec Dec 21 2026) ─────────────────────────
      try {
        const { getApiBudget } = await import('./apiCallBudget');
        const _b = getApiBudget();
        const _cycling = (resolvedDeliveries || []).some((d) => d?.is_cycling_marker === true);
        const _want = _cycling ? '2 and 2' : '1 and 1';
        const _ok = _cycling ? (_b.here <= 2 && _b.google <= 2) : (_b.here <= 1 && _b.google <= 1);
        console.warn(`[ApiBudget] ${source} — here=${_b.here} google=${_b.google} cycling=${_cycling ? 'yes' : 'no'} target=${_want}${_ok ? '' : ' OVER BUDGET'}`);
      } catch (_) {}

      // ── Step 1b: Recalculate tracking numbers into writeBatch (Accept All only) ─
      // Runs AFTER the engine assigns stop_order but BEFORE the bulk DB write,
      // so TR#s and stop_order are written atomically in a single bulkUpdateDeliveries
      // call. This eliminates the race where stop_order is written first and a
      // separate TR# write follows seconds later (or times out).
      if (recalcTrackingNumbers && optimizeData?.writeBatch?.length > 0) {
        try {
          // Merge stop_order AND status from writeBatch back into resolvedDeliveries so the
          // TR# calculator sees the post-optimization order and correct statuses.
          // CRITICAL: resolvedDeliveries may still have status='pending' for transitioning
          // deliveries (built before the batch pipeline ran). The TR# sorter uses status to
          // distinguish finished (reserved) from active (sequenced) deliveries — wrong status
          // means wrong sort order, wrong TR# assignments.
          const _stopOrderMap = new Map(optimizeData.writeBatch.map(w => [w.id, w.data?.stop_order]));
          const _statusMap = new Map(optimizeData.writeBatch.map(w => [w.id, w.data?.status]));
          const _trSource = (resolvedDeliveries || []).map(d => {
            const newOrder = _stopOrderMap.get(d.id);
            const newStatus = _statusMap.get(d.id);
            return {
              ...d,
              ...(newOrder != null ? { stop_order: newOrder } : {}),
              ...(newStatus != null ? { status: newStatus } : {}),
            };
          });
          // Compute TR#s using ALL deliveries (need full view for pickup base collision
          // detection — store A gets base 00, store B gets base 20, etc.)
          const _allTrUpdates = recalculateTrackingNumbersLocal({
            deliveries: _trSource,
            stores: stores || [],
            patients: patients || [],
          });
          if (_allTrUpdates.length > 0) {
            // Only WRITE TR#s for deliveries matching recalcTrackingStoreId (if set).
            // Other stores' TR#s are computed for collision detection but not written.
            const _trMap = new Map(_allTrUpdates.map(u => [u.id, u.tracking_number]));
            let _patched = 0;
            let _skipped = 0;
            for (const w of optimizeData.writeBatch) {
              const tr = _trMap.get(w.id);
              if (tr != null) {
                // If store-scoped, check the delivery's store_id
                if (recalcTrackingStoreId) {
                  const _d = (resolvedDeliveries || []).find(d => d?.id === w.id);
                  if (_d && _d.store_id !== recalcTrackingStoreId) {
                    _skipped++;
                    continue; // Don't write TR#s for other stores
                  }
                }
                w.data.tracking_number = tr;
                _patched++;
              }
            }
            // Patch resolvedDeliveries — but only for the scoped store
            for (let i = 0; i < (resolvedDeliveries || []).length; i++) {
              const d = resolvedDeliveries[i];
              if (!d?.id) continue;
              const tr = _trMap.get(d.id);
              if (tr == null) continue;
              if (recalcTrackingStoreId && d.store_id !== recalcTrackingStoreId) continue;
              resolvedDeliveries[i].tracking_number = tr;
            }
            console.log(`[RouteOptimization] ${source} — TR# recalculated: ${_allTrUpdates.length} computed, ${_patched} merged into writeBatch${_skipped > 0 ? `, ${_skipped} skipped (other stores)` : ''} (atomic with stop_order)`);
          }
        } catch (_trErr) {
          console.warn(`[RouteOptimization] ${source} — TR# recalculation failed (non-fatal):`, _trErr?.message || _trErr);
        }
      }

      // ── NEXT-FLAG INVARIANT (owner report Dec 27 2026) ────────────────────
      // Sharuk's route: the owner edited one stop's start time, the optimizer
      // re-ran carrying explicitNext=6b30212d, and the committed batch still
      // stamped isNextDelivery:false on EVERY stop. The route was left with no
      // next stop at all. His phone's offlineDB gate blocked the bad clear
      // locally (the "blocked stale next-stop clear — restored isNextDelivery"
      // row) but the SERVER kept false, so the dispatcher dashboard and the PWA
      // showed no next stop and nothing ever re-asserted it — the route sat
      // broken until it was repaired by hand.
      //
      // A batch must never do that to a live route. If it clears the flag
      // without setting one, elect the first OPEN stop in the new order and
      // stamp it. Break/off-duty deliberately hold an empty flag, so they are
      // exempt. This is the one place every engine's batch passes through, so
      // it covers the client engine, the server engine and the AI path alike.
      if (optimizeData?.writeBatch?.length > 0) {
        try {
          const _clearsFlag = optimizeData.writeBatch.some((w) => w?.data?.isNextDelivery === false);
          const _setsFlag = optimizeData.writeBatch.some((w) => w?.data?.isNextDelivery === true);
          const _holdsEmpty = (() => {
            try {
              const rec = (resolvedAppUsers || []).find((au) => String(au?.user_id || '') === String(driverId) || String(au?.id || '') === String(driverId));
              const st = String(rec?.driver_status || '').toLowerCase();
              return st === 'on_break' || st === 'off_duty';
            } catch (_) { return false; }
          })();
          // CONTEST-MODE EXEMPTION (owner challenge Dec 27 2026): the Return,
          // Retry, ISD/ISP and flag-reset flows deliberately sweep every flag to
          // false FIRST (a separate silent commit, not this batch) so the new stop
          // can win position 1, and they own the election afterwards. Both engines
          // also re-elect firstActiveInOrder inside a contest run, so such a batch
          // always carries exactly one true. Skip them explicitly anyway: the
          // invariant must never second-guess a caller that owns the election.
          if (_clearsFlag && !_setsFlag && !_holdsEmpty && !clearNextDeliveryLock) {
            const _orderById = new Map((optimizeData.writeBatch || []).map((w) => [String(w.id), Number(w?.data?.stop_order)]));
            const _open = (resolvedDeliveries || [])
              .filter((d) => d && !TERMINAL_STATUSES.includes(String(d.status || '').toLowerCase()))
              .filter((d) => _orderById.has(String(d.id)))
              .sort((a, b) => (_orderById.get(String(a.id)) || 0) - (_orderById.get(String(b.id)) || 0));
            const _pick = _open[0] || null;
            if (_pick) {
              const _entry = optimizeData.writeBatch.find((w) => String(w.id) === String(_pick.id));
              if (_entry) _entry.data = { ...(_entry.data || {}), isNextDelivery: true };
              else optimizeData.writeBatch.push({ id: _pick.id, data: { isNextDelivery: true } });
              console.warn(`[RouteOptimization] ${source} — batch would have cleared every next flag; re-elected ${_pick.stop_id || _pick.id} (stop ${_orderById.get(String(_pick.id))})`);
            }
          }
        } catch (_) { /* the invariant must never break a run */ }
      }

      // ── EXACTLY-ONE-NEXT-FLAG INVARIANT (owner report Dec 28 2026) ─────────
      // A batch must never leave TWO next stops (two legs anchor off one origin)
      // and must never leave a live route with NONE (a re-optimize after a
      // return appeared to do nothing). See nextFlagNormalize for the rules and
      // the Return/break exemptions.
      if (optimizeData?.writeBatch?.length > 0) {
        try {
          const _holdsEmptyForDedupe = (() => {
            try {
              const rec = (resolvedAppUsers || []).find((au) => String(au?.user_id || '') === String(driverId) || String(au?.id || '') === String(driverId));
              const st = String(rec?.driver_status || '').toLowerCase();
              return st === 'on_break' || st === 'off_duty';
            } catch (_) { return false; }
          })();
          if (!_holdsEmptyForDedupe) {
            const _norm = normalizeNextFlagExclusive({
              deliveries: resolvedDeliveries || [],
              writeBatch: optimizeData.writeBatch,
              terminalStatuses: TERMINAL_STATUSES,
              clearNextDeliveryLock,
            });
            if (_norm.changed) {
              const _label = (id) => {
                const d = (resolvedDeliveries || []).find((x) => String(x.id) === String(id));
                return d?.stop_id || String(id).slice(-6);
              };
              if (_norm.elected) {
                console.warn(`[RouteOptimization] ${source} — route had NO next flag after the run; elected ${_label(_norm.keptId)}`);
              } else {
                console.warn(`[RouteOptimization] ${source} — duplicate next flags; kept ${_label(_norm.keptId)} and cleared ${_norm.cleared}`);
              }
            }
          }
        } catch (_) { /* the invariant must never break a run */ }
      }

      // OWNER DIRECTION (Nov 12 2026): whoever SETS isNextDelivery owns the
      // repair, and the optimizer batch is the usual setter. Stamp the claim on
      // the entry that carries the flag so it reaches every other device and
      // the guard knows not to fight it.
      if (optimizeData?.writeBatch?.length > 0) {
        try {
          const { buildFlagOwnerStamp } = await import('./nextFlagOwnership');
          const _stamp = buildFlagOwnerStamp();
          for (const w of optimizeData.writeBatch) {
            if (w?.data?.isNextDelivery === true && !w.data.next_flag_owner) {
              w.data.next_flag_owner = _stamp;
            }
          }
        } catch (_) { /* best-effort */ }
      }

      // Repair must wait for this commit to finish, never race the bulk write.
      // ── Step 2: Write results to backend DB via single bulk call ─────────
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('routeOptimizationPhase', { detail: { source, driverId, deliveryDate, phase: 'polylines' } }));
      }
      if (optimizeData?.writeBatch && optimizeData.writeBatch.length > 0) {
        const _polyWrites = optimizeData.writeBatch.filter(w => w.data?.encoded_polyline != null).length;
        const _trWrites = optimizeData.writeBatch.filter(w => w.data?.tracking_number != null).length;
        console.log(`[RouteOptimization] ${source} — bulk-writing ${optimizeData.writeBatch.length} updates (${_polyWrites} with polylines, ${_trWrites} with TR#)`);
        // Fire-and-forget: freshDeliveries is built from writeBatch data (not the server
        // response), so we don't need to await bulkUpdateDeliveries. The setTimeout(0)
        // yield that was here was a macrotask — it waited behind ALL pending useEffect
        // hooks (500ms-5s) before the server write could even start. Removing it lets
        // the coordinator return freshDeliveries immediately while the server write
        // completes in the background.
        if (skipServerWrite) {
          // Caller (Return flow) commits the writeBatch itself AFTER all local work is
          // done, so other devices never see a partial state. IDB is still written below.
          console.log(`[RouteOptimization] ${source} — skipServerWrite=true, deferring server commit to caller (${optimizeData.writeBatch.length} updates)`);
        } else {
          const _commitFallback = async (e) => {
            console.warn(`[RouteOptimization] ${source} — bulkUpdateDeliveries failed, retrying in SILENT chunks (never per-record user writes):`, e?.message);
            // Fallback: individual writes in parallel batches of 20.
            // Report per-update outcomes so the awaited path can detect a total
            // commit failure (device offline) — previously every failure was
            // swallowed silently and callers reported success with a stale server.
            // OWNER FIX (Nov 30 2026): this fallback used USER-scoped per-record
            // updates, and each one broadcast its own WS event — that is a
            // per-item UI update storm on every other device. Chunks now go
            // through the same SILENT service-role path as the primary commit;
            // only a chunk that itself fails drops to per-record writes.
            const CHUNK_SIZE = 20;
            let _okCount = 0, _failCount = 0;
            for (let i = 0; i < optimizeData.writeBatch.length; i += CHUNK_SIZE) {
              const chunk = optimizeData.writeBatch.slice(i, i + CHUNK_SIZE);
              try {
                const _res = await base44.functions.invoke('bulkUpdateDeliveries', { updates: chunk, silent: true });
                const _p = _res?.data || _res || {};
                _okCount += (_p.updatedCount != null ? _p.updatedCount : chunk.length - (Array.isArray(_p.failedIds) ? _p.failedIds.length : 0));
                _failCount += Array.isArray(_p.failedIds) ? _p.failedIds.length : 0;
              } catch (_chunkErr) {
                console.warn(`[RouteOptimization] ${source} — silent chunk commit failed, per-record last resort:`, _chunkErr?.message);
                await Promise.all(chunk.map(async ({ id, data }) => {
                  try { await base44.entities.Delivery.update(id, data); _okCount++; } catch (_) { _failCount++; }
                })).catch(() => {});
              }
            }
            if (_failCount > 0) console.warn(`[RouteOptimization] ${source} — fallback commit: ${_okCount} ok, ${_failCount} failed`);
            return { okCount: _okCount, failCount: _failCount };
          };
          // OWNER DIRECTIVE (Oct 15 2026): ALL optimization commits are SILENT
          // (single-broadcast pattern, Oct 13): ONE bulkUpdateDeliveries
          // {silent:true} (service-role, ZERO WS events) + ONE user-scoped
          // route_commit_at marker write on a route record — previously the
          // manual reoptimization broadcast one WS update event PER STOP to
          // every subscribed device, and each observer then re-checked square
          // relevance / refresh logic per event. After a successful silent
          // commit, fire the marker so remote devices fetch the route once.
          optimizationServerCommit = base44.functions.invoke('bulkUpdateDeliveries', { updates: optimizeData.writeBatch, silent: true })
            .then(async (res) => {
              // ── PARTIAL-COMMIT VERIFICATION (owner report Nov 5 2026) ────────
              // Accept All of 10 Hamptons stops reported success locally but only
              // 1 stop actually changed on the server (7 on a second attempt), so
              // the route stayed mostly pending while the phone showed them all
              // accepted. bulkUpdateDeliveries answers HTTP 200 even when single
              // records are rejected, and this handler ignored the body entirely.
              // The response is now inspected: a failed id is retried one at a
              // time, and anything still uncommitted is reported loudly and marks
              // the commit as failed so the caller does not trust local state.
              const _payload = res?.data || res || {};
              const _batchById = new Map((optimizeData.writeBatch || []).map((w) => [w.id, w]));
              let _remaining = Array.isArray(_payload?.failedIds) ? _payload.failedIds.slice() : [];
              if (_remaining.length > 0) {
                // ── RETRY SILENTLY, NOT ONE RECORD AT A TIME ─────────────────
                // OWNER REPORT (Dec 30 2026): "when it optimized it was the server
                // engine ... it sent out websockets for each stop individually
                // instead of updating everything on the server and then publishing
                // an update out so that each device would then just pull that
                // driver's route." He watched the store screen repaint every stop
                // in turn, fallback straight lines turning into road polylines,
                // until it gave up halfway. This retry loop was the source: each
                // rejected id was re-written with a USER-scoped Delivery.update,
                // and each of those broadcasts its own WS event. The retry now
                // goes back through the same silent service-role bulk (one call,
                // zero broadcasts) and only a record that still fails there falls
                // back to a single user-scoped write.
                const _retryBatch = _remaining.map((id) => _batchById.get(id)).filter(Boolean);
                let _still = _remaining.filter((id) => !_batchById.get(id));
                if (_retryBatch.length > 0) {
                  try {
                    const _retryRes = await base44.functions.invoke('bulkUpdateDeliveries', { updates: _retryBatch, silent: true });
                    const _rp = _retryRes?.data || _retryRes || {};
                    const _stillIds = Array.isArray(_rp?.failedIds) ? _rp.failedIds.slice() : [];
                    _still = _still.concat(_stillIds);
                    if (_stillIds.length > 0) {
                      console.warn(`[RouteOptimization] ${source} — silent retry still rejected ${_stillIds.length} stop(s), last resort per-record write`);
                    }
                  } catch (_retryErr) {
                    console.warn(`[RouteOptimization] ${source} — silent retry failed, last resort per-record write for ${_retryBatch.length} stop(s):`, _retryErr?.message);
                    for (const w of _retryBatch) {
                      try {
                        await base44.entities.Delivery.update(w.id, w.data);
                      } catch (_) {
                        _still.push(w.id);
                      }
                      await new Promise((r) => setTimeout(r, 150));
                    }
                  }
                }
                if (_still.length > 0) {
                  console.error(`[RouteOptimization] ${source} — ${_still.length}/${optimizeData.writeBatch.length} stop(s) NEVER committed after retry; server still shows the old state for: ${_still.join(', ')}`);
                }
                _remaining = _still;
              }
              try {
                const { fireRouteCommitMarker } = await import('./routeCommitMarker');
                const _markerId = (optimizeData.writeBatch.find((w) => w?.data?.isNextDelivery === true) || optimizeData.writeBatch[0])?.id || null;
                if (_markerId) await fireRouteCommitMarker(_markerId, optimizeData.writeBatch.length);
              } catch (_) {}
              try {
                const _pulse = window.__wsPulse;
                if (_pulse) {
                  console.warn(`[WS-PULSE] ${source} — commit path=SILENT BULK, ${optimizeData.writeBatch.length} record(s); remote WS: ${_pulse.flushes} flush(es) covering ${new Set(_pulse.ids).size} id(s) in ${Math.round((Date.now() - _pulse.start) / 1000)}s`, { ids: Array.from(new Set(_pulse.ids)).slice(0, 40) });
                }
              } catch (_) {}
              return _remaining.length === 0;
            })
            .catch(async (e) => {
              // OWNER DIRECTIVE (Oct 15 2026): a RATE-LIMIT failure must NOT
              // fan out into dozens of individual per-stop writes — that
              // amplifies the storm (owner report: manual reopt flooded the
              // console with dozens of stop_order 429s). On 429, wait 30s and
              // retry the silent BULK once; only for non-rate-limit failures use
              // the chunked individual fallback.
              const _isRateLimit = /429|rate.?limit/i.test(String(e?.message || e || ''));
              if (_isRateLimit) {
                await new Promise((res) => setTimeout(res, 30000));
                try {
                  await base44.functions.invoke('bulkUpdateDeliveries', { updates: optimizeData.writeBatch, silent: true });
                  try {
                    const { fireRouteCommitMarker } = await import('./routeCommitMarker');
                    const _markerId = (optimizeData.writeBatch.find((w) => w?.data?.isNextDelivery === true) || optimizeData.writeBatch[0])?.id || null;
                    if (_markerId) await fireRouteCommitMarker(_markerId, optimizeData.writeBatch.length);
                  } catch (_) {}
                  return true;
                } catch (e2) {
                  console.warn(`[RouteOptimization] ${source} — silent bulk commit still rate-limited after 30s retry; server will converge on next sync/heal`, e2?.message || e2);
                  return false;
                }
              }
              const fallback = await _commitFallback(e);
              return fallback.failCount === 0 && fallback.okCount === optimizeData.writeBatch.length;
            });
          if (awaitServerWrite) {
            // Read-your-write mode: the caller resumes sync managers (which re-pull
            // from the server) as soon as we return — the server commit must be
            // complete BEFORE that, or the first pull bounces the UI back to the
            // pre-optimization stop_order/isNextDelivery.
            try {
              if (!await optimizationServerCommit) _serverCommitFailed = true;
              else console.log(`[RouteOptimization] ${source} — bulkUpdateDeliveries committed (awaited)`);
            } catch (e) {
              _serverCommitFailed = true;
              console.warn(`[RouteOptimization] ${source} — server commit failed:`, e?.message || e);
            }
          }
        }
      }
    } else if (orderedDeliveryIds) {
      // Caller provided pre-computed order — just use it
      optimizeData = { success: true, orderedDeliveryIds, optimizedRoute: [], writeBatch: [] };
    }

    // ── Step 3: Build fresh deliveries from engine write batch (no re-fetch needed) ──
    // Apply writeBatch onto the resolved local deliveries so caller gets up-to-date records instantly.
    const writeMap = new Map((optimizeData?.writeBatch || []).map(({ id, data }) => [id, data]));
    // OWNER REPORT (Nov 27 2026): the freshly drawn legs kept losing to another
    // writer. The server engine commits its own writeBatch in the same second as
    // the client repolyline (and queued replays landed later), so stops kept legs
    // from an older sequence — no line at all from Londonderry to the next stop.
    // The sequential legs are now committed LAST, after the optimizer's own write
    // has settled, so the map always ends up showing the chain just built.
    let _legsCommit = Promise.resolve(false);
    if (!skipServerWrite && _relinePatches && _relinePatches.size > 0) {
      const _legUpdates = Array.from(_relinePatches.entries()).map(([id, data]) => ({ id, data }));
      const _commitLegs = () => base44.functions
        .invoke('bulkUpdateDeliveries', { updates: _legUpdates, silent: true })
        .then(() => {
          console.log(`[RouteOptimization] ${source} — sequential legs committed last: ${_legUpdates.length}`);
          return true;
        })
        .catch((e) => {
          console.warn(`[RouteOptimization] ${source} — sequential legs commit failed:`, e?.message || e);
          return false;
        });
      _legsCommit = Promise.resolve(optimizationServerCommit)
        .catch(() => false)
        .then(_commitLegs);
      if (awaitServerWrite) await _legsCommit;
    }

    const freshDeliveries = (resolvedDeliveries || []).map(d => {
      const patch = writeMap.get(d.id);
      return patch ? { ...d, ...patch } : d;
    });

    let optimizationLocalSave = Promise.resolve();
    if (Array.isArray(freshDeliveries) && freshDeliveries.length > 0) {
      const _freshPolyCount = freshDeliveries.filter(d => d?.encoded_polyline).length;
      console.log(`[RouteOptimization] ${source} — local merge: ${freshDeliveries.length} deliveries, ${_freshPolyCount} with polylines`);
      // CRITICAL: Use individual saves (merge), NOT replaceRecordsByIndex.
      // freshDeliveries only contains THIS driver's deliveries — replaceRecordsByIndex
      // would DELETE all other drivers' deliveries for the same date from IDB,
      // causing cached data loss when optimization is triggered via status toggle.
      // Use bulkSave (single IDB transaction) instead of N individual saves.
      // N concurrent IDB transactions block the main thread between commits — visible as
      // a "Page Unresponsive" freeze on large routes. bulkSave batches all writes in
      // one transaction, releasing the thread in a single yield.
      optimizationLocalSave = offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, freshDeliveries);
    }

    const usedFallbackOrdering = optimizeData?.usedFallbackOrdering === true;
    const usedFallbackPolyline = false; // Engine handles polylines inline; no separate fallback

    // Dispatch completion with stop count for KITT bar final message
    const _optimizedCount = optimizeData?.optimizedCount || optimizeData?.writeBatch?.length || 0;
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('routeOptimizationComplete', { detail: { source, driverId, deliveryDate, optimizedCount: _optimizedCount } }));
      window.dispatchEvent(new CustomEvent('optimizationRunning', { detail: { driverId, deliveryDate, active: false } }));
    }

    // Only repair after the optimizer's server AND IDB writes finish. Otherwise
    // an in-flight bulk write can overwrite the repaired numbers, while a failed
    // bulk write can leave the route broken after an apparent repair success.
    // skipServerWrite delegates the commit to its caller; it cannot be repaired
    // here until that caller has completed its own atomic write.
    let finalDeliveries = freshDeliveries;
    if (!skipServerWrite && optimizeData?.writeBatch?.length && driverId && deliveryDate) {
      const repair = Promise.all([optimizationServerCommit, optimizationLocalSave]).then(async ([committed]) => {
        if (!committed) return null;
        const { recalculateAndUpdateStopOrders } = await import('./stopOrderManager');
        // OWNER DIRECTION (Dec 9 2026): once the sequence is generated the whole
        // route is renumbered 1..N in the order the cards show, so the optimizer
        // leaves no holes and no duplicated numbers behind. Pass the list we just
        // built so the pass never depends on an IDB read coming back populated.
        return recalculateAndUpdateStopOrders(driverId, deliveryDate, false, false, freshDeliveries, skipOrderingPasses === true);
      }).catch((e) => {
        console.warn(`[RouteOptimization] ${source} — post-optimization repair failed:`, e?.message || e);
        return null;
      });
      // Read-your-write callers (notably cycling setup) must receive the
      // repaired stop numbers before resuming sync or applying freshDeliveries.
      if (awaitServerWrite) {
        const repaired = await repair;
        if (repaired?.sortedDeliveries?.length) {
          const repairedById = new Map(repaired.sortedDeliveries.map(d => [d.id, d]));
          finalDeliveries = freshDeliveries.map(d => repairedById.get(d.id) || d);
        }
      }
    } else {
      optimizationLocalSave.catch(() => {});
    }

    // API USAGE COUNTER (owner report Dec 14 2026): the server-side run logs its
    // HERE sequencing and Google polyline calls with metadata.source='backend',
    // and service-role writes emit no WebSocket event, so the badge's realtime
    // handler never saw them and its 5-minute IDB window kept showing the old
    // totals after an accept. Tell a mounted badge to pull the real numbers.
    notifyApiUsageChanged();

    return {
      success: true,
      serverCommitFailed: _serverCommitFailed,
      optimizeData,
      freshDeliveries: finalDeliveries || [],
      orderedDeliveryIds: optimizeData?.orderedDeliveryIds || orderedDeliveryIds || null,
      usedFallbackOrdering,
      usedFallbackPolyline,
      isDegraded: usedFallbackOrdering || usedFallbackPolyline,
    };
  } catch (error) {
    console.error(`[RouteOptimization] ${source} — Error:`, error);
    // A failed pass still spent HERE/Google calls, so the counter must refresh too.
    notifyApiUsageChanged();
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('optimizationRunning', { detail: { driverId, deliveryDate, active: false } }));
      window.dispatchEvent(new CustomEvent('routeOptimizationComplete', { detail: { source, driverId, deliveryDate, optimizedCount: null } }));
    }
    return { success: false, error: error.message };
  }
}
// ── Optimization Audit Log (Sep 2026) ───────────────────────────────────────
// Attribution layer: records WHO triggered each optimization (the acting user
// on this device, since buttons like Accept All / Start / Retry / manual FAB
// are driver/admin-only) and WHICH flow did it (the `source` label), alongside
// the driver whose route was optimized. Lets reports distinguish driver
// self-serve vs admin remote re-optimization and the dispatcher corner cases
// (stops added directly as In Transit, dispatcher-added InterStore stops).
// Best-effort fire-and-forget — must NEVER block or break optimization.
async function _writeOptimizationAuditLog({ params, result, durationMs }) {
  try {
    const { driverId, deliveryDate, deliveries, source = 'coordinator' } = params || {};
    if (!driverId || !deliveryDate) return;

    // Acting user = whoever is logged in on the device that pressed the trigger
    let actingUser = null;
    try { actingUser = await base44.auth.me(); } catch { /* best-effort */ }

    // Driver display name: prefer delivery records, then AppUser lookup
    let driverName = null;
    const sample = Array.isArray(deliveries) ? deliveries.find((d) => d && d.driver_name) : null;
    if (sample?.driver_name) {
      driverName = sample.driver_name;
    } else if (Array.isArray(result?.freshDeliveries)) {
      driverName = result.freshDeliveries.find((d) => d?.driver_name)?.driver_name || null;
    }
    if (!driverName) {
      try {
        const au = await base44.entities.AppUser.filter({ user_id: driverId });
        driverName = au?.[0]?.full_name || au?.[0]?.name || null;
      } catch { /* best-effort */ }
    }

    const TERMINAL = ['completed', 'failed', 'cancelled'];
    const stopCount = Array.isArray(deliveries)
      ? deliveries.filter((d) => d && !TERMINAL.includes(String(d.status || ''))).length
      : (result?.optimizeData?.writeBatch?.length ?? result?.freshDeliveries?.length ?? 0);

    await base44.entities.OptimizationAuditLog.create({
      timestamp: new Date().toISOString(),
      trigger_source: source,
      acting_user_id: actingUser?.id || null,
      acting_user_name: actingUser?.full_name || actingUser?.email || null,
      acting_user_role: actingUser?.role || null,
      driver_id: driverId,
      driver_name: driverName,
      delivery_date: deliveryDate,
      stop_count: stopCount,
      success: result?.success === true,
      skipped: result?.skipped === true,
      skip_reason: result?.reason || null,
      error: result?.error || null,
      duration_ms: durationMs,
    });
  } catch { /* best-effort — audit must never break optimization */ }
}

// Public entry point: wraps the inner coordinator so EVERY optimization path
// (all 31 call sites across the app already pass a `source` label) is audited
// with outcome + duration, without touching any caller.
// Transfer quiet window: one authoritative pass per route (see the guard in performRouteOptimization).
const _transferQuietUntil = new Map();

export async function performRouteOptimization(params) {
  const _t0 = Date.now();
  // Owner spec Dec 21 2026: one Google and one HERE call per optimize (two and
  // two with a cycling loop). Reset here so [ApiBudget] reports THIS run.
  try {
    const { resetApiBudget } = await import('./apiCallBudget');
    resetApiBudget(params?.source || 'optimize');
  } catch (_) {}
  const _traceRetry = String(params?.source || '') === 'retry';
  // WS-PULSE (owner report Nov 30 2026: "multiple UI updates during server-path
  // optimizations, like one WS notification per changed item"): count every
  // incoming Delivery WS event and every realtime flush that lands while an
  // optimization is running, so the storm can be attributed instead of guessed.
  try {
    if (typeof window !== 'undefined') {
      window.__wsPulse = { source: params?.source || 'unknown', start: _t0, until: _t0 + 180000, flushes: 0, ids: [] };
    }
  } catch (_) {}
  if (_traceRetry) {
    retryTrace('COORD 1. performRouteOptimization called', {
      source: params?.source,
      driverId: params?.driverId,
      deliveryDate: params?.deliveryDate,
      rowsHandedIn: Array.isArray(params?.deliveries) ? params.deliveries.length : 0,
      sequenceActiveOnly: !!params?.sequenceActiveOnly,
      awaitServerWrite: !!params?.awaitServerWrite,
      includePendingPolylines: !!params?.includePendingPolylines,
      bypassDriverStatus: !!params?.bypassDriverStatus,
    });
  }
  let result;
  try {
    result = await _performRouteOptimizationInner(params);
  } catch (e) {
    result = { success: false, error: e?.message || String(e) };
    if (_traceRetry) retryTrace('!! COORD threw', { error: result.error });
  }
  if (_traceRetry) {
    retryTrace('COORD 9. performRouteOptimization returned', {
      success: result?.success,
      skipped: result?.skipped,
      reason: result?.reason,
      error: result?.error,
      ms: Date.now() - _t0,
      freshRows: Array.isArray(result?.freshDeliveries) ? result.freshDeliveries.length : 0,
    });
    if (Array.isArray(result?.freshDeliveries) && result.freshDeliveries.length) {
      retryTraceRoute('COORD 9b. final order', result.freshDeliveries);
    }
  }
  // Owner spec (Sep 24 2026): a fresher optimization just ran for this route —
  // absorb any pending deferred window-edit reoptimization that was scheduled
  // BEFORE this run started (its fire would just redo this work and burn a
  // HERE call). Entries scheduled DURING this run keep their own countdown.
  // The deferred fire itself (source 'post_delivery_sync') is excluded.
  if (result?.success && params?.driverId && params?.deliveryDate && params?.source !== 'post_delivery_sync') {
    cancelDeferredReoptimization(`${params.driverId}:${params.deliveryDate}`, _t0);
  }
  if (typeof window !== 'undefined' && window.__optimizationAuditDisabled !== true) {
    _writeOptimizationAuditLog({ params, result, durationMs: Date.now() - _t0 }).catch(() => {});
  }
  return result;
}