import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getInterStoreLocationSync, isInterStoreDelivery } from '@/components/utils/interStoreDisplayName';
import { toast } from 'sonner';
import { getCurrentDriverLocation, getNearbyModeStops } from '@/components/dashboard/modeButtonHelpers';
import { getWinterModeSettings, isWinterModeEnabledSync } from '@/components/utils/winterModeSettings';

// OWNER RULE (Dec 9 2026): "for the cycling route when winter mode is on let's change the
// default radius from its current down to less than 1 km for the stops that get Auto
// checked on the cycling route stop selector dialog." A bike loop in ice and snow is a much
// shorter walk than a summer ride, so the auto-checked set shrinks from 3 km to 0.75 km.
// Only the PRE-SELECTION shrinks: the dialog still lists every stop inside the 50 km mode
// window, so the driver can tick anything farther out by hand.
const AUTO_CHECK_RADIUS_KM = 3;
const WINTER_AUTO_CHECK_RADIUS_KM = 0.75;
import { updatePreferredTravelMode } from '@/components/dashboard/travelModeHelpers';
import { useAppData } from '@/components/utils/AppDataContext';
import { base44 } from '@/api/base44Client';
import { lockDeliveryFields } from '@/components/utils/completionLockout';
import { haversineKm as geoHaversineKm } from '@/components/utils/geoUtils';
import { format } from 'date-fns';
import { edmontonTodayKey } from '@/components/utils/albertaTime';

// ── Haversine crow-flies distance (km) ────────────────────────────────────────
// Consolidated into geoUtils — identical math, single source of truth.
const haversineKm = (lat1, lon1, lat2, lon2) => geoHaversineKm(lat1, lon1, lat2, lon2);

export default function useModeRouteDialog({
  currentUser,
  appUsers,
  driverLocation,
  deliveriesWithStopOrder,
  patients,
  stores,
  setPreferredTravelMode,
  selectedDate,
}) {
  const { applyDeliveryChangesLocally } = useAppData();

  const [modeDialogOpen, setModeDialogOpen] = useState(false);
  const [selectedModeStopIds, setSelectedModeStopIds] = useState([]);
  const [returnToCurrentLocation, setReturnToCurrentLocation] = useState(false);
  const [isOptimizingModeRoute, setIsOptimizingModeRoute] = useState(false);

  const currentModeLocation = useMemo(() => getCurrentDriverLocation({
    currentUser,
    appUsers,
    driverLocation,
  }), [currentUser, appUsers, driverLocation]);

  // Resolve cycling start marker coordinates for distance calculation
  const cyclingStartLocation = useMemo(() => {
    // Canonical identifier: delivery_notes === 'Cycling Route Start' (exact string).
    // IMPORTANT: When multiple cycling routes exist on the same day (e.g. one completed earlier,
    // one active now), prefer the non-completed/non-failed marker so we measure distances
    // from the *active* cycling start point, not the already-finished one.
    const DONE = new Set(['completed', 'failed', 'cancelled']);
    const isStartMarker = (d) =>
      d?.is_cycling_marker && (
        d.delivery_notes === 'Cycling Route Start' ||
        (d.delivery_notes || '').toLowerCase().includes('start')
      );
    // First pass: active (not done) start marker
    let startMarker = deliveriesWithStopOrder.find(
      (d) => isStartMarker(d) && !DONE.has(d.status)
    );
    // Fallback: any start marker (e.g. if somehow all are completed)
    if (!startMarker) {
      startMarker = deliveriesWithStopOrder.find(isStartMarker);
    }
    if (startMarker?.cycling_latitude && startMarker?.cycling_longitude) {
      return { latitude: Number(startMarker.cycling_latitude), longitude: Number(startMarker.cycling_longitude) };
    }
    return null;
  }, [deliveriesWithStopOrder]);

  const nearbyModeStops = useMemo(() => getNearbyModeStops({
    deliveries: deliveriesWithStopOrder,
    patients,
    stores,
    currentLocation: currentModeLocation,
    cyclingStartLocation,
    radiusKm: 50,
  }), [deliveriesWithStopOrder, patients, stores, currentModeLocation, cyclingStartLocation]);

  // Keep the winter-mode cache warm so the auto-check radius above is read from
  // real settings, not the defaults, on a cold boot (sync read by design).
  useEffect(() => { getWinterModeSettings().catch(() => {}); }, []);

  const toggleModeStop = useCallback((stopId) => {
    setSelectedModeStopIds((prev) =>
      prev.includes(stopId) ? prev.filter((id) => id !== stopId) : [...prev, stopId]
    );
  }, []);

  const toggleReturnToCurrentLocation = useCallback(() => {
    setReturnToCurrentLocation((prev) => !prev);
  }, []);

  // Keep a ref to deliveriesWithStopOrder so the event handler can read it without stale closure
  const deliveriesRef = useRef(deliveriesWithStopOrder);
  useEffect(() => { deliveriesRef.current = deliveriesWithStopOrder; }, [deliveriesWithStopOrder]);

  // Same for nearbyModeStops (carries distanceKm) — the open handler below is registered
  // once ([] deps) so it must read distances via ref, not a stale closure.
  const nearbyModeStopsRef = useRef(nearbyModeStops);
  useEffect(() => { nearbyModeStopsRef.current = nearbyModeStops; }, [nearbyModeStops]);

  // Re-open dialog after Accept All (or any openCyclingModeDialog event) when cycling mode is active.
  // Pre-seed selectedModeStopIds with stops that are already set to transport_mode='cycling'
  // so the driver sees their current cycling stops already checked.
  // Also enforces the past-date guard: if the event includes a deliveryDate in the past, skip.
  // Track whether the dialog was opened from Accept All (suppresses optimization)
  const fromAcceptAllRef = useRef(false);

  useEffect(() => {
    const handler = (e) => {
      const deliveryDate = e?.detail?.deliveryDate;
      if (deliveryDate) {
        const today = edmontonTodayKey();
        if (deliveryDate < today) return; // past date — bypass stop-select dialog
      }
      fromAcceptAllRef.current = !!e?.detail?.fromAcceptAll;
      const alreadyCycling = (deliveriesRef.current || [])
        .filter((d) => d && !d.is_cycling_marker && d.transport_mode === 'cycling')
        .map((d) => d.id);
      // Auto-check stops inside the mode radius from the cycling start marker
      // (crow-flies — the same distanceKm shown in the dialog rows), unioned with
      // stops already in cycling mode from a prior pass. Winter mode tightens the
      // radius to under 1 km (owner rule Dec 9 2026).
      const winterOn = isWinterModeEnabledSync();
      const autoCheckRadiusKm = winterOn ? WINTER_AUTO_CHECK_RADIUS_KM : AUTO_CHECK_RADIUS_KM;
      const nearStopIds = (nearbyModeStopsRef.current || [])
        .filter((s) => s.distanceKm != null && s.distanceKm <= autoCheckRadiusKm)
        .map((s) => s.id);
      console.log(`[CyclingMode] auto-check radius ${autoCheckRadiusKm} km (winter mode ${winterOn ? 'on' : 'off'}) — ${nearStopIds.length} stop(s) pre-selected`);
      const preSelected = Array.from(new Set([...alreadyCycling, ...nearStopIds]));
      setSelectedModeStopIds(preSelected);
      setModeDialogOpen(true);
    };
    window.addEventListener('openCyclingModeDialog', handler);
    return () => window.removeEventListener('openCyclingModeDialog', handler);
  }, []);

  const isRunningRef = useRef(false);

  // Signal Accept All waiter that the dialog is done (confirm OR cancel)
  const signalDialogDone = useCallback(() => {
    window.dispatchEvent(new CustomEvent('cyclingModeDialogDone'));
  }, []);
  const skipNextDialogDoneRef = useRef(false);

  // One-shot gate: when handleModeOptimize closes the dialog programmatically, the
  // wrapper (handleModeDialogOpenChange) must NOT fire cyclingModeDialogDone yet.
  // Accept All unblocks on that event and immediately runs its pending→in_transit
  // pipeline + optimizer — firing it at dialog-close time raced this dialog's 800ms
  // marker-settle wait, stop_order assignment, and IDB writes, so Accept All's
  // optimizer read half-written state and could commit the cycling markers' initial
  // end-of-route stop_order numbers. handleModeOptimize fires it in its finally
  // block instead, after all writes are complete.

  const handleModeOptimize = useCallback(async () => {
    if (selectedModeStopIds.length === 0 || !currentUser?.id) return;
    if (isRunningRef.current) return;
    isRunningRef.current = true;
    setIsOptimizingModeRoute(true);

    // Close the dialog immediately — driver should not be blocked waiting.
    // cyclingModeDialogDone is deferred to the finally block: Accept All waits on
    // it to run its own optimizer, and it must see the completed cycling sort-in
    // (marker stop_orders + transport modes in IDB), not a half-written state.
    skipNextDialogDoneRef.current = true;
    setModeDialogOpen(false);

    try {
      const now = new Date();
      const deliveryDateStr = selectedDate
        ? (typeof selectedDate === 'string' ? selectedDate : format(selectedDate, 'yyyy-MM-dd'))
        : format(now, 'yyyy-MM-dd');

      const FINISHED = new Set(['completed', 'failed', 'cancelled']);

      // ── 0. Wait briefly for real marker IDs to land in local state ────────
      // DeliveryFormView creates markers in parallel and swaps temp→real IDs.
      // Give that a moment to settle so we read real IDs, not temp_ ones.
      await new Promise((resolve) => setTimeout(resolve, 800));

      // Re-read from offline DB to get the authoritative post-flush state
      let freshDeliveries = deliveriesWithStopOrder;
      try {
        const { offlineDB } = await import('@/components/utils/offlineDatabase');
        const allLocal = await offlineDB.getByCompoundIndex(offlineDB.STORES.DELIVERIES, 'date_driver', [deliveryDateStr, currentUser.id]).catch(() => []);
        const driverDateLocal = (allLocal || []).filter(
          (d) => d && d.driver_id === currentUser.id && d.delivery_date === deliveryDateStr && !d._isLocal && !String(d.id || '').startsWith('temp_')
        );
        if (driverDateLocal.length > 0) freshDeliveries = driverDateLocal;
      } catch { /* use deliveriesWithStopOrder as fallback */ }

      // ── 1. Resolve Start and End markers ──────────────────────────────────
      // Prefer non-completed markers — when multiple cycling routes exist on the same day
      // (one completed, one active) we must use the active pair, not the finished one.
      const _DONE = new Set(['completed', 'failed', 'cancelled']);
      const isStartM = (d) => d?.is_cycling_marker && (d.delivery_notes === 'Cycling Route Start' || (d.delivery_notes || '').toLowerCase().includes('start'));
      const isEndM   = (d) => d?.is_cycling_marker && (d.delivery_notes === 'Cycling Route End'   || (d.delivery_notes || '').toLowerCase().includes('end'));
      const startMarker = (freshDeliveries.find((d) => isStartM(d) && !_DONE.has(d.status)) || freshDeliveries.find(isStartM)) ?? null;
      const endMarker   = (freshDeliveries.find((d) => isEndM(d)   && !_DONE.has(d.status)) || freshDeliveries.find(isEndM))   ?? null;

      if (!startMarker || !endMarker) {
        toast.error('Cycling markers not found — please try again.');
        return;
      }

      // ── 2. Resolve marker GPS coords ──────────────────────────────────────
      const startCoords = {
        lat: Number(startMarker.cycling_latitude),
        lon: Number(startMarker.cycling_longitude),
      };
      const endCoords = {
        lat: Number(endMarker.cycling_latitude),
        lon: Number(endMarker.cycling_longitude),
      };

      if (!startCoords.lat || !startCoords.lon || !endCoords.lat || !endCoords.lon) {
        toast.error('Cycling marker coordinates are missing.');
        return;
      }

      // ── 3. Resolve selected cycling stops ─────────────────────────────────
      const selectedDeliveries = freshDeliveries.filter(
        (d) => d && selectedModeStopIds.includes(d.id) && !d.is_cycling_marker
      );

      if (selectedDeliveries.length === 0) {
        toast.error('No valid stops selected.');
        return;
      }

      // ── 4. Crow-flies sort selected stops from the Start marker ───────────
      const crowSorted = [...selectedDeliveries].sort((a, b) => {
        const getCoords = (d) => {
          // InterStore stops (ISP/ISD) — resolve true destination coords from InterStoreLocation cache
          if (isInterStoreDelivery(d.delivery_id)) {
            const loc = getInterStoreLocationSync(d.delivery_id);
            const lat = Number(loc?.store_latitude);
            const lon = Number(loc?.store_longitude);
            if (Number.isFinite(lat) && Number.isFinite(lon) && !(lat === 0 && lon === 0)) {
              return { lat, lon };
            }
          }
          if (d.patient_id) {
            const p = patients.find((x) => x?.id === d.patient_id);
            return p ? { lat: Number(p.latitude), lon: Number(p.longitude) } : null;
          }
          const s = stores.find((x) => x?.id === d.store_id);
          return s ? { lat: Number(s.latitude), lon: Number(s.longitude) } : null;
        };
        const ca = getCoords(a), cb = getCoords(b);
        const da = ca ? haversineKm(startCoords.lat, startCoords.lon, ca.lat, ca.lon) : 9999;
        const db = cb ? haversineKm(startCoords.lat, startCoords.lon, cb.lat, cb.lon) : 9999;
        return da - db;
      });
      const crowSortedIds = crowSorted.map((d) => d.id);

      // ── 5. Compute authoritative stop_order layout ────────────────────────
      // [finished] → startMarker → [cycling stops] → endMarker → [driving stops]
      // Use MAX stop_order of finished stops (not count) — finished stops may have
      // non-contiguous stop_orders after partial completions.
      const maxCompletedOrder = freshDeliveries
        .filter((d) => d && d.driver_id === currentUser.id && d.delivery_date === deliveryDateStr && FINISHED.has(d.status))
        .reduce((max, d) => Math.max(max, Number(d?.stop_order) || 0), 0);

      const startMarkerOrder  = maxCompletedOrder + 1;
      const cyclingStartOrder = startMarkerOrder + 1;
      const endMarkerOrder    = cyclingStartOrder + selectedDeliveries.length;

      const drivingStops = freshDeliveries
        .filter(
          (d) =>
            d &&
            !d.is_cycling_marker &&
            !selectedModeStopIds.includes(d.id) &&
            !FINISHED.has(d.status) &&
            d.driver_id === currentUser.id &&
            d.delivery_date === deliveryDateStr
        )
        .sort((a, b) => (Number(a.stop_order) || 999) - (Number(b.stop_order) || 999));

      // ── 6. Build the full local delivery list the optimizer will run on ───
      // Apply stop_order + transport_mode changes to the in-memory array so the
      // client engine sees fresh state.
      //
      // isNextDelivery handling:
      //   - Standalone (not fromAcceptAll): set isNextDelivery=true on the start
      //     marker and clear it on all other stops (the marker is the first stop).
      //   - From Accept All: leave isNextDelivery alone — the pickup already has
      //     it set (by setNextDeliveryFlag or a prior optimization). The Accept All
      //     optimizer will handle sequencing from the existing isNextDelivery flag.
      const otherNextStops = freshDeliveries.filter(
        (d) => d && d.isNextDelivery === true && d.id !== startMarker.id && d.driver_id === currentUser.id
      );

      const updatedStartMarker  = { ...startMarker, stop_order: startMarkerOrder, transport_mode: 'driving' };
      const updatedEndMarker    = { ...endMarker,   stop_order: endMarkerOrder,   transport_mode: 'cycling' };
      const updatedCyclingStops = crowSorted.map((d, i) => ({ ...d, stop_order: cyclingStartOrder + i, transport_mode: 'cycling' }));
      const updatedDrivingStops = drivingStops.map((d, i) => ({ ...d, stop_order: endMarkerOrder + 1 + i }));

      // ── DEVIATION POINT HANDOFF (owner directive Nov 19 2026) ──────────────
      // "Any deviation points on the current isNextDelivery stop should get
      // transferred over to the cycling route start marker once it has been
      // created and set as the is next delivery." Those points describe the leg
      // the driver is driving RIGHT NOW, and that leg becomes
      // origin -> driven path -> loop mouth, so the recorded detour still
      // belongs to it (the engine uses them as via waypoints, which keeps the
      // drive-in line on the road actually taken instead of the theoretical one).
      // Points recorded BEFORE the origin (the last finished stop) completed are
      // dropped: they sit behind the driver and routing back through them
      // zigzags. Same 3-point cap as the regenerator and the engine transfer.
      const _validWp = (pt) => pt && Number.isFinite(Number(pt.lat)) && Number.isFinite(Number(pt.lng));
      const _latestFinishedStop = freshDeliveries
        .filter((d) => d && FINISHED.has(d.status))
        .sort((a, b) => String(b.actual_delivery_time || b.updated_date || b.created_date || '')
          .localeCompare(String(a.actual_delivery_time || a.updated_date || a.created_date || '')))[0] || null;
      const _originCompletedMs = _latestFinishedStop?.actual_delivery_time
        ? new Date(_latestFinishedStop.actual_delivery_time).getTime() : null;
      // ONLY the stop the driver was actually heading to donates. A second stop
      // that happens to hold points is two stops back (owner directive Nov 19
      // 2026: "anything to do with stop 18 shouldn't be a factor") — its points
      // are emptied with it, never merged onto the marker.
      const _donorNextStop = [...otherNextStops].sort(
        (a, b) => (Number(a.stop_order) || 999) - (Number(b.stop_order) || 999)
      )[0] || null;
      const _handoffWaypoints = (_donorNextStop ? (Array.isArray(_donorNextStop.deviation_waypoints) ? _donorNextStop.deviation_waypoints : []) : [])
        .filter(_validWp)
        .filter((pt) => {
          const vt = pt?.timestamp ? new Date(pt.timestamp).getTime() : NaN;
          if (!Number.isFinite(vt) || !Number.isFinite(_originCompletedMs)) return true;
          return vt >= _originCompletedMs;
        })
        .sort((a, b) => String(a.timestamp || '').localeCompare(String(b.timestamp || '')));

      let localUpserts;
      if (fromAcceptAllRef.current) {
        // Accept All path: don't touch isNextDelivery — pickup already has it.
        localUpserts = [
          updatedStartMarker,
          updatedEndMarker,
          ...updatedCyclingStops,
          ...updatedDrivingStops,
        ];
      } else {
        // Standalone path: set isNextDelivery on start marker, clear on others.
        const startWithNext = { ...updatedStartMarker, isNextDelivery: true, deviation_waypoints: _handoffWaypoints };
        const endWithNext   = { ...updatedEndMarker,   isNextDelivery: false };
        // The stop that held the flag is emptied in the SAME write, so the points
        // can never live on two stops (a duplicated point bends both legs through
        // it and the stale one survives the next full optimization).
        const clearedNextStops = otherNextStops.map((d) => ({ ...d, isNextDelivery: false, deviation_waypoints: [] }));
        if (_handoffWaypoints.length > 0) {
          console.log(`[useModeRouteDialog] deviation handoff: ${_handoffWaypoints.length} point(s) moved from ${otherNextStops.length} previous next stop(s) to cycling start marker ${startMarker.id}`);
        }
        localUpserts = [
          startWithNext,
          endWithNext,
          ...updatedCyclingStops,
          ...updatedDrivingStops,
          ...clearedNextStops,
        ];
      }

      // Lock stop_order + transport_mode against WS reversion for ALL stops touched
      // by the cycling setup. This prevents stale WS echoes from reverting the
      // cycling→driving mode assignment or the new stop_order sequence before
      // the optimizer confirms it. 60s TTL covers the optimization round-trip.
      for (const d of localUpserts) {
        if (d?.id) lockDeliveryFields(d.id, ['stop_order', 'transport_mode', 'isNextDelivery'], 60000, {
          stop_order: d.stop_order,
          transport_mode: d.transport_mode,
          isNextDelivery: d.isNextDelivery,
        });
      }

      // Apply to local UI and IDB immediately so the stop cards reflect the new order
      applyDeliveryChangesLocally?.({ upserts: localUpserts, deleteIds: [] });
      try {
        const { offlineDB } = await import('@/components/utils/offlineDatabase');
        offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, localUpserts).catch(() => null);
      } catch { /* non-fatal */ }

      // ── 6b. Persist transport_mode='cycling' to the backend for selected stops ───
      // The local upsert above updates in-memory + IDB but the backend still has the
      // old transport_mode. Write it now so other devices and reloads see the correct mode.
      // Fire-and-forget — don't block optimization on these writes.
      // ── OWNER REPORT (Nov 5 2026): selected cycling stops REVERTED to driving ──
      // "when I had the two marked as cycling they did not stick, they reverted
      // back to driving". These writes were fire-and-forget with the error swallowed,
      // so a single rejected update left that stop as driving for everyone, and every
      // downstream pass (sequencing, polyline mode, payroll) then treated it as a
      // driving stop — which is what made the loop's polyline look wrong.
      // Now each write is awaited, retried ONCE (not looped), and the result is
      // verified with a single read. Anything that still is not cycling is reported
      // loudly instead of silently reverting.
      const _modeResults = await Promise.all(updatedCyclingStops.map(async (d) => {
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            await base44.entities.Delivery.update(d.id, { transport_mode: 'cycling' });
            return null;
          } catch (err) {
            if (attempt === 1) {
              console.warn(`[useModeRouteDialog] cycling mode write failed for ${d.id}:`, err?.message || err);
              return d.id;
            }
            await new Promise((r) => setTimeout(r, 250));
          }
        }
        return d.id;
      }));
      let _stillDriving = _modeResults.filter(Boolean);
      if (_stillDriving.length > 0) {
        try {
          const ids = updatedCyclingStops.map((d) => d.id);
          const verified = await base44.entities.Delivery.filter({ id: { $in: ids } });
          _stillDriving = (Array.isArray(verified) ? verified : [])
            .filter((d) => String(d?.transport_mode || '').toLowerCase() !== 'cycling')
            .map((d) => d.id);
        } catch (_) { /* keep the write-failure list when the read fails */ }
      }
      if (_stillDriving.length > 0) {
        console.error(`[useModeRouteDialog] ${_stillDriving.length}/${updatedCyclingStops.length} stop(s) did NOT persist as cycling: ${_stillDriving.join(', ')}`);
        toast.error('Some cycling stops did not save as cycling. Re-select them before optimizing.');
      }

      // ── 6c. PERSIST THE DEVIATION HANDOFF TO THE BACKEND ────────────────────
      // OWNER REPORT (Dec 29 2026): "the Callingwood pickup marker ... seems to
      // have 1 too many deviation points ... The cycling stop dialogue needs to
      // stop doing this."
      // The handoff above only ever reached the in-memory list and IndexedDB:
      // routeOptimizationCoordinator never writes deviation_waypoints, so the
      // backend kept the previous next stop's points and dropped the ones moved
      // onto the start marker. Any server refresh (or another device) therefore
      // resurrected the old points on the stop the driver had already left, which
      // is what made the pickup carry a point for its previous stop AND a point
      // for the pin. Write both sides of the swap, same rule as the cycling-mode
      // writes: awaited, one retry, warned — never silently lost, never blocking
      // the optimization.
      if (!fromAcceptAllRef.current) {
        const _viaWrites = [
          { id: startMarker.id, deviation_waypoints: _handoffWaypoints },
          ...otherNextStops.map((d) => ({ id: d.id, deviation_waypoints: [] }))
        ].filter((w) => w.id);
        await Promise.all(_viaWrites.map(async (w) => {
          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              await base44.entities.Delivery.update(w.id, { deviation_waypoints: w.deviation_waypoints });
              return;
            } catch (err) {
              if (attempt === 1) {
                console.warn(`[useModeRouteDialog] deviation handoff write failed for ${w.id}:`, err?.message || err);
                return;
              }
              await new Promise((r) => setTimeout(r, 250));
            }
          }
        }));
        console.log(`[useModeRouteDialog] deviation handoff persisted: ${_handoffWaypoints.length} point(s) onto the start marker, ${otherNextStops.length} previous next stop(s) emptied`);
      }

      // Build the full merged delivery list for the optimizer (replaces stale records)
      const updatedById = new Map(localUpserts.map((d) => [d.id, d]));
      const mergedDeliveries = freshDeliveries.map((d) => updatedById.get(d.id) || d);

      // ── 7. Save cycling mode preference (fire-and-forget) ─────────────────
      updatePreferredTravelMode(appUsers, currentUser.id, 'cycling')
        .then(() => setPreferredTravelMode('cycling'))
        .catch(() => null);

      // ── 8. Route optimization ─────────────────────────────────────────────
      // When opened from Accept All: suppress the two-stage cycling optimization.
      // Accept All's own optimizer (Step 4) will handle the full route after the
      // pending → in_transit transition. The transport_mode + stop_order + isNextDelivery
      // set above (Steps 5-6b) are already in IDB/UI/backend, so the Accept All
      // optimizer will see the correct state.
      if (fromAcceptAllRef.current) {
        console.log('[useModeRouteDialog] Optimization suppressed — Accept All will handle it');
        toast.success('Cycling stops selected — optimizing route…');
      } else {
        // Standalone cycling setup: SINGLE optimization call.
        // The engine detects cycling markers and runs two-leg sequencing internally:
        //   Leg 1 (cycling): origin=last finished stop, dest=end marker, waypoints=cycling stops (bicycle)
        //   Leg 2 (driving): origin=end marker, dest=home, waypoints=driving stops (car)
        // Then a single polyline generation pass on the stitched route.
        // This replaces the old two-stage approach that made 10-13 HERE API calls
        // (each stage ran its own sequencing + polylines, and stage 2 hit time-bucket grouping).
        const { performRouteOptimization } = await import('@/components/utils/routeOptimizationCoordinator');

        const result = await performRouteOptimization({
          driverId: currentUser.id,
          deliveryDate: deliveryDateStr,
          deliveries: mergedDeliveries,
          patients,
          stores,
          appUsers,
          source: 'cyclingMode:single',
          bypassDriverStatus: true,
          skipPolyline: false,
          // Read-your-write: await the server commit. The engine's writeBatch is
          // the ONLY writer of the sort-in stop_order numbers (the dialog only
          // wrote transport_mode to the server). A fire-and-forget commit that
          // failed silently (poor connectivity) left the cycling markers stuck
          // at their initial end-of-route stop_order numbers on the server until
          // some later optimization or completion happened to renumber them.
          awaitServerWrite: true,
        }).catch((e) => { console.warn('[useModeRouteDialog] Optimization failed:', e?.message); return null; });

        console.log('[useModeRouteDialog] Single optimization complete', { success: result?.success, serverCommitFailed: result?.serverCommitFailed === true });

        if (result?.success && result?.serverCommitFailed !== true) {
          toast.success('Cycling route set — route optimized.');
        } else {
          // Engine failed OR the server commit failed (device offline). The
          // sort-in numbers are already in IDB/UI — queue them through the
          // resilient mutation path so the server self-heals on reconnect
          // instead of keeping the markers' initial end-of-route numbers.
          toast.error('Cycling route set locally — server sync will retry.');
          try {
            const { updateDeliveryLocal } = await import('@/components/utils/offlineMutations');
            for (const d of localUpserts) {
              if (!d?.id || String(d.id).startsWith('temp_')) continue;
              await updateDeliveryLocal(d.id, {
                stop_order: d.stop_order,
                transport_mode: d.transport_mode,
              }, { isBatchOperation: true, skipSmartRefresh: true }).catch(() => null);
            }
          } catch { /* non-fatal — numbers are already in IDB */ }
        }
      }
    } catch (e) {
      console.error('[useModeRouteDialog] handleModeOptimize error:', e?.message);
      toast.error('Failed to optimize cycling route.');
    } finally {
      // Signal Accept All that the dialog is FULLY done — after the stop_order
      // assignment, IDB writes, and (standalone path) the awaited optimization
      // commit — so Accept All's own optimizer reads the completed state.
      signalDialogDone();
      setIsOptimizingModeRoute(false);
      isRunningRef.current = false;
    }
  }, [
    selectedModeStopIds,
    currentUser,
    appUsers,
    setPreferredTravelMode,
    currentModeLocation,
    signalDialogDone,
    deliveriesWithStopOrder,
    patients,
    stores,
    selectedDate,
    applyDeliveryChangesLocally,
  ]);

  // Wrap setModeDialogOpen so that closing the dialog (cancel / backdrop click)
  // always fires cyclingModeDialogDone to unblock the Accept All waiter.
  const handleModeDialogOpenChange = useCallback((open) => {
    if (!open) {
      if (skipNextDialogDoneRef.current) {
        // Confirm path: handleModeOptimize fired the dialog close programmatically
        // and will fire cyclingModeDone itself in its finally block, once the
        // route writes are complete. Skip this firing (one-shot).
        skipNextDialogDoneRef.current = false;
      } else {
        signalDialogDone();
      }
    }
    setModeDialogOpen(open);
  }, [signalDialogDone]);

  return {
    modeDialogOpen,
    setModeDialogOpen: handleModeDialogOpenChange,
    nearbyModeStops,
    selectedModeStopIds,
    toggleModeStop,
    returnToCurrentLocation,
    toggleReturnToCurrentLocation,
    handleModeOptimize,
    isOptimizingModeRoute,
  };
}