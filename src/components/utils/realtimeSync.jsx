/**
 * Real-time Sync Client - WebSocket subscriptions for Base44 entities
 * 
 * Uses base44.entities.*.subscribe() to receive real-time updates for:
 * - Delivery entities
 * - Patient entities
 * - AppUser entities
 * 
 * Broadcasts changes to the app and notifies all listeners.
 */

import { TEMP_MONITORING_DISABLED } from '@/components/utils/tempFeatureFlag';
import { base44 } from '@/api/base44Client';
import { offlineDB } from './offlineDatabase';
import { isDeliveryRelevantToCurrentSelection } from './deliveryCardUtils';
import { stageDeliveryEventIfLowPriority, noteImmediateDeliveryProcessed, setDeliveryStageFlushHandler } from './broadcastPriority';
import { getLocalTimestampFromDate } from './localTimeHelper';
import { applyRealtimeMergeWithLockout, isFieldLocked } from './completionLockout';
import { isDeleted, isDeletedByContent, filterDeleted, markDeleted } from "./deletedDeliveryRegistry";
import { applyPendingEntityMutations } from './pendingEntityMutations';

const rsTime = () => new Date().toLocaleTimeString('en-CA', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });

// ── WEAK-NETWORK CLASSIFIER (owner report Nov 14 2026) ──────────────────────
// Driver devices drop the realtime socket several times an hour on weak cell
// links. That is expected behaviour with an automatic reconnect, not a fault,
// so it no longer prints at error level (and therefore no longer ships to
// RemoteLogEntry as an error) while the device itself reports poor or no
// connectivity. The socket logic is unchanged.
const isWeakNetwork = () => {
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

// Global listeners for real-time updates
const listeners = new Set();

// Pause flag — when true, flushBuffered skips UI dispatches (but still saves to offline DB)
let _realtimePaused = false;

// Tracks WHEN each delivery last transitioned INTO in_transit locally
// (pending→in_transit). The stale-echo ratchet in the incoming merge only applies
// within a short window after that transition — Accept All's stale 'pending' echoes
// arrive within seconds, while legitimate bulk-edit resets (in_transit→pending)
// happen later and must NOT be blocked forever.
const inTransitTransitionAt = new Map();
const IN_TRANSIT_RATCHET_WINDOW_MS = 60 * 1000;

import { emitGatedEvent } from './uiGate';
import { edmontonTodayKey } from '@/components/utils/albertaTime';

export const pauseRealtimeSync = () => {
  _realtimePaused = true;
  console.log(`⏸️ [RealtimeSync] [${rsTime()}] UI broadcasts paused`);
};

export const resumeRealtimeSync = () => {
  _realtimePaused = false;
  console.log(`▶️ [RealtimeSync] [${rsTime()}] UI broadcasts resumed`);
};

// Buffered inbound realtime events to reduce UI thrash.
// A non-zero debounce gives the IDB write lock time to commit both events from a
// two-broadcast polyline save before flushBuffered reads the IDB snapshot back.
const DEBOUNCE_MS = 50;

// GPS pings from driver devices update ONLY these AppUser fields (see
// locationTracker.updateLocationInDatabase). Used to scope WS handling on
// receiving devices: a location-only ping moves the shared marker via
// driverLocationsUpdated but must NOT rewrite appUsers React state, which
// was re-rendering the whole dashboard every ~15s per active driver.
const APPUSER_LOCATION_ONLY_FIELDS = ['current_latitude', 'current_longitude', 'location_updated_at', 'last_seen_at', 'updated_date'];
export const isLocationOnlyAppUserChange = (changedFields) =>
  Array.isArray(changedFields) &&
  changedFields.length > 0 &&
  changedFields.every((f) => APPUSER_LOCATION_ONLY_FIELDS.includes(f));
const eventBuffers = {
  Delivery: new Map(),
  Patient: new Map(),
  AppUser: new Map(),
  Payroll: new Map(),
  Message: new Map(),
  GoogleAPILog: new Map(),
  AppSettings: new Map(),
  InterStoreLocation: new Map(),
  RxTempLogs: new Map(),
};
const flushTimers = {};

// Fields that must survive a partial follow-up WS event for the same record.
// When two WS events arrive for the same delivery (e.g. the polyline write fires
// two events because the backend does two field updates in sequence), the second
// event often only carries the timestamp field. The merge must preserve any
// polyline/route fields from the first event so they are not silently dropped.
// ── TERMINAL-DOWNGRADE GUARD (owner directive Oct 15 2026) ───────────────────
// Once a stop is finished locally (terminal status + actual_delivery_time), a
// later WS event or stale server pull must never revert it to an active status
// or drag back its arrival time. Only a deliberate restart may downgrade —
// the restart writer always carries actual_delivery_time (cleared to null) in
// the payload, so an explicit null/empty value is the restart signature.
const TERMINAL_STATUS_SET = new Set(['completed', 'failed', 'cancelled']);

const POLYLINE_PRESERVE_FIELDS = ['time_window_inferred', 
  'encoded_polyline', 'polyline_from_order', 'travel_dist', 'polyline_saved_at',
  'transport_mode', 'estimated_distance_km', 'estimated_duration_minutes',
  'deviation_waypoints',
];

function bufferEvent(entityName, payload) {
  const buf = eventBuffers[entityName] || new Map();
  eventBuffers[entityName] = buf;
  const prev = buf.get(payload.id);
  if (prev) {
    const mergedChanged = Array.from(new Set([...(prev.changedFields || []), ...(payload.changedFields || [])]));
    const mergedData = { ...(prev.data || {}), ...(payload.data || {}) };

    // CRITICAL: If the incoming payload is missing key polyline fields that the previous
    // buffered event DID carry, restore them. This prevents a follow-up timestamp-only
    // WS event (e.g. just polyline_saved_at + updated_date) from wiping encoded_polyline.
    if (entityName === 'Delivery' && prev.data && payload.data) {
      for (const field of POLYLINE_PRESERVE_FIELDS) {
        if (prev.data[field] && !payload.data[field]) {
          mergedData[field] = prev.data[field];
        }
      }
    }

    buf.set(payload.id, {
      ...prev,
      ...payload,
      data: mergedData,
      changedFields: mergedChanged,
    });
  } else {
    buf.set(payload.id, payload);
  }
  if (!flushTimers[entityName]) {
    flushTimers[entityName] = setTimeout(() => flushBuffered(entityName), DEBOUNCE_MS);
  }
}

async function flushBuffered(entityName) {
  const buf = eventBuffers[entityName];
  if (!buf || buf.size === 0) { if (flushTimers[entityName]) { clearTimeout(flushTimers[entityName]); flushTimers[entityName] = null; } return; }
  const items = Array.from(buf.values());

  // WS-PULSE counter (owner report Nov 30 2026): every flush that lands while a
  // route optimization is running is counted and its ids recorded, so the
  // coordinator can report "one final push" vs "one push per changed stop".
  try {
    if (typeof window !== 'undefined' && window.__wsPulse && window.__wsPulse.until > Date.now()) {
      window.__wsPulse.flushes += 1;
      for (const _it of items) {
        if (_it?.data?.id) window.__wsPulse.ids.push(_it.data.id);
      }
    }
  } catch (_) { /* logging only */ }
  buf.clear();
  if (flushTimers[entityName]) { clearTimeout(flushTimers[entityName]); flushTimers[entityName] = null; }

  let fullReplacementData = null;
  try {
    if (entityName === 'Delivery') {
      const selectedDate = (typeof window !== 'undefined' ? window.__appSelectedDate : null) || localStorage.getItem('global_selected_date') || localStorage.getItem('app_selectedDate');
      if (selectedDate) {
        fullReplacementData = await offlineDB.getByDate(offlineDB.STORES.DELIVERIES, selectedDate);
      }
      // Fallback: if no date-scoped data returned, use in-memory state merged with incoming
      if (!Array.isArray(fullReplacementData) || fullReplacementData.length === 0) {
        const localDeliveries = (typeof window !== 'undefined' ? window.__appDeliveries : null) || [];
        if (localDeliveries.length > 0) {
          const snapshotMap = new Map(localDeliveries.map(d => [d.id, d]));
          items.forEach(({ data: itemData }) => {
            if (!itemData?.id) return;
            const existing = snapshotMap.get(itemData.id);
            snapshotMap.set(itemData.id, existing ? { ...existing, ...itemData } : itemData);
          });
          // CRITICAL: Filter out deleted deliveries from the fallback snapshot.
          // If IDB returned empty but the cache has stale entries, we must NOT
          // resurrect deliveries that were recently deleted.
          fullReplacementData = filterDeleted(Array.from(snapshotMap.values()));
        }
      }

      // ROUTE COMMIT MARKER (Oct 13 2026, Accept All single-broadcast design):
      // The acting device commits the finished route with silent service-role
      // writes that emit NO WS events, then sends ONE user-scoped marker write
      // (route_commit_at). When that marker arrives, the DB already holds the
      // final state — fetch the driver's full route once and use it as the
      // snapshot, so this device renders ONE complete update instead of
      // merging partial per-stop states as they stream in.
      const _routeCommit = items.find(it => {
        if (!it?.data?.id) return false;
        // Detection 1: named in changedFields (device had the record cached).
        if (Array.isArray(it.changedFields) && it.changedFields.includes('route_commit_at')) return true;
        // Detection 2: changedFields is EMPTY (boot/reconnect/first event per
        // delivery — no entityDataCache entry) but the payload carries a FRESH
        // marker. The marker write is the only writer of route_commit_at, and
        // the 15-minute freshness window keeps old markers on later unrelated
        // broadcasts from re-triggering fetches. Repeat echoes of the same
        // marker within the window only cause idempotent re-fetches.
        // NOTE: comparing against window.__appDeliveries does NOT work here —
        // the subscription handler merges the incoming record into live app
        // state BEFORE the debounced flush runs, so the pre-event value is gone.
        const _at = it.data.route_commit_at;
        if (typeof _at !== 'string' || _at.length < 10) return false;
        const _atMs = Date.parse(_at);
        if (!Number.isFinite(_atMs) || Math.abs(Date.now() - _atMs) > 15 * 60 * 1000) return false;
        return Array.isArray(it.changedFields) && it.changedFields.length === 0;
      });
      if (_routeCommit?.data?.id) {
        const _rcData = _routeCommit.data || {};
        const _rcFallback = (() => {
          try {
            const local = (typeof window !== 'undefined' ? window.__appDeliveries : null) || [];
            const hit = local.find(d => d?.id === _routeCommit.data.id);
            if (hit) return hit;
            // Second fallback: the IDB snapshot loaded above for the selected date.
            if (Array.isArray(fullReplacementData)) return fullReplacementData.find(d => d?.id === _routeCommit.data.id) || null;
            return null;
          } catch (_) { return null; }
        })();
        const _rcDriverId = _rcData.driver_id || _rcFallback?.driver_id || null;
        const _rcDate = _rcData.delivery_date || _rcFallback?.delivery_date || null;
        // RELEVANCE GATE (owner spec Oct 14 2026): the marker broadcast reaches
        // EVERY subscribed device, but only devices actually displaying that
        // driver's route need the fetch. A completion by any driver previously
        // made every store PC and every secondary instance read that driver's
        // whole route — a per-completion read fan-out against the shared
        // account-wide pool. Non-relevant receivers keep the marker record via
        // the normal IDB upsert path and converge at the next boot/delta sync.
        const _gateCtx = { ...(_rcFallback || {}), ..._rcData };
        let _routeCommitRelevant = true; // fail-open: relevance errors keep the old fetch behavior
        try { _routeCommitRelevant = isDeliveryRelevantToCurrentSelection(_gateCtx); } catch (_) { _routeCommitRelevant = true; }
        if (_rcDriverId && _rcDate && !_routeCommitRelevant) {
          console.log(`⏭️ [RealtimeSync] [${rsTime()}] route_commit marker for driver ${_rcDriverId} not relevant to this view — skipping fetch (light path)`);
          _routeCommit.data = { ..._routeCommit.data, ..._gateCtx };
        } else if (_rcDriverId && _rcDate) {
            const _recoverMissedNextFlag = () => {
              try {
                if (!Array.isArray(fullReplacementData) || fullReplacementData.length === 0) return;
                const _t = fullReplacementData.find((d) => d?.id === _routeCommit.data.id);
                if (!_t) return;
                if (['completed', 'failed', 'cancelled'].includes(String(_t.status || ''))) return;
                let _changed = false;
                fullReplacementData.forEach((d) => {
                  if (d?.driver_id !== _t.driver_id) return;
                  const _should = d.id === _t.id;
                  if (d.isNextDelivery !== _should) { d.isNextDelivery = _should; _changed = true; }
                });
                if (_changed) {
                  console.log(`🎯 [RealtimeSync] [${rsTime()}] route_commit fetch failed — recovered isNextDelivery from marker target ${_t.id} for driver ${_rcDriverId}`);
                }
              } catch (_) { /* best-effort UI hint only */ }
            };
          try {
            // RETRY WITH BACKOFF (Oct 13 2026): the acting device's Accept All burst
            // shares the per-USER rate limit with this device, so the first fetch can
            // 429 exactly when the marker arrives. Retry a few times with growing
            // delays; a final delayed self-heal covers longer rate-limit windows.
            const _fetchRoute = async () => {
              const _delays = (typeof window !== 'undefined' && Array.isArray(window.__routeCommitRetryDelays)) ? window.__routeCommitRetryDelays : [2000, 6000, 15000, 40000]; // 4 attempts total, then scheduled self-heal
              for (let _i = 0; _i <= _delays.length; _i++) {
                const _res = await base44.entities.Delivery.filter({ driver_id: _rcDriverId, delivery_date: _rcDate }).catch((e) => { console.warn(`[RealtimeSync] route_commit fetch attempt ${_i + 1} failed:`, e?.message || e); return null; });
                if (Array.isArray(_res) && _res.length > 0) return _res;
                if (_i < _delays.length) await new Promise(r => setTimeout(r, _delays[_i]));
              }
              return null;
            };
            const _freshRoute = await _fetchRoute();
            if (Array.isArray(_freshRoute) && _freshRoute.length > 0) {
              fullReplacementData = filterDeleted(_freshRoute);
              await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, fullReplacementData).catch(() => {});
              // Hydrate the buffered marker item with the fetched record so the
              // relevance filter (isDeliveryRelevantToCurrentSelection) sees
              // driver_id/delivery_date — the raw marker payload may carry only
              // the changed fields, which would skip the deliveriesUpdated dispatch.
              const _rcFull = fullReplacementData.find(d => d?.id === _routeCommit.data.id);
              if (_rcFull) _routeCommit.data = { ..._routeCommit.data, ..._rcFull };
              console.log(`📦 [RealtimeSync] [${rsTime()}] route_commit marker → fetched ${fullReplacementData.length} deliveries for driver ${_rcDriverId} (single update)`);
              // Preserve receiver auto-center: the per-stop WS events that used to
              // carry isNextDelivery=true no longer exist (silent commit). Derive
              // the next stop from the fetched route and center it once.
              const _rcNext = fullReplacementData.find(d => d?.isNextDelivery === true && d?.driver_id === _rcDriverId);
              if (_rcNext?.id) {
                scheduleAfterUISettled(() => {
                  triggerCenterNextDeliveryCard({
                    source: 'routeCommitMarker',
                    deliveryId: _rcNext.id,
                    driverId: _rcDriverId,
                    deliveryDate: _rcDate
                  });
                });
              }
            }
            // Scheduled self-heal: if every attempt failed (long 429 window),
            // One more try after 90s; beyond that the smart refresh / background
            // sync managers own convergence (owner directive Oct 20 2026 — no
            // extra 5/15/30-min ladder: those managers already poll and will
            // pull the route when the pool cools). Idempotent — the merge path
            // is a no-op if state already matches.
            //
            // MISSED-FLAG RECOVERY (owner insight Oct 20 2026, stale blue
            // current-leg on 3 devices): the marker is fired ON the NEW NEXT STOP
            // (markerTarget = nextDeliveryId), so even when the fetch fails we
            // already KNOW which stop became next — tell the UI right now instead
            // of waiting for a fetch. The devices weren't missing the stop's
            // polyline (the leg rendered as a purple future leg); they were
            // missing the isNextDelivery flip, which was silently skipped
            // because the fetch that would have carried it 429'd. Patch the
            // snapshot from the marker target: flag it (and only it) for its
            // driver. Guard: end-of-route markers target the just-completed
            // stop — never flag a terminal record.

            if (!Array.isArray(_freshRoute) || _freshRoute.length === 0) {
              console.warn(`[RealtimeSync] [${rsTime()}] route_commit fetch exhausted retries — recovering next-delivery flag from marker + scheduling 90s self-heal for driver ${_rcDriverId}`);
              _recoverMissedNextFlag();
              setTimeout(async () => {
                try {
                  const _heal = await base44.entities.Delivery.filter({ driver_id: _rcDriverId, delivery_date: _rcDate }).catch(() => null);
                  if (Array.isArray(_heal) && _heal.length > 0) {
                    await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, filterDeleted(_heal)).catch(() => {});
                    const _healList = filterDeleted(_heal);
                  window.dispatchEvent(new CustomEvent('deliveriesUpdated', { detail: { deliveries: _healList, freshDeliveries: _healList, deliveryDate: _rcDate, triggeredBy: 'realtimeBufferedFullRefresh', source: 'routeCommitSelfHeal', fromRealtime: true, fullReplacement: false, skipMapPhaseOneRefresh: true } }));
                    console.log(`📦 [RealtimeSync] route_commit self-heal applied ${_heal.length} deliveries for driver ${_rcDriverId}`);
                  }
                } catch (_) {}
              }, 90000);
            }
          } catch (_rcErr) {
            console.warn(`[RealtimeSync] [${rsTime()}] route_commit fetch failed, falling back to buffered merge:`, _rcErr?.message || _rcErr);
            _recoverMissedNextFlag();
          }
        }
      }
    } else if (entityName === 'AppUser') {
      fullReplacementData = await offlineDB.getAll(offlineDB.STORES.APP_USERS);
    } else if (entityName === 'Patient') {
      fullReplacementData = await offlineDB.getAll(offlineDB.STORES.PATIENTS);
    } else if (entityName === 'Payroll') {
      fullReplacementData = await offlineDB.getAll(offlineDB.STORES.PAYROLL);
    } else if (entityName === 'AppSettings') {
      fullReplacementData = null;
    }
  } catch (error) {
    console.warn(`⚠️ [RealtimeSync] [${rsTime()}] Failed to load full replacement data for ${entityName}:`, error.message);
  }

  // If a form save / mutation is in progress, skip all UI broadcasts.
  // The offline DB saves above already ran — we just don't want to clobber optimistic UI state.
  if (_realtimePaused) {
    console.log(`⏸️ [RealtimeSync] [${rsTime()}] Skipping UI broadcast for ${entityName} — paused during mutation`);
    return;
  }

  // Socket just delivered real data — pullers may stand down (see health signal)
  if (items.length) stampRealtimeEvent();

  // Notify listeners and dispatch window events once per record
  items.forEach(({ entityType, eventType, data, id, updatedBy, changedFields }) => {
    listeners.forEach(callback => {
      try {
        callback({
          entityType,
          entity: entityType,
          eventType,
          type: eventType,
          data,
          id,
          updatedBy,
          changedFields
        });
      } catch (err) { console.error(`❌ [RealtimeSync] [${rsTime()}] Listener error:`, err); }
    });
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(`realtimeUpdate_${entityName}`, { detail: { type: eventType, id, data, updatedBy, changedFields } }));
      if (entityName === 'AppUser' && (eventType === 'create' || eventType === 'update') && data) {
        emitGatedEvent(new CustomEvent('appUserUpdated', { detail: { appUser: data, fromRealtime: true, locationOnly: isLocationOnlyAppUserChange(changedFields) } }), `wsAppUser:${data?.id || 'unknown'}`);
        if (data.preferred_travel_mode && data.user_id) {
          window.dispatchEvent(new CustomEvent('driverTravelModeChanged', {
            detail: { driverId: data.user_id, travelMode: data.preferred_travel_mode, fromRealtime: true }
          }));
        }
      }
      if (entityName === 'Store' && data) {
        window.dispatchEvent(new CustomEvent('storeUpdated', {
          detail: { storeId: id, updatedStore: data, fromRealtime: true }
        }));
      }
      if (entityName === 'AppSettings' && data) {
        window.dispatchEvent(new CustomEvent('appSettingsUpdated', {
          detail: { type: eventType, id, data, fromRealtime: true }
        }));
        window.dispatchEvent(new CustomEvent('refreshCurrentUserFromSmartRefresh', {
          detail: { source: 'appSettingsRealtime', type: eventType, id, data }
        }));
        window.dispatchEvent(new CustomEvent('adminUtilitiesAppSettingsUpdated', {
          detail: { source: 'appSettingsRealtime', type: eventType, id, data }
        }));
      }
      if (entityName === 'Payroll' && data) {
        window.dispatchEvent(new CustomEvent('payrollUpdated', {
          detail: { type: eventType, id, data, fromRealtime: true }
        }));
      }
      if (entityName === 'RxTempLogs' && data) {
        // Only broadcast latest_reading + identifying fields — the full temperature_readings
        // array is intentionally excluded from realtime events to keep payloads small.
        // LiveTempBadge and other consumers re-read the full record from offline DB as needed.
        const { temperature_readings: _omitted, ...slimData } = data;
        window.dispatchEvent(new CustomEvent('rxTempLogsUpdated', {
          detail: { type: eventType, id, data: slimData, fromRealtime: true }
        }));
      }
    }
  });

  // CRITICAL: For polyline updates — if IDB returned null/empty (e.g. receiving device hasn't
  // synced this date yet), build fullReplacementData from in-memory state merged with the
  // incoming WS payload so the deliveriesUpdated event always fires with the new polyline.
  if (typeof window !== 'undefined' && entityName === 'Delivery' && !Array.isArray(fullReplacementData)) {
    const polylineItems = items.filter(item => item?.data?.encoded_polyline);
    if (polylineItems.length > 0) {
      const localDeliveries = window.__appDeliveries;
      const base = Array.isArray(localDeliveries) ? localDeliveries : [];
      const snapshotMap = new Map(base.map(d => [d.id, d]));
      polylineItems.forEach(({ data: itemData }) => {
        if (!itemData?.id) return;
        const existing = snapshotMap.get(itemData.id);
        snapshotMap.set(itemData.id, existing ? { ...existing, ...itemData } : itemData);
      });
      fullReplacementData = Array.from(snapshotMap.values());
      console.log(`🗺️ [RealtimeSync] [${rsTime()}] Built polyline fallback snapshot: ${fullReplacementData.length} deliveries`);
    }
  }

  if (typeof window !== 'undefined' && entityName === 'Delivery' && Array.isArray(fullReplacementData)) {
    const selectedDate = (typeof window !== 'undefined' ? window.__appSelectedDate : null) || localStorage.getItem('global_selected_date') || localStorage.getItem('app_selectedDate');
    const selectedDriverId = (typeof window !== 'undefined' ? window.__appSelectedDriverId : null) || localStorage.getItem('global_selected_driver') || localStorage.getItem('app_selectedDriver');
    const relevantItems = items.filter((item) => item?.data && isDeliveryRelevantToCurrentSelection(item.data));
    const deletedItems = items.filter((item) => item.eventType === 'delete');
    const candidateDriverIds = Array.from(new Set([
      ...(relevantItems.map((item) => item?.data?.driver_id).filter(Boolean)),
      ...(deletedItems.map((item) => item?.data?.driver_id).filter(Boolean))
    ]));

    relevantItems.forEach((item) => {
      if (Array.isArray(item.changedFields) && item.changedFields.includes('status') && item.data?.status === 'in_transit') {
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('deliveryBecameInTransit', {
            detail: {
              source: 'realtimeSyncStatusUpdate',
              deliveryId: item.id,
              driverId: item.data?.driver_id,
              deliveryDate: item.data?.delivery_date,
              durationMs: 500
            }
          }));
        }
      }

      // Detect the isNextDelivery transition by comparing the incoming value against
      // the current in-memory deliveries (window.__appDeliveries). changedFields is only
      // populated when the per-subscription entityDataCache already holds the OLD record
      // — but on boot, reconnect, or the first WS event for a delivery, that cache is empty
      // so changedFields is [] and a false→true isNextDelivery change would be silently
      // missed (the card would never auto-center). Comparing against the live app state
      // catches the transition in every case. (Self-echo is already suppressed above, so
      // this only fires on receiving devices — the originating device centers via its own
      // handleStartDelivery path.)
      const _isNowNext = item.data?.isNextDelivery === true;
      const _wasNext = (() => {
        const local = (typeof window !== 'undefined' ? window.__appDeliveries : null) || [];
        const existing = local.find((d) => d?.id === item.id);
        return existing?.isNextDelivery === true;
      })();
      // CHATTY-UPDATE GUARD (Sep 4 2026): background telemetry broadcasts the full
      // delivery record with isNextDelivery=true while the driver moves —
      // liveDistanceTracker writes travel_dist every flush cycle and
      // refreshDriverEtasOnLocationUpdate writes delivery_time_eta every ~2 min.
      // Those WS echoes were re-centering the next-delivery card every 30-60s on
      // dispatcher devices, constantly overriding a manual card selection. Skip
      // centering when the change set is known and contains ONLY chatty background
      // fields. Unknown change sets (changedFields empty — boot/reconnect/first
      // event per delivery) still center, preserving OPTION A's fix below.
      const _chattyOnly =
        Array.isArray(item.changedFields) &&
        item.changedFields.length > 0 &&
        item.changedFields.every((f) =>
          f === 'travel_dist' || f === 'delivery_time_eta' || f === 'updated_date'
        );
      if (_chattyOnly) return; // skip this item in the forEach

      // OPTION A: Center on EVERY relevant incoming isNextDelivery=true event, not only
      // on a detected false→true transition. The transition check (_wasNext) fails in the
      // same-user two-device case: the receiving device often pulls a fresh server snapshot
      // (smart refresh / data load) that already reflects the new true flag, so the
      // transition reads as true→true and the centering event was never dispatched — the
      // data updated fine but the card never scrolled. A 30s same-card dedupe prevents
      // re-centering the already-centered card on every subsequent WS echo for that stop.
      if (_isNowNext) {
        const _isTransition = !_wasNext;
        const _alreadyCenteredRecently =
          _lastAutoCenteredDeliveryId === item.id &&
          (Date.now() - _lastAutoCenteredAt) < 30000;
        if (_alreadyCenteredRecently) return; // skip this item in the forEach

        _lastAutoCenteredDeliveryId = item.id;
        _lastAutoCenteredAt = Date.now();

        scheduleAfterUISettled(() => {
          triggerCenterNextDeliveryCard({
            source: 'realtimeSyncIsNextDelivery',
            deliveryId: item.id,
            driverId: item.data?.driver_id,
            deliveryDate: item.data?.delivery_date
          });
          // Re-engage FAB lock in phases 2/3 ONLY on a genuine false→true transition.
          // Re-locking on every echo would fight the user's manual map control.
          if (_isTransition) {
            const _nextStopData = item.data;
            let _nextStopLocation = null;
            if (_nextStopData?.is_cycling_start_marker && _nextStopData?.cycling_start_latitude && _nextStopData?.cycling_start_longitude) {
              _nextStopLocation = { latitude: _nextStopData.cycling_start_latitude, longitude: _nextStopData.cycling_start_longitude };
            }
            window.dispatchEvent(new CustomEvent('isNextDeliveryFlagUpdated', {
              detail: {
                deliveryId: item.id,
                driverId: item.data?.driver_id,
                deliveryDate: item.data?.delivery_date,
                nextStopId: item.id,
                nextStopLocation: _nextStopLocation,
              }
            }));
          }
        });
      }
    });

    const hasPolylineUpdates = relevantItems.some((item) =>
      item?.changedFields?.includes('encoded_polyline') ||
      (item?.data && typeof item.data.encoded_polyline === 'string' && item.data.encoded_polyline.length > 0)
    );

    // CRITICAL: When a remote full-replacement snapshot arrives, preserve any optimistic
    // isNextDelivery=true flags set locally that the backend hasn't confirmed yet.
    // This prevents the badge reverting when a remote driver's update triggers a batch flush.
    // ALSO: Overlay the buffered items' data directly onto the snapshot so polyline updates
    // (and any other fields written by the backend) are never lost due to IDB read races.
    if (Array.isArray(fullReplacementData) && fullReplacementData.length > 0) {
      const snapshotMap = new Map(fullReplacementData.map(d => [d.id, d]));

      // Overlay every buffered item's data onto the snapshot — this guarantees polylines
      // (and other backend-written fields) are present even if IDB hasn't fully committed yet.
      // Also apply the completion lockout so in-flight complete actions aren't reverted.
      items.forEach(({ data: itemData }) => {
        if (!itemData?.id) return;
        const existing = snapshotMap.get(itemData.id);
        if (existing) {
          const merged = { ...existing, ...itemData };
          const lockoutProtected = applyRealtimeMergeWithLockout(itemData.id, merged, existing);
          snapshotMap.set(itemData.id, lockoutProtected);
        }
        // If the item isn't in the snapshot but carries a polyline update, add it directly
        // so polyline saves on edge-case deliveries (e.g. IDB lagged behind) are never dropped.
        if (!existing && typeof itemData?.encoded_polyline === 'string' && itemData.encoded_polyline.length > 0) {
          snapshotMap.set(itemData.id, itemData);
        }
        // CRITICAL: If the item IS in the snapshot but the snapshot's encoded_polyline is stale
        // (IDB write hadn't committed yet when the snapshot was read), force the new polyline in.
        // This is the primary cause of breadcrumb edits not updating on other devices.
        if (existing && typeof itemData?.encoded_polyline === 'string' && itemData.encoded_polyline.length > 0) {
          snapshotMap.set(itemData.id, { ...snapshotMap.get(itemData.id), encoded_polyline: itemData.encoded_polyline, travel_dist: itemData.travel_dist ?? existing.travel_dist, polyline_saved_at: itemData.polyline_saved_at ?? existing.polyline_saved_at });
        }
      });

      // Full-record IDB merge model: IDB is the authoritative source. The snapshot already
      // contains the correct merged state (incoming data was saved to IDB before buffering).
      // No preserve-stale-true logic needed — the IDB merge ({ ...existing, ...incoming })
      // naturally preserves fields not in the WS payload and applies fields that are.
      // Completion lockout still protects in-flight optimistic writes via IDB merge.
      fullReplacementData = Array.from(snapshotMap.values());
    }

    // CRITICAL: If we have polyline updates but fullReplacementData is null/empty
    // (e.g. the receiving device's IDB snapshot for this date is empty or not yet synced),
    // build the delivery list directly from the buffered item data + in-memory state
    // so the map always receives the new encoded_polyline immediately.
    if (hasPolylineUpdates && (!fullReplacementData || fullReplacementData.length === 0)) {
      const localDeliveries = window.__appDeliveries;
      const base = Array.isArray(localDeliveries) ? localDeliveries : [];
      const snapshotMap = new Map(base.map(d => [d.id, d]));
      items.forEach(({ data: itemData }) => {
        if (!itemData?.id) return;
        const existing = snapshotMap.get(itemData.id);
        snapshotMap.set(itemData.id, existing ? { ...existing, ...itemData } : itemData);
      });
      fullReplacementData = Array.from(snapshotMap.values());
    }

    // CRITICAL: When a specific driver is selected (not 'all'), only dispatch UI updates
    // for that driver's deliveries. ALL incoming WS data has already been saved to IDB
    // above, so other drivers' data is cached locally — we just skip the React state
    // update (setDeliveries) for drivers the user isn't currently viewing. This prevents
    // UI thrash when 2+ drivers are on duty and their WS events flood the selected
    // driver's view with unnecessary setDeliveries calls + re-renders.
    const relevantDeletes = deletedItems.filter((item) => item?.data && isDeliveryRelevantToCurrentSelection(item.data));

    if (relevantItems.length === 0 && relevantDeletes.length === 0) {
      // No buffered items are for the selected driver — skip the deliveriesUpdated event
      // entirely. Data is already in IDB; no React re-render needed.
      console.log(`⏭️ [RealtimeSync] [${rsTime()}] Skipping deliveriesUpdated — no items for selected driver (${items.length} items for other drivers)`);
    } else {
      // CRITICAL: Filter out deleted deliveries from the full replacement data.
      // This is the final safety net — if any deleted delivery somehow made it
      // through the IDB read or cache fallback, it's caught here.
      const safeFullReplacement = filterDeleted(fullReplacementData || []);
      let allDateDeliveries = safeFullReplacement.filter((delivery) => {
        if (!delivery) return false;
        // CRITICAL: Exclude deliveries with no delivery_date — they slip through the old
        // filter (falsy delivery_date made the && short-circuit, bypassing the return false).
        // Also exclude deliveries from other dates.
        if (!delivery.delivery_date) return false;
        if (selectedDate && delivery.delivery_date !== selectedDate) return false;
        return true;
      });

      // CRITICAL: For polyline updates — if the snapshot doesn't contain the updated
      // delivery, inject the WS payload directly so it always reaches the map.
      if (hasPolylineUpdates && relevantItems.length > 0) {
        const snapshotIds = new Set(allDateDeliveries.map(d => d.id));
        // CRITICAL: Only inject polyline updates for the SELECTED date. Without this,
        // WS payloads from other dates (with encoded_polyline) bypass the date filter
        // and get injected into allDateDeliveries, polluting the UI with out-of-date stops.
        const missing = relevantItems.filter(item =>
          item?.data?.encoded_polyline &&
          item?.data?.delivery_date === selectedDate &&
          !snapshotIds.has(item.id)
        );
        if (missing.length > 0) {
          allDateDeliveries = [...allDateDeliveries, ...missing.map(i => i.data)];
        }
      }

      const hasETAChanges = relevantItems.some((item) =>
        Array.isArray(item.changedFields) &&
        (item.changedFields.includes('delivery_time_eta') || item.changedFields.includes('estimated_duration_minutes'))
      );

      // Full-record IDB merge model: trustIsNextDelivery is always true now.
      // The IDB snapshot is authoritative — no stale-true preservation needed.
      // UI GATE: deferred while the app is backgrounded/screen-off — the payload
      // is the full IDB snapshot, so last-wins replay on resume is always the
      // freshest state. IDB writes above are untouched.
      emitGatedEvent(new CustomEvent('deliveriesUpdated', {
        detail: {
          deliveries: allDateDeliveries,
          freshDeliveries: allDateDeliveries,
          deletedIds: relevantDeletes.map((item) => item.id).filter(Boolean),
          immediate: true,
          deliveryDate: selectedDate,
          triggeredBy: 'realtimeBufferedFullRefresh',
          source: 'realtime_sync',
          fromRealtime: true,
          fullReplacement: false,
          skipMapPhaseOneRefresh: true,
          preserveLocalState: true,
          skipDriverLocationRefresh: true,
          forceETAUpdate: hasETAChanges,
          forcePolylineUpdate: hasPolylineUpdates,
          trustIsNextDelivery: true,
        }
      }, 'wsDeliveriesUpdated'));
    }
  }

  if (typeof window !== 'undefined' && entityName === 'AppUser') {
    // CRITICAL: ALWAYS use targeted merge for AppUser updates — never dispatch a full
    // IDB snapshot. The snapshot is read asynchronously and can contain a stale
    // location_updated_at that was just overwritten by the WebSocket save, causing
    // the marker to flicker back to its old position/color mid-animation.
    //
    // Strategy:
    //   • For every WS update (location-only OR full field change), dispatch only the
    //     incoming records directly — the freshest data we have.
    //   • Record the WS update timestamp per-driver on window.__wsAppUserLastUpdate
    //     so the SmartRefresh poll can skip overwriting drivers updated very recently.
    const now = Date.now();
    if (!window.__wsAppUserLastUpdate) window.__wsAppUserLastUpdate = new Map();
    items.forEach(({ data: itemData }) => {
      if (!itemData) return;
      const key = itemData.user_id || itemData.id;
      if (key) window.__wsAppUserLastUpdate.set(key, now);
    });

    // CRITICAL: Merge incoming WS data with window.__appUsers so DriverLocationMarkers
    // gets full records (driver_status, location_tracking_enabled, etc.) — not partial
    // payloads that cause shouldShowMarker() to fail and silently drop location updates.
    const incomingUsers = items.map(i => {
      const cached = (Array.isArray(window.__appUsers) ? window.__appUsers.find(u => u?.id === i.data?.id) : null);
      // CRITICAL: Merge the fresh WS fields ONTO the cached record — not the reverse.
      // The previous `cached || i.data` returned the stale cached record when it existed,
      // ignoring the new location coordinates from the WS payload. Using { ...cached, ...i.data }
      // ensures the fresh location_updated_at / current_latitude / current_longitude overwrite
      // the stale values while preserving city_ids, driver_status, location_tracking_enabled, etc.
      return cached ? { ...cached, ...i.data } : i.data;
    }).filter(Boolean);
    const _locOnlyById = new Map();
    items.forEach((i) => { if (i?.data?.id) _locOnlyById.set(i.data.id, isLocationOnlyAppUserChange(i.changedFields)); });
    incomingUsers.forEach((itemData) => {
      emitGatedEvent(new CustomEvent('appUserUpdated', {
        detail: { appUser: itemData, fromRealtime: true, locationOnly: _locOnlyById.get(itemData?.id) === true }
      }), `wsAppUser:${itemData?.id || 'unknown'}`);
    });
    window.dispatchEvent(new CustomEvent('driverLocationsUpdated', {
      detail: {
        appUsers: incomingUsers,
        fromRealtime: true,
        mergeMode: 'merge',
      }
    }));
  }

  if (typeof window !== 'undefined' && entityName === 'Patient' && Array.isArray(fullReplacementData)) {
    // CRITICAL (wipe fix, Sep 4 2026): offlineDB.getAll returns [] on ANY transient IDB
    // failure (open timeout / version-block / decrypt timeout), and decrypt failures return
    // degraded wrappers (`{id, store_id, updated_date, __decryptFailed}`) missing ALL PHI
    // (full_name, address, phone, lat/lng). Full-replacing React state with those wipes
    // every patient card + map marker until a refresh cycle restores them. Never dispatch a
    // full replacement built from empty or degraded IDB reads — fall back to a targeted
    // merge of just the buffered WS payloads (same strategy as the AppUser branch above).
    const _degradedCount = fullReplacementData.filter((r) => r?.__decryptFailed === true).length;
    if (fullReplacementData.length > 0 && _degradedCount === 0) {
      window.dispatchEvent(new CustomEvent('patientsUpdated', {
        detail: {
          patients: fullReplacementData,
          fromRealtime: true,
          fullReplacement: true
        }
      }));
    } else {
      if (_degradedCount > 0) {
        console.warn(`⚠️ [RealtimeSync] [${rsTime()}] Patient IDB read returned ${_degradedCount} undecryptable records — skipping full replacement to avoid state wipe`);
      }
      const _upserts = items.filter((it) => it?.data?.id && it?.eventType !== 'delete').map((it) => it.data);
      const _deletedIds = items.filter((it) => it?.eventType === 'delete' && it?.id).map((it) => it.id);
      if (_upserts.length > 0 || _deletedIds.length > 0) {
        window.dispatchEvent(new CustomEvent('patientsUpdated', {
          detail: {
            patients: _upserts,
            deletedIds: _deletedIds,
            fromRealtime: true,
            fullReplacement: false
          }
        }));
      }
    }
  }

  if (typeof window !== 'undefined' && entityName === 'Payroll' && Array.isArray(fullReplacementData)) {
    // Same wipe guard as Patient: never full-replace with empty/degraded IDB reads.
    const _payrollDegraded = fullReplacementData.filter((r) => r?.__decryptFailed === true).length;
    if (fullReplacementData.length > 0 && _payrollDegraded === 0) {
      window.dispatchEvent(new CustomEvent('payrollRecordsUpdated', {
        detail: {
          payrollRecords: fullReplacementData,
          fromRealtime: true,
          fullReplacement: true
        }
      }));
    }
  }


  // Center next delivery card when the next-stop flag becomes active on any relevant device.
  // CRITICAL: Pass the specific promoted deliveryId. triggerCenterNextDeliveryCard debounces
  // (last-write-wins), so a payload WITHOUT deliveryId would overwrite the per-item dispatch
  // above (which carries the id) and force the handler to re-derive from possibly-stale
  // validCards — landing on the old next card on receiving devices.
  if (entityName === 'Delivery') {
    const centerItem = items.find((it) => shouldCenterForDeliveryUpdate(it.data, it.changedFields));
    if (centerItem) {
      scheduleAfterUISettled(() => {
        triggerCenterNextDeliveryCard({
          source: 'realtimeSyncBuffered',
          deliveryId: centerItem.id,
          driverId: centerItem.data?.driver_id,
          deliveryDate: centerItem.data?.delivery_date
        });
      });
    }
  }
}


