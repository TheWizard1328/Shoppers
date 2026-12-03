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

const shortestDelta = (from, to) => ((to - from + 540) % 360) - 180;

function onCourseFix(pos) {
  const c = pos && pos.coords;
  if (!c || heading == null) return;
  const speed = Number(c.speed);
  const course = Number(c.heading);
  // Only trust a course while clearly driving, with a sane accuracy.
  if (!Number.isFinite(speed) || speed < 4) return;
  if (!Number.isFinite(course) || course < 0) return;
  if (Number.isFinite(Number(c.accuracy)) && Number(c.accuracy) > 60) return;
  const residual = shortestDelta(heading, course);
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
  try { localStorage.removeItem(BIAS_KEY); } catch { /* ignore */ }
  if (debug) debug.bias = 0;
  emit();
}

function handleOrientation(e) {
  if (!e) return;
  let h = null;
  let source = 'none';
  let raw = null;
  if (typeof e.webkitCompassHeading === 'number' && Number.isFinite(e.webkitCompassHeading)) {
    // iOS: already a TRUE compass heading in degrees clockwise from north.
    h = e.webkitCompassHeading;
    source = 'ios';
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
    source = absolute ? 'android' : 'relative';
  }
  if (h == null || !Number.isFinite(Number(h))) return;
  const angle = screenAngle();
  // The needle is drawn in screen space, so remove the screen's own rotation.
  const next = normalize(h - angle + bias);
  // Low-pass on the circle: magnetometer noise of a degree or two otherwise
  // reads as a shivering needle. A 3 deg deadband keeps it perfectly still when
  // the phone is not moving, and 0.35 easing settles a real turn in ~0.3s.
  if (smoothed == null) {
    smoothed = next;
  } else {
    const delta = ((next - smoothed + 540) % 360) - 180;
    if (Math.abs(delta) > 3) smoothed = normalize(smoothed + delta * 0.35);
  }
  heading = smoothed;
  debug = { source, alpha: e.alpha, beta: e.beta, gamma: e.gamma, raw, magneticPlusDeclination: h, screenAngle: angle, bias: Math.round(bias), heading };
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
        screenAngle: screenAngle(), source, bias: Math.round(bias), heading: Math.round(heading),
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
