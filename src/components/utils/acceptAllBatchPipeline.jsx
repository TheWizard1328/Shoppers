/**
 * acceptAllBatchPipeline
 * Handles the "Accept All" batch operation for a pickup card:
 * transitions all pending deliveries for the same store/driver/date to in_transit,
 * persists them offline, and returns data for downstream steps (COD sync, optimization).
 */
import { offlineDB } from './offlineDatabase';
import { base44 } from '@/api/base44Client';
import { getCyclingMarkerDisplayInfo } from './deliveryTypeUtils';
import { resolveCyclingLoopAnchor, resolveAcceptedStopStart } from './cyclingAcceptAnchor';

const _parseTimeToMinutes = (timeStr) => {
  if (!timeStr || typeof timeStr !== 'string') return null;
  const [h, m] = timeStr.split(':').map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
  return h * 60 + m;
};

export async function runAcceptAllBatchPipeline({
  triggerDelivery,
  allDeliveries,
  stores,
  patients,
  currentLocalTime,
  deliveryTimeStart,
  updateDeliveriesLocally,
  localDeviceTodayStr
}) {
  const { driver_id: driverId, delivery_date: deliveryDate, store_id: storeId, puid, stop_id: stopId } = triggerDelivery;

  // Find all pending deliveries for this driver/date/store
  const scopedPendingDeliveries = allDeliveries.filter(
    (item) =>
      item &&
      item.driver_id === driverId &&
      item.delivery_date === deliveryDate &&
      item.status === 'pending' &&
      item.store_id === storeId
  );

  if (scopedPendingDeliveries.length === 0) {
    return { stagedChangedDeliveries: [], finalOfflineUpdates: [], codBatch: [], optimizeData: null };
  }

  // Build patient lookup map for time window resolution
  const patientMap = new Map((patients || []).filter(Boolean).map(p => [p.id, p]));

  // Pre-compute now and now+5 in minutes for time comparisons
  const nowMinutes = _parseTimeToMinutes(currentLocalTime);

  // ── CYCLING LOOP ANCHOR (owner directive Dec 14 2026) ──────────────────
  // "make sure that any non-cycling stops that have been accepted get the
  // delivery start time for the cycling route and marker plus 5 minutes and it's
  // the actual cycling markers when accepted that get the current time plus 5
  // minutes or at the time of acceptance."
  // Inside an active cycling loop the markers own the clock (owner correction
  // Dec 14 2026: "The non-cycling markers that get accepted are supposed to have
  // the cycling route end marker plus 5 minutes. Not the cycling route start
  // marker."):
  //   - a marker being accepted is stamped accept + 5,
  //   - a CYCLING stop queues behind the loop's START marker + 5 (inside the loop),
  //   - a DRIVING stop queues behind the loop's END marker + 5 (after the loop),
  // so nothing lands in the middle of a loop it does not belong to. Before this the
  // whole batch shared ONE stamp, so nothing told the sequencer where the loop was.
  const acceptAnchor = deliveryTimeStart || '09:00';
  const markerAcceptedInThisBatch = scopedPendingDeliveries.some(
    (d) => getCyclingMarkerDisplayInfo(d).isCyclingMarker
  );
  const loopAnchor = resolveCyclingLoopAnchor({
    deliveries: allDeliveries,
    driverId,
    deliveryDate,
    acceptAnchor,
    markerAcceptedInThisBatch,
  });

  // Build updated delivery objects
  const updatedDeliveries = scopedPendingDeliveries.map((delivery, idx) => {
    const patient = delivery.patient_id ? patientMap.get(delivery.patient_id) : null;

    // ── delivery_time_start resolution (owner rule, restated 6th time Sep 30 2026) ──
    // Patient time windows are ONLY creation-time defaults. Once the delivery
    // exists, THE DELIVERY'S OWN WINDOWS TAKE PRECEDENCE. The patient window is
    // consulted ONLY when the delivery's own delivery_time_start is blank.
    //   1) Delivery has its own delivery_time_start — keep it, ALWAYS. Never
    //      let the patient's standing default overwrite a per-delivery value a
    //      dispatcher explicitly set (this exact inversion kept re-sequencing a
    //      18:00 delivery to its patient's stale 15:00 default).
    //   2) Blank delivery start + valid (not passed) patient window — use it.
    //   3) Otherwise — now+5 stamp (existing behavior).
    // ── BATCH ANCHOR (owner directive Nov 9 2026, cycling loop rule Dec 14 2026) ──
    // "At the moment Assign All is clicked and it is cycling through every
    // pending stop for that pickup, it should stamp them with the current time
    // plus 5 minutes." That is still the base rule: the accepted batch shares ONE
    // start anchored to the accept moment, so the engine orders the stops by road
    // geometry instead of by a ladder of minutes nobody asked for.
    //
    // The four Londonderry stops proved it: created one by one in the morning
    // with 16:05 inherited from the 4:00 PM pickup slot, they came back from
    // accept as 16:48 / 17:02 / 17:02 / 17:02 and the far stop jumped the
    // queue. An arrival default is NOT a customer promise.
    //
    // Inside a cycling loop the anchor is the loop's START marker + 5 instead of
    // the accept moment (owner directive Dec 14 2026), and a cycling marker being
    // accepted keeps the accept moment + 5. Both live in cyclingAcceptAnchor.js so
    // Accept Single follows the same rule.
    //
    // Two things still win over the anchor, because they are real constraints:
    //   - a patient window that is genuinely ahead (fridge / appointment), and
    //   - a start the dispatcher pushed well into the future (>= 20 min ahead),
    //     which cannot be an inherited arrival time.
    const markerInfo = getCyclingMarkerDisplayInfo(delivery);
    const startResolution = resolveAcceptedStopStart({
      delivery,
      patientWindowStart: patient?.time_window_start || null,
      isCyclingMarker: markerInfo.isCyclingMarker,
      loopAnchor,
      acceptAnchor,
    });
    const resolvedStart = startResolution.start;

    // ETA: staggered 5 min apart from this stop's own anchor, so a loop's ETAs
    // stay behind its marker instead of jumping ahead of the marker's start.
    const eta = (() => {
      const anchorMin = _parseTimeToMinutes(startResolution.anchor);
      if (anchorMin == null) return delivery.delivery_time_eta || '';
      const baseMinutes = anchorMin + (idx * 5);
      const etaHours = Math.floor((baseMinutes % 1440) / 60);
      const etaMins = baseMinutes % 60;
      return `${String(etaHours).padStart(2, '0')}:${String(etaMins).padStart(2, '0')}`;
    })();

    // delivery_time_end: same precedence — delivery's own end first, patient
    // default only as fallback when the delivery's end is blank
    let resolvedEnd = delivery.delivery_time_end || patient?.time_window_end || '';

    // END GUARD (companion to the start reset above): if the start was just
    // raised past the delivery's own end, the window is now invalid
    // (start > end). Prefer the patient's end when it still covers the new
    // start; otherwise pin end to the new start so the optimizer never sees
    // an inverted window.
    const resolvedStartMin = _parseTimeToMinutes(resolvedStart);
    const resolvedEndMin = resolvedEnd ? _parseTimeToMinutes(resolvedEnd) : null;
    if (resolvedStartMin != null && resolvedEndMin != null && resolvedEndMin < resolvedStartMin) {
      const patientEndMin = patient?.time_window_end ? _parseTimeToMinutes(patient.time_window_end) : null;
      resolvedEnd = (patientEndMin != null && patientEndMin >= resolvedStartMin)
        ? patient.time_window_end
        : resolvedStart;
    }

    return {
      ...delivery,
      status: 'in_transit',
      delivery_time_start: resolvedStart,
      // ── WHO SET THIS START (owner rule Dec 30 2026) ────────────────────────
      // "it's like it's sequencing but then reordering based on time windows.
      // When it should be ordering everything by time windows not grouping but
      // just ordering stuff by time windows and then sequencing the route using
      // the delivery start times as of not to deliver before this time not a
      // must deliver by this time."
      // This line used to write FALSE unconditionally, even when the start was
      // the accept anchor the app computed (accept_plus_5, cycling anchors, the
      // loop-exit anchor). That made every accepted stop look like a real patient
      // window, so w834's inferred-window rule never applied to the very stops
      // that were zig-zagging the route: they still gated the sequencer as if a
      // start were a deadline. resolveAcceptedStopStart already reports where the
      // start came from, so the flag now mirrors it: only a genuine promise (the
      // delivery's own future start, or the patient's) is NOT inferred.
      time_window_inferred: startResolution.source !== 'own_promise'
        && startResolution.source !== 'patient_promise',
      delivery_time_end: resolvedEnd,
      delivery_time_eta: eta,
      puid: delivery.puid || puid || stopId || delivery.puid || ''
    };
  });

  // Persist to offline DB only — NO server writes here.
  // The caller (executeAcceptAllStops) will do a single atomic bulkUpdateDeliveries
  // commit after optimization and TR# recalc are complete.
  try {
    await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, updatedDeliveries);
  } catch (e) {
    console.warn('[AcceptAll] offlineDB bulkSave failed:', e?.message || e);
  }

  // Freeze the card order BEFORE the optimistic transition — the coordinator's
  // freshDeliveries (with the real new order) release the lock when they land.
  window.dispatchEvent(new CustomEvent('routeDisplayOrderLock', { detail: { driverId, deliveryDate } }));

  // Update UI IMMEDIATELY (optimistic) — don't wait for any backend writes.
  if (updateDeliveriesLocally && updatedDeliveries.length > 0) {
    updateDeliveriesLocally(updatedDeliveries, false);
  }

  // Build COD batch for the caller to fire AFTER the atomic server commit.
  const codBatch = updatedDeliveries
    .filter((d) => d.driver_id && Number(d.cod_total_amount_required || 0) > 0)
    .map((d) => {
      const store = stores?.find((s) => s && s.id === d.store_id);
      const patient = d.patient_id ? patientMap.get(d.patient_id) : null;
      return {
        deliveryId: d.id,
        driverId: d.driver_id,
        patientName: patient?.full_name || d.patient_name || '',
        storeAbbreviation: store?.abbreviation || store?.store_abbreviation || '',
        codAmount: d.cod_total_amount_required,
        deliveryDate: d.delivery_date,
        storeId: d.store_id
      };
    });

  return {
    stagedChangedDeliveries: updatedDeliveries,
    finalOfflineUpdates: updatedDeliveries,
    codBatch,
    driverId,
    deliveryDate
  };
}