// Active subscription unsubscribers
const activeSubscriptions = new Map();

// Client state
let isConnected = false;
let reconnectAttempts = 0;
const MAX_RECONNECT_ATTEMPTS = 5;

// Helpers for auto-centering the "next delivery" card after UI settles
let centerEventTimer = null;
// OPTION A: Track the last delivery we auto-centered + when, so repeated WS echoes
// for the same already-centered card don't re-scroll the rail every time.
let _lastAutoCenteredDeliveryId = null;
let _lastAutoCenteredAt = 0;
const scheduleAfterUISettled = (fn) => {
  if (typeof window === 'undefined') return;
  const raf = window.requestAnimationFrame || ((cb) => setTimeout(cb, 16));
  // Double RAF + microtask to wait for React state commits/paint
  raf(() => raf(() => setTimeout(fn, 0)));
};

const getEffectiveUser = () => {
  try {
    const cache = sessionStorage.getItem('effectiveUserCache');
    if (cache) return JSON.parse(cache);
  } catch {}
  return null;
};

// ── Role-gated DeliveryBreadcrumbs WebSocket filtering ───────────────────────
// Pure dispatchers never subscribe to DeliveryBreadcrumbs at all (see connect()).
// Drivers only process their own breadcrumb pings; admins only process the
// selected/overlay driver's (or their own). Live selection is pushed in by
// DashboardView via setSelectedDriver/setOverlayDriver, backed by window globals
// for the cases where the live setter hasn't fired yet (boot race).
let _selectedDriverId = null;
let _overlayDriverId = null;
export const setSelectedDriver = (id) => { _selectedDriverId = id || null; };
export const setOverlayDriver = (id) => { _overlayDriverId = id || null; };
export const getSelectedDriverId = () =>
  _selectedDriverId ||
  (typeof window !== 'undefined' ? window.__appSelectedDriverId : null) ||
  (typeof localStorage !== 'undefined' ? localStorage.getItem('app_selectedDriverId') : null);
