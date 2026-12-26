/**
 * replayStore — the Dashboard Route Replay's single source of truth.
 *
 * OWNER SPEC (Dec 25 2026): "replay the selected date + Drivers route on the
 * Dashboard ... Maybe have the Manual Route Optimization FAB change into a Route
 * Replay FAB and the Flashlight FAB hides too. When Clicked Extra FABs will
 * appear to the left of the Replay FAB For Reverse, Play/Pause, forward &
 * Stop/Restart and a timeline bar spanning the right side of the screen ... The
 * map will also follow along based on the selected MapCycleFAB phase setting too."
 *
 * A tiny module store (the same shape globalFilters uses) rather than a prop
 * chain: the FAB row, the torch FAB and the Leaflet marker layer all sit deep in
 * DashboardView and DeliveryMap, and threading replay state through those prop
 * lists would touch far more surface than the feature needs.
 *
 * READ ONLY. It reads breadcrumbs and the day's deliveries, and never writes an
 * entity, never optimizes, never calls HERE.
 */
import { base44 } from '@/api/base44Client';
import { edmontonTodayKey } from '@/components/utils/albertaTime';
import { loadBreadcrumbsForDriver } from '@/components/utils/breadcrumbsManager';
import { buildReplayTrack, canReplayDay, isWalkingAt, positionAt, progressAt, speedAt, timeAtProgress, stopTimeMs } from './routeReplayTrack';
import { isWaitAt, REPLAY_WAIT_BOOST, REPLAY_WAIT_MIN_MS } from './waitSpeed';
// Winter mode routes cycling as walking and shows the walking man for it, so a winter bike
// leg counts as a walked leg for the clock too.
import { winterCyclingAsWalkingSync } from '@/components/utils/travelModeDisplay';
export { isWaitAt, REPLAY_WAIT_BOOST, REPLAY_WAIT_MIN_MS };

// OWNER REPORT (Dec 26 2026): "the actual play time when the playback is playing is way
// too fast." Was 120x (2 minutes of the day per real second, a 10-hour route in 5
// minutes); now 30x, so a route plays over about 15 minutes and the dot can be watched.
// OWNER REQUEST (Dec 26 2026): "Lets doubly the play back speed and slow it back down once
// the map has reached it max zoom level." So the base rate is doubled, and the clock runs at
// REPLAY_ZOOMED_SPEED_SCALE of it while the replay camera is sitting at its zoom ceiling,
// where fast movement is hard to follow.
export const REPLAY_SPEED = 60;
// OWNER REQUEST (Dec 26 2026): "at max zoom it is still too fast. Lets make it slow down at
// zoom 17 instead." So the slow zone starts at 17, not at the 17.5 ceiling, and the damped
// rate is well below the old 30x: 0.25 x 60 = 15x, half the pace he used to watch, while the
// zoomed-out view still runs at the doubled 60x. Two numbers to tune.
export const REPLAY_ZOOM_SLOW_FROM = 17;
export const REPLAY_ZOOMED_SPEED_SCALE = 0.25;
/**
 * OWNER REPORT (Dec 26 2026): "it does not seem to be slowing down when the map hits or is
 * greater the zoom 17." The zoom rule almost never bit, because the camera frames the dot
 * TOGETHER with the next stop: a 500 m leg fits at about zoom 16, a 2 km leg at about 13, so
 * the map only reached 17 in the last few metres. The rate is therefore driven by what the
 * owner actually sees - how fast the dot crosses the SCREEN - and the zoom rule is kept as a
 * cap: at zoom 17 or more the clock is never faster than REPLAY_ZOOMED_SPEED_SCALE.
 *
 * pixels per second on screen = routeMetresPerSecond * REPLAY_SPEED * scale / metresPerPixel
 * so scale = REPLAY_SCREEN_PX_PER_SEC * metresPerPixel / (routeMetresPerSecond * REPLAY_SPEED)
 */
export const REPLAY_SCREEN_PX_PER_SEC = 150;
export const REPLAY_MIN_SPEED_SCALE = 0.1;
export const replaySpeedScaleFor = ({ mps, mpp, zoom } = {}) => {
  const speed = Number(mps);
  const perPixel = Number(mpp);
  if (!(speed > 0.2) || !(perPixel > 0)) return 1;
  const want = (REPLAY_SCREEN_PX_PER_SEC * perPixel) / (speed * REPLAY_SPEED);
  let scale = Math.min(1, Math.max(REPLAY_MIN_SPEED_SCALE, want));
  const z = Number(zoom);
  if (Number.isFinite(z) && z >= REPLAY_ZOOM_SLOW_FROM) scale = Math.min(scale, REPLAY_ZOOMED_SPEED_SCALE);
  return scale;
};
// 5 ticks a second: enough for a smooth dot and an animated pan, and few enough
// that the FAB row and the timeline bar are not re-rendering 8x a second on a
// driver's phone while a replay plays.
export const REPLAY_TICK_MS = 200;
// OWNER REQUEST (Dec 26 2026): "can we better animate between crumb jumps so the marker
// slides along the path instead of jumping." The clock still moves once per tick, but the
// map dot is drawn from its own eased position: each tick starts a short linear glide from
// where the dot is to the new crumb, so it slides instead of stepping. The camera keeps
// following the store's position, so the follow rate is unchanged.
export const REPLAY_GLIDE_MS = 200;
// A glide only covers a short hop; a bigger move is a different place (a leg boundary or
// a timeline jump) and the dot snaps there rather than flying across the map.
export const REPLAY_GLIDE_MAX_M = 400;
// OWNER REQUEST (Dec 26 2026): "Change the forward and back buttons to every 5 points
// instead of 15 sec." So a step is counted in BREADCRUMB POINTS, not in time: the clock
// jumps to the fifth recorded crumb ahead of (or behind) the current one. That makes a
// step the same size everywhere on the map, however densely the trail was recorded.
export const REPLAY_STEP_POINTS = 5;
// Kept for the store's own fallback when a day has no samples to count.
export const REPLAY_STEP_MS = 15000;

const listeners = new Set();

let state = {
  active: false,
  loading: false,
  error: null,
  playing: false,
  direction: 1,
  cursorMs: null,
  track: null,
  contextKey: '',
  canReplay: false,
  driverId: null,
  date: null,
  driverName: '',
  // The replay driver's saved home coordinates, framed in phase 1. A past date has
  // no home marker on the map itself, so the replay carries its own.
  home: null
};

let timer = null;

/**
 * The camera tells the clock how fast to run. ReplayMarkerLayer calls this whenever the map's
 * zoom changes: 1 normally, REPLAY_ZOOMED_SPEED_SCALE once the camera is at its ceiling.
 */
let speedScale = 1;
export const setReplaySpeedScale = (value) => {
  const next = Number(value);
  speedScale = Number.isFinite(next) && next > 0 ? next : 1;
};
/**
 * OWNER REPORT (Dec 26 2026): "it needs to check the zoom before it continues after each
 * stop because it seems to be restarting each new run at full speed even if the zoom it
 * maxed." Map events alone were not enough - a new leg starts right after a wait, and if no
 * zoomend/moveend had landed at that moment the clock kept the full rate. So the camera hands
 * the store a live zoom getter and the CLOCK ITSELF checks the zoom on every tick, before it
 * moves. The stored scale stays as the fallback for a replay with no map attached.
 */
let zoomProvider = null;
export const setReplayZoomProvider = (fn) => {
  zoomProvider = typeof fn === 'function' ? fn : null;
};
const cameraNow = () => {
  if (!zoomProvider) return null;
  try {
    const cam = zoomProvider();
    if (cam && typeof cam === 'object') {
      const zoom = Number(cam.zoom);
      const mpp = Number(cam.mpp);
      return Number.isFinite(zoom) && Number.isFinite(mpp) && mpp > 0 ? { zoom, mpp } : null;
    }
    const z = Number(cam);
    return Number.isFinite(z) ? { zoom: z, mpp: null } : null;
  } catch { return null; }
};
export const getReplaySpeedScale = () => {
  const cam = cameraNow();
  if (cam) {
    // No pixel scale (an old caller): fall back to the zoom rule alone.
    if (cam.mpp == null) return cam.zoom >= REPLAY_ZOOM_SLOW_FROM ? REPLAY_ZOOMED_SPEED_SCALE : 1;
    return replaySpeedScaleFor({ mps: Infinity, mpp: cam.mpp, zoom: cam.zoom });
  }
  return speedScale;
};
/** The scale for a cursor, using the leg's own speed and the camera's pixel scale. */
const speedScaleForCursor = (track, ms) => {
  const cam = cameraNow();
  if (cam && cam.mpp != null) {
    return replaySpeedScaleFor({ mps: speedAt(track, ms), mpp: cam.mpp, zoom: cam.zoom });
  }
  if (cam) return cam.zoom >= REPLAY_ZOOM_SLOW_FROM ? REPLAY_ZOOMED_SPEED_SCALE : 1;
  return speedScale;
};

export const getReplayState = () => state;

export const subscribeReplay = (fn) => {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
};

const emit = () => { for (const fn of listeners) { try { fn(); } catch { /* a dead listener must not stop the rest */ } } };

const set = (patch) => {
  state = { ...state, ...patch };
  emit();
};

const stopTimer = () => {
  if (timer) { clearInterval(timer); timer = null; }
};

const clampCursor = (ms) => {
  const { track } = state;
  if (!track || !Number.isFinite(track.startMs) || !Number.isFinite(track.endMs)) return ms;
  return Math.min(track.endMs, Math.max(track.startMs, ms));
};

const startTimer = () => {
  stopTimer();
  timer = setInterval(() => {
    const { active, playing, track, cursorMs, direction } = state;
    if (!active || !playing || !track) { stopTimer(); return; }
    const here = Number.isFinite(cursorMs) ? cursorMs : track.startMs;
    // OWNER REQUEST (Dec 26 2026): "we can speed up the time line when there are long
    // waits at stops too." While the clock sits inside a stop's arrival -> completion
    // span, or in a dead gap where the driver recorded no movement (between legs, a
    // break), the dot is standing still, so the clock runs REPLAY_WAIT_BOOST times faster.
    const boost = isWaitAt(track, here) ? REPLAY_WAIT_BOOST : 1;
    // Checked per tick, so a new leg can never restart at the full rate while the map is
    // already pulled in. OWNER REQUEST (Dec 26 2026): "also we can speed up the movement even
    // at zoom 17 or greater when on walking mode paths." A walked leg crawls at a close zoom,
    // so the damping is skipped there and the clock keeps the full rate.
    const speedScaleNow = isWalkingAt(track, here, { cyclingAsWalking: winterCyclingAsWalkingSync() }) ? 1 : speedScaleForCursor(track, here);
    const next = here + REPLAY_TICK_MS * REPLAY_SPEED * boost * speedScaleNow * direction;
    const atEnd = direction > 0 ? next >= track.endMs : next <= track.startMs;
    set({ cursorMs: clampCursor(next), playing: !atEnd, direction });
    if (atEnd) stopTimer();
  }, REPLAY_TICK_MS);
};

/**
 * Keep the store honest about what the Dashboard is showing. Called on every
 * render of the FAB row; it only acts when the driver or the date actually
 * changed, so it cannot churn.
 */
export const syncReplayContext = ({ driverId, dateKey, driverName = '', home = null }) => {
  const id = driverId && driverId !== 'all' ? String(driverId) : null;
  const canReplay = canReplayDay({ driverId, dateKey, todayKey: edmontonTodayKey() });
  const contextKey = `${id || ''}|${dateKey || ''}`;
  // OWNER REPORT (Dec 26 2026): "Phase 1 is not seeing ... his home location."
  // A replayed day is finished, so the map's own home markers are switched off for
  // past dates; the replay carries the driver's saved home coordinates itself.
  const homeLat = Number(home?.lat);
  const homeLng = Number(home?.lng);
  const homePatch = Number.isFinite(homeLat) && Number.isFinite(homeLng) ? { home: { lat: homeLat, lng: homeLng } } : null;
  if (state.contextKey === contextKey && state.canReplay === canReplay) {
    const patch = {};
    if (driverName && state.driverName !== driverName) patch.driverName = driverName;
    if (homePatch && (state.home?.lat !== homePatch.home.lat || state.home?.lng !== homePatch.home.lng)) patch.home = homePatch.home;
    if (Object.keys(patch).length) set(patch);
    return;
  }
  const contextChanged = state.contextKey !== contextKey;
  const patch = { contextKey, canReplay, driverId: id, date: dateKey || null, driverName: driverName || state.driverName };
  if (homePatch) patch.home = homePatch.home;
  if (contextChanged && state.active) {
    // A different driver or day means the loaded trail no longer belongs to what
    // is on screen: leave replay rather than draw the wrong person's trail.
    stopTimer();
    Object.assign(patch, { active: false, playing: false, track: null, cursorMs: null, error: null, loading: false });
  }
  set(patch);
};

/** Enter replay for the current context and load the trail. */
export const armReplay = async () => {
  const { driverId, date } = state;
  if (!driverId || !date) return;
  set({ loading: true, error: null });
  try {
    const [crumbs, deliveries, activity] = await Promise.all([
      loadBreadcrumbsForDriver(driverId, date).catch(() => ({ historical: [], current: [] })),
      base44.entities.Delivery.filter({ driver_id: driverId, delivery_date: date }, 'stop_order', 300).catch(() => []),
      // OWNER REPORT (Dec 26 2026): the first leg of the day has no previous stop, so it
      // is anchored on when the driver went on duty. Robert's Dec 24 first leg must run
      // 9:35 -> 10:06, not from an invented window.
      base44.entities.DriverDailyActivity.filter({ driver_id: driverId, activity_date: date }, 'activity_date', 5).catch(() => [])
    ]);
    const onDutyMs = (() => {
      let best = 0;
      for (const row of Array.isArray(activity) ? activity : []) {
        const segs = Array.isArray(row?.activity_segments) ? row.activity_segments : [];
        for (const seg of segs) {
          const ms = stopTimeMs(seg?.start_time, date);
          if (Number.isFinite(ms) && ms > 0 && (!best || ms < best)) best = ms;
        }
      }
      return best;
    })();
    const track = buildReplayTrack({
      current: crumbs?.current || [],
      historical: crumbs?.historical || [],
      deliveries: Array.isArray(deliveries) ? deliveries : [],
      date,
      onDutyMs
    });
    if (!track.hasTrack) {
      set({ loading: false, active: false, playing: false, track: null, cursorMs: null, error: 'No breadcrumb trail recorded for that day.' });
      return;
    }
    stopTimer();
    set({
      loading: false,
      active: true,
      playing: false,
      direction: 1,
      track,
      cursorMs: track.startMs,
      error: null
    });
  } catch (err) {
    set({ loading: false, active: false, playing: false, error: String(err?.message || err) });
  }
};

/** Leave replay entirely. */
export const disarmReplay = () => {
  speedScale = 1;
  zoomProvider = null;
  stopTimer();
  set({ active: false, playing: false, cursorMs: null, track: null, error: null, loading: false });
};

export const playReplay = (direction = 1) => {
  if (!state.active || !state.track) return;
  const dir = direction >= 0 ? 1 : -1;
  let cursor = state.cursorMs;
  if (!Number.isFinite(cursor)) cursor = state.track.startMs;
  // Pressing play at the end rewinds to the other end instead of doing nothing.
  if (dir > 0 && cursor >= state.track.endMs) cursor = state.track.startMs;
  if (dir < 0 && cursor <= state.track.startMs) cursor = state.track.endMs;
  set({ playing: true, direction: dir, cursorMs: cursor });
  startTimer();
};

export const pauseReplay = () => {
  stopTimer();
  set({ playing: false });
};

export const toggleReplayPlayback = () => {
  if (!state.active) return;
  if (state.playing) pauseReplay();
  else playReplay(state.direction || 1);
};

/** One tap = five breadcrumb points, and it pauses so the map holds still. */
export const stepReplay = (direction = 1) => {
  if (!state.active || !state.track) return;
  stopTimer();
  const samples = state.track.samples || [];
  const base = Number.isFinite(state.cursorMs) ? state.cursorMs : state.track.startMs;
  const dir = direction >= 0 ? 1 : -1;
  // Index of the crumb the clock is sitting on (or just before it).
  let idx = 0;
  for (let i = 0; i < samples.length; i += 1) {
    if (samples[i].t <= base) idx = i;
    else break;
  }
  const target = Math.max(0, Math.min(samples.length - 1, idx + dir * REPLAY_STEP_POINTS));
  const ms = samples.length ? samples[target].t : base + REPLAY_STEP_MS * dir;
  set({ playing: false, cursorMs: clampCursor(ms) });
};

/** Back to the start of the recorded day, paused. */
export const restartReplay = () => {
  if (!state.active || !state.track) return;
  stopTimer();
  set({ playing: false, cursorMs: state.track.startMs, direction: 1 });
};

/** Sliding or clicking the bar: 0 is the start of the day, 1 the end. */
export const seekReplayProgress = (progress) => {
  if (!state.active || !state.track) return;
  const ms = timeAtProgress(state.track, progress);
  if (!Number.isFinite(ms)) return;
  set({ cursorMs: clampCursor(ms) });
};

/** What the map should draw right now. */
export const replayFrame = () => {
  const { track, cursorMs, active } = state;
  if (!active || !track || !Number.isFinite(cursorMs)) return null;
  const position = positionAt(track, cursorMs);
  if (!position) return null;
  return {
    position,
    progress: progressAt(track, cursorMs),
    cursorMs
  };
};
