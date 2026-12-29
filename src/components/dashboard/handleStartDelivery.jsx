/**
 * handleStartDelivery - Offline-first Accept/Assign All flow:
 *
 * 1. Pause all sync processes
 * 2. Compute all transitions locally, save to offlineDB only
 * 3. Immediate UI update from local state
 * 4. Batch sync transitioned stops to online DB
 * 5. Invoke route optimizer (server now sees consistent state)
 * 6. Invoke polyline generator
 * 7. Remaining processes (blue polyline, notifications, scroll)
 * 8. Final UI update from fresh server data
 */

import { toast } from 'sonner';
import { base44 } from '@/api/base44Client';
import { offlineDB } from '@/components/utils/offlineDatabase';
import { invalidate } from '@/components/utils/dataManager';
import { smartRefreshManager } from '@/components/utils/smartRefreshManager';
import { pauseOfflineMutations, resumeOfflineMutations } from '@/components/utils/offlineMutations';
import { pauseOfflineSync, resumeOfflineSync } from '@/components/utils/offlineSync';
import { backgroundSyncManager } from '@/components/utils/backgroundSyncManager';
import { notifyDriverStarted } from '@/components/utils/deliveryMessaging';
import { determinePolylineSegment, fetchPolylineForSegment } from '@/components/utils/dynamicPolylineManager';
import { performRouteOptimization } from '@/components/utils/routeOptimizationCoordinator';
import { edmontonNowMinutes, edmontonTodayKey } from '@/components/utils/albertaTime';
import { setDriverStatus } from '@/functions/setDriverStatus';
import { computeDeviationTransferOnStart } from '@/components/utils/deviationTransferOnStart';
import { getDeliveryCoords } from '@/components/utils/clientRouteEngine';