export const getOverlayDriverId = () =>
  _overlayDriverId || (typeof window !== 'undefined' ? window.__appOverlayDriverId : null);

const isPureDispatcherUser = () => {
  const eff = getEffectiveUser();
  if (!eff) return false; // unknown role → subscribe (safe default)
  const roles = eff?.appUser?.app_roles || eff?.user?.app_roles || [];
  return Array.isArray(roles) &&
    roles.includes('dispatcher') &&
    !roles.includes('driver') &&
    !roles.includes('admin');
};

// Returns true if a DeliveryBreadcrumbs WS event should be processed by this device.
// Drivers: only their own pings. Admins: selected/overlay/self, or all if viewing 'all'.
// Dispatchers: always false (they never subscribe; defensive in case a stale sub exists).
const isBreadcrumbRelevant = (data) => {
  const eff = getEffectiveUser();
  if (!eff) return true; // can't determine role — allow (defensive)
  const roles = eff?.appUser?.app_roles || eff?.user?.app_roles || [];
  if (!Array.isArray(roles) || roles.length === 0) return true;
  const driverId = data?.driver_id || data?.user_id;
  if (!driverId) return true; // can't determine owner — allow
  const selfId = eff?.user?.id || eff?.appUser?.user_id || null;
  // Drivers only process their own breadcrumb pings
  if (roles.includes('driver') && !roles.includes('admin')) {
    return driverId === selfId;
  }
  // Admins/app owner: selected, overlay, or self. Viewing 'all' → allow everything.
  const selected = getSelectedDriverId();
  const overlay = getOverlayDriverId();
  if (!selected || selected === 'all') return true;
  if (driverId === selected) return true;
  if (overlay && driverId === overlay) return true;
  if (selfId && driverId === selfId) return true;
  return false;
};

const isDeliveryVisibleToUser = (delivery) => {
  const eff = getEffectiveUser();
  if (!eff) return true; // Fallback: don't block if unknown
  const roles = eff?.appUser?.app_roles || eff?.user?.app_roles || [];
  const appUserId = eff?.appUser?.id || eff?.user?.app_user_id;
  const userId = eff?.user?.id || eff?.user?.user_id;

  // Driver: visible if delivery driver_id matches app user or user id (support both schemas)
  if (roles.includes('driver')) {
    if (delivery?.driver_id && (delivery.driver_id === appUserId || delivery.driver_id === userId)) return true;
  }

  // Dispatcher/Admin: visible if store_id is one they manage
  const storeIds = eff?.appUser?.store_ids || eff?.user?.store_ids || [];
  if ((roles.includes('dispatcher') || roles.includes('admin')) && delivery?.store_id && Array.isArray(storeIds)) {
    if (storeIds.includes(delivery.store_id)) return true;
  }

  return false;
};

const shouldCenterForDeliveryUpdate = (data, changedFields) => {
  if (!data) return false;
  if (!isDeliveryVisibleToUser(data)) return false;
  if (!isDeliveryRelevantToCurrentSelection(data)) return false;
  const statusChanged = Array.isArray(changedFields) && changedFields.includes('status');
  const isNextChanged = Array.isArray(changedFields) && changedFields.includes('isNextDelivery');
  const status = data?.status;

  if ((statusChanged && (status === 'en_route' || status === 'completed')) || isNextChanged) {
    if (isNextChanged) {
      return data?.isNextDelivery === true;
    }
    return true;
  }
  return false;
};

const triggerCenterNextDeliveryCard = (payload) => {
  if (centerEventTimer) {
    clearTimeout(centerEventTimer);
    centerEventTimer = null;
  }
  // Debounce slightly to coalesce bursts of updates.
  // NOTE: We intentionally do NOT gate this on window._userMapControlUntil here.
  // That flag is set whenever the user pans/zooms the MAP (MapController), and GPS-
  // driven refits are frequently misclassified as user gestures — keeping the flag
  // active and silently swallowing the centerNextDeliveryCard event so the next-
  // delivery card never auto-scrolled on WebSocket receipt. The card-swipe guard
  // (window.__suppressCardAutoCenterUntil) is checked in the HorizontalStopCards
  // handler, which is the correct place to suppress centering only when the user
  // is actively scrolling the card rail itself.
  centerEventTimer = setTimeout(() => {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('centerNextDeliveryCard', { detail: payload }));
    }
  }, 50);
};

/**
 * Helper to detect changed fields between old and new data
 */
const normalizeComparableValue = (value) => {
  if (Array.isArray(value)) {
    return JSON.stringify(value);
  }
  if (value && typeof value === 'object') {
    return JSON.stringify(value);
  }
  return value;
};

const getChangedFields = (oldData, newData) => {
  if (!oldData || !newData) return [];
  const changed = [];
  for (const key in newData) {
    if (normalizeComparableValue(oldData[key]) !== normalizeComparableValue(newData[key])) {
      changed.push(key);
    }
  }
  return changed;
};

const normalizeDeliveryRealtimeData = (data) => {
  if (!data) return data;

  const normalizeTimestampField = (value) => {
    if (!value || typeof value !== 'string') return value;
    if (!/Z$|[+-]\d{2}:?\d{2}$/.test(value)) return value;

    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) return value;
    return getLocalTimestampFromDate(parsed);
  };

  // Normalize delivery_date: strip ISO timestamp suffix (e.g. "2026-05-26T06:00:00.000Z" → "2026-05-26")
  const normalizeDateField = (value) => {
    if (!value || typeof value !== 'string') return value;
    if (value.length > 10 && value.includes('T')) return value.slice(0, 10);
    return value;
  };

  return {
    ...data,
    delivery_date: normalizeDateField(data.delivery_date),
    actual_delivery_time: normalizeTimestampField(data.actual_delivery_time),
    arrival_time: normalizeTimestampField(data.arrival_time)
  };
};

/**
 * Subscribe to entity changes
 */
