/**
 * Settled screen-ratio watcher (owner spec, Dec 20 2026).
 *
 * "need to make sure that once the screen ratio has changed for longer then 2 sec
 *  that the mapcyclefab is activated if in phase 1 for .5 sec if in phase 2 or 3
 *  then update the map for those phases."
 *
 * A resize fires continuously while a window is dragged or a device rotates, so
 * the refit must wait for the ratio to be STABLE, not merely to have changed once.
 * Every change restarts the clock; the callback fires only after `stableMs` of
 * quiet, which is what "changed for longer than 2 sec" means in practice.
 *
 * The ASPECT ratio is compared, not raw pixels, so a scrollbar appearing, a mobile
 * URL bar sliding away, or a keyboard shrinking the viewport is not a ratio change.
 * A focused text field is ignored outright: typing must never move the map.
 *
 * Timers and the viewport are injected so the timing can be tested in node without
 * a DOM, and so the hook keeps a single source of truth for the rule.
 */

export const SCREEN_RATIO_STABLE_MS = 2000;
export const SCREEN_RATIO_EPSILON = 0.02;

/**
 * @param {object}   args
 * @param {Function} args.onSettle    called once the ratio has been stable
 * @param {Function} args.getViewport () => {w, h} in CSS pixels
 * @param {Function} [args.isEditing] () => true when a text field owns focus
 * @param {number}   [args.stableMs=2000]
 * @param {number}   [args.epsilon=0.02] relative aspect change that counts
 * @param {Function} [args.setTimer]   defaults to setTimeout
 * @param {Function} [args.clearTimer] defaults to clearTimeout
 */
export function createScreenRatioSettle({
  onSettle,
  getViewport,
  isEditing,
  stableMs = SCREEN_RATIO_STABLE_MS,
  epsilon = SCREEN_RATIO_EPSILON,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
} = {}) {
  const readRatio = () => {
    try {
      const v = getViewport?.() || {};
      const w = Number(v.w) || 0;
      const h = Number(v.h) || 0;
      if (!w || !h) return null;
      return w / h;
    } catch {
      return null;
    }
  };

  let lastRatio = readRatio();
  let timer = null;

  const cancel = () => {
    if (timer) clearTimer(timer);
    timer = null;
  };

  /**
   * @returns {boolean} true when this change armed the settle timer
   */
  const handleChange = () => {
    if (typeof isEditing === 'function' && isEditing()) return false;
    const ratio = readRatio();
    if (ratio == null || lastRatio == null) return false;
    if (Math.abs(ratio - lastRatio) / lastRatio < epsilon) return false;
    lastRatio = ratio;
    cancel();
    timer = setTimer(() => {
      timer = null;
      try { onSettle?.(); } catch { /* a failed refit must not break the watcher */ }
    }, stableMs);
    return true;
  };

  return { handleChange, cancel, get pending() { return timer != null; } };
}
