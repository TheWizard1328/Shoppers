/**
 * deviceCompass — the phone's own magnetometer, exposed as a plain heading.
 *
 * OWNER REQUEST (Nov 26 2026): "link our new compass icon to the phones compass
 * and have the compass icon always point North based on the driver's current
 * bearing heading … unlink the compass icons rotation from the actual maps
 * current bearing rotation."
 *
 * So the needle now reads the DEVICE compass, not the map bearing:
 *   • Chrome on Android (PWA and the APK's WebView) fires
 *     `deviceorientationabsolute` with a real `alpha`, no permission prompt.
 *   • iOS 13+ Safari / standalone PWA exposes `webkitCompassHeading` but only
 *     after `DeviceOrientationEvent.requestPermission()`, which MUST be called
 *     from inside a real user gesture. `requestCompassPermission()` is written
 *     to be called straight from a pointerdown handler.
 *
 * Everything is event driven and throttled to ~12 Hz; the compass component
 * polls `getCompassHeading()` and falls back to the map bearing when the device
 * has no magnetometer (or the driver refused the iOS prompt).
 */

const EMIT_MS = 80;
/** A heading older than this is treated as unavailable (no sensor / revoked). */
const STALE_MS = 3000;

let heading = null;
let lastEventAt = 0;
let lastEmitAt = 0;
let started = false;
let permission = 'unknown'; // unknown | prompt | granted | denied | unsupported
const listeners = new Set();

const normalize = (v) => {
  const n = ((Number(v) || 0) % 360 + 360) % 360;
  return Number.isFinite(n) ? n : 0;
};

const emit = () => {
  listeners.forEach((fn) => {
    try { fn(); } catch { /* ignore */ }
  });
};

/** Edmonton magnetic declination: magnetic north sits ~12.5 deg EAST of true north. */
const MAGNETIC_DECLINATION_DEG = 12.5;

let debug = null;
let smoothed = null;
let lastAbsoluteAt = 0;
const diag = { firstAt: 0, lastAt: 0 };

/** Current screen rotation in degrees (0 portrait, 90/270 landscape). */
function screenAngle() {
  try {
    if (typeof screen !== 'undefined' && screen.orientation && screen.orientation.angle != null) {
      return Number(screen.orientation.angle) || 0;
    }
    if (typeof window !== 'undefined' && typeof window.orientation === 'number') {
      return Number(window.orientation) || 0;
    }
  } catch { /* ignore */ }
  return 0;
}

/**
 * OWNER REPORT (Nov 26 2026): the red needle pointed noticeably away from north.
 * Two causes, both fixed here:
 *   1. TILT. `alpha` alone is only a compass heading while the phone lies FLAT.
 *      Held upright in a mount it drifts badly. The heading must come from the
 *      full alpha/beta/gamma rotation matrix projected onto the horizontal plane.
 *   2. MAGNETIC vs TRUE north. `deviceorientationabsolute` reports MAGNETIC north
 *      (Edmonton is ~12.5 deg off true north); iOS `webkitCompassHeading` is
 *      already true. Declination is added only to the Android reading.
 * Screen rotation is compensated too, so landscape mounts read correctly.
 */
function tiltCompensatedHeading(alpha, beta, gamma) {
  // Standard device-orientation heading: rotate alpha/beta/gamma into the earth
  // frame and project the screen-up axis onto the horizontal plane, so an
  // upright phone in a mount still reads the true compass heading.
  const deg = Math.PI / 180;
  const x = (Number(beta) || 0) * deg;
  const y = (Number(gamma) || 0) * deg;
  const z = (Number(alpha) || 0) * deg;
  const cX = Math.cos(x), sX = Math.sin(x);
  const cY = Math.cos(y), sY = Math.sin(y);
  const cZ = Math.cos(z), sZ = Math.sin(z);
  const vx = -cZ * sY - sZ * sX * cY;
  const vy = -sZ * sY + cZ * sX * cY;
  // Near flat (screen up) or fully upright the horizontal projection of the
  // reference axis collapses to ~0 and the angle becomes pure noise, which made
  // the needle spin. Refuse those readings and let the caller use plain alpha.
  if (!Number.isFinite(vx) || !Number.isFinite(vy)) return null;
  if (Math.hypot(vx, vy) < 0.2) return null;
  let h = Math.atan(vx / vy);
  if (vy < 0) h += Math.PI;
  else if (vx < 0) h += 2 * Math.PI;
  const degOut = (h * 180) / Math.PI;
  if (!Number.isFinite(degOut)) return null;
  return normalize(degOut);
}

/**
 * OWNER REPORT (Nov 26 2026): the needle sat a steady ~45-70 deg clockwise of
 * true north in both directions of travel (the phone logged alpha 3/beta 75 with
 * the vehicle heading east, i.e. the magnetometer itself was reading tens of
 * degrees off). A phone in a magnetic mount, or one whose magnetometer needs
 * calibration, reports a constant bias — and a constant bias is measurable: while
 * the vehicle is actually moving, the GPS course IS the direction of travel.
 * So the app learns the bias from the GPS course and removes it. No GPS course
 * (stopped, no fix) means the last learned bias is kept.
 */
const BIAS_KEY = 'rxdeliver_compass_bias';
let bias = 0;
try {
  const stored = Number(localStorage.getItem(BIAS_KEY));
  if (Number.isFinite(stored) && Math.abs(stored) < 180) bias = stored;
} catch { /* ignore */ }
let courseWatchId = null;
let courseSamples = [];
let courseLastResidual = null;

/**
 * OWNER REPORT (Dec 18 2026): "the compass is off and it's either pointing
 * slightly off the actual direction that the driver is going by at least 45 deg
 * or it's always pointing North even though the driver is not facing north …
 * my phone is on a magnetic mount and I do believe there's magnets on the back
 * of my case."
 *
 * His own phone (My-Phone ab3d0902, APK) was logging, every minute:
 *   {"absolute":true,"alpha":4,"beta":77,"gamma":-3,"source":"android",
 *    "bias":56,"heading":65,"courseSamples":0,"courseResidual":null}
 * i.e. the magnetometer reported 9 deg while the phone was travelling some other
 * direction, a 56 deg bias learned on an older drive was being added on top, and
 * the course learner held ZERO samples, so the bias was never re-checked. Two
 * separate faults:
 *   1. A magnet sitting against the phone bends the magnetometer by an amount
 *      that is not constant, so no learned offset can rescue it. The direction of
 *      travel cannot be bent by a magnet.
 *   2. The learner needed coords.speed/coords.heading from the browser, and
 *      Android Chrome frequently reports both as null, so it silently never ran.
 * The needle is now driven by the GPS COURSE while the vehicle or driver is
 * actually moving, and only falls back to the bias-corrected magnetometer when
 * stationary. Speed and course are computed from consecutive fixes when the
 * browser omits them.
 */
const R_EARTH_M = 6371000;
/** Below this the course is noise: a slow walk still counts (1.2 m/s = 4.3 km/h). */
const COURSE_MIN_SPEED = 1.2;
/** A course stays good this long after the last fix, so a red light does not
 *  snap the needle back onto a magnet-distorted sensor. */
const COURSE_FRESH_MS = 20000;
/** Shortest displacement that yields a believable bearing (~GPS noise floor). */
const COURSE_MIN_MOVE_M = 20;

let gpsCourse = null;        // device heading implied by the direction of travel
let gpsCourseAt = 0;
let gpsSpeed = null;         // m/s
let courseAnchor = null;     // { lat, lon, t } the bearing is measured from
let magScreenHeading = null; // magnetometer heading in SCREEN space, pre-bias

function distanceMeters(a, b) {
  const dLat = (b.lat - a.lat) * Math.PI / 180;
  const dLon = (b.lon - a.lon) * Math.PI / 180;
  const lat1 = a.lat * Math.PI / 180;
  const lat2 = b.lat * Math.PI / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * R_EARTH_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

function bearingDeg(a, b) {
  const lat1 = a.lat * Math.PI / 180;
  const lat2 = b.lat * Math.PI / 180;
  const dLon = (b.lon - a.lon) * Math.PI / 180;
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  return normalize((Math.atan2(y, x) * 180) / Math.PI);
}

const shortestDelta = (from, to) => ((to - from + 540) % 360) - 180;

function onCourseFix(pos) {
  const c = pos && pos.coords;
  if (!c) return;
  const lat = Number(c.latitude);
  const lon = Number(c.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
  const acc = Number(c.accuracy);
  const at = Number(pos.timestamp) || Date.now();

  let speed = Number(c.speed);
  if (!Number.isFinite(speed) || speed < 0) speed = null;
  let course = Number(c.heading);
  if (!Number.isFinite(course) || course < 0) course = null;

  // Derive what the browser did not supply. A fix pair is only trusted when the
  // reading is decent and the driver actually moved far enough for a bearing.
  if (!Number.isFinite(acc) || acc <= 60) {
    if (!courseAnchor) {
      courseAnchor = { lat, lon, t: at };
    } else {
      const moved = distanceMeters(courseAnchor, { lat, lon });
      const dt = (at - courseAnchor.t) / 1000;
      if (dt > 0.4) {
        if (speed == null) speed = moved / dt;
        if (moved >= COURSE_MIN_MOVE_M) {
          if (course == null) course = bearingDeg(courseAnchor, { lat, lon });
          courseAnchor = { lat, lon, t: at };
        }
      }
    }
  }

  gpsSpeed = speed;
  const moving = course != null && speed != null && speed >= COURSE_MIN_SPEED;
  if (moving) {
    gpsCourse = normalize(course);
    gpsCourseAt = Date.now();
    // Keep the needle alive off the course alone, so a device whose sensor only
    // fires relative frames (or none at all) still points at real north while
    // the driver moves.
    if (smoothed == null) smoothed = gpsCourse;
    else {
      const delta = ((gpsCourse - smoothed + 540) % 360) - 180;
      if (Math.abs(delta) > 5) smoothed = normalize(smoothed + delta * 0.45);
    }
    heading = smoothed;
    if (debug) { debug.heading = Math.round(smoothed); debug.source = 'gps'; }
  }

  // Learn the magnetometer bias from the RAW sensor reading (pre-bias) against
  // the real course, so the stationary reading is right too.
  if (!moving || magScreenHeading == null) return;
  const residual = shortestDelta(magScreenHeading, gpsCourse);
  courseLastResidual = Math.round(residual);
  if (Math.abs(residual) > 120) return;
  courseSamples.push(residual);
  if (courseSamples.length > 5) courseSamples.shift();
  if (courseSamples.length < 3) return;
  const sorted = [...courseSamples].sort((a, b) => a - b);
  // Only learn when the samples agree (a steady drive, not a turn).
  if (sorted[sorted.length - 1] - sorted[0] > 25) return;
  const mid = sorted[Math.floor(sorted.length / 2)];
  bias = normalize(bias + mid * 0.5);
  try { localStorage.setItem(BIAS_KEY, String(Math.round(bias * 10) / 10)); } catch { /* ignore */ }
  if (debug) debug.bias = Math.round(bias);
}

// OWNER REPORT (Nov 30 2026 20:02): the phone froze at the phase-1 auto zoom. The
// calibration watch is a second GPS subscription opened the instant the compass
// mounts, i.e. during map boot, so it is deferred until the map has settled.
let courseStartTimer = null;
function startCourseCalibration() {
  if (courseWatchId != null || courseStartTimer != null) return;
  courseStartTimer = setTimeout(() => { courseStartTimer = null; openCourseWatch(); }, 15000);
}

function openCourseWatch() {
  if (courseWatchId != null) return;
  try {
    if (typeof navigator === 'undefined' || !navigator.geolocation) return;
    courseWatchId = navigator.geolocation.watchPosition(onCourseFix, () => {}, {
      enableHighAccuracy: false, maximumAge: 5000, timeout: 20000
    });
  } catch { courseWatchId = null; }
}

/** Forget the learned bias (the needle falls back to the raw sensor). */
export function resetCompassBias() {
  bias = 0;
  courseSamples = [];
  courseLastResidual = null;
  courseAnchor = null;
  try { localStorage.removeItem(BIAS_KEY); } catch { /* ignore */ }
  if (debug) debug.bias = 0;
  emit();
}

function handleOrientation(e) {
  if (!e) return;
  let h = null;
  let sensor = 'none';
  let raw = null;
  if (typeof e.webkitCompassHeading === 'number' && Number.isFinite(e.webkitCompassHeading)) {
    // iOS: already a TRUE compass heading in degrees clockwise from north.
    h = e.webkitCompassHeading;
    sensor = 'ios';
    raw = h;
  } else if (e.alpha != null) {
    const absolute = e.absolute === true || e.type === 'deviceorientationabsolute';
    if (absolute) lastAbsoluteAt = Date.now();
    // OWNER REPORT (Nov 26 2026): the needle spun in circles. Chrome fires BOTH
    // `deviceorientationabsolute` (magnetic reference, stable) and a RELATIVE
    // `deviceorientation` (arbitrary zero) on the same page, so alternating
    // readings threw the needle between two frames. An absolute reading always
    // wins; relative is only used when nothing absolute has arrived for 2s.
    if (!absolute && Date.now() - lastAbsoluteAt < 2000) return;
    raw = 360 - Number(e.alpha);
    const tilt = tiltCompensatedHeading(e.alpha, e.beta, e.gamma);
    h = normalize((tilt == null ? raw : tilt) + MAGNETIC_DECLINATION_DEG);
    sensor = absolute ? 'android' : 'relative';
  }
  if (h == null || !Number.isFinite(Number(h))) return;
  const angle = screenAngle();
  // The needle is drawn in screen space, so remove the screen's own rotation.
  const magScreen = normalize(h - angle);
  magScreenHeading = magScreen;

  // The course wins while it is fresh: a magnet on the case or the mount cannot
  // bend the direction of travel, and it is the same reference the driver judges
  // the needle against ("the direction I am going").
  const courseFresh = gpsCourse != null && Date.now() - gpsCourseAt < COURSE_FRESH_MS;
  const source = courseFresh ? 'gps' : (sensor === 'relative' ? 'relative' : 'device');
  const next = courseFresh ? normalize(gpsCourse) : normalize(magScreen + bias);
  // Low-pass on the circle: magnetometer noise of a degree or two otherwise
  // reads as a shivering needle. A deadband keeps it still when the phone is not
  // moving, and the easing settles a real turn in ~0.3s.
  const deadband = courseFresh ? 5 : 3;
  const ease = courseFresh ? 0.45 : 0.35;
  if (smoothed == null) {
    smoothed = next;
  } else {
    const delta = ((next - smoothed + 540) % 360) - 180;
    if (Math.abs(delta) > deadband) smoothed = normalize(smoothed + delta * ease);
  }
  heading = smoothed;
  debug = {
    source, sensor, alpha: e.alpha, beta: e.beta, gamma: e.gamma, raw,
    magneticPlusDeclination: h, magScreen: Math.round(magScreen), screenAngle: angle,
    bias: Math.round(bias), heading: Math.round(heading),
    gpsCourse: gpsCourse == null ? null : Math.round(gpsCourse),
    gpsSpeed: gpsSpeed == null ? null : Math.round(gpsSpeed * 10) / 10,
    courseAgeMs: gpsCourseAt ? Date.now() - gpsCourseAt : null
  };
  lastEventAt = Date.now();
  // Diagnostics: the first event, then one heartbeat a minute, so the app log
  // stream shows exactly what this device's sensor reports.
  const nowMs = lastEventAt;
  if (!diag.firstAt || nowMs - diag.lastAt > 60000) {
    diag.firstAt = diag.firstAt || nowMs;
    diag.lastAt = nowMs;
    try {
      // eslint-disable-next-line no-console
      console.warn('[Compass] ' + JSON.stringify({
        type: e.type, absolute: e.absolute === true, alpha: Math.round(Number(e.alpha) || 0),
        beta: Math.round(Number(e.beta) || 0), gamma: Math.round(Number(e.gamma) || 0),
        screenAngle: screenAngle(), source, sensor, bias: Math.round(bias), heading: Math.round(heading),
        magScreen: Math.round(magScreen), gpsCourse: gpsCourse == null ? null : Math.round(gpsCourse),
        gpsSpeed: gpsSpeed == null ? null : Math.round(gpsSpeed * 10) / 10,
        courseAgeMs: gpsCourseAt ? Date.now() - gpsCourseAt : null,
        // OWNER REPORT (Dec 3 2026, second round): the needle still reads tens of
        // degrees off, so the heartbeat now carries the GPS-course learner's state
        // (agreeing samples held, and the last residual it saw) - that is what
        // tells us whether the sensor bias is constant (learnable) or the
        // magnetometer is being disturbed (not learnable).
        courseSamples: courseSamples.length, courseResidual: courseLastResidual
      }));
    } catch { /* ignore */ }
  }
  if (nowMs - lastEmitAt < EMIT_MS) return;
  lastEmitAt = lastEventAt;
  emit();
}

function attach() {
  if (typeof window === 'undefined' || started) return;
  started = true;
  try {
    window.addEventListener('deviceorientationabsolute', handleOrientation, true);
    window.addEventListener('deviceorientation', handleOrientation, true);
  } catch { /* no window */ }
}

/** Start listening without prompting (Android works immediately). */
export function startDeviceCompass() {
  if (typeof window === 'undefined') return;
  if (!window.DeviceOrientationEvent) { permission = 'unsupported'; return; }
  if (typeof window.DeviceOrientationEvent.requestPermission === 'function') {
    if (permission === 'unknown') permission = 'prompt';
    attach();
    startCourseCalibration();
    return;
  }
  permission = 'granted';
  attach();
  startCourseCalibration();
}

/**
 * Ask for the compass. Safe to call on every gesture — it only prompts once and
 * is a no-op where no permission is needed. Returns the resulting state.
 */
export async function requestCompassPermission() {
  if (typeof window === 'undefined') return 'unsupported';
  const DOE = window.DeviceOrientationEvent;
  if (!DOE) { permission = 'unsupported'; emit(); return permission; }
  if (typeof DOE.requestPermission !== 'function') {
    permission = 'granted';
    attach();
    emit();
    return permission;
  }
  if (permission === 'granted' || permission === 'denied') {
    attach();
    return permission;
  }
  try {
    const res = await DOE.requestPermission();
    permission = res === 'granted' ? 'granted' : 'denied';
  } catch {
    // NotAllowedError = called outside a gesture, or the driver dismissed it.
    permission = 'denied';
  }
  if (permission === 'granted') attach();
  emit();
  return permission;
}

/** Diagnostics for the compass needle: last raw values, declination and result. */
export function getCompassDebug() {
  return debug ? { ...debug, stale: Date.now() - lastEventAt > STALE_MS } : null;
}

/** Live compass heading in degrees clockwise from north, or null when unknown. */
export function getCompassHeading() {
  if (heading == null) return null;
  // A fresh GPS course needs no magnetometer at all, so it answers even when the
  // sensor is absent, relative-only or stale. This is what stops the needle from
  // falling back to the map bearing (i.e. always pointing north) while moving.
  if (gpsCourse != null && Date.now() - gpsCourseAt < COURSE_FRESH_MS) return heading;
  if (Date.now() - lastEventAt > STALE_MS) return null;
  // OWNER REPORT (Dec 3 2026): "the compass is pointing in the completely wrong
  // direction, I am heading about Eastward but the compass is not pointing
  // Eastward." His phone (My-Phone) was logging RELATIVE deviceorientation
  // frames at that moment (absolute:false, type 'deviceorientation'), and a
  // relative frame's zero is arbitrary — it tracks yaw changes but has NO north
  // reference at all, so any needle drawn from it is a made-up direction. It was
  // only dimmed before, which still showed a confident wrong answer. Relative
  // readings are now treated as "no compass": the caller falls back to the map
  // bearing, so the needle points at real north on the map instead of lying.
  if (debug && debug.source === 'relative') return null;
  return heading;
}

export function getCompassPermission() {
  return permission;
}

export function subscribeDeviceCompass(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export default {
  startDeviceCompass,
  requestCompassPermission,
  getCompassHeading,
  getCompassPermission,
  subscribeDeviceCompass,
};
