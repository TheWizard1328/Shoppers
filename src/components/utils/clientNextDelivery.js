/**
 * clientNextDelivery.js — Client-side replacement for the backend `setNextDeliveryFlag` function.
 *
 * Computes stop_order repairs and isNextDelivery flags locally so the originating device
 * can write authoritative state to the server in a single batch, eliminating the need for
 * a second backend function call and its associated WS broadcast.
 *
 * Logic mirrors the backend implementation in base44/functions/setNextDeliveryFlag/entry.ts.
 */

const FINISHED_STATUSES = new Set(['completed', 'failed', 'cancelled']);
const ACTIVE_STATUSES = new Set(['in_transit', 'en_route']);

/**
 * Recalculates correct 1-based stop_order for all route deliveries.
 * Returns array of { id, stop_order } for deliveries requiring updates.
 */
export function buildStopOrderRepairs(deliveries) {
  const getCompletionTime = (delivery) => {
    if (!delivery) return Number.MAX_SAFE_INTEGER;
    if (delivery.actual_delivery_time) {
      const t = new Date(delivery.actual_delivery_time).getTime();
      if (Number.isFinite(t)) return t;
    }
    const fallback = delivery.arrival_time || delivery.updated_date || delivery.created_date;
    if (fallback) {
      const t = new Date(fallback).getTime();
      if (Number.isFinite(t)) return t;
    }
    return Number.MAX_SAFE_INTEGER;
  };

  const getStopOrder = (delivery) => {
    const v = Number(delivery?.stop_order);
    return Number.isFinite(v) && v > 0 ? v : Number.MAX_SAFE_INTEGER;
  };

  const getEta = (delivery) => delivery?.delivery_time_eta || delivery?.delivery_time_start || '99:99';

  const sorted = [...(deliveries || [])].sort((a, b) => {
    const aFinished = FINISHED_STATUSES.has(a?.status);
    const bFinished = FINISHED_STATUSES.has(b?.status);

    if (aFinished && !bFinished) return -1;
    if (!aFinished && bFinished) return 1;

    if (aFinished && bFinished) {
      const timeDiff = getCompletionTime(a) - getCompletionTime(b);
      if (timeDiff !== 0) return timeDiff;
      return getStopOrder(a) - getStopOrder(b);
    }

    const aPending = a?.status === 'pending';
    const bPending = b?.status === 'pending';
    if (aPending && !bPending) return 1;
    if (!aPending && bPending) return -1;

    const aEta = getEta(a);
    const bEta = getEta(b);
    if (aEta !== bEta) return aEta.localeCompare(bEta);

    return getStopOrder(a) - getStopOrder(b);
  });

  return sorted
    .map((delivery, index) => ({ delivery, newOrder: index + 1 }))
    .filter(({ delivery, newOrder }) => Number(delivery?.stop_order) !== newOrder)
    .map(({ delivery, newOrder }) => ({ id: delivery.id, stop_order: newOrder }));
}

/**
 * Returns candidate active stops sorted by priority and stop_order.
 * Primary: in_transit/en_route/cycling markers.
 * Fallback: pending stops (if no active mid-route stops exist).
 */
export function getSortedActiveDeliveries(deliveries) {
  const activeStops = (deliveries || [])
    .filter((delivery) =>
      delivery && (
        ACTIVE_STATUSES.has(delivery.status) ||
        delivery.is_cycling_marker === true
      ) &&
      !FINISHED_STATUSES.has(delivery.status)
    )
    .sort((a, b) => {
      const stopOrderDiff = (a.stop_order || 0) - (b.stop_order || 0);
      if (stopOrderDiff !== 0) return stopOrderDiff;
      return String(a.id || '').localeCompare(String(b.id || ''));
    });

  if (activeStops.length > 0) return activeStops;

  return (deliveries || [])
    .filter((delivery) => delivery && delivery.status === 'pending' && !delivery.is_cycling_marker)
    .sort((a, b) => {
      const stopOrderDiff = (a.stop_order || 0) - (b.stop_order || 0);
      if (stopOrderDiff !== 0) return stopOrderDiff;
      return String(a.id || '').localeCompare(String(b.id || ''));
    });
}

/**
 * Find the most recently completed stop and resolve its origin coordinates.
 */
