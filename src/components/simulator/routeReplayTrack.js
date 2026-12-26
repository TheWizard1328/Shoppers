/**
 * routeReplayTrack — the pure half of the Dashboard Route Replay.
 *
 * OWNER SPEC (Dec 25 2026): "a way to replay the selected date + Drivers route on
 * the Dashboard ... Sliding or clicking this bar will show the selected drivers
 * location at that time of the day along his route and it will progress as the
 * route is auto played forward or backward."
 *
 * So the replay is a TIME -> POSITION lookup over the trail the driver actually
 * drove. The points come from the app's own breadcrumb loader
 * (breadcrumbsManager.loadBreadcrumbsForDriver): the master trail (stop_order -1)
 * carries one timestamp per point for the whole day, and when it is missing the
 * per-stop slices are stitched in stop_order instead. Nothing here reads or
 * writes; the store feeds it and the map consumes it.
 */
import { edmontonHHmm, edmontonWallToUTC, parseAnyTimestamp } from '../utils/albertaTime.js';
import { backfillTimestamps, parseTsList } from '../utils/breadcrumbTimestamps.js';

/**
 * A corrupt breadcrumb is the 1e7-overflow signature the app already guards
 * against (lat beyond 1 while longitude collapsed to ~0), plus anything outside
 * real latitude/longitude range. A normal Edmonton point (53.5, -113.6) is fine.
 */
const isBadPoint = (lat, lng) =>
  !Number.isFinite(lat) || !Number.isFinite(lng) ||
  Math.abs(lat) > 90 || Math.abs(lng) > 180 ||
  (Math.abs(lat) > 1 && Math.abs(lng) < 0.01);

/**
 * OWNER SPEC (Dec 25 2026): the Replay FAB stands in for the Manual Route
 * Optimization FAB, so it may only appear where a replay is meaningful — a PAST
 * day with ONE driver selected. Today's route is still being driven and 'all'
 * has no single trail, so both stay on the optimization FAB.
 */
export const canReplayDay = ({ driverId, dateKey, todayKey }) => {
  const id = driverId && driverId !== 'all' ? String(driverId) : '';
  if (!id || !dateKey || !todayKey) return false;
  return String(dateKey) < String(todayKey);
};

/**
 * OWNER SPEC (Dec 26 2026), the three phases during a replay:
 *   phase 1 - the whole day's route, the replay dot AND the driver's home;
 *   phase 2 - the replay dot with the NEXT stop;
 *   phase 3 - the replay dot with every stop still ahead of the replay clock.
 * Everything here is time-derived, so it needs no live route state.
 */
export const stopsAt = (track, ms) => {
  const list = (track?.stops || []).filter((s) => Number.isFinite(s?.ms));
  const cursor = Number.isFinite(ms) ? ms : (track?.startMs ?? 0);
  const done = list.filter((s) => s.ms <= cursor);
  const pending = list.filter((s) => s.ms > cursor);
  // OWNER REQUEST (Dec 26 2026): "Instead make Phase 2 always keep the current and last
  // stop in view and not the Driver and next stop only." So the replay needs the stop he
  // is AT (arrived, not yet completed) and the one he was at before it, not just the one
  // ahead. `arrival` is the honest test for "reached": a stop completed from behind the
  // wheel would otherwise only count once he was already gone.
  const arrivedMs = (s) => (Number.isFinite(s?.arrivalMs) ? s.arrivalMs : s?.ms);
  const reached = list.filter((s) => Number.isFinite(arrivedMs(s)) && arrivedMs(s) <= cursor);
  const at = reached.filter((s) => Number.isFinite(s?.ms) && cursor < s.ms).pop() || null;
  // The stop he is at, or - between stops - the last one he was at.
  const current = at || reached[reached.length - 1] || null;
  const currentIdx = current ? reached.indexOf(current) : -1;
  const last = currentIdx > 0 ? reached[currentIdx - 1] : null;
  // OWNER CORRECTION (Dec 26 2026): phase 2 must frame "the top marker the driver is going
  // to not from". Among the stops he has not finished, the one he is heading to is the one he
  // will ARRIVE at first, so the pick is ordered by arrival and only then by completion. Two
  // stops completed at the same minute (Robert's Dec 24 stops 13-15 all finish at 12:30) used
  // to hand back whichever came first in the list, which could be a stop he was not driving to.
  const byArrival = pending.slice().sort((a, b) => {
    const da = arrivedMs(a);
    const db = arrivedMs(b);
    const fa = Number.isFinite(da) ? da : a.ms;
    const fb = Number.isFinite(db) ? db : b.ms;
    return (fa - fb) || (a.ms - b.ms);
  });
  return { all: list, done, pending, next: byArrival[0] || null, reached, at, current, last };
};

/** 'HH:MM' + the day key -> epoch ms on the Edmonton wall clock. */
export const stopTimeMs = (value, dateKey) => {
  const raw = String(value || '').trim();
  if (!raw) return null;
  if (raw.includes('T') || /^\d{4}-\d{2}-\d{2}/.test(raw)) {
    // These helpers hand back a Date, never a number.
    const d = parseAnyTimestamp(raw);
    const ms = d instanceof Date ? d.getTime() : Number(d);
    return Number.isFinite(ms) ? ms : null;
  }
  const m = raw.match(/^(\d{1,2}):(\d{2})/);
  if (!m || !dateKey) return null;
  const [y, mo, d] = String(dateKey).split('-').map(Number);
  if (!y || !mo || !d) return null;
  const wall = edmontonWallToUTC(y, mo, d, Number(m[1]), Number(m[2]));
  const ms = wall instanceof Date ? wall.getTime() : Number(wall);
  return Number.isFinite(ms) ? ms : null;
};

/** The day's stops as timeline ticks (used for the bar's marks and the label). */
export const buildStopTicks = (deliveries, dateKey) => {
  const rows = Array.isArray(deliveries) ? deliveries : [];
  return rows
    .map((d) => {
      if (!d) return null;
      const ms = stopTimeMs(d.actual_delivery_time, dateKey);
      if (!Number.isFinite(ms)) return null;
      const order = Number.isFinite(Number(d.stop_order)) ? Number(d.stop_order) : null;
      // OWNER REQUEST (Dec 26 2026): "the timeline bar should also show thicker bars for
      // each stop based on the arrival and actual completion times for each stop. So stop
      // 1 should have a 39 min thickness bar too." `ms` is the completion; the band on the
      // bar runs from the arrival to it.
      const arrivalMs = stopTimeMs(d.arrival_time, dateKey);
      // OWNER REQUEST (Dec 26 2026): "also we can speed up the movement even at zoom 17 or
      // greater when on walking mode paths." The LEG INTO this stop is walked at a person's
      // pace, so at a close zoom it crawls; the replay clock is allowed to run at full speed
      // there. The mode is the stop's STORED transport_mode (the same source turnAutoZoom
      // uses), never the winter substitution: a cycling stop routed as pedestrian in winter
      // is still a bike leg. 'walking' is accepted as a spelling of pedestrian.
      const travelMode = String(d.transport_mode || 'driving').toLowerCase();
      const walking = travelMode === 'pedestrian' || travelMode === 'walking';
      return {
        id: d.id,
        order,
        travelMode,
        walking,
        ms,
        arrivalMs: Number.isFinite(arrivalMs) && arrivalMs > 0 && arrivalMs <= ms ? arrivalMs : null,
        status: String(d.status || ''),
        label: d.patient_name || d.store_name || (d.patient_id ? 'Patient' : 'Store'),
        isPickup: !String(d.patient_id || '').trim(),
        // OWNER REPORT (Dec 26 2026): "the stop cards are still not auto centering once the
        // next stop has started." The stop cards in the rail are PICKUP containers, not patient
        // stops, so a patient stop's id has no card. The PUID is how a stop names its pickup, so
        // the replay carries it and the rail resolves stop -> card with it.
        puid: String(d.puid || d.stop_id || '')
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.ms - b.ms);
};

/**
 * Build the replay track: ordered samples [{ lat, lng, t }] plus the day's stop
 * ticks. `current` is the master trail (already date-filtered and time-sorted by
 * the loader); `historical` is the per-stop slices.
 */
export const buildReplayTrack = ({ current = [], historical = [], deliveries = [], date = '', onDutyMs = 0 } = {}) => {
  const samples = [];
  const push = (lat, lng, t, seg = null) => {
    if (isBadPoint(lat, lng)) return;
    if (!Number.isFinite(t) || t <= 0) return;
    const last = samples[samples.length - 1];
    // A repeated timestamp is the same instant: keep the first position.
    if (last && t <= last.t) return;
    samples.push({ lat, lng, t, seg });
  };

  // OWNER DIRECTIVE (Dec 26 2026): "we need to have it load the per stop slices
  // because those could be updated edited versions that the masters do not have."
  // The slices are the edited source of truth — the Route Viewer's cleaning mode,
  // the scissors and the resegment all rewrite slices — so the replay stitches the
  // slices FIRST and only falls back to the master trail when a day has no usable
  // slices (or they yield fewer than two points).
  const stopTicks = buildStopTicks(deliveries, date);
  const stopMsByOrder = new Map();
  const stopArrivalByOrder = new Map();
  for (const tick of stopTicks) {
    const key = String(tick.order ?? tick.stop_order ?? '');
    if (Number.isFinite(tick?.ms)) stopMsByOrder.set(key, tick.ms);
    if (Number.isFinite(tick?.arrivalMs)) stopArrivalByOrder.set(key, tick.arrivalMs);
  }

  // OWNER REPORT (Dec 26 2026): Robert's Dec 24 replay jumped several km off the
  // path at 10:30, AFTER he had already arrived at the next stop. A leg's points must
  // sit between leaving the previous stop (or going on duty, for the first leg) and
  // arriving at this one, so each slice is bounded by that window.
  // OWNER REPORT (Dec 26 2026): "according to the Driver activity logs, Robert went on
  // duty at 9:35, so the first crumb marker should have had a time stamp of 9:35 and his
  // first stop has an arrival time of 10:06, so each of the crumb points for stop 1
  // should start from 9:35 and end at 10:06." The FIRST leg has no previous stop, so it
  // is anchored on the driver's on-duty time; later legs start when the previous stop
  // finished.
  const previousStopMs = (endMs) => {
    if (!Number.isFinite(endMs)) return 0;
    let best = 0;
    for (const tick of stopTicks) {
      if (Number.isFinite(tick?.ms) && tick.ms < endMs && tick.ms > best) best = tick.ms;
    }
    if (best > 0) return best;
    return Number(onDutyMs) > 0 && Number(onDutyMs) < endMs ? Number(onDutyMs) : 0;
  };

  const stitchSlices = () => {
    if (!Array.isArray(historical) || !historical.length) return;
    const ordered = [...historical].sort(
      (a, b) => Number(a?.stop_order ?? 0) - Number(b?.stop_order ?? 0)
    );
    const stitched = [];
    // Legs must not overlap in time: Robert's Dec 24 stops 6 and 7 both recorded an
    // arrival of 11:10, which gave both legs the same window and made the dot zig-zag
    // between two roads at once. Each leg now starts no earlier than the leg before it
    // ended, so the day is one continuous chain of legs.
    let prevLegEnd = 0;
    for (const rec of ordered) {
      const coords = Array.isArray(rec?._coords) ? rec._coords : [];
      if (!coords.length) continue;
      // An edited slice can carry fewer timestamps than points (a cleaned point
      // list, a hand-added point). Fill the holes here as well as at save time, so
      // days edited BEFORE the viewer started filling them still replay cleanly.
      // OWNER REPORT (Dec 26 2026): "it is starting now at 9:35 but the replay driver
      // marker is less then halfway to stop 1 at 10:06 when the driver was shown as at
      // the 1st marker at 10:06. The replay or the route viewer seems to actually be
      // using the Actual delivery time as the final time for the last crumb point or the
      // end of the leg when it should be the Arrival time." Exactly right: a leg's crumbs
      // are the DRIVE to that stop, so the leg ENDS at the arrival; the time spent at the
      // stop belongs to the stop (the bar's band), not to the drive. The completion time
      // is only the fallback when a stop never recorded an arrival.
      const legKey = String(rec?.stop_order ?? '');
      const legEnd = stopArrivalByOrder.get(legKey) || stopMsByOrder.get(legKey) || 0;
      // OWNER REPORT (Dec 26 2026): "stop #1's still hitting less then half way to the stop
      // and the time is still showing 10:06." Robert's Dec 24 stop-1 slice is 712 points
      // with 712 timestamps, and its crumbs are stamped up to an hour BEFORE the taps that
      // closed the same stops (last crumb 09:44, arrival 10:06). A complete-looking list
      // used to be trusted byte-for-byte, so the leg ran 08:39 -> 09:44 and the clock only
      // lined up with the arrival by accident. The replay now FORCES every leg onto its
      // window - departure (previous stop's completion, or on-duty for the first leg) to
      // this stop's ARRIVAL - across every point, which is the mapping the owner asked for
      // twice: "each of the crumb points for stop 1 should start from 9:35 and end at 10:06."
      const legStart = Math.max(prevLegEnd, previousStopMs(legEnd));
      const filled = backfillTimestamps({
        timestamps: Array.isArray(rec?._tsArr) ? rec._tsArr : parseTsList(rec?.timestamps),
        count: coords.length,
        startMs: legStart,
        endMs: legEnd,
        enforceWindow: true,
        forceWindow: true
      });
      if (legEnd > prevLegEnd) prevLegEnd = legEnd;
      const ts = filled ? parseTsList(filled.timestamps) : [];
      coords.forEach((c, i) => {
        // The shared decoder hands back { lat, lng } objects; a decoded pair can
        // also arrive as [lat, lng]. Read both, or every stitched point is
        // undefined and the stitched track comes out empty.
        const lat = Number(Array.isArray(c) ? c[0] : c?.lat);
        const lng = Number(Array.isArray(c) ? c[1] : c?.lng);
        const t = Number(ts[i]);
        if (isBadPoint(lat, lng) || !Number.isFinite(t) || t <= 0) return;
        stitched.push({ lat, lng, t, seg: String(rec?.stop_order ?? '') });
      });
    }
    stitched.sort((a, b) => a.t - b.t);
    for (const p of stitched) push(p.lat, p.lng, p.t, p.seg);
  };

  const stitchMaster = () => {
    if (!Array.isArray(current) || !current.length) return;
    for (const p of current) push(Number(p?.lat), Number(p?.lng), Number(p?.timestamp), 'master');
  };

  stitchSlices();
  if (samples.length < 2) {
    samples.length = 0;
    stitchMaster();
  }

  const startMs = samples.length ? samples[0].t : null;
  const endMs = samples.length ? samples[samples.length - 1].t : null;

  // OWNER REPORT (Dec 26 2026): "Phase 2 is not seeing the next stop along with
  // the replay marker." A stop's own coordinates are what phase 2 and phase 3 need
  // to frame, and the trail already carries them: the driver was AT that stop when
  // its completion time came round, so sampling the trail at the stop's timestamp
  // puts the stop where the driver really stood. No patient or store read, and it
  // works for pickups, inter-store legs and cycling markers alike.
  const bare = { samples, startMs, endMs };
  const stops = stopTicks.map((tick) => {
    // The stop's own position is where the driver was when he ARRIVED there, so phase 2
    // and phase 3 frame the marker he actually walked into (a stop completed from behind
    // the wheel would otherwise sample the next leg's road).
    const atMs = Number.isFinite(tick.arrivalMs) ? tick.arrivalMs : tick.ms;
    const at = Number.isFinite(atMs) ? positionAt(bare, atMs) : null;
    return at ? { ...tick, lat: at.lat, lng: at.lng } : tick;
  });

  return {
    samples,
    stops,
    startMs,
    endMs,
    hasTrack: samples.length >= 2 && Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs
  };
};

/**
 * OWNER REPORT (Dec 26 2026): "it does not seem to be slowing down when the map hits or is
 * greater the zoom 17." The clock's rate is now driven by how fast the dot crosses the SCREEN,
 * and that needs the route speed at the cursor: metres per route-second between the crumbs
 * either side. Returns 0 when the trail is not moving (a stop, a gap).
 */
export const speedAt = (track, ms) => {
  const samples = track?.samples || [];
  if (samples.length < 2 || !Number.isFinite(ms)) return 0;
  // Same binary search positionAt uses: the last sample at or before the cursor.
  let lo = 0;
  let hi = samples.length - 1;
  if (ms <= samples[0].t) hi = 0;
  else if (ms >= samples[hi].t) lo = hi;
  else {
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (samples[mid].t <= ms) lo = mid; else hi = mid;
    }
  }
  const i = lo;
  const a = samples[Math.max(0, i - 1)];
  const b = samples[Math.min(samples.length - 1, i + 1)];
  const dt = (b.t - a.t) / 1000;
  if (!(dt > 0)) return 0;
  const dLat = (b.lat - a.lat) * 111320;
  const dLng = (b.lng - a.lng) * 111320 * Math.cos((b.lat * Math.PI) / 180);
  return Math.sqrt(dLat * dLat + dLng * dLng) / dt;
};

/** Position on the trail at a moment in time, interpolated between samples. */
export const positionAt = (track, ms) => {
  const samples = track?.samples || [];
  if (samples.length === 0 || !Number.isFinite(ms)) return null;
  if (ms <= samples[0].t) return { lat: samples[0].lat, lng: samples[0].lng, t: samples[0].t };
  const last = samples[samples.length - 1];
  if (ms >= last.t) return { lat: last.lat, lng: last.lng, t: last.t };

  let lo = 0;
  let hi = samples.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].t <= ms) lo = mid; else hi = mid;
  }
  const a = samples[lo];
  const b = samples[hi];
  // OWNER REPORT (Dec 26 2026): the replay jumped to "a point that is not even on the
  // path". That is exactly what interpolating ACROSS two legs draws: the gap between
  // the last point of one stop's slice and the first point of the next is a straight
  // line the driver never drove. Hold the last recorded position instead, so the dot
  // only ever sits on crumbs that exist.
  if (a.seg != null && b.seg != null && a.seg !== b.seg) {
    return { lat: a.lat, lng: a.lng, t: a.t };
  }
  const span = b.t - a.t;
  const f = span > 0 ? (ms - a.t) / span : 0;
  return {
    lat: a.lat + (b.lat - a.lat) * f,
    lng: a.lng + (b.lng - a.lng) * f,
    t: ms
  };
};

/** 0..1 across the recorded day. */
export const progressAt = (track, ms) => {
  if (!track || !Number.isFinite(track.startMs) || !Number.isFinite(track.endMs)) return 0;
  const span = track.endMs - track.startMs;
  if (!(span > 0)) return 0;
  return Math.min(1, Math.max(0, (ms - track.startMs) / span));
};

/** The inverse: a 0..1 bar position back to a moment. */
export const timeAtProgress = (track, progress) => {
  if (!track || !Number.isFinite(track.startMs) || !Number.isFinite(track.endMs)) return null;
  const p = Math.min(1, Math.max(0, Number(progress) || 0));
  return track.startMs + (track.endMs - track.startMs) * p;
};

/** Which stop the replay is at, and which one is next. */
/**
 * OWNER REQUEST (Dec 26 2026): "also we can speed up the movement even at zoom 17 or greater
 * when on walking mode paths." True when the leg the clock is on is walked. The leg in
 * progress is the one INTO the stop he is at or heading to - that stop's own mode - and a
 * gap between stops belongs to the stop ahead, exactly like phase 2's target.
 */
export const isWalkingAt = (track, ms, { cyclingAsWalking = false } = {}) => {
  const at = stopsAt(track, ms);
  const leg = at.at || at.next || null;
  if (!leg) return false;
  if (leg.walking === true) return true;
  // Winter mode routes every cycling leg as pedestrian and shows the walking man for it
  // (travelModeDisplay / WINTER_SUBSTITUTE_FOR_CYCLING), so a winter bike leg is really
  // walked and is just as slow on the map. The caller passes the live winter flag; the
  // stored mode is untouched.
  return cyclingAsWalking === true && leg.travelMode === 'cycling';
};

export const stopsUpTo = (track, ms) => {
  const stops = track?.stops || [];
  if (!stops.length || !Number.isFinite(ms)) return { done: [], next: null };
  const done = stops.filter((s) => s.ms <= ms);
  const next = stops.find((s) => s.ms > ms) || null;
  return { done, next };
};

/** '3:42 PM' style clock in Edmonton, for the bar's label. */
export const replayClock = (ms) => {
  if (!Number.isFinite(ms)) return '—';
  return edmontonHHmm(ms);
};
