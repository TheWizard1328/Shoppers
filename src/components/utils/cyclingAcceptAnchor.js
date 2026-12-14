/**
 * cyclingAcceptAnchor (Dec 14 2026)
 *
 * Owner directive: "in order for us to make sure that stops are ordered
 * correctly when accepted within a cycling loop what we should do then is make
 * sure that any non-cycling stops that have been accepted get the delivery start
 * time for the cycling route and marker plus 5 minutes and it's the actual
 * cycling markers when accepted that get the current time plus 5 minutes or at
 * the time of acceptance."
 *
 * The rule, in one place so Accept All and Accept Single can never drift:
 *
 *   1. A CYCLING MARKER being accepted takes the accept moment + 5 minutes.
 *      The marker is the head of the loop, so it is stamped from the clock.
 *   2. A NON-CYCLING stop accepted inside an active cycling loop takes the
 *      loop's START marker delivery_time_start + 5 minutes, so the loop's stops
 *      queue behind their marker in start-time order.
 *   3. No active loop (or a marker with no start time yet) falls back to the
 *      accept moment + 5, which is the pre-existing behavior.
 *
 * Why it matters: every stop in an accepted batch used to receive the SAME
 * accept-time stamp, so nothing in the payload told the sequencer that the loop
 * stops come after the marker, and the loop could be re-ordered at will.
 */
import { getCyclingMarkerDisplayInfo } from './deliveryTypeUtils';

/** How far behind its anchor a stop's start is stamped. */
export const CYCLING_ANCHOR_LEAD_MIN = 5;

/** A start this far ahead of the anchor is a real promise, not an inherited arrival default. */
export const REAL_PROMISE_GAP_MIN = 20;

const TERMINAL = ['completed', 'failed', 'cancelled'];

export const parseHHMM = (value) => {
  if (!value || typeof value !== 'string') return null;
  const [h, m] = value.split(':').map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
  return h * 60 + m;
};

export const formatHHMM = (minutes) => {
  if (!Number.isFinite(minutes)) return null;
  const wrapped = ((minutes % 1440) + 1440) % 1440;
  const h = Math.floor(wrapped / 60);
  const m = wrapped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
};

const addLead = (minutes) => (Number.isFinite(minutes) ? formatHHMM(minutes + CYCLING_ANCHOR_LEAD_MIN) : null);

/**
 * The active cycling START marker that owns the clock for a driver's date.
 * When a route carries more than one loop, the loop whose start time is latest
 * wins (the loop being worked now), with created_date as the tie-break.
 *
 * @returns {{ marker: object, startStr: string, startMin: number } | null}
 */
export function findActiveCyclingStartMarker({ deliveries, driverId, deliveryDate }) {
  const candidates = (deliveries || []).filter((d) => {
    if (!d || d.is_cycling_marker !== true) return false;
    if (driverId && d.driver_id && d.driver_id !== driverId) return false;
    if (deliveryDate && d.delivery_date && d.delivery_date !== deliveryDate) return false;
    if (TERMINAL.includes(String(d.status || '').toLowerCase())) return false;
    return getCyclingMarkerDisplayInfo(d).isCyclingStart;
  });
  if (!candidates.length) return null;
  const score = (d) => {
    const min = parseHHMM(d.delivery_time_start);
    return min == null ? -1 : min;
  };
  const best = candidates
    .slice()
    .sort((a, b) => (score(b) - score(a)) || String(b.created_date || '').localeCompare(String(a.created_date || '')))[0];
  return { marker: best, startStr: best.delivery_time_start || null, startMin: parseHHMM(best.delivery_time_start) };
}

/**
 * Resolve the loop anchor for a batch/single accept.
 *
 * @param {object}   args
 * @param {string}   args.acceptAnchor  accept moment + 5, already formatted HH:MM
 * @param {boolean}  args.markerAcceptedInThisBatch  the loop's start marker is one
 *        of the stops being accepted right now, so its stored start is stale: it
 *        is about to be stamped with the accept anchor itself.
 * @returns {{ startStr: string, startMin: number, marker: object|null, source: string } | null}
 */
export function resolveCyclingLoopAnchor({
  deliveries,
  driverId,
  deliveryDate,
  acceptAnchor,
  markerAcceptedInThisBatch = false,
}) {
  const found = findActiveCyclingStartMarker({ deliveries, driverId, deliveryDate });
  const acceptMin = parseHHMM(acceptAnchor);
  if (!found && !markerAcceptedInThisBatch) return null;

  if (markerAcceptedInThisBatch) {
    // The marker is stamped accept + 5 in this same write, so the loop's stops sit
    // 5 minutes behind that.
    const startStr = addLead(acceptMin);
    if (!startStr) return null;
    return { startStr, startMin: parseHHMM(startStr), marker: found?.marker || null, source: 'marker_in_batch' };
  }

  if (found?.startMin == null) return null;
  const startStr = addLead(found.startMin);
  return { startStr, startMin: parseHHMM(startStr), marker: found.marker, source: 'loop_marker' };
}

/**
 * The anchor a single stop should be stamped from.
 * Markers come from the clock; everything else inside a loop comes from the marker.
 */
export function pickAcceptAnchor({ isCyclingMarker, loopAnchor, acceptAnchor }) {
  if (isCyclingMarker) return acceptAnchor;
  if (loopAnchor?.startStr) return loopAnchor.startStr;
  return acceptAnchor;
}

/**
 * Full resolution for one accepted stop, including the real-promise exception:
 * a start that is genuinely ahead of the anchor (a dispatcher-set or patient
 * promise, >= REAL_PROMISE_GAP_MIN) is kept instead of re-anchored.
 *
 * @returns {{ start: string, anchor: string, keptOwn: boolean, keptPatient: boolean, source: string }}
 */
export function resolveAcceptedStopStart({
  delivery,
  patientWindowStart,
  isCyclingMarker,
  loopAnchor,
  acceptAnchor,
}) {
  const anchor = pickAcceptAnchor({ isCyclingMarker, loopAnchor, acceptAnchor });
  const anchorMin = parseHHMM(anchor);
  const ownMin = parseHHMM(delivery?.delivery_time_start);
  const patientMin = parseHHMM(patientWindowStart);

  const ownIsPromise = ownMin != null && anchorMin != null && ownMin >= anchorMin + REAL_PROMISE_GAP_MIN;
  const patientIsPromise = patientMin != null && anchorMin != null && patientMin >= anchorMin + REAL_PROMISE_GAP_MIN;

  if (ownIsPromise) {
    const start = (patientIsPromise && ownMin < patientMin)
      ? patientWindowStart
      : delivery.delivery_time_start;
    return { start, anchor, keptOwn: true, keptPatient: false, source: loopAnchor ? 'own_promise_in_loop' : 'own_promise' };
  }
  if (patientIsPromise) {
    return { start: patientWindowStart, anchor, keptOwn: false, keptPatient: true, source: loopAnchor ? 'patient_promise_in_loop' : 'patient_promise' };
  }
  return {
    start: anchor,
    anchor,
    keptOwn: false,
    keptPatient: false,
    source: isCyclingMarker ? 'cycling_marker_accept_plus_5' : (loopAnchor?.source || 'accept_plus_5'),
  };
}