function resolveLastFinishedOrigin(deliveries, patientLookup, storeLookup) {
  const finished = (deliveries || [])
    .filter((d) => FINISHED_STATUSES.has(d?.status))
    .sort((a, b) => {
      const ta = new Date(a?.actual_delivery_time || a?.arrival_time || a?.updated_date || a?.created_date || 0).getTime();
      const tb = new Date(b?.actual_delivery_time || b?.arrival_time || b?.updated_date || b?.created_date || 0).getTime();
      return tb - ta;
    });

  const last = finished[0];
  if (!last) return null;

  if (last.patient_id && patientLookup) {
    const patient = patientLookup(last.patient_id);
    if (patient?.latitude != null && patient?.longitude != null) {
      return { lat: patient.latitude, lng: patient.longitude };
    }
  }

  if (last.store_id && storeLookup) {
    const store = storeLookup(last.store_id);
    if (store?.latitude != null && store?.longitude != null) {
      return { lat: store.latitude, lng: store.longitude };
    }
  }

  if (last.latitude != null && last.longitude != null) {
    return { lat: last.latitude, lng: last.longitude };
  }

  return null;
}

/**
 * Main client-side calculation. Computes stop_order repairs and isNextDelivery flags.
 *
 * @param {Object} params
 * @param {Array}  params.deliveries — All route deliveries for the driver+date
 * @param {string} params.driverStatus — 'on_duty' | 'off_duty' | 'on_break'
 * @param {string|null} params.targetDeliveryId — Optional explicit next delivery target
 * @param {Function|null} params.patientLookup — (patientId) => patient record
 * @param {Function|null} params.storeLookup — (storeId) => store record
 * @returns {Object} { updatedDeliveries, nextDeliveryId, repairsCount, changedDeliveries }
 */
export function computeNextDeliveryState({
  deliveries,
  driverStatus,
  targetDeliveryId = null,
  patientLookup = null,
  storeLookup = null,
  lastCompletedDeliveryId = null,
  completedOutOfOrder = false,
}) {
  // OWNER DIRECTIVE (Oct 14 2026): NO stop_order renumbering on completion.
  // The old repair pass re-derived a 1..N order (finished-first-by-completion-
  // time, then ETA) and rewrote stop_order on every stop whose stored value did
  // not match that convention — even when the route's order was perfectly valid
  // as sequenced by the route engine. On retro completions the ETA cascade made
  // the ETA sort order diverge, so a SINGLE completion re-stamped stop_order on
  // many unrelated stops (owner report: dozens of rate limits), and per the
  // Oct 13 polyline rule every stop_order change forces a full route polyline
  // regeneration. stop_order is owned by the route engine / stopOrderManager /
  // manual reorder paths; completion only manages isNextDelivery + origin
  // stamps here.
  const repairedDeliveries = deliveries || [];

  const activeDeliveries = getSortedActiveDeliveries(repairedDeliveries);

  let nextDelivery = null;
  if (driverStatus === 'on_duty') {
    if (targetDeliveryId) {
      nextDelivery = activeDeliveries.find((d) => d.id === targetDeliveryId) || null;
    }
    if (!nextDelivery) {
      nextDelivery = activeDeliveries[0] || null;
    }
  }

  // ── NO ALL-FALSE CLEAR (owner report Oct 30 2026) ─────────────────────────
  // This helper is a REPAIR, called from completion, delete, delivery-form save
  // and reorder paths — several of which pass the driver's status as they last
  // read it. With any non-'on_duty' value (a stale on_break mirror, an apparatus
  // that never set it, a duty transition in flight) the old code resolved
  // nextDelivery to null and then stamped isNextDelivery:false on EVERY stop —
  // silently wiping the flag the driver was actively working to, with no writer
  // to blame it on. Clearing flags is a deliberate act owned by the duty-toggle
  // flows (going on break / off duty), never a side effect of a repair. So: when
  // this run cannot resolve a next stop, existing flags are PRESERVED and only
  // real stop_order changes are written.
  // NEVER LEAVE THE ROUTE EMPTY (owner report Dec 17 2026 12:31).
  // "there was no UI update until a refresh cycle ... it was still showing a yellow
  // marker for the next delivery yet the current leg polyline had correctly been
  // cleared off the map but the is next delivery flag on that stop did not."
  // His route held 32 stops with ZERO flags: completing the Cycling Route End
  // marker at 18:29:19Z cleared that stop's own badge and nothing took it. The
  // election above only runs when the caller passes driverStatus === 'on_duty', and
  // his AppUser record read 'on_break' (stale, he had been completing stops all
  // morning), so this run preserved an EMPTY flag instead of moving it. A preserve
  // run may keep the flag where it is, but it may never be the reason a route with
  // active work has no next stop: when nothing non-terminal still holds the flag,
  // elect the first active stop exactly as an on-duty run would.
  let _electedNext = nextDelivery;
  if (!_electedNext) {
    const _flagLeft = repairedDeliveries.some(
      (d) => d && !FINISHED_STATUSES.has(String(d?.status || '').toLowerCase()) && d.isNextDelivery === true
    );
    if (!_flagLeft) _electedNext = activeDeliveries[0] || null;
  }
  const _preserveFlags = !_electedNext;

  const lastFinishedOrigin = resolveLastFinishedOrigin(repairedDeliveries, patientLookup, storeLookup);

  // ── OWNER DIRECTIVE (Oct 15 2026): out-of-order stop_order resequencing ──
  // Fires ONLY when the finished stop was NOT the flagged next stop
  // (isNextDelivery=false at finish time). Rules (owner spec):
  //   1. NEVER touch any stop EARLIER than the finished one (stop_order < k).
  //   2. The finished stop moves to the TAIL (after all remaining stops).
  //   3. Stops LATER than the finished one compact upward into its vacated slot.
  //   4. ONLY stops whose stop_order actually changed are written.
  // In-order completions renumber NOTHING (previous behavior, storm fix 6f4580863).
  const _stopOrderUpdates = new Map(); // id -> new stop_order
  if (completedOutOfOrder && lastCompletedDeliveryId) {
    const _completed = (repairedDeliveries || []).find((d) => d?.id === lastCompletedDeliveryId);
    const _k = Number(_completed?.stop_order);
    if (_completed && Number.isFinite(_k) && _k > 0) {
      const _later = (repairedDeliveries || [])
        .filter((d) => d?.id !== _completed.id && Number(d?.stop_order) > _k)
        .sort((a, b) => Number(a.stop_order) - Number(b.stop_order));
      let _next = _k;
      for (const d of _later) {
        if (Number(d.stop_order) !== _next) _stopOrderUpdates.set(d.id, _next);
        _next += 1;
      }
      const _tail = _k + _later.length;
      if (_tail !== _k) _stopOrderUpdates.set(_completed.id, _tail);
    }
  }

  const changedDeliveries = [];
  const updatedDeliveries = repairedDeliveries.map((delivery) => {
    // A TERMINAL stop never keeps the flag, even on a preserve run — finishing a
    // stop must always drop its own badge (the completion writers rely on it).
    const _isTerminalStop = FINISHED_STATUSES.has(String(delivery?.status || '').toLowerCase());
    const isNext = _isTerminalStop
      ? false
      : (_preserveFlags ? Boolean(delivery.isNextDelivery) : (delivery.id === _electedNext.id));
    const wasNext = Boolean(delivery.isNextDelivery);

    const isNextChanged = isNext !== wasNext;
    const needsOriginStamp = isNext && lastFinishedOrigin &&
      (delivery.first_leg_origin_lat !== lastFinishedOrigin.lat ||
       delivery.first_leg_origin_lng !== lastFinishedOrigin.lng);

    const _soUpdate = _stopOrderUpdates.get(delivery.id);
    if (!isNextChanged && !needsOriginStamp && _soUpdate === undefined) {
      return delivery;
    }

    const update = { ...delivery, isNextDelivery: isNext };
    const changedFields = [];
    if (_soUpdate !== undefined) {
      update.stop_order = _soUpdate;
      changedFields.push('stop_order');
    }
    if (isNextChanged) changedFields.push('isNextDelivery');
    if (needsOriginStamp) {
      update.first_leg_origin_lat = lastFinishedOrigin.lat;
      update.first_leg_origin_lng = lastFinishedOrigin.lng;
      changedFields.push('first_leg_origin_lat', 'first_leg_origin_lng');
    }
    // Non-enumerable so IDB bulkSave / spreads never persist it; the writer
    // uses it to send ONLY genuinely changed fields to the server.
    Object.defineProperty(update, '__changedFields', { value: changedFields, enumerable: false });

    changedDeliveries.push(update);
    return update;
  });

  // Stops whose ONLY change is a stop_order resequencing (no flag/origin
  // change) still need to be written — append them (they were skipped by the
  // map() above when isNextChanged/needsOriginStamp were false).
  for (const [id, newOrder] of _stopOrderUpdates) {
    const already = changedDeliveries.find((d) => d.id === id);
    if (already) continue;
    const rec = (repairedDeliveries || []).find((d) => d?.id === id);
    if (!rec) continue;
    const update = { ...rec, stop_order: newOrder };
    Object.defineProperty(update, '__changedFields', { value: ['stop_order'], enumerable: false });
    changedDeliveries.push(update);
  }

  return {
    updatedDeliveries,
    nextDeliveryId: _electedNext?.id || null,
    repairsCount: _stopOrderUpdates.size,
    changedDeliveries,
  };
}
