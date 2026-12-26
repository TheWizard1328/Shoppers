/**
 * breadcrumbTimestamps — guarantee that every breadcrumb point carries a time.
 *
 * OWNER REPORT (Dec 26 2026): "once a breadcrumb path has been edited there will
 * be crumb points without time stamps ... we need to have the route viewer update
 * the crumb timestamps when the confirm import or the save bread crumbs are
 * clicked, so that all crumb points have a time stamp."
 *
 * Editing a slice adds, removes and re-encodes points, so the stored `timestamps`
 * string no longer lines up with the polyline: a cleaned point list can be longer
 * than the old timestamp list (every extra point reads as 0), and a point inserted
 * by hand has no hardware fix time at all. The Dashboard Route Replay walks the
 * trail by time, so an untimed point is a hole in the replay.
 *
 * The fill is deliberately conservative:
 *   - a list that is already complete and strictly increasing is returned untouched
 *   - real fix times are never moved; only the zeros between them are interpolated
 *   - points before the first anchor / after the last one step by the average
 *     spacing of the known points
 *   - a slice with no timestamps at all is pinned to the stop's own completion time
 *     (the end anchor) and spread backwards from it
 *   - the result is always strictly increasing (by at least 1ms), because the
 *     replay collapses repeated instants into one point
 */
import { parseAnyTimestamp } from './albertaTime.js';

/** 'ts,ts,ts' -> [number]; anything unparseable reads as 0 (no time). */
export const parseTsList = (timestamps) => {
  if (Array.isArray(timestamps)) return timestamps.map((t) => Number(t) || 0);
  return String(timestamps ?? '').split(',').map((t) => Number(t) || 0);
};

/** A stored timestamp (ISO, naive Edmonton wall time, or epoch) -> ms, or 0. */
export const timestampToMs = (value) => {
  if (value == null || value === '') return 0;
  const n = Number(value);
  if (Number.isFinite(n) && n > 0) return n;
  const d = parseAnyTimestamp(value);
  const ms = d instanceof Date ? d.getTime() : Number(d);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
};

const strictlyIncreasing = (list) => {
  for (let i = 1; i < list.length; i += 1) {
    if (!(list[i] > list[i - 1])) return false;
  }
  return true;
};

/**
 * @param {object} args
 * @param {string|number[]} args.timestamps  the record's stored list
 * @param {number} args.count                how many points the polyline really has
 * @param {number} [args.endMs]              anchor for the LAST point (stop completion)
 * @param {number} [args.startMs]            optional anchor for the FIRST point
 * @param {number} [args.spacingMs]          step used when there is nothing to interpolate from
 * @returns {{ timestamps: string, filled: number, anchors: number, firstMs: number, lastMs: number } | null}
 */
export const backfillTimestamps = ({
  timestamps,
  count,
  endMs = 0,
  startMs = 0,
  spacingMs = 5000,
  enforceWindow = false,
  forceWindow = false
} = {}) => {
  const total = Math.max(0, Math.floor(Number(count) || 0));
  if (!total) return null;

  // Normalise to exactly `count` slots: a short list pads with 0, a long one is cut
  // (the polyline is the source of truth for how many points exist).
  const stored = parseTsList(timestamps);
  const out = stored.slice(0, total);
  while (out.length < total) out.push(0);

  // OWNER REPORT (Dec 26 2026): "I just edited and resaved the breadcrumb for stop 1 for
  // Robert on Dec 24. and still the time line is showing 10:06 for a time stamp for a point
  // less then half way to stop 1." His stop-1 slice holds 1,272 points but only 243
  // timestamps: the polyline was re-encoded (5x denser) while the old time list stayed
  // behind. Padding the list left the 243 real times pinned to the FIRST 243 points, so the
  // clock reached the end of the leg after only 19% of the drive. A list whose length does
  // not match the polyline cannot be trusted position by position, so a big mismatch is
  // treated like an out-of-window list: the leg is re-spread evenly across its window.
  // A small edit (a handful of added or removed points) still keeps its real fix times.
  const bigMismatch = stored.length > 0 && Math.abs(stored.length - total) > Math.max(2, total * 0.1);

  const anchors = [];
  for (let i = 0; i < out.length; i += 1) if (out[i] > 0) anchors.push(i);

  // OWNER SPEC (Dec 26 2026), for the Dashboard replay: "each of the crumb points for
  // stop 1 should start from 9:35 and end at 10:06." The replay therefore FORCES every
  // leg onto its window and ignores the stored crumb clock. Robert's Dec 24 crumbs are
  // stamped up to an hour before the taps that closed the same stop (stop 1's last crumb
  // reads 09:44 while its arrival is 10:06), so trusting them slides the whole day early
  // and the marker reaches the stop in the wrong place at the wrong time. Forcing the
  // window is deterministic and is exactly the mapping the owner asked for. The Route
  // Viewer's save does NOT force: it keeps real fix times and only fills holes.
  if (forceWindow && Number(endMs) > 0) {
    const end = Number(endMs);
    // A leg whose window collapsed (two stops recorded the same arrival) becomes an
    // instant at its arrival instead of reaching back by a fixed spacing, so it cannot
    // overlap the leg before it by minutes.
    const start = Number(startMs) > 0 && Number(startMs) < end
      ? Number(startMs)
      : end - Math.max(1, total - 1);
    const step = total > 1 ? (end - start) / (total - 1) : 0;
    for (let i = 0; i < total; i += 1) out[i] = Math.round(start + step * i);
    for (let i = 1; i < total; i += 1) if (!(out[i] > out[i - 1])) out[i] = out[i - 1] + 1;
    return { timestamps: out.join(','), filled: total, anchors: anchors.length, firstMs: out[0], lastMs: out[total - 1], windowed: true, forced: true };
  }

  // Already complete: nothing to invent, and the real times stay byte-identical.
  if (anchors.length === total && strictlyIncreasing(out)) {
    return { timestamps: out.join(','), filled: 0, anchors, firstMs: out[0], lastMs: out[out.length - 1] };
  }

  // ── LEG WINDOW ────────────────────────────────────────────────────────────
  // OWNER REPORT (Dec 26 2026): "on Dec 24 for Robert at around 10:30am along the
  // time line it suddenly jumps to several Km's farther down the path ... at this
  // point where the jump happens is actually after the time where the driver
  // actually arrived at the next stop. So ... it needs to take into account the
  // departure time of the previous stop (or the time the driver went on duty for
  // the first stop) and the actual arrival time of the edited stop."
  //
  // So a leg is BOUNDED: it cannot start before the driver left the previous stop
  // (or went on duty, for the first leg) and it cannot end after he arrived at this
  // one. When the stored times disagree with that window - an edit left them from
  // the pre-edit point list, or they belong to another span - the whole leg is
  // re-spread evenly across the window instead of trusting them, which is what put
  // a point hours past the arrival and made the replay jump off the path.
  const windowEnd = enforceWindow && Number(endMs) > 0 ? Number(endMs) : 0;
  const windowStart = windowEnd
    ? (Number(startMs) > 0 && Number(startMs) < windowEnd ? Number(startMs) : windowEnd - spacingMs * (total - 1))
    : 0;
  const outsideWindow = windowEnd > 0 && (bigMismatch
    || anchors.some((i) => out[i] < windowStart - 1000 || out[i] > windowEnd + 1000));

  if (outsideWindow) {
    const step = total > 1 ? (windowEnd - windowStart) / (total - 1) : 0;
    for (let i = 0; i < total; i += 1) out[i] = Math.round(windowStart + step * i);
    for (let i = 1; i < total; i += 1) if (!(out[i] > out[i - 1])) out[i] = out[i - 1] + 1;
    return { timestamps: out.join(','), filled: total, anchors: anchors.length, firstMs: out[0], lastMs: out[total - 1], windowed: true };
  }

  const known = anchors.length;
  let filled = 0;

  if (known === 0) {
    // No fix times at all (a hand-built or fully re-encoded slice): pin the end.
    const end = Number(endMs) > 0 ? Number(endMs) : (Number(startMs) > 0 ? Number(startMs) + spacingMs * (total - 1) : 0);
    if (!end) return null;
    const start = Number(startMs) > 0 && Number(startMs) < end ? Number(startMs) : end - spacingMs * (total - 1);
    const step = total > 1 ? (end - start) / (total - 1) : 0;
    for (let i = 0; i < total; i += 1) {
      out[i] = Math.round(start + step * i);
      filled += 1;
    }
  } else {
    // Interpolate the zeros between real anchors.
    for (let a = 0; a < anchors.length - 1; a += 1) {
      const i0 = anchors[a];
      const i1 = anchors[a + 1];
      const t0 = out[i0];
      const t1 = out[i1];
      const span = i1 - i0;
      for (let i = i0 + 1; i < i1; i += 1) {
        if (out[i] > 0) continue;
        out[i] = Math.round(t0 + ((t1 - t0) * (i - i0)) / span);
        filled += 1;
      }
    }
    // Average spacing of the known points, used to step outwards at the ends.
    const first = anchors[0];
    const last = anchors[anchors.length - 1];
    const avgStep = known > 1 && last > first ? (out[last] - out[first]) / (last - first) : spacingMs;
    const step = avgStep > 0 ? avgStep : spacingMs;
    for (let i = first - 1; i >= 0; i -= 1) {
      out[i] = Math.round(out[i + 1] - step);
      filled += 1;
    }
    for (let i = last + 1; i < total; i += 1) {
      out[i] = Math.round(out[i - 1] + step);
      filled += 1;
    }
  }

  if (windowEnd > 0) {
    for (let i = 0; i < total; i += 1) {
      if (out[i] < windowStart) out[i] = Math.round(windowStart);
      else if (out[i] > windowEnd) out[i] = Math.round(windowEnd);
    }
  }

  // Never let two points share an instant (the replay collapses duplicates) and
  // never let the clock run backwards through the slice.
  for (let i = 1; i < total; i += 1) {
    if (!(out[i] > out[i - 1])) out[i] = out[i - 1] + 1;
  }
  if (!(out[0] > 0)) {
    const floor = Math.max(1, Math.round((Number(startMs) || Number(endMs) || Date.now()) - spacingMs * (total - 1)));
    out[0] = floor;
    for (let i = 1; i < total; i += 1) if (!(out[i] > out[i - 1])) out[i] = out[i - 1] + 1;
  }

  return { timestamps: out.join(','), filled, anchors: known, firstMs: out[0], lastMs: out[total - 1], windowed: false };
};

/** True when every one of `count` points already has a strictly increasing time. */
export const hasCompleteTimestamps = (timestamps, count) => {
  const list = parseTsList(timestamps).slice(0, Math.max(0, Math.floor(Number(count) || 0)));
  const total = Math.max(0, Math.floor(Number(count) || 0));
  if (list.length !== total || total === 0) return false;
  return list.every((t) => t > 0) && strictlyIncreasing(list);
};