const subscribeToEntity = (entityName) => {
  if (activeSubscriptions.has(entityName)) {
    console.log(`✅ [RealtimeSync] [${rsTime()}] Already subscribed to ${entityName}`);
    return;
  }
  // Global guard: if another module instance already owns this subscription, skip.
  if (!window.__realtimeSyncSubscribed) window.__realtimeSyncSubscribed = new Set();
  if (window.__realtimeSyncSubscribed.has(entityName)) {
    console.log(`✅ [RealtimeSync] [${rsTime()}] Subscription to ${entityName} owned by another module instance — skipping`);
    return;
  }
  window.__realtimeSyncSubscribed.add(entityName);

  try {
    // Keep track of entity data to detect changes.
    // MEMORY LEAK FIX: Bound the cache to prevent unbounded growth on
    // long-running tablets. The cache is only used for getChangedFields()
    // comparison — old entries that haven't been updated recently are useless.
    // Clear when exceeding 2000 entries (enough for all active deliveries + app users).
    const entityDataCache = new Map();
    const ENTITY_DATA_CACHE_MAX = 2000;

    const unsubscribe = base44.entities[entityName].subscribe(async (event) => {
      // BROADCAST PRIORITY STAGING (owner spec Oct 15 2026): low-priority
      // delivery broadcasts are staged on THIS device (P1 ~15s, P2 ~45s) so a
      // completion fan-out doesn't hit every device's main thread at once.
      // Returns true when staged — the event re-enters handleRealtimeEvent at
      // flush time with every guard below unchanged.
      if (stageDeliveryEventIfLowPriority(entityName, event)) return;
      if (entityName === 'Delivery') noteImmediateDeliveryProcessed(event?.id);
      await handleRealtimeEvent(entityName, event);
    });

    // Registered flush path for staged delivery events (same guards, same merge
    // logic — just later). Defined after subscribe() but before any WS event can
    // arrive (the platform never fires events synchronously during subscribe).
    if (entityName === 'Delivery') {
      setDeliveryStageFlushHandler(async (events) => {
        for (const ev of events) {
          try { await handleRealtimeEvent('Delivery', ev); } catch (e) {
            console.warn('[RealtimeSync] staged delivery event failed to apply:', e?.message || e);
          }
        }
      });
    }

    const handleRealtimeEvent = async (entityName, event) => {
    const { type, id } = event;

    // ── DRIVER DAILY ACTIVITY (owner report Oct 30 2026 15:11) ──────────────
    // Duty-time values drifted between devices (2 minutes apart until a later
    // refresh pulled them together) because the only writer is the server's
    // setDriverStatus, which used asServiceRole — and a service-role write does
    // not broadcast. The record now ships with a request-scoped write so this
    // event arrives the moment a driver toggles duty, and every device banks the
    // SAME segments: save the row, drop the 5-minute duty cache entry, redraw.
    if (entityName === 'DriverDailyActivity') {
      try {
        const { offlineDB } = await import('./offlineDatabase');
        if (type === 'delete') {
          await offlineDB.deleteRecord(offlineDB.STORES.DRIVER_DAILY_ACTIVITY, id).catch(() => {});
        } else if (event.data?.id) {
          await offlineDB.save(offlineDB.STORES.DRIVER_DAILY_ACTIVITY, event.data).catch(() => {});
        }
        const { invalidateDriverDailyActivityCache } = await import('./driverDailyActivityCache');
        invalidateDriverDailyActivityCache(event.data?.driver_id, event.data?.activity_date);
        window.dispatchEvent(new CustomEvent('driverActivityUpdated', {
          detail: { record: event.data || null, fromRealtime: true },
        }));
      } catch (_) { /* non-fatal — duty time still revalidates on the next pull */ }
      return;
    }
    const data = entityName === 'Delivery' ? normalizeDeliveryRealtimeData(event.data) : event.data;

    // ── ROLE-GATED BREADCRUMB FILTER (very top — before dedupe, log, IDB save) ──
    // Dispatchers never subscribe, but be defensive: drop here too. Drivers drop
    // other drivers' pings; admins drop pings outside selected/overlay/self. A dropped
    // event costs nothing — no IDB write, no log line, no bufferEvent, no UI dispatch.
    if (entityName === 'DeliveryBreadcrumbs') {
      if (isPureDispatcherUser()) return;
      if (!isBreadcrumbRelevant(data)) return;
    }

    // SELF-ECHO SUPPRESSION for Delivery: If this Delivery update/create/delete was
    // written by this exact device (tracked via window.__localDeliveryWrites set by
    // broadcastMutation), drop the incoming WS echo — the offline DB and UI state are
    // already up to date. This covers all event types (not just update) so that a create
    // or delete echo doesn't add a duplicate or re-insert a just-deleted record.
    if (entityName === 'Delivery') {
      const localWrites = window.__localDeliveryWrites;
      if (localWrites && localWrites.has(id)) {
        const ts = localWrites.get(id);
        const now = Date.now();
        // Support two TTL modes:
        // 1. ts is a past write timestamp → suppress for 15s (legacy broadcastMutation)
        // 2. ts is a future expiry timestamp (ts > now+1000) → suppress until expiry
        //    Used by AcceptAll to extend suppression during 1-3 min optimization window
        const isExtendedExpiry = ts > now + 1000;
        const isWithinWindow = isExtendedExpiry ? (now < ts) : (now - ts < 15000);
        if (isWithinWindow) {
          // CONTENT-AWARE ECHO CHECK (Robert, Sep 4 2026): the time window alone
          // cannot tell this device's own write-echo apart from a GENUINE update
          // by another device (phone + tablet same user). Only suppress if the
          // payload matches what we already have in IDB; if ANY field differs it
          // is newer remote state (e.g. a completion from the other device) and
          // MUST be processed — otherwise our IDB stays stale and the next local
          // compute/push REVERTS the other device's work on the server.
          const { isTrueDeliveryEcho } = await import('./echoGuard');
          const isEcho = await isTrueDeliveryEcho(id, data);
          if (isEcho) {
            const secRemaining = isExtendedExpiry ? Math.round((ts - now) / 1000) : Math.round((15000 - (now - ts)) / 1000);
            console.log(`🔇 [RealtimeSync] Self-echo suppressed for Delivery ${type}:${id} — ${isExtendedExpiry ? 'extended suppression' : 'recent write'}, ${secRemaining}s remaining`);
            if (!isExtendedExpiry) localWrites.delete(id); // only auto-clear legacy writes
            return;
          }
          console.log(`📡 [RealtimeSync] Suppression window active for Delivery ${type}:${id} but payload differs from local — processing as genuine remote update`);
          if (!isExtendedExpiry) localWrites.delete(id);
        } else {
          localWrites.delete(id);
        }
      }
    }

    // SELF-ECHO SUPPRESSION: If this AppUser update was written by this exact device
    // (tracked via window.__localAppUserWrites set in locationTrackerBroadcast),
    // drop the incoming WS echo — the offline DB and UI state are already up to date.
    // We suppress for 10 seconds from the write time to cover WebSocket round-trip latency.
    if (entityName === 'AppUser') {
      const localWrites = window.__localAppUserWrites;
      if (localWrites && localWrites.has(id)) {
        const writtenAt = localWrites.get(id);
        if (Date.now() - writtenAt < 10000) {
          console.log(`🔇 [RealtimeSync] Self-echo suppressed for AppUser ${id} — originated from this device (${Math.round((Date.now() - writtenAt) / 1000)}s ago)`);
          return;
        }
        // Expired — remove so future remote updates from other devices pass through
        localWrites.delete(id);
      }
    }

    // SELF-ECHO SUPPRESSION: If this Patient update was written by this exact device
    // (tracked via window.__localPatientWrites set in broadcastMutation),
    // drop the incoming WS echo — the offline DB and UI state are already up to date.
    // We suppress for 15 seconds from the write time to cover WebSocket round-trip latency.
    if (entityName === 'Patient') {
      const localWrites = window.__localPatientWrites;
      if (localWrites && localWrites.has(id)) {
        const writtenAt = localWrites.get(id);
        if (Date.now() - writtenAt < 15000) {
          console.log(`🔇 [RealtimeSync] Self-echo suppressed for Patient ${type}:${id} — originated from this device (${Math.round((Date.now() - writtenAt) / 1000)}s ago)`);
          return;
        }
        localWrites.delete(id);
      }
    }
      

    // ── DELETED-DELIVERY REGISTRY GUARD ──
    // If this delivery was recently deleted on THIS device, drop any incoming
    // WS create/update that would resurrect it. The delete was already applied
    // to IDB and the server; a stale echo, mutation replay, or another device's
    // stale cache should NOT bring it back. This is the single most important
    // guard against the "reappearing pickup" bug.
    if (entityName === 'Delivery' && (type === 'create' || type === 'update') && id) {
      if (isDeleted(id)) {
        console.log(`🛡️ [RealtimeSync] Dropped ${type} for deleted delivery ${id} — recently deleted, refusing to resurrect`);
        return;
      }
      // Also check content signature — catches the case where another device
      // created a NEW delivery with the same patient_id + delivery_date + store_id
      // + driver_id as one we recently deleted (e.g. stale offline create replay
      // from a device that hasn't synced the deletion yet).
      if (type === 'create' && data && isDeletedByContent(data)) {
        console.log(`🛡️ [RealtimeSync] Dropped create for new delivery ${id} — content matches recently deleted delivery`);
        return;
      }
    }

      // Get current user name for "updatedBy"
      // CRITICAL: prefer the ACTUAL sender's name from the WS payload (data.updated_by_name /
      // updatedBy) so the realtime toast shows who made the change — not the local session
      // user. Falls back to the local session user only when the sender is unknown (older
      // payloads / system events). currentUserName is still kept for the isRemoteUpdate
      // comparison below.
      let currentUserName = 'System';
      try {
        const userCache = sessionStorage.getItem('effectiveUserCache');
        if (userCache) {
          const parsed = JSON.parse(userCache);
          currentUserName = parsed?.user?.user_name || parsed?.user?.full_name || 'System';
        }
      } catch (e) {
        // Ignore
      }
      const _senderName = data?.updated_by_name || data?.updatedBy;
      const updatedBy = (_senderName && _senderName !== 'System') ? _senderName : currentUserName;

      // Detect changed fields for updates
      let changedFields = [];
      if (type === 'update') {
        const oldData = entityDataCache.get(id);
        changedFields = getChangedFields(oldData, data);
        entityDataCache.set(id, data);
      } else if (type === 'create') {
        entityDataCache.set(id, data);
      } else if (type === 'delete') {
        entityDataCache.delete(id);
      }
      // Bound the cache — clear oldest entries when exceeding the limit
      if (entityDataCache.size > ENTITY_DATA_CACHE_MAX) {
        const _keys = entityDataCache.keys();
        let _toDelete = entityDataCache.size - ENTITY_DATA_CACHE_MAX;
        while (_toDelete-- > 0) entityDataCache.delete(_keys.next().value);
      }
      
      // For Delivery, look up patient_name from the offline DB if not present in the broadcast payload
      let deliveryDisplayName = data?.patient_name || data?.full_name;
      if (entityName === 'Delivery' && !deliveryDisplayName && data?.id) {
        try {
          const { offlineDB } = await import('./offlineDatabase');
          const existing = await offlineDB.getById(offlineDB.STORES.DELIVERIES, data.id);
          deliveryDisplayName = existing?.patient_name || existing?.full_name;
        } catch (_) {}
      }
      const displayId = entityName === 'Patient'
        ? (data?.full_name || id)
        : entityName === 'Delivery'
          ? (deliveryDisplayName || data?.patient_id || id)
          : entityName === 'AppUser'
            ? (data?.user_name || data?.full_name || data?.email || id)
            : id;

      // Deduplicate across ALL module instances using a window-level cache.
      // Two script bundles loaded simultaneously will share this cache, so only
      // the first instance to process a given event wins; the second is dropped.
      // CRITICAL: Include changedFields in the key so two distinct update events
      // for the same record (e.g. one with encoded_polyline, one with polyline_saved_at)
      // are NOT collapsed — both must pass through to deliver the full polyline update.
      if (!window.__realtimeSyncDedupeCache) window.__realtimeSyncDedupeCache = new Map();
      // MEMORY LEAK FIX: Bound the dedupe cache to prevent unbounded growth on
      // long-running tablets. Every WS event adds a key; without cleanup, the Map
      // grows indefinitely until the renderer OOMs. Sweep entries older than 5s
      // every 200 events (the 500ms dedupe window means entries older than 5s are
      // guaranteed stale and never matched again).
      const _dedupe = window.__realtimeSyncDedupeCache;
      if (_dedupe.size > 200) {
        const _cutoff = Date.now() - 5000;
        for (const [_k, _v] of _dedupe) { if (_v < _cutoff) _dedupe.delete(_k); }
      }
      const changedFieldsKey = changedFields.length > 0 ? changedFields.slice().sort().join(',') : '';
      const dedupeKey = `${entityName}:${id}:${type}:${changedFieldsKey}`;
      const now = Date.now();
      const lastSeen = _dedupe.get(dedupeKey) || 0;
      if (now - lastSeen < 500) {
        return; // Duplicate WebSocket event from another module instance — skip
      }
      _dedupe.set(dedupeKey, now);

      console.log(`📡 [RealtimeSync] [${rsTime()}] ${entityName} ${type}: ${displayId}${changedFields.length > 0 ? ` changed: ${changedFields.join(', ')}` : ''}`);
      
      // CRITICAL: Save to offline DB immediately on WebSocket update — dataToSave hoisted here so it's in scope after the try/catch
      let dataToSave = data;
      try {
        const { offlineDB } = await import('./offlineDatabase');

        // LOCATION STALENESS GUARD (AppUser only):
        // Before saving or broadcasting, check whether the incoming location timestamp
        // is strictly newer than what the offline DB already holds.
        // This prevents ghost/slingshot markers caused by out-of-order WS events.
        if (entityName === 'AppUser' && type === 'update' && data?.location_updated_at) {
          try {
            const existingAU = await offlineDB.getById(offlineDB.STORES.APP_USERS, data.id || id);
            if (existingAU?.location_updated_at) {
              const existingTs = new Date(existingAU.location_updated_at).getTime();
              const incomingTs = new Date(data.location_updated_at).getTime();
              if (incomingTs <= existingTs) {
                console.log(`🔇 [RealtimeSync] Dropped stale AppUser location for ${data.user_id || id} — incoming ${incomingTs} <= existing ${existingTs}`);
                return; // Drop entirely — stale location update
              }
            }
          } catch (_) { /* non-critical — proceed on error */ }
        }
        if (type === 'create' || type === 'update') {
          const storeName = entityName === 'AppUser' ? offlineDB.STORES.APP_USERS :
                            entityName === 'Delivery' ? offlineDB.STORES.DELIVERIES :
                            entityName === 'Patient' ? offlineDB.STORES.PATIENTS :
                            entityName === 'City' ? offlineDB.STORES.CITIES :
                            entityName === 'Store' ? offlineDB.STORES.STORES :
                            entityName === 'Payroll' ? offlineDB.STORES.PAYROLL :
                            entityName === 'DeliveryBreadcrumbs' ? offlineDB.STORES.DELIVERY_BREADCRUMBS :
                            entityName === 'InterStoreLocation' ? offlineDB.STORES.INTER_STORE_LOCATIONS :
                            entityName === 'RxTempLogs' ? offlineDB.STORES.RX_TEMP_LOGS :
                            entityName === 'StatHoliday' ? offlineDB.STORES.STAT_HOLIDAYS :
                            entityName === 'Message' ? null : null;

          if (entityName === 'Message' && typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('messageRealtimeUpdate', {
              detail: { type, id, data }
            }));
          }

          if (storeName) {
            // CRITICAL: For RxTempLogs — only latest_reading + metadata is carried in the
            // WebSocket event. The full temperature_readings array is intentionally excluded
            // from realtime broadcasts to keep payloads small; smart refresh / offline sync
            // handles syncing the full array. Fetch the full record to save to offline DB,
            // but only dispatch latest_reading to the UI via the window event.
            if (entityName === 'RxTempLogs' && data?.id) {
              try {
                const full = await base44.entities.RxTempLogs.get(data.id);
                if (full?.id) dataToSave = full;
              } catch (_) { /* use partial data as fallback */ }
            }

            // NOTE: Full server fetch for Delivery updates is done in the background AFTER
            // the event is buffered so the UI updates immediately from the WS payload.
            // The background fetch updates IDB to the authoritative version — see below.

            // CRITICAL: For Delivery updates, merge incoming data with the existing offline record
            // to avoid wiping time window fields (delivery_time_start/end/eta) that may not be
            // included in a partial WebSocket update payload.
            // We use a per-delivery lock so two rapid WS events (e.g. encoded_polyline then
            // polyline_saved_at) don't race on the IDB read-merge-write cycle — the second
            // would otherwise read the pre-first-write record (no polyline) and overwrite it.
            if (entityName === 'Delivery' && type === 'update' && data?.id) {
              // Serialize concurrent writes for the same delivery id
              if (!window.__deliveryIdbWriteLocks) window.__deliveryIdbWriteLocks = new Map();
              const prevLock = window.__deliveryIdbWriteLocks.get(data.id) || Promise.resolve();
              let resolveLock;
              const newLock = new Promise((r) => { resolveLock = r; });
              window.__deliveryIdbWriteLocks.set(data.id, newLock);
              await prevLock; // wait for any in-progress write for this delivery to finish
              try {
                const existing = await offlineDB.getById(storeName, data.id);
                if (existing) {
                  // Preserve existing non-null fields that are ABSENT from the incoming payload.
                  // Only preserve if the field is truly not present in the update (undefined) —
                  // if it's explicitly set (even to null/''), the incoming value wins.
                  // Time window fields (delivery_time_start/end/eta) are ONLY preserved when absent
                  // so that forced updates from purgeAndRegeneratePolylines are never blocked.
                  // Fields that must NEVER be wiped by a partial WebSocket update.
                  // The WS payload often carries only the changed field (e.g. just `status`).
                  // A simple { ...existing, ...data } would zero-out anything absent from
                  // the incoming payload if the incoming value is falsy/absent.
                  // We restore from the existing IDB record when the field is truly absent
                  // (undefined) from the incoming payload AND has a non-falsy value locally.
                  const PRESERVE_FIELDS = [
                    // Assignment — store_id, patient_id, driver_id, company_id
                    // CRITICAL: A partial WS payload that omits these must NOT wipe the
                    // known value from the existing IDB record. Without store_id the
                    // dashboard city-scoped snapshot silently drops the delivery and the
                    // Add To Route staged list falls back to a (wrong) parent pickup store.
                    'store_id', 'patient_id', 'driver_id', 'company_id',
                    // Status (prevent stale 'pending' overwriting local 'in_transit')
                    'status',
                    // Route / polyline
                    'encoded_polyline', 'transport_mode', 'estimated_distance_km',
                    'estimated_duration_minutes', 'first_leg_origin_lat', 'first_leg_origin_lng',
                    'polyline_saved_at', 'PolylineUpdated', 'travel_dist',
                    // Time windows
                    'delivery_time_start', 'delivery_time_end', 'delivery_time_eta',
                    // Sequencing
                    'stop_order', 'isNextDelivery', 'next_flag_owner',
                    // Route-commit marker (single-broadcast design Oct 13 2026)
                    'route_commit_at', 'route_commit_count', 'route_commit_ids',
                    // Identity
                    'puid', 'stop_id', 'delivery_id', 'tracking_number',
                    // Inter-store
                    '_interstore_source_id', '_interstore_source_name',
                    '_interstore_dest_id', '_interstore_dest_name',
                    // Cycling
                    'is_cycling_marker', 'cycling_latitude', 'cycling_longitude', 'cycling_location_id', 'cycling_location_name',
                    // Patient-denormalized (sent only on create, not on every update)
                    'patient_name', 'patient_phone', 'delivery_instructions', 'unit_number',
                    // COD
                    'cod_total_amount_required', 'cod_payments',
                    'cod_card_spend_at', 'cod_card_spend_expected', 'cod_returned_at', 'cod_retried_at', 'cod_retry_delivery_id', 'cod_retried_amount', 'returned_at', 'retried_at', 'retry_delivery_id',
                    'cod_refund_requested', 'cod_refund_requested_at', 'cod_refund_requested_by_name',
                    'cod_refunded_at', 'cod_refunded_amount', 'cod_refunded_tender',
                    // Care Pro's
                    'cp_envelopes',
                    // Proof
                    'signature_image_url', 'proof_photo_urls', 'barcode_values', 'receipt_barcode_values',
                  ];
                  // CRITICAL: Use dataToSave (which is now the FULL server record, not the
                  // partial WS payload) as the merge base. This ensures every field from the
                  // server's authoritative record is written to IDB.
                  const mergeSource = dataToSave || data;
                  const merged = { ...existing, ...mergeSource };

                  // CRITICAL: Fields that must NEVER be regressed by a stale WS echo.
                  // If the incoming value is null/undefined/empty but the existing IDB
                  // record has a real value, preserve the existing value. This prevents
                  // a pre-optimization WS echo (e.g. from updateDeliveryLocal writing
                  // delivery_notes before the coordinator has set stop_order) from wiping
                  // stop_order/tracking_number/encoded_polyline that were written later.
                  const STRICT_PRESERVE_FIELDS = new Set([
                    'stop_order', 'tracking_number', 'encoded_polyline',
                    'estimated_distance_km', 'estimated_duration_minutes',
                    'polyline_saved_at', 'transport_mode', 'travel_dist',
                    // Arrival gating (Oct 8 2026): a stale WS echo or background fetch
                    // whose server record predates the local arrival write (offline /
                    // in-flight server write) carries a BLANK arrival_time and wiped the
                    // locally recorded one — the Complete button then stayed gated at a
                    // stop the driver was parked at. Ratchet: existing non-empty
                    // arrival_time always beats an incoming empty one. No flow clears
                    // arrival_time on an existing record (retry creates a NEW record).
                    'arrival_time',
                  ]);

                  // Stamp pending→in_transit transitions so the ratchet below only
                  // protects freshly-accepted stops, not forever.
                  if (merged?.status === 'in_transit' && existing?.status && existing.status !== 'in_transit') {
                    if (inTransitTransitionAt.size > 2000) inTransitTransitionAt.clear(); // leak guard
                    inTransitTransitionAt.set(data.id, Date.now());
                  }

                  // CRITICAL: Status regression guard. If the existing IDB record has
                  // status='in_transit' (just transitioned by Accept All) and the incoming
                  // WS payload or background fetch carries status='pending' (stale server
                  // data that hasn't received the status write yet), preserve 'in_transit'.
                  // TIME-BOXED (60s from the local in_transit transition) so legitimate
                  // bulk-edit resets (in_transit→pending) are not blocked forever — the
                  // old unconditional ratchet made every status reset invisible on all
                  // devices until a full app restart.
                  // ALSO skipped while the acting device holds a status lock with an
                  // explicit expected value (bulk edit symmetric lock / Accept All lock) —
                  // applyRealtimeMergeWithLockout below decides.
                  const _ratchetTs = inTransitTransitionAt.get(data.id);
                  const _withinRatchetWindow = _ratchetTs != null && (Date.now() - _ratchetTs) < IN_TRANSIT_RATCHET_WINDOW_MS;
                  if (
                    existing?.status === 'in_transit' &&
                    merged.status === 'pending' &&
                    _withinRatchetWindow &&
                    !isFieldLocked(data.id, 'status')
                  ) {
                    merged.status = 'in_transit';
                  } else if (merged.status !== 'in_transit' && merged.status !== undefined) {
                    // Record confirmed OUT of in_transit (pending accepted via bulk edit
                    // lock, en_route, terminal) — drop the stamp so the ratchet doesn't
                    // fire again for this era. Staying in in_transit keeps the stamp.
                    inTransitTransitionAt.delete(data.id);
                  }

                  // ── TERMINAL-DOWNGRADE GUARD (owner directive Oct 15 2026) ──────────
                  // Once a stop is finished locally, later websocket events or stale
                  // server data must not revert it. Blocks an ACTIVE incoming status
                  // over a locally-TERMINAL record unless the payload explicitly
                  // clears actual_delivery_time (restart signature) or a bulk-edit
                  // status lock governs the transition. Arrival time is held with it.
                  if (
                    existing &&
                    TERMINAL_STATUS_SET.has(String(existing.status || '')) &&
                    existing.actual_delivery_time &&
                    merged.status &&
                    !TERMINAL_STATUS_SET.has(String(merged.status))
                  ) {
                    const _explicitRestart =
                      ('actual_delivery_time' in data && (data.actual_delivery_time == null || data.actual_delivery_time === '')) ||
                      (mergeSource && 'actual_delivery_time' in mergeSource && (mergeSource.actual_delivery_time == null || mergeSource.actual_delivery_time === ''));
                    if (!_explicitRestart && !isFieldLocked(data.id, 'status')) {
                      merged.status = existing.status;
                      if (existing.arrival_time) merged.arrival_time = existing.arrival_time;
                    }
                  }

                  for (const field of PRESERVE_FIELDS) {
                    const inMergeSource = field in mergeSource;
                    const inData = field in data;
                    // Only restore from existing if the field is completely absent from both
                    // the WS payload AND the full server record (very rare — mainly for
                    // fields like encoded_polyline that may be stripped by server-side sanitizers)
                    if (!inMergeSource && !inData && existing[field]) {
                      merged[field] = existing[field];
                    }
                    // CRITICAL: Even if the field IS present in the incoming data, if it's
                    // null/undefined/empty AND the existing record has a non-null value AND
                    // the field is in STRICT_PRESERVE_FIELDS, keep the existing value.
                    // This handles the race where a WS echo from a pre-optimization write
                    // arrives after the optimized data is already in IDB.
                    // OWNER REPORT (Dec 16 2026): a restart DOES clear arrival_time, so
                    // the ratchet above must not put it straight back. A payload is an
                    // explicit restart when it clears actual_delivery_time while the
                    // incoming status is still active (in_transit / en_route).
                    const _clearsCompletion =
                      ('actual_delivery_time' in data && (data.actual_delivery_time == null || data.actual_delivery_time === '')) ||
                      (mergeSource && 'actual_delivery_time' in mergeSource && (mergeSource.actual_delivery_time == null || mergeSource.actual_delivery_time === ''));
                    const _activeIncoming = !!merged.status && !TERMINAL_STATUS_SET.has(String(merged.status));
                    if (field === 'arrival_time' && _clearsCompletion && _activeIncoming) continue;
                    if (STRICT_PRESERVE_FIELDS.has(field) && existing[field] != null && existing[field] !== '') {
                      const incomingVal = merged[field];
                      if (incomingVal == null || incomingVal === '' || incomingVal === 0 && field === 'stop_order') {
                        merged[field] = existing[field];
                      }
                    }
                  }

                  // CRITICAL: Apply completion lockout — suppress realtime events that would
                  // revert an optimistically-completed stop or flip isNextDelivery mid-chain.
                  const lockoutProtected = applyRealtimeMergeWithLockout(data.id, merged, existing);
                  dataToSave = lockoutProtected;
                }
              } catch (mergeErr) {
                // Non-critical — fall back to using data as-is
              } finally {
                resolveLock(); // release the per-delivery write lock
                // MEMORY LEAK FIX: Delete the resolved lock from the Map so it
                // doesn't accumulate entries for every unique delivery ID over time
                if (window.__deliveryIdbWriteLocks && window.__deliveryIdbWriteLocks.get(data.id) === newLock) {
                  window.__deliveryIdbWriteLocks.delete(data.id);
                }
              }
            }
            // CRITICAL: Merge AppUser data with existing offline record before saving.
            // IndexedDB `put` REPLACES the entire record. The WebSocket event may
            // carry only the changed fields (driver_status, location, etc.) and
            // saving a partial record would wipe fields like app_roles, user_name.
            let finalDataToSave = dataToSave;
            // CRITICAL (Sep 6 2026): Patient updates get the SAME merge protection.
            // IndexedDB `put` REPLACES the entire record. A partial WS payload (e.g. a
            // GPS update that only carries latitude/longitude/distance_from_store — see
            // patientGPSUpdater) would wipe full_name, address, phone and every other
            // PHI field from the local record, making every stop card for that patient
            // render 'Unknown'. Merge with the existing record so absent fields are
            // preserved; explicitly-set fields (even null) still win.
            if ((entityName === 'AppUser' || entityName === 'Payroll' || entityName === 'Patient') && type === 'update') {
              try {
                const existing = await offlineDB.getById(storeName, dataToSave?.id || id);
                if (existing) finalDataToSave = { ...existing, ...dataToSave };
              } catch (_) {}
            }
            // CRITICAL: Payroll WS payloads are often partial (e.g. only total_deliveries + gross_pay),
            // written by syncPayrollRecordsWithLiveData / calculateDriverPayroll. Merging with the
            // existing offline record preserves admin-edited fields (driver_notes, deductions array,
            // bonus_pay, paid_amount, app_fee_amount, admin_notes) that are NOT in the WS payload.
            if (entityName === 'Payroll' && type === 'update' && finalDataToSave?.id) {
              dataToSave = finalDataToSave;
            }

            // Pending local fields win over stale server/WebSocket payloads until
            // their durable queue entry is successfully replayed.
            if (['Delivery', 'Patient', 'AppUser'].includes(entityName) && finalDataToSave?.id) {
              const protectedRows = await applyPendingEntityMutations({
                entityName,
                serverRows: [finalDataToSave],
                storeName,
              });
              const protectedRecord = protectedRows.find((row) => row?.id === finalDataToSave.id);
              if (!protectedRecord) return;
              finalDataToSave = protectedRecord;
              dataToSave = protectedRecord;
            }

            await offlineDB.save(storeName, finalDataToSave);
            const savedLabel = entityName === 'Patient'
              ? (data?.full_name || data?.id || 'Patient')
              : entityName === 'AppUser'
                ? (data?.user_name || data?.full_name || data?.email || data?.id || 'AppUser')
                : entityName;
            console.log(`💾 [RealtimeSync] [${rsTime()}] Saved ${savedLabel} to offline DB - changed: ${changedFields.join(', ')}`);

            // ── CACHE INVALIDATION: Update in-memory caches in-place ──
            // With full-record WS broadcasts, the incoming data is authoritative.
            // We update the in-memory cache immediately so the UI dispatch in
            // flushBuffered reads fresh data, not stale snapshots that would
            // cause momentary reversion of stop_order, isNextDelivery, status, etc.
            if (finalDataToSave?.id && typeof window !== 'undefined') {
              if (entityName === 'Delivery' && Array.isArray(window.__appDeliveries)) {
                const idx = window.__appDeliveries.findIndex(d => d?.id === finalDataToSave.id);
                if (idx !== -1) {
                  window.__appDeliveries[idx] = finalDataToSave;
                } else if (!isDeleted(finalDataToSave.id)) {
                  window.__appDeliveries.push(finalDataToSave);
                }
              }
              if (entityName === 'Patient' && Array.isArray(window.__appPatients)) {
                const idx = window.__appPatients.findIndex(p => p?.id === finalDataToSave.id);
                if (idx !== -1) {
                  window.__appPatients[idx] = finalDataToSave;
                } else {
                  window.__appPatients.push(finalDataToSave);
                }
              }
              // AppUser cache invalidation — same pattern as Deliveries/Patients.
              // Without this, AppDataContext.flushRealtimeBatch (120ms after the WS event)
              // reads from appUsersRef.current which is updated by useEffect AFTER paint,
              // so it can build nextAppUsers from stale state and call setAppUsers with a
              // full replacement that reverts location/status changes from the previous event.
              if (entityName === 'AppUser' && Array.isArray(window.__appUsers)) {
                const idx = window.__appUsers.findIndex(u => u?.id === finalDataToSave.id);
                if (idx !== -1) {
                  window.__appUsers[idx] = finalDataToSave;
                } else {
                  window.__appUsers.push(finalDataToSave);
                }
              }
            }
          }

          // PATIENT DATA SINK: For new deliveries only, silently save the patient to offline DB.
          // Do NOT bufferEvent — that would re-trigger patientsUpdated and cause a feedback loop.
          if (entityName === 'Delivery' && type === 'create' && data?.patient_id) {
            try {
              const existing = await offlineDB.getById(offlineDB.STORES.PATIENTS, data.patient_id);
              if (!existing) {
                const patient = await base44.entities.Patient.get(data.patient_id);
                if (patient?.id) {
                  await offlineDB.save(offlineDB.STORES.PATIENTS, patient);
                  console.log(`💾 [RealtimeSync] [${rsTime()}] Patient sink: saved patient "${patient.full_name}" for new delivery ${data.id}`);
                }
              }
            } catch (patientErr) {
              console.warn(`⚠️ [RealtimeSync] [${rsTime()}] Patient sink fetch failed for patient_id ${data.patient_id}:`, patientErr.message);
            }
          }
        } else if (type === 'delete') {
          const storeName = entityName === 'AppUser' ? offlineDB.STORES.APP_USERS :
                            entityName === 'Delivery' ? offlineDB.STORES.DELIVERIES :
                            entityName === 'Patient' ? offlineDB.STORES.PATIENTS :
                            entityName === 'Payroll' ? offlineDB.STORES.PAYROLL :
                            entityName === 'DeliveryBreadcrumbs' ? offlineDB.STORES.DELIVERY_BREADCRUMBS :
                            entityName === 'InterStoreLocation' ? offlineDB.STORES.INTER_STORE_LOCATIONS :
                            entityName === 'RxTempLogs' ? offlineDB.STORES.RX_TEMP_LOGS :
                            entityName === 'StatHoliday' ? offlineDB.STORES.STAT_HOLIDAYS :
                            null;

          if (storeName) {
            await offlineDB.deleteRecord(storeName, id);
            // CRITICAL: Register the delete so no subsequent WS create/update or
            // cache merge can resurrect this delivery on this device.
            if (entityName === 'Delivery') {
              markDeleted(id, data);
            }
            const deletedLabel = entityName === 'Patient' ? (data?.full_name || id) : id;
            console.log(`💾 [RealtimeSync] [${rsTime()}] Deleted ${entityName} from offline DB: ${deletedLabel}`);
          }
        }
      } catch (offlineError) {
        console.warn(`⚠️ [RealtimeSync] [${rsTime()}] Failed to update offline DB for ${entityName}:`, offlineError.message);
      }
      
      // isRemoteUpdate controls whether remote devices dispatch deliveriesUpdated.
      // For 'update' events: use the updated_by_name field to detect same-user writes.
      // For 'create' and 'delete' events: ALWAYS treat as remote — the triggering device
      // already applied optimistic state; all other devices (including other sessions of
      // the same account) need the WS echo to update their IDB snapshot and UI.
      let isRemoteUpdate;
      if (type === 'update') {
        // CRITICAL: When updated_by_name is missing from the WS payload, we CANNOT
        // determine the sender. The previous logic fell back to the local session
        // username (updatedBy), which made EVERY receiving device think it originated
        // the event — silently suppressing the UI update via the allFromLocalDevice
        // check in flushBuffered. Default to true (remote) when the sender is unknown.
        const senderName = data?.updated_by_name || data?.updatedBy;
        if (!senderName) {
          isRemoteUpdate = true;  // Unknown sender — treat as remote to ensure UI updates
        } else {
          isRemoteUpdate = senderName !== currentUserName;
        }
      } else {
        // create / delete — always propagate to all devices
        isRemoteUpdate = true;
      }

      // CRITICAL: For Delivery/Payroll updates, use the merged dataToSave (which preserves
      // fields missing from the partial WS payload) so the toast and buffer always show the
      // full record. Without this, a partial Payroll WS event broadcasts a record missing
      // driver_notes/deductions, which then overrides the page's freshly-fetched server data.
      const bufferData = ((entityName === 'Delivery' || entityName === 'Payroll') && type === 'update' && dataToSave && dataToSave !== data)
        ? dataToSave
        : data;

      // CRITICAL: If encoded_polyline is present in the merged dataToSave but was NOT in the
      // raw incoming payload (it was preserved from IDB), changedFields won't include it —
      // causing hasPolylineUpdates to be false and the UI broadcast to be suppressed on
      // receiving devices. Force it into changedFields whenever the merged record carries it.
      let effectiveChangedFields = changedFields;
      if (
        entityName === 'Delivery' &&
        type === 'update' &&
        dataToSave?.encoded_polyline &&
        !changedFields.includes('encoded_polyline')
      ) {
        // Check if the raw incoming payload explicitly had encoded_polyline — if it did,
        // changedFields already includes it. If it didn't (preserved from IDB), add it now
        // so downstream hasPolylineUpdates detection fires correctly on all devices.
        if (data?.encoded_polyline || dataToSave.encoded_polyline !== data?.encoded_polyline) {
          effectiveChangedFields = [...changedFields, 'encoded_polyline'];
          console.log(`🔀 [RealtimeSync] [${rsTime()}] Injected encoded_polyline into changedFields for delivery ${id} — was preserved from IDB merge`);
        }
      }

      // Buffer notifications to debounce UI updates — fires IMMEDIATELY with WS payload
      bufferEvent(entityName, { entityType: entityName, eventType: type, data: bufferData, id, updatedBy, changedFields: effectiveChangedFields });

      // Background full-record fetch intentionally removed.
      // The WS payload is already merged with the existing IDB record above (PRESERVE_FIELDS + STRICT_PRESERVE_FIELDS),
      // so a redundant Delivery.get() round-trip is not needed and was the primary source of
      // lag on receiving devices (extra network call + second IDB write + second UI reconciliation).
    };

    activeSubscriptions.set(entityName, unsubscribe);
  } catch (error) {
    console.error(`❌ [RealtimeSync] [${rsTime()}] Failed to subscribe to ${entityName}:`, error);
  }
};

/**
 * Connect to real-time sync
 */
export const connect = () => {
  console.log(`🔗 [RealtimeSync] [${rsTime()}] Connecting to WebSocket...`);
  
  try {
    // Subscribe to key entities
    subscribeToEntity('Delivery');
    subscribeToEntity('Patient');
    subscribeToEntity('AppUser');
    // Duty-time parity across devices (owner report Oct 30 2026)
    subscribeToEntity('DriverDailyActivity');
    subscribeToEntity('Payroll');
    subscribeToEntity('Message');
    subscribeToEntity('GoogleAPILog');
    subscribeToEntity('AppSettings');
    subscribeToEntity('Store');
    // ROLE GATE: Pure dispatchers never subscribe to DeliveryBreadcrumbs — their
    // dashboard has no breadcrumb viewer, and the per-ping IDB write + log line
    // + bufferEvent flow was the source of the renderer memory exhaustion on
    // Android/PWA. Drivers/admins subscribe and filter in-band (see isBreadcrumbRelevant).
    if (!isPureDispatcherUser()) {
      subscribeToEntity('DeliveryBreadcrumbs');
    } else {
      console.log(`🚫 [RealtimeSync] [${rsTime()}] Pure dispatcher — skipping DeliveryBreadcrumbs subscription`);
    }
    subscribeToEntity('InterStoreLocation');
    subscribeToEntity('TileCoverage');
    if (!TEMP_MONITORING_DISABLED) subscribeToEntity('RxTempLogs'); // Oct 19 2026 kill switch — no temp-log WS reads/writes
    subscribeToEntity('StatHoliday');

    // Instantly cascade Patient changes to related Deliveries in OFFLINE DB + UI
    // Guard: only register this listener ONCE across all connect() calls.
    if (!window.__realtimePatientCascadeRegistered) {
      window.__realtimePatientCascadeRegistered = true;
      window.addEventListener('realtimeUpdate_Patient', async (e) => {
        try {
          const { data, changedFields } = e.detail || {};
          if (!data?.id) return;

          const patch = {
            patient_name: data.full_name || null,
            patient_phone: data.phone || null,
            unit_number: data.unit_number || null,
            delivery_instructions: data.notes || null,
            mailbox_ok: !!data.mailbox_ok,
            call_upon_arrival: !!data.call_upon_arrival,
            ring_bell: data.dont_ring_bell ? false : (typeof data.ring_bell === 'boolean' ? data.ring_bell : true),
            dont_ring_bell: !!data.dont_ring_bell,
            back_door: !!data.back_door,
            // CRITICAL: Only cascade patient time_window fields to the delivery's dedicated
            // time_window fields — NOT to delivery_time_start/end. Those are owned by the
            // dispatcher/optimizer and must not be overwritten by patient record changes.
            // Overwriting delivery_time_start would revert the "now + 5 min" value set by
            // handleStatusUpdate when a stop is accepted, causing the optimizer to re-fire
            // and the complete button to appear to hang or restart.
            ...(data.time_window_start !== undefined ? { time_window_start: data.time_window_start || '' } : {}),
            ...(data.time_window_end !== undefined ? { time_window_end: data.time_window_end || '' } : {}),
          };

          const { offlineDB } = await import('./offlineDatabase');
          const allDeliveries = await offlineDB.getDeliveriesByDateRange(edmontonTodayKey(), '9999-12-31');
          const activeStatuses = new Set(['pending','en_route','in_transit']);
          const toUpdate = (allDeliveries || []).filter(d => d?.patient_id === data.id && activeStatuses.has(d?.status || 'pending') && d?.delivery_date >= edmontonTodayKey());

          if (toUpdate.length === 0) return;

          const patched = toUpdate
            .map(d => ({ ...d, ...patch }))
            .filter((delivery, index) => JSON.stringify(toUpdate[index]) !== JSON.stringify({ ...toUpdate[index], ...patch }));
          if (patched.length === 0) return;
          await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, patched);

          patched.forEach(d => {
            try { broadcastMutation('Delivery', 'update', d.id, d); } catch {}
          });

          await offlineDB.updateSyncStatus('Patient', { status: 'synced' });
          await offlineDB.updateSyncStatus('Delivery', { status: 'synced' });
          window.dispatchEvent(new CustomEvent('softRefreshDeliveries', { detail: { reason: 'patient_update_cascade', patientId: data.id, changedFields } }));
        } catch (err) {
          console.warn(`⚠️ [RealtimeSync] [${rsTime()}] Local cascade on Patient update failed:`, err?.message);
        }
      });
    }

    isConnected = true;
    reconnectAttempts = 0;
    console.log(`✅ [RealtimeSync] [${rsTime()}] WebSocket connected`);
  } catch (error) {
    const weak = isWeakNetwork();
    const logFn = weak ? console.warn : console.error;
    logFn(
      `${weak ? '⚠️' : '❌'} [RealtimeSync] [${rsTime()}] Connection failed${weak ? ' (weak/absent network — socket drop expected, retrying)' : ''}:`,
      error
    );
    isConnected = false;
    attemptReconnect();
  }
};