// Minutes -> 'HH:mm' (local helper; keeps this module dependency-free).
const formatAlbertaMinutes = (mins) => {
  const m = ((Math.round(mins) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};

// ── Start puts the driver back ON DUTY (owner report Nov 2 2026) ─────────────
// "Clicking start on a delivery while on break does not pull the driver back on
// duty nor does it actually set that stop as the next stop." The footer Start
// runs THIS function, and this function never touched driver_status - only the
// expanded-card Start (stopCardStartActions -> ensureDriverOnline) did. So a
// driver on break stayed on break: the blue current-leg step below is gated on
// on_duty, location tracking stayed paused and the stop never behaved like the
// next stop. Restores duty for TODAY's stops only, optimistic + backend.
async function restoreDriverOnDuty({ driverId, deliveryDate, currentUser }) {
  try {
    if (!driverId || deliveryDate !== edmontonTodayKey()) return false;
    const records = await offlineDB.getByIndex(offlineDB.STORES.APP_USERS, 'user_id', driverId).catch(() => []);
    const existing = records?.[0] || null;
    const prevStatus = existing?.driver_status || null;
    if (prevStatus === 'on_duty') return false;

    const nowIso = new Date().toISOString();
    const updatedRecord = {
      ...(existing || {}),
      ...(currentUser?.id === driverId ? currentUser : {}),
      driver_status: 'on_duty',
      location_tracking_enabled: true,
      location_updated_at: nowIso,
      updated_date: nowIso,
      user_id: driverId,
      ...(existing?.id ? { id: existing.id } : {}),
    };
    await offlineDB.save(offlineDB.STORES.APP_USERS, updatedRecord).catch(() => {});
    window.dispatchEvent(new CustomEvent('appUserUpdated', { detail: { appUser: updatedRecord } }));
    window.dispatchEvent(new CustomEvent('driverLocationsUpdated', { detail: { appUsers: [updatedRecord], mergeMode: 'merge' } }));
    window.dispatchEvent(new CustomEvent('driverStatusChanged', { detail: { userId: driverId, newStatus: 'on_duty' } }));
    console.log(`[handleStartDelivery] duty restore: ${prevStatus || 'unknown'} -> on_duty for ${driverId}`);

    setDriverStatus({
      newStatus: 'on_duty',
      selectedDate: deliveryDate,
      ...(currentUser?.id === driverId ? {} : { targetUserId: driverId }),
      source: 'start_delivery',
      reason: 'Start delivery restores duty',
    }).catch((err) => console.warn('[handleStartDelivery] setDriverStatus failed (local flip kept):', err?.message));
    return true;
  } catch (err) {
    console.warn('[handleStartDelivery] duty restore failed (non-blocking):', err?.message);
    return false;
  }
}


export async function handleStartDelivery({
  deliveryId,
  deliveriesWithStopOrder,
  deliveries,
  users,
  patients,
  stores,
  appUsers,
  currentUser,
  driverLocation,
  updateDeliveriesLocally,
  setIsEntityUpdating,
  setCurrentToNextPolyline,
}) {
  // ─── STEP 1: Pause ALL sync processes ────────────────────────────────────
  pauseOfflineMutations();
  pauseOfflineSync();
  smartRefreshManager.pause();
  backgroundSyncManager.pause();

  const deliveryFromUI = deliveriesWithStopOrder.find((d) => d?.id === deliveryId);
  if (!deliveryFromUI) {
    resumeOfflineMutations();
    resumeOfflineSync();
    smartRefreshManager.resume();
    backgroundSyncManager.resume();
    console.error('❌ [handleStartDelivery] Delivery not found in local state:', deliveryId);
    alert('Failed to start delivery: stop not found in local state.');
    return;
  }

  const driverId = deliveryFromUI.driver_id;
  const deliveryDate = deliveryFromUI.delivery_date;
  const isCyclingMarker = !!deliveryFromUI.is_cycling_marker;
  // Cycling markers are NOT pickups (no patient_id but also not a store pickup).
  // InterStore stops (ISP/ISD) also have no patient_id but are NOT regular store pickups —
  // they use in_transit → completed transitions only.
  // Regular pickups use en_route; patient stops, cycling markers, and interstore stops use in_transit.
  const isInterStoreStop = !!(deliveryFromUI._interstore_source_id || deliveryFromUI._interstore_dest_id);
  const isPickup = !deliveryFromUI.patient_id && !isCyclingMarker && !isInterStoreStop;
  const newStatus = isPickup ? 'en_route' : 'in_transit';
  // Alberta wall clock (device-local getHours() misreports on stale tz data).
  const etaString = formatAlbertaMinutes(edmontonNowMinutes() + 5);
  // OWNER FIX (Nov 5 2026): the START time is the real clock rounded UP to the
  // next 5-minute mark (19:08 -> 19:10). It used to be now+5, which pushed a
  // start into the future and produced stops whose completion time preceded
  // their own start. delivery_time_eta keeps the now+5 projection.
  // Alberta wall clock, rounded UP to the next 5-minute mark (19:08 -> 19:10).
  const startString = formatAlbertaMinutes(Math.ceil(edmontonNowMinutes() / 5) * 5);

  // Track which delivery IDs were mutated locally so we can batch-sync them
  const transitionedIds = new Set();
  // Hoisted so the finally block can inspect the coordinator result (serverCommitFailed)
  let coordResult = null;
  // Offline-first single-commit bookkeeping (owner directive, Oct 5 2026):
  // the ENTIRE start flow runs against offlineDB + local UI first; ONE final
  // user-scoped bulkUpdateDeliveries at the end is the single server push —
  // and therefore the single WebSocket broadcast other devices receive.
  let finalCommitUpdates = null;
  let startCommitFailed = false;

  let dutyRestored = false;
  try {
    // ─── STEP 1b: Start pulls the driver back ON DUTY (on_break/off_duty) ────
    // Must run BEFORE the local transitions + optimizer so the current-leg step
    // (gated on on_duty) and the next-stop behaviour line up with the tap.
    dutyRestored = await restoreDriverOnDuty({ driverId, deliveryDate, currentUser });

    // ─── STEP 2: Compute all transitions locally, write ONLY to offlineDB ────
    // Read the current driver route from IndexedDB (source of truth while syncs are paused)
    const allLocalDeliveries = await offlineDB.getByCompoundIndex(offlineDB.STORES.DELIVERIES, 'date_driver', [deliveryDate, driverId]);
    const driverLocalDeliveries = allLocalDeliveries.filter(
      (d) => d && d.driver_id === driverId && d.delivery_date === deliveryDate
    );

    const finishedStatuses = new Set(['completed', 'failed', 'cancelled']);

    // ── STEP 2b: Renumber — the started stop takes the current next position ──
    // (owner directive, Sep 28 2026 — reverses the Sep 21 frozen-number policy).
    // The frozen-number policy kept the started stop's OLD stop_order, so the
    // isNextDelivery flag moved it to "next" on the map/banner while the card
    // list kept sorting it by its stale number — the stop sat in its old slot
    // with a mismatched number. Now Start renumbers the route in one pass:
    //   - finished stops: 1..K, ordered by actual_delivery_time ASC
    //     (same rule as repair passes — values only change if stale)
    //   - the started stop: K+1 (the current next position)
    //   - remaining incomplete stops (cycling markers INCLUDED): K+2..N,
    //     preserving their existing relative order (stop_order, ETA tie-break).
    //     NOT pending last (owner report Dec 23 2026 — status is never a sequence
    //     key; the same rule was removed from the renumber pass, the card sort, the
    //     save sort and the dashboard display order).
    const finishedStopsLocal = driverLocalDeliveries
      .filter((d) => d && finishedStatuses.has(String(d.status || '')));
    const finishedSorted = [...finishedStopsLocal].sort((a, b) => {
      const ta = a.actual_delivery_time ? new Date(a.actual_delivery_time).getTime() : Number.MAX_SAFE_INTEGER;
      const tb = b.actual_delivery_time ? new Date(b.actual_delivery_time).getTime() : Number.MAX_SAFE_INTEGER;
      if (ta !== tb) return ta - tb;
      return (Number(a.stop_order) || 0) - (Number(b.stop_order) || 0);
    });
    const remainingIncomplete = driverLocalDeliveries
      .filter((d) => d && !finishedStatuses.has(String(d.status || '')) && d.id !== deliveryId)
      .sort((a, b) => {
        const ao = Number(a.stop_order) || 0;
        const bo = Number(b.stop_order) || 0;
        if (ao > 0 && bo > 0 && ao !== bo) return ao - bo;
        const ea = a.delivery_time_eta || a.delivery_time_start || '';
        const eb = b.delivery_time_eta || b.delivery_time_start || '';
        if (ea !== eb) return String(ea).localeCompare(String(eb));
        return String(a.created_date || '').localeCompare(String(b.created_date || ''));
      });
    const newOrderMap = new Map();
    finishedSorted.forEach((d, i) => newOrderMap.set(d.id, i + 1));
    const newTargetStopOrder = finishedSorted.length + 1;
    newOrderMap.set(deliveryId, newTargetStopOrder);
    remainingIncomplete.forEach((d, i) => newOrderMap.set(d.id, finishedSorted.length + 2 + i));
    const renumberedIds = new Set();

    // Build the full mutated set we'll write to IndexedDB in one go
    const mutatedDeliveries = driverLocalDeliveries.map((d) => {
      if (!d) return d;

      const nextOrder = newOrderMap.get(d.id);
      const orderChanged = nextOrder != null && Number(d.stop_order) !== nextOrder;
      if (orderChanged) { transitionedIds.add(d.id); renumberedIds.add(d.id); }

      // Transition the target stop (renumbered to K+1 — see STEP 2b above)
      if (d.id === deliveryId) {
        transitionedIds.add(d.id);
        return {
          ...d,
          isNextDelivery: true,
          status: newStatus,
          stop_order: nextOrder,
          delivery_time_start: startString,
          delivery_time_eta: etaString,
          updated_date: new Date().toISOString(),
        };
      }

      // Clear stale isNextDelivery from every other stop + apply renumbers
      if (d.isNextDelivery) transitionedIds.add(d.id);
      if (!d.isNextDelivery && !orderChanged) return d;
      return {
        ...d,
        ...(d.isNextDelivery ? { isNextDelivery: false } : {}),
        ...(orderChanged ? { stop_order: nextOrder } : {}),
        updated_date: new Date().toISOString(),
      };
    });

    // ── STEP 2c: START TRANSFERS DEVIATION POINTS (owner directive Nov 2 2026) ──
    // The points recorded on the stop that was next are the path the driver
    // ACTUALLY drove, so they ride onto the newly started stop and the
    // regenerated current leg keeps bending through them. Guarded (points
    // already passed / behind the leg are dropped) and capped at 3, merged with
    // the started stop's own points. Both ids join the final commit so the
    // transfer hits the server in the same single push.
    try {
      const prevNextLocal = driverLocalDeliveries.find((d) => d?.isNextDelivery && d?.id !== deliveryId) || null;
      if (prevNextLocal) {
        const patientMap = new Map((patients || []).map((pt) => [pt.id, pt]));
        const storeMap = new Map((stores || []).map((st) => [st.id, st]));
        const toPoint = getDeliveryCoords(driverLocalDeliveries.find((d) => d?.id === deliveryId), patientMap, storeMap);
        const _loc = driverLocation || {};
        const _lat = Number(_loc.lat ?? _loc.latitude);
        const _lng = Number(_loc.lng ?? _loc.lon ?? _loc.longitude);
        // OWNER REPORT (Dec 29 2026): "I see this also happening with the start
        // button as well." The behind-the-driver guard needs a leg origin, and it
        // was silently skipped when the live GPS was unavailable, so a point
        // sitting on the origin rode onto the started stop and bent the new leg
        // back through it. The previous next stop IS the leg origin, so use its
        // coordinates whenever there is no live fix.
        const _prevOrigin = getDeliveryCoords(prevNextLocal, new Map((patients || []).map((pt) => [pt.id, pt])), new Map((stores || []).map((st) => [st.id, st])));
        const _oLat = Number.isFinite(_lat) && Number.isFinite(_lng) ? _lat : Number(_prevOrigin?.lat);
        const _oLng = Number.isFinite(_lat) && Number.isFinite(_lng) ? _lng : Number(_prevOrigin?.lng ?? _prevOrigin?.lon);
        const originPoint = Number.isFinite(_oLat) && Number.isFinite(_oLng) ? { lat: _oLat, lng: _oLng } : null;
        const viasByPrev = computeDeviationTransferOnStart({
          deliveries: mutatedDeliveries,
          fromId: prevNextLocal.id,
          toId: deliveryId,
          originPoint,
          toPoint,
        });
        if (viasByPrev.size > 0) {
          for (let i = 0; i < mutatedDeliveries.length; i++) {
            const nextVias = viasByPrev.get(mutatedDeliveries[i]?.id);
            if (nextVias) {
              mutatedDeliveries[i] = { ...mutatedDeliveries[i], deviation_waypoints: nextVias };
              transitionedIds.add(mutatedDeliveries[i].id);
            }
          }
          console.log(`[handleStartDelivery] Step 2c — deviation points transferred ${prevNextLocal.id} -> ${deliveryId}`);
        }
      }
    } catch (transferErr) {
      console.warn('[handleStartDelivery] Step 2c deviation transfer failed (non-blocking):', transferErr?.message);
    }

    // Write ALL mutations to offlineDB atomically
    await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, mutatedDeliveries);
    console.log(`✅ [handleStartDelivery] Step 2 complete — ${transitionedIds.size} stops written to offlineDB`);

    // ─── STEP 3: Immediate UI update from local state ─────────────────────
    if (updateDeliveriesLocally) {
      // CRITICAL: Keep all other drivers' deliveries for the same date — only replace
      // deliveries that belong to THIS driver on THIS date.
      const otherDeliveries = (deliveries || []).filter(
        (d) => d && !(d.driver_id === driverId && d.delivery_date === deliveryDate)
      );
      updateDeliveriesLocally([...otherDeliveries, ...mutatedDeliveries], true);
    }
    window.dispatchEvent(new CustomEvent('deliveriesUpdated', {
      detail: {
        driverId,
        deliveryDate,
        triggeredBy: 'startDelivery_localFlush',
        freshDeliveries: mutatedDeliveries,
        fullReplacement: false,
      },
    }));
    console.log('✅ [handleStartDelivery] Step 3 complete — UI updated from local state');

    // ─── STEP 4: Nothing to do here anymore — fully offline-first ──────────
    // (owner directive, Oct 5 2026: Start should behave exactly like Accept
    // All: all actions offline first, ONE final push to the online database as
    // the final step, with the WebSocket transmission following from it.)
    //
    // The old Steps 4a/4a.5 (status + renumber server writes) and 4b (flag
    // clear/promote) used to run against the server BEFORE the optimizer, each
    // broadcasting partial states. Nothing here needs the server: the optimizer
    // runs on the locally-mutated deliveries (mutatedDeliveries passed below),
    // offlineDB already holds the new state (Step 2), and the UI is already
    // updated (Step 3). ALL server writes are deferred to the single final
    // commit after Step 6 — status, renumbers, optimized stop_order/ETAs,
    // polylines, and isNextDelivery land on the server in ONE user-scoped
    // bulkUpdateDeliveries, which is the ONE WebSocket broadcast other
    // devices receive. The authoritative clearAndSetNextDelivery cleanup
    // (asServiceRole, no broadcast) follows it.
    console.log('✅ [handleStartDelivery] Step 4 skipped server writes — offline-first; server push deferred to final commit');


    // ─── STEP 5+6: Unified route optimization (optimize + polyline regeneration) ──
    // ─── STEP 5+6: Unified route optimization (optimize + polyline regeneration) ──
    // Cycling markers are full stops with GPS coords — they go through the optimizer
    // just like any other stop. The optimizer preserves isNextDelivery and respects
    // the positional constraint (start before cycling-mode stops, end after).
    let driverCurrentLat = null;
    let driverCurrentLon = null;
    const driverAppUser = appUsers.find((u) => u?.user_id === driverId);
    if (driverAppUser?.current_latitude && driverAppUser?.current_longitude) {
      driverCurrentLat = driverAppUser.current_latitude;
      driverCurrentLon = driverAppUser.current_longitude;
    } else if (driverLocation?.latitude && driverLocation?.longitude && driverId === currentUser?.id) {
      driverCurrentLat = driverLocation.latitude;
      driverCurrentLon = driverLocation.longitude;
    }

    // Pass the just-mutated local deliveries directly to the client-side engine.
    // mutatedDeliveries already contains the full driver+date set from offlineDB
    // with the latest status/isNextDelivery/stop_order writes applied.
    coordResult = await performRouteOptimization({
      driverId,
      deliveryDate,
      currentLocation: driverCurrentLat && driverCurrentLon ? { lat: driverCurrentLat, lon: driverCurrentLon } : null,
      deliveries: mutatedDeliveries,
      patients,
      stores,
      appUsers,
      source: 'start_delivery',
      bypassDriverStatus: true,
      // The coordinator runs fully locally; WE commit the merged result to the
      // server below (skipServerWrite) so the single final push includes the
      // start state (status/start time) that the engine's writeBatch does not
      // carry for pickups (writeBatch only stamps in_transit statuses).
      skipServerWrite: true,
    });
    console.log('✅ [handleStartDelivery] Steps 5+6 complete — coordinator success:', coordResult?.success);
    // START-ORDER DIAGNOSTIC (Nov 9 2026): owner report — pressing Start appears to
    // move only the started stop to position 1 and leaves the rest untouched. Log
    // the before/after order (and the engine's own sequencing decisions) so the
    // next Start tells us whether the engine produced a new order that a stale
    // writer then reverted, or whether the engine returned the old order.
    try {
      const _before = (mutatedDeliveries || [])
        .filter((d) => d && !['completed', 'failed', 'cancelled'].includes(String(d.status || '')))
        .sort((a, b) => (Number(a.stop_order) || 9999) - (Number(b.stop_order) || 9999))
        .map((d) => `${d.stop_order}:${d.id}`);
      const _after = (Array.isArray(coordResult?.optimizeData?.writeBatch) ? coordResult.optimizeData.writeBatch : [])
        .filter((u) => u?.data && u.data.stop_order !== undefined)
        .sort((a, b) => (Number(a.data.stop_order) || 9999) - (Number(b.data.stop_order) || 9999))
        .map((u) => `${u.data.stop_order}:${u.id}`);
      console.warn(`[StartOrder] source=start_delivery degraded=${!!coordResult?.isDegraded} sequenced=${_after.length} orderChanged=${JSON.stringify(_before) !== JSON.stringify(_after)} before=${_before.join(',')} after=${_after.join(',')}`);
    } catch (_) { /* diagnostic only */ }


    if (coordResult?.isDegraded) {
      console.warn('⚠️ [handleStartDelivery] Route optimization degraded — HERE routing unavailable, used straight-line approximation', {
        usedFallbackOrdering: coordResult?.usedFallbackOrdering,
        usedFallbackPolyline: coordResult?.usedFallbackPolyline,
      });
      toast.warning('Route order approximated — HERE routing was unavailable, so stop order/map lines may not be fully optimized.');
    }

    // ─── STEP 6b: THE single final server push + WebSocket broadcast ────────
    // Merge the engine's writeBatch (stop_order, ETAs, polylines, statuses,
    // isNextDelivery) with the start state the engine does not carry (target
    // status / delivery_time_start, plus renumbers and flag clears for stops
    // outside the writeBatch — finished stops, pending stops) into ONE update
    // set, then commit it in a single user-scoped bulkUpdateDeliveries call.
    // That call is the ONLY server write of the whole flow — and the ONLY
    // WebSocket broadcast other devices receive (Accept-All pattern).
    try {
      const writeBatch = Array.isArray(coordResult?.optimizeData?.writeBatch) ? coordResult.optimizeData.writeBatch : [];
      const mergedDataMap = new Map();
      for (const w of writeBatch) {
        if (w?.id && w.data) mergedDataMap.set(w.id, { ...w.data });
      }
      // Start-state merge for every locally-transitioned stop…
      for (const id of transitionedIds) {
        const d = mutatedDeliveries.find((x) => x?.id === id);
        if (!d) continue;
        const existing = mergedDataMap.get(id) || {};
        mergedDataMap.set(id, {
          ...existing,
          stop_order: existing.stop_order != null ? existing.stop_order : Number(d.stop_order),
          // Deviation points ride the SAME single commit (owner Nov 2 2026) —
          // the transfer from the previous next stop and the emptied holder
          // must reach the server or the regenerated leg loses the driven path.
          ...(Array.isArray(d.deviation_waypoints) ? { deviation_waypoints: d.deviation_waypoints } : {}),
          ...(id === deliveryId
            ? {
                status: newStatus,
                delivery_time_start: startString,
                delivery_time_eta: existing.delivery_time_eta || etaString,
                stop_order: existing.stop_order != null ? existing.stop_order : newTargetStopOrder,
                isNextDelivery: true,
              }
            : { isNextDelivery: false }),
        });
      }
      finalCommitUpdates = Array.from(mergedDataMap.entries()).map(([id, data]) => ({ id, data }));
      if (finalCommitUpdates.length > 0) {
        await base44.functions.invoke('bulkUpdateDeliveries', { updates: finalCommitUpdates });
        console.log(`✅ [handleStartDelivery] Step 6b — SINGLE final commit: ${finalCommitUpdates.length} update(s) pushed to server (one WebSocket broadcast)`);
      } else {
        console.log('ℹ️ [handleStartDelivery] Step 6b — nothing to commit (no writeBatch, no transitions)');
      }
    } catch (err) {
      startCommitFailed = true;
      console.warn(`⚠️ [handleStartDelivery] Step 6b final commit failed:`, err?.message);
    }

    // ─── STEP 6c: Authoritative stale-flag cleanup (silent, no broadcast) ──
    // asServiceRole writes do NOT broadcast — devices already received the
    // complete flag state in the Step 6b commit. This only sweeps stale
    // isNextDelivery=true records the local snapshot never saw (e.g. a stop
    // deleted locally but still flagged on the server).
    try {
      const res = await base44.functions.invoke('clearAndSetNextDelivery', { driverId, deliveryDate, promoteId: deliveryId });
      const clearedCount = (res?.data?.clearedIds || res?.clearedIds || []).length;
      console.log(`✅ [handleStartDelivery] Step 6c — cleared ${clearedCount} stale isNextDelivery=true flag(s), promoted ${deliveryId} (silent)`);
    } catch (err) {
      console.warn(`⚠️ [handleStartDelivery] Step 6c clearAndSetNextDelivery failed:`, err?.message);
    }

    // ─── STEP 6d: VERIFY the started stop really holds the next flag ─────────
    // Owner report Nov 2 2026 (Start while on break left the stop un-flagged):
    // the single commit above can be dropped when the route optimizer bails or
    // the bulk write fails mid-flight, which left the started stop with no
    // isNextDelivery anywhere. Re-assert it locally + server-side once.
    try {
      const verify = await offlineDB.getByCompoundIndex(offlineDB.STORES.DELIVERIES, 'date_driver', [deliveryDate, driverId]);
      const started = (verify || []).find((d) => d?.id === deliveryId);
      if (started && started.isNextDelivery !== true) {
        const { updateDeliveryLocal } = await import('@/components/utils/offlineMutations');
        await updateDeliveryLocal(deliveryId, { isNextDelivery: true }, { skipSmartRefresh: true });
        await base44.entities.Delivery.update(deliveryId, { isNextDelivery: true }).catch(() => null);
        console.warn(`[handleStartDelivery] Step 6d — next flag was missing on the started stop, re-asserted (${deliveryId})`);
      }
    } catch (verifyErr) {
      console.warn('[handleStartDelivery] Step 6d verify failed (non-blocking):', verifyErr?.message);
    }

    // ─── STEP 6.5: Apply the optimized result to the UI immediately (pass 2) ───
    // Accept-All-parity UI choreography (owner directive, Sep 28 2026): the
    // start flow re-sorts the stop cards MULTIPLE times before settling —
    // pass 1 was the local renumber flush in Step 3; THIS pass applies the
    // HERE-optimized order/ETAs the coordinator just produced; Step 8 then
    // settles with the final merged state + scroll. The visible multi-pass
    // rearrange gives the driver the same "optimization is working" feedback
    // the Accept All button provides.
    if (coordResult?.success && Array.isArray(coordResult.freshDeliveries) && coordResult.freshDeliveries.length > 0 && updateDeliveriesLocally) {
      const otherDeliveriesOpt = (deliveries || []).filter(
        (d) => d && !(d.driver_id === driverId && d.delivery_date === deliveryDate)
      );
      updateDeliveriesLocally([...otherDeliveriesOpt, ...coordResult.freshDeliveries], true);
      window.dispatchEvent(new CustomEvent('deliveriesUpdated', {
        detail: {
          driverId,
          deliveryDate,
          triggeredBy: 'startDelivery_optimized',
          freshDeliveries: coordResult.freshDeliveries,
          fullReplacement: false,
        },
      }));
      console.log('✅ [handleStartDelivery] Step 6.5 complete — UI pass 2 applied (optimized order)');
    }

    // ─── STEP 7: Remaining processes ─────────────────────────────────────
    // 7a: Blue polyline (driver → next stop)
    try {
      const driver = users.find((u) => u && u.id === driverId);
      // dutyRestored covers the on_break/off_duty case: the users prop is stale
      // at this point, but the duty flip already landed locally.
      if ((driver?.driver_status === 'on_duty' || dutyRestored) && driver?.location_tracking_enabled === true) {
        // Fetch the latest delivery set before computing the segment
        const latestLocal = await offlineDB.getByCompoundIndex(offlineDB.STORES.DELIVERIES, 'date_driver', [deliveryDate, driverId]);
        const driverLatestDeliveries = latestLocal.filter(
          (d) => d && d.driver_id === driverId && d.delivery_date === deliveryDate
        );
        const segment = determinePolylineSegment(driverLatestDeliveries, driver, patients, stores);
        if (segment) {
          const polyline = await fetchPolylineForSegment(
            segment.originLat, segment.originLon, segment.destLat, segment.destLon
          );
          setCurrentToNextPolyline(Array.isArray(polyline) && polyline.length > 1 ? polyline : null);
        }
      }
    } catch (polylineError) {
      console.warn('⚠️ [handleStartDelivery] Step 7a — blue polyline failed:', polylineError?.message);
    }

    // 7b: Notification
    try {
      const deliveryStore = stores.find((s) => s?.id === deliveryFromUI?.store_id);
      const patientForNotify = patients.find((p) => p?.id === deliveryFromUI?.patient_id);
      const patientNameForNotify = patientForNotify?.full_name || deliveryFromUI?.patient_name || 'Unknown';
      await notifyDriverStarted({
        driver: currentUser,
        patientName: patientNameForNotify,
        delivery: deliveryFromUI,
        store: deliveryStore,
        appUsers,
      });
    } catch (notifyError) {
      console.warn('⚠️ [handleStartDelivery] Step 7b — notification failed:', notifyError);
    }

    // ─── STEP 8: Final UI update from fresh server data ───────────────────
    // coordinator already fetched + saved fresh deliveries to offlineDB via Step 5+6.
    // Use the coordinator's fresh data to update the UI.
    const freshDeliveries = coordResult?.freshDeliveries?.length > 0
      ? coordResult.freshDeliveries
      : await base44.entities.Delivery.filter({
          driver_id: driverId,
          delivery_date: deliveryDate,
        }).catch(() => []);

    // Merge in optimized route data (ETAs, stop_order) from the coordinator response
    if (coordResult?.optimizeData?.optimizedRoute && Array.isArray(coordResult.optimizeData.optimizedRoute)) {
      const optimizedMap = new Map(
        coordResult.optimizeData.optimizedRoute
          .filter((stop) => stop?.deliveryId || stop?.delivery_id)
          .map((stop) => [stop.deliveryId || stop.delivery_id, stop])
      );
      for (const delivery of freshDeliveries) {
        if (!delivery?.id) continue;
        const opt = optimizedMap.get(delivery.id);
        if (!opt) continue;
        if (Number.isFinite(Number(opt.stop_order))) delivery.stop_order = Number(opt.stop_order);
        if (opt.newETA || opt.eta) delivery.delivery_time_eta = opt.newETA || opt.eta;
        if (typeof opt.travel_dist === 'number') delivery.travel_dist = opt.travel_dist;
        if (typeof opt.estimated_distance_km === 'number') delivery.estimated_distance_km = opt.estimated_distance_km;
        if (typeof opt.estimated_duration_minutes === 'number') delivery.estimated_duration_minutes = opt.estimated_duration_minutes;
      }
    }

    // Persist final server state (including polylines) back to offlineDB
    await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, freshDeliveries);

    if (updateDeliveriesLocally) {
      // CRITICAL: Same as Step 3 — preserve other drivers' same-date deliveries.
      const otherDeliveries = (deliveries || []).filter(
        (d) => d && !(d.driver_id === driverId && d.delivery_date === deliveryDate)
      );
      updateDeliveriesLocally([...otherDeliveries, ...freshDeliveries], true);
    }

    window.dispatchEvent(new CustomEvent('deliveriesUpdated', {
      detail: {
        driverId,
        deliveryDate,
        triggeredBy: 'startDelivery_finalRefresh',
        freshDeliveries,
        fullReplacement: false,
      },
    }));

    // Scroll to next stop card
    setTimeout(() => {
      const nextCard = freshDeliveries.find((d) => d?.isNextDelivery === true);
      if (nextCard) {
        const cardElement = document.getElementById(`stop-card-${nextCard.id}`);
        if (cardElement) cardElement.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
      }
    }, 800);

    console.log('✅ [handleStartDelivery] Step 8 complete — final UI updated from server');

    // ─── STEP 8.5: Single retry of the final commit if it failed ───────────
    // Step 6b was the only server push; if it failed (transient network blip),
    // retry the SAME merged update set once — still ONE broadcast. Persistent
    // offline stays local-only: IDB holds the truth and the offline mutation
    // queue/smartRefresh reconcile when connectivity returns.
    if (startCommitFailed && Array.isArray(finalCommitUpdates) && finalCommitUpdates.length > 0) {
      try {
        await base44.functions.invoke('bulkUpdateDeliveries', { updates: finalCommitUpdates });
        startCommitFailed = false;
        console.log(`✅ [handleStartDelivery] Step 8.5 — final commit retry succeeded (${finalCommitUpdates.length} updates, one broadcast)`);
      } catch (err) {
        console.warn(`⚠️ [handleStartDelivery] Step 8.5 — retry failed; server still pre-start (will re-sync when online):`, err?.message);
      }
    }

  } catch (error) {
    console.error('❌ [handleStartDelivery] Error:', error);
    if (
      error.response?.status === 401 ||
      error.message?.includes('Unauthorized') ||
      error.message?.includes('session')
    ) {
      alert('Your session has expired. The page will now reload.');
      window.location.reload();
      return;
    }
    alert(`Failed to start delivery: ${error.message}`);
  } finally {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    resumeOfflineMutations();
    resumeOfflineSync();
    smartRefreshManager.resume();
    backgroundSyncManager.resume();

    // ─── STEP 9: Priority delivery refresh — fires 3 sec after start completes ──
    // The start process is fully done once the sync managers above have resumed.
    // Schedule a priority delivery refresh 3 sec later so other drivers' deliveries
    // (and any server-side changes triggered by this start) are reconciled without
    // racing the just-resumed sync managers.
    // GUARD: if the coordinator's server commit failed (offline / server error), the
    // server still holds PRE-optimization stop_order/polyline state — a forced
    // refresh now would clobber the good local UI/IDB state (stale until refresh).
    // Skip it; the offline mutation queue re-pushes the writes when back online.
    const _serverCommitFailed = startCommitFailed || coordResult?.serverCommitFailed === true;
    if (_serverCommitFailed) {
      console.warn('⚠️ [handleStartDelivery] Step 9 skipped — optimization server commit failed; priority refresh would revert local state');
    }
    setTimeout(() => {
      if (_serverCommitFailed) return;
      import('@/components/utils/dataManager')
        .then(({ loadPriorityDeliveriesForSelection }) =>
          loadPriorityDeliveriesForSelection(deliveryDate, 'all', true)
        )
        .then((freshDeliveries) => {
          if (!Array.isArray(freshDeliveries) || freshDeliveries.length === 0) return;
          if (updateDeliveriesLocally) {
            // Merge (not replace) so other drivers' same-date deliveries are preserved.
            updateDeliveriesLocally(freshDeliveries, false);
          }
          window.dispatchEvent(new CustomEvent('deliveriesUpdated', {
            detail: {
              driverId,
              deliveryDate,
              triggeredBy: 'startDelivery_priorityRefresh',
              freshDeliveries,
              fullReplacement: false,
            },
          }));
          window.dispatchEvent(new CustomEvent('refreshDeliveryStats'));
          console.log('✅ [handleStartDelivery] Step 9 complete — priority delivery refresh');
        })
        .catch((err) => {
          console.warn('⚠️ [handleStartDelivery] Priority delivery refresh failed:', err?.message || err);
        });
    }, 3000);
  }
}