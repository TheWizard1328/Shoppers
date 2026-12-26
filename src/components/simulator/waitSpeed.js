/**
 * OWNER REQUEST (Dec 26 2026): "we can speed up the time line when there are long waits
 * at stops too." Pure (no browser imports) so the guard can exercise it directly.
 */
export const REPLAY_WAIT_BOOST = 8;
// A wait only counts when it is long enough to be worth skipping; a short stop at a
// door should still play at the normal pace.
export const REPLAY_WAIT_MIN_MS = 2 * 60 * 1000;

/** True when the dot is standing still at `ms`: inside a stop's wait or a gap in the trail. */
export const isWaitAt = (track, ms) => {
  if (!track || !Number.isFinite(ms)) return false;
  for (const stop of track.stops || []) {
    if (Number.isFinite(stop.arrivalMs) && Number.isFinite(stop.ms)
      && stop.ms - stop.arrivalMs >= REPLAY_WAIT_MIN_MS && ms >= stop.arrivalMs && ms < stop.ms) return true;
  }
  const samples = track.samples || [];
  if (samples.length < 2) return false;
  let lo = 0;
  let hi = samples.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].t <= ms) lo = mid; else hi = mid;
  }
  const a = samples[lo];
  const b = samples[hi];
  return a.seg != null && b.seg != null && a.seg !== b.seg && b.t - a.t >= REPLAY_WAIT_MIN_MS && ms > a.t && ms < b.t;
};