/**
 * Disconnect from real-time sync
 */
export const disconnect = () => {
  console.log(`🔌 [RealtimeSync] [${rsTime()}] Disconnecting from WebSocket...`);
  
  activeSubscriptions.forEach((unsubscribe, entityName) => {
    try {
      unsubscribe();
      window.__realtimeSyncSubscribed?.delete(entityName);
      console.log(`✅ [RealtimeSync] [${rsTime()}] Unsubscribed from ${entityName}`);
    } catch (error) {
      console.error(`❌ [RealtimeSync] [${rsTime()}] Error unsubscribing from ${entityName}:`, error);
    }
  });

  activeSubscriptions.clear();
  isConnected = false;
};

/**
 * Attempt reconnection with exponential backoff
 */
let _reconnectTimer = null;
let _onlineListenerAttached = false;

// A dropped socket on a weak link must not give up for the rest of the session
// (the old code stopped after 5 attempts and left the device without realtime
// until a manual reload). Past the fast-attempt budget we keep retrying at a
// slow, capped interval, and an `online` event snaps us straight back.
const SLOW_RECONNECT_MS = 60000;
const MAX_BACKOFF_MS = 60000;

const attachOnlineRecovery = () => {
  if (_onlineListenerAttached || typeof window === 'undefined') return;
  _onlineListenerAttached = true;
  window.addEventListener('online', () => {
    if (isConnected) return;
    console.log(`🔄 [RealtimeSync] [${rsTime()}] Network back online — reconnecting now`);
    reconnectAttempts = 0;
    if (_reconnectTimer) { clearTimeout(_reconnectTimer); _reconnectTimer = null; }
    attemptReconnect(true);
  });
};

const attemptReconnect = (immediate = false) => {
  attachOnlineRecovery();

  const overBudget = reconnectAttempts >= MAX_RECONNECT_ATTEMPTS;
  reconnectAttempts++;

  // Exponential backoff with ±25% jitter, capped. Jitter stops every device on
  // a store network from hammering the socket endpoint in lockstep after an
  // outage.
  const baseMs = overBudget ? SLOW_RECONNECT_MS : Math.min(Math.pow(2, Math.min(reconnectAttempts, 6)) * 1000, MAX_BACKOFF_MS);
  const backoffMs = immediate ? 0 : Math.round(baseMs * (0.75 + Math.random() * 0.5));

  if (overBudget) {
    console.warn(`⚠️ [RealtimeSync] [${rsTime()}] Reconnect budget spent — retrying every ~${Math.round(SLOW_RECONNECT_MS / 1000)}s`);
  } else {
    console.log(`🔄 [RealtimeSync] [${rsTime()}] Reconnecting in ${backoffMs}ms (attempt ${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})`);
  }

  if (_reconnectTimer) clearTimeout(_reconnectTimer);
  _reconnectTimer = setTimeout(() => {
    _reconnectTimer = null;
    if (isConnected) return;
    connect();
  }, backoffMs);
};

/**
 * Check if connected
 */
export const isConnectedStatus = () => isConnected;

// ── WebSocket HEALTH signal (owner report Oct 29 2026) ───────────────────────
// "Shouldn't websockets be covering most of this?" — they already do for live
// data, but every periodic timer puller (smart refresh cycles, delta syncs)
// kept pulling the SAME rows the socket had just delivered, on every device.
// Every incoming record stamps this, so pullers can stand down while the
// socket is demonstrably live.
let _lastRealtimeEventAt = 0;
export const stampRealtimeEvent = () => { _lastRealtimeEventAt = Date.now(); };
export const getLastRealtimeEventAt = () => _lastRealtimeEventAt;
export const isRealtimeHealthy = (maxAgeMs = 120000) =>
  isConnected && _lastRealtimeEventAt > 0 && (Date.now() - _lastRealtimeEventAt) <= maxAgeMs;

/**
 * Get connection status
 */
export const getStatus = () => ({
  connected: isConnected,
  activeSubscriptions: Array.from(activeSubscriptions.keys()),
  reconnectAttempts
});

/**
 * Force reconnect
 */
export const reconnect = () => {
  console.log(`🔄 [RealtimeSync] [${rsTime()}] Force reconnecting...`);
  disconnect();
  reconnectAttempts = 0;
  connect();
};

/**
 * Subscribe to real-time updates
 */
export const subscribeToRealtime = (callback) => {
  listeners.add(callback);
  return () => listeners.delete(callback);
};

/**
 * Broadcast a local mutation
 */
export const broadcastMutation = async (entity, action, id, data, ids = null) => {
  const deliveryLabel = data?.patient_name || data?.full_name || data?.patient_id || data?.delivery_id || data?.tracking_number;
  const displayId = entity === 'Patient'
    ? (data?.full_name || id || (ids ? ids.length + ' ids' : ''))
    : entity === 'Delivery'
      ? (deliveryLabel || id || (ids ? ids.length + ' ids' : ''))
      : (id || (ids ? ids.length + ' ids' : ''));
  console.log(`📡 [RealtimeSync] [${rsTime()}] Broadcasting ${entity} ${action}: ${displayId}`);

  let broadcastData = data;

  try {
    const storeName = entity === 'AppUser' ? offlineDB.STORES.APP_USERS :
      entity === 'Delivery' ? offlineDB.STORES.DELIVERIES :
      entity === 'Patient' ? offlineDB.STORES.PATIENTS :
      entity === 'Payroll' ? offlineDB.STORES.PAYROLL :
      entity === 'Store' ? offlineDB.STORES.STORES :
      null;

    if (storeName) {
      if ((action === 'create' || action === 'update') && data) {
        // Track local Delivery writes/deletes so the WS self-echo can be suppressed.
        // Covers create, update AND delete — each action generates a WS echo that would
        // otherwise cause duplicates (create) or resurrect deleted records (delete).
        if (entity === 'Delivery' && id) {
          if (!window.__localDeliveryWrites) window.__localDeliveryWrites = new Map();
          // CRITICAL: Only set if no extended-expiry suppression is already active.
          // Accept All sets a future expiry (Date.now() + 120s). If broadcastMutation
          // overwrites that with Date.now() (legacy TTL), suppression drops to 15s
          // and WS echoes slip through while the server still has stale 'pending' status.
          const _existingTs = window.__localDeliveryWrites.get(id);
          const _isExtended = _existingTs != null && _existingTs > Date.now() + 1000;
          if (!_isExtended) window.__localDeliveryWrites.set(id, Date.now());
        }
        // Track local Patient writes so the WS self-echo can be suppressed.
        // Full-record writes mean the echo carries the same data we just saved —
        // suppressing it prevents the flushBuffered fullReplacement from clobbering UI.
        if (entity === 'Patient' && id) {
          if (!window.__localPatientWrites) window.__localPatientWrites = new Map();
          window.__localPatientWrites.set(id, Date.now());
        }
        // ── FULL-RECORD ENRICHMENT (Delivery & Patient) ──
        // broadcastMutation may be called with a partial payload (e.g. only delivery_time_eta).
        // To guarantee receiving devices get ALL fields, we enrich the payload with the full
        // record from IDB before broadcasting. For Delivery, we strip encoded_polyline (sent
        // separately via dedicated WS events) to keep the payload small. The IDB merge on the
        // receiving side naturally preserves the existing polyline when absent from the payload.
        //
        // For AppUser/Payroll: partial payloads are merged with existing IDB records (same as
        // before) to prevent replacing the full record with a partial one via IndexedDB `put`.
        let dataToSave = data;
        if (id && (entity === 'Delivery' || entity === 'Patient' || entity === 'AppUser' || entity === 'Payroll')) {
          try {
            const existing = await offlineDB.getById(storeName, id);
            if (existing) {
              // Merge partial data onto full existing record — this is the authoritative update.
              const enriched = { ...existing, ...data };
              // For Delivery: strip encoded_polyline from the broadcast payload (sent separately).
              // Keep it in dataToSave so the local IDB record retains its polyline.
              dataToSave = enriched;
              if (entity === 'Delivery') {
                const { encoded_polyline: _ep, ...withoutPolyline } = enriched;
                broadcastData = withoutPolyline;
              } else {
                broadcastData = enriched;
              }
            }
          } catch (_) {}
        }
        await offlineDB.save(storeName, dataToSave);
        const broadcastSavedLabel = entity === 'Patient' ? (data?.full_name || id) : id;
        console.log(`💾 [RealtimeSync] [${rsTime()}] Broadcast saved ${entity} to offline DB: ${broadcastSavedLabel}`);
      } else if (action === 'delete' && id) {
        // Track local Delivery deletes so the WS self-echo can be suppressed.
        if (entity === 'Delivery') {
          if (!window.__localDeliveryWrites) window.__localDeliveryWrites = new Map();
          const _existingDelTs = window.__localDeliveryWrites.get(id);
          const _isExtendedDel = _existingDelTs != null && _existingDelTs > Date.now() + 1000;
          if (!_isExtendedDel) window.__localDeliveryWrites.set(id, Date.now());
        }
        await offlineDB.deleteRecord(storeName, id);
        const broadcastDeletedLabel = entity === 'Patient' ? (data?.full_name || id) : id;
        console.log(`💾 [RealtimeSync] [${rsTime()}] Broadcast deleted ${entity} from offline DB: ${broadcastDeletedLabel}`);
      }
    }
  } catch (error) {
    console.warn(`⚠️ [RealtimeSync] [${rsTime()}] Broadcast offline DB sync failed for ${entity}:`, error.message);
  }

  // Dispatch to all listeners (using enriched broadcastData — full record minus polyline)
  listeners.forEach(callback => {
    try {
      callback({
        entityType: entity,
        entity,
        eventType: action,
        type: action,
        data: broadcastData,
        id,
        ids
      });
    } catch (error) {
      console.error(`❌ [RealtimeSync] [${rsTime()}] Broadcast listener error:`, error);
    }
  });

  // Dispatch custom event
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(`realtimeUpdate_${entity}`, {
      detail: { type: action, id, ids, data: broadcastData }
    }));

    if (entity === 'Delivery') {
      // For create/update: dispatch deliveriesUpdated immediately so the local device
      // doesn't wait for the WebSocket echo to see its own changes reflected in the UI.
      if ((action === 'create' || action === 'update') && broadcastData) {
        const localDeliveries = window.__appDeliveries;
        const base = Array.isArray(localDeliveries) ? localDeliveries : [];
        const snapshotMap = new Map(base.map(d => [d.id, d]));
        const existing = snapshotMap.get(broadcastData.id);
        // CRITICAL: Only add to cache if not in the deleted registry.
        // A local mutation for a deleted delivery should not resurrect it in the cache.
        if (isDeleted(broadcastData.id)) {
          console.log(`🛡️ [RealtimeSync] Skipping broadcast cache update for deleted delivery ${broadcastData.id}`);
        } else {
          snapshotMap.set(broadcastData.id, existing ? { ...existing, ...broadcastData } : broadcastData);
        }
        const mergedDeliveries = filterDeleted(Array.from(snapshotMap.values()));
        window.__appDeliveries = mergedDeliveries;
        const selectedDate = window.__appSelectedDate || localStorage.getItem('global_selected_date') || localStorage.getItem('app_selectedDate');
        window.dispatchEvent(new CustomEvent('deliveriesUpdated', {
          detail: {
            deliveries: mergedDeliveries,
            freshDeliveries: mergedDeliveries,
            immediate: true,
            deliveryDate: selectedDate,
            triggeredBy: 'localMutationBroadcast',
            source: 'local_mutation',
            fromRealtime: false,
            fullReplacement: false,
            skipMapPhaseOneRefresh: true,
            preserveLocalState: true,
            skipDriverLocationRefresh: true,
          }
        }));
      }

      // CRITICAL: For delete/batch_delete — remove from window.__appDeliveries immediately
      // so any subsequent IDB read (e.g. for fullReplacementData in flushBuffered) that
      // references in-memory state doesn't resurrect the just-deleted record.
      if (action === 'delete' && id) {
        const localDeliveries = window.__appDeliveries;
        if (Array.isArray(localDeliveries)) {
          window.__appDeliveries = localDeliveries.filter(d => d?.id !== id);
        }
      }
      if (action === 'batch_delete' && Array.isArray(ids) && ids.length > 0) {
        const deletedSet = new Set(ids);
        const localDeliveries = window.__appDeliveries;
        if (Array.isArray(localDeliveries)) {
          window.__appDeliveries = localDeliveries.filter(d => !deletedSet.has(d?.id));
        }
      }

      const shouldDispatchLocalDeliveryEvent = action === 'delete' || action === 'batch_delete';
      if (action === 'delete') {
        window.dispatchEvent(new CustomEvent('offlineDeliveriesDeleted', {
          detail: { deletedIds: [id] }
        }));
        if (data?.status === 'in_transit' || data?.status === 'en_route') {
          window.dispatchEvent(new CustomEvent('deliveryDeletedWhileActive', {
            detail: {
              source: 'realtimeBroadcast',
              deliveryId: id,
              driverId: data?.driver_id,
              deliveryDate: data?.delivery_date
            }
          }));
        }
      }
      if (action === 'batch_delete') {
        window.dispatchEvent(new CustomEvent('offlineDeliveriesDeleted', {
          detail: { deletedIds: ids || [] }
        }));
        const deletedDeliveries = Array.isArray(data) ? data : [];
        if (deletedDeliveries.some((delivery) => delivery?.status === 'in_transit' || delivery?.status === 'en_route')) {
          window.dispatchEvent(new CustomEvent('deliveryDeletedWhileActive', {
            detail: {
              source: 'realtimeBroadcastBatch',
              deletedIds: ids || [],
              driverId: deletedDeliveries.find((delivery) => delivery?.driver_id)?.driver_id,
              deliveryDate: deletedDeliveries.find((delivery) => delivery?.delivery_date)?.delivery_date
            }
          }));
        }
      }
      if (shouldDispatchLocalDeliveryEvent) {
        window.dispatchEvent(new CustomEvent('deliveriesUpdated', {
          detail: {
            deliveryId: id,
            deletedId: action === 'delete' ? id : undefined,
            deletedIds: action === 'batch_delete' ? ids : action === 'delete' ? [id] : undefined,
            deliveryDate: data?.delivery_date,
            driverId: data?.driver_id,
            deletedDelivery: action === 'delete' ? data : undefined,
            freshDeliveries: action === 'delete' ? undefined : data ? [data] : undefined,
            triggeredBy: 'realtimeBroadcast',
            source: 'realtime_sync',
            fromRealtime: true,
            preserveLocalState: true,
            skipDriverLocationRefresh: true
          }
        }));
      }
    }

    if (entity === 'AppUser') {
      window.dispatchEvent(new CustomEvent('appUsersUpdated', {
        detail: {
          appUsers: broadcastData ? [broadcastData] : undefined,
          deletedId: action === 'delete' ? id : undefined,
          singleUpdate: broadcastData,
          fromRealtime: true
        }
      }));
      // CRITICAL: Do NOT dispatch driverLocationsUpdated from broadcastMutation for AppUser.
      // This function is called by locationTrackerBroadcast on the PRIMARY device after
      // writing to the server. The WebSocket subscription in subscribeToEntity('AppUser')
      // already dispatches driverLocationsUpdated for SECONDARY devices when the WS event
      // arrives. Dispatching it here as well causes the primary device to also move its own
      // shared marker, and secondary devices receive the event twice (once from this call
      // via the module event, and again from the incoming WS subscription).
      // The shared marker on ALL devices must only be driven by the WebSocket path.
    }

    if (entity === 'Patient') {
      window.dispatchEvent(new CustomEvent('patientsUpdated', {
        detail: {
          patients: broadcastData ? [broadcastData] : undefined,
          deletedId: action === 'delete' ? id : undefined,
          deletedIds: action === 'delete' ? [id] : [],
          fromRealtime: true
        }
      }));
    }

    if (entity === 'Store' && broadcastData) {
      window.dispatchEvent(new CustomEvent('storeUpdated', {
        detail: { storeId: id, updatedStore: broadcastData, fromRealtime: true }
      }));
    }

    if (entity === 'Payroll') {
      window.dispatchEvent(new CustomEvent('payrollUpdated', {
        detail: {
          payrollRecord: broadcastData,
          payrollRecords: broadcastData ? [broadcastData] : undefined,
          deletedId: action === 'delete' ? id : undefined,
          fromRealtime: true
        }
      }));
    }

  }

  return true;
};

// Export singleton instance
export const realtimeSync = {
  connect,
  disconnect,
  isConnected: isConnectedStatus,
  getStatus,
  reconnect,
  subscribe: subscribeToRealtime,
  broadcast: broadcastMutation,
  setSelectedDriver,
  setOverlayDriver,
  getSelectedDriverId,
  getOverlayDriverId
};

export default realtimeSync;