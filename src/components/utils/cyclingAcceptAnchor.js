/**
 * cyclingAcceptAnchor (Dec 14 2026)
 *
 * Owner directive, first pass: "any non-cycling stops that have been accepted get
 * the delivery start time for the cycling route and marker plus 5 minutes and it's
 * the actual cycling markers when accepted that get the current time plus 5 minutes
 * or at the time of acceptance."
 *
 * Owner correction, same day: "The non-cycling markers that get accepted are
 * supposed to have the cycling route end marker plus 5 minutes. Not the cycling
 * route start marker."
 *
 * Owner's complete rule set, same evening: "all pending stops unless the patient
 * has time Windows already set have no delivery start times or end times they get
 * set at the moment of acceptance which means stops that are already tagged
 * cycling get the current time plus five all other stops get the cycling route
 * [end] marker time plus five ... the only way I see that third path firing is
 * when the driver manually switches transport mode after acceptance with the
 * button on the stop cards or by editing the stop manually at which point that
 * stop that transitions to cycling should have a delivery start time of now and
 * if it's transitioning to driving then it should get the cycling route [end]
 * marker plus five if there is still a cycling route end marker still active
 * otherwise transitioning it to driving would get a delivery start time of now."
 *
 * AT ACCEPTANCE (one place, so Accept All and Accept Single can never drift):
 *   1. A CYCLING MARKER being accepted (start or end) takes accept + 5. Markers
 *      are the fixed points of the loop, so they are stamped from the clock.
 *   2. A stop already tagged cycling takes accept + 5 as well: it is what the
 *      driver works now, at the head of the loop.
 *   3. Any OTHER (driving) stop accepted while a loop is still active takes the
 *      loop's END marker start + 5, so it queues AFTER the loop finishes instead
 *      of being pulled into the middle of it. Live proof (Robert, Dec 14 2026):
 *      stops 33-39 were accepted at 16:45 with a 16:45 start while his loop's end
 *      marker ran to 17:54, so the sequencer would have dropped them into the loop.
 *   4. No active loop (or a marker with no start yet) falls back to accept + 5.
 *
 * AFTER ACCEPTANCE, on a manual transport-mode switch (stop card button or the
 * edit form): switching a stop TO cycling stamps its start at now; switching it
 * back TO driving stamps the end marker + 5 when a cycling end marker is still
 * active, otherwise now. See resolveModeSwitchStart().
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

const isCyclingMarkerRecord = (d) => !!d && (d.is_cycling_marker === true);

/**
 * The active cycling markers that own the clock for a driver's date.
 * When a route carries more than one loop, the loop whose start time is latest
 * wins (the loop being worked now), with created_date as the tie-break.
 *
 * @returns {{ start: object|null, end: object|null }}
 */
export function findActiveCyclingMarkers({ deliveries, driverId, deliveryDate }) {
  const pool = (deliveries || []).filter((d) => {
    if (!isCyclingMarkerRecord(d)) return false;
    if (driverId && d.driver_id && d.driver_id !== driverId) return false;
    if (deliveryDate && d.delivery_date && d.delivery_date !== deliveryDate) return false;
    return !TERMINAL.includes(String(d.status || '').toLowerCase());
  });
  if (!pool.length) return { start: null, end: null };

  const score = (d) => {
    const min = parseHHMM(d.delivery_time_start);
    return min == null ? -1 : min;
  };
  const latest = (list) => list
    .slice()
    .sort((a, b) => (score(b) - score(a)) || String(b.created_date || '').localeCompare(String(a.created_date || '')))[0] || null;

  const starts = pool.filter((d) => getCyclingMarkerDisplayInfo(d).isCyclingStart);
  const ends = pool.filter((d) => getCyclingMarkerDisplayInfo(d).isCyclingEnd);

  // Pair the latest start with the end marker that belongs to the same loop: the
  // earliest end marker at or after that start, else the latest end marker.
  const start = latest(starts);
  let end = null;
  if (ends.length) {
    const startMin = start ? score(start) : -1;
    const after = ends
      .filter((d) => score(d) >= startMin)
      .sort((a, b) => score(a) - score(b));
    end = after[0] || latest(ends);
  }
  return { start, end };
}

/**
 * Resolve both loop anchors for a batch/single accept.
 *
 * @param {boolean} markerAcceptedInThisBatch  a marker of this loop is being accepted
 *        right now, so its stored start is stale: it is about to be stamped with
 *        the accept anchor itself.
 * @returns {{ cyclingStr: string|null, exitStr: string|null, start: object|null, end: object|null } | null}
 */
export function resolveCyclingLoopAnchor({
  deliveries,
  driverId,
  deliveryDate,
  acceptAnchor,
  markerAcceptedInThisBatch = false,
}) {
  const found = findActiveCyclingMarkers({ deliveries, driverId, deliveryDate });
  const acceptMin = parseHHMM(acceptAnchor);
  if (!found.start && !found.end && !markerAcceptedInThisBatch) return null;

  const startMin = parseHHMM(found.start?.delivery_time_start);
  const endMin = parseHHMM(found.end?.delivery_time_start);

  // Cycling stops queue behind the loop's entry point.
  let cyclingStr = startMin != null ? addLead(startMin) : null;
  if (cyclingStr == null && markerAcceptedInThisBatch) cyclingStr = addLead(acceptMin);

  // Driving stops accepted mid-loop queue after the loop's exit point.
  let exitStr = endMin != null ? addLead(endMin) : null;
  if (exitStr == null && markerAcceptedInThisBatch) exitStr = addLead(acceptMin);

  if (cyclingStr == null && exitStr == null) return null;
  return { cyclingStr, exitStr, start: found.start, end: found.end };
}

/**
 * The anchor a single stop should be stamped from.
 * Markers and already-cycling stops come from the clock (they are what the driver
 * works now); driving stops come from the loop exit so they queue after it.
 */
export function pickAcceptAnchor({ isCyclingMarker, isCyclingStop, loopAnchor, acceptAnchor }) {
  if (isCyclingMarker || isCyclingStop) return acceptAnchor;
  return loopAnchor?.exitStr || acceptAnchor;
}

const isCyclingTransport = (delivery) => String(delivery?.transport_mode || '').toLowerCase() === 'cycling';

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
  const isCyclingStop = !isCyclingMarker && isCyclingTransport(delivery);
  const anchor = pickAcceptAnchor({ isCyclingMarker, isCyclingStop, loopAnchor, acceptAnchor });
  const anchorMin = parseHHMM(anchor);
  const ownMin = parseHHMM(delivery?.delivery_time_start);
  const patientMin = parseHHMM(patientWindowStart);

  const ownIsPromise = ownMin != null && anchorMin != null && ownMin >= anchorMin + REAL_PROMISE_GAP_MIN;
  const patientIsPromise = patientMin != null && anchorMin != null && patientMin >= anchorMin + REAL_PROMISE_GAP_MIN;

  if (ownIsPromise) {
    const start = (patientIsPromise && ownMin < patientMin)
      ? patientWindowStart
      : delivery.delivery_time_start;
    return { start, anchor, keptOwn: true, keptPatient: false, source: 'own_promise' };
  }
  if (patientIsPromise) {
    return { start: patientWindowStart, anchor, keptOwn: false, keptPatient: true, source: 'patient_promise' };
  }
  return {
    start: anchor,
    anchor,
    keptOwn: false,
    keptPatient: false,
    source: isCyclingMarker
      ? 'cycling_marker_accept_plus_5'
      : isCyclingStop
        ? 'cycling_stop_accept_plus_5'
        : (loopAnchor?.exitStr ? 'driving_stop_behind_loop_exit' : 'accept_plus_5'),
  };
}

/** Current local clock as HH:MM. */
export function currentHHMM(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * OWNER RULE (Dec 14 2026) — manual transport-mode switch on an already-accepted
 * stop, via the stop card button or the edit form:
 *   • to cycling → start = now
 *   • to driving → the still-active cycling END marker + 5 when one exists, else now
 * A pending stop is left alone: the accept flow stamps it.
 *
 * @returns {string|null} HH:MM to stamp, or null when nothing should change
 */
export function resolveModeSwitchStart({ toMode, deliveries, driverId, deliveryDate, nowStr }) {
  const mode = String(toMode || '').toLowerCase();
  const now = nowStr || currentHHMM();
  if (mode === 'cycling' || mode === 'pedestrian') return now;
  if (mode !== 'driving') return null;
  const activeEnd = findActiveCyclingMarkers({ deliveries, driverId, deliveryDate }).end;
  const endMin = parseHHMM(activeEnd?.delivery_time_start);
  return endMin != null ? addLead(endMin) : now;
}
