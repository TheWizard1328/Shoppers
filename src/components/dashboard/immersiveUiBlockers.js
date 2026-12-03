/**
 * immersiveUiBlockers — a tiny shared registry of "the driver is looking at
 * something" states that must keep immersive mode OFF.
 *
 * OWNER RULE (Dec 3 2026): "immersive mode should be disabled as long as the
 * stats card or a stop card is expanded or if the stop card menu is open. As
 * soon as the stats card is not expanded or the stop cards not expanded or the
 * stop card menu has been closed then we can reactivate immersive mode 5
 * seconds later as long as there's no more user interaction."
 *
 * Each UI surface registers a KEY (its own stable id) while it is open and
 * clears it when it closes, so several open cards/menus compose naturally:
 * immersive mode only comes back when the registry is EMPTY again.
 *
 * Deliberately dependency-free and framework-agnostic (a Set plus listeners)
 * so any component can call it without a context provider.
 */

// ms to wait after the last blocker clears before immersive may re-engage
export const IMMERSIVE_UI_REACTIVATE_DELAY_MS = 5000;
// ms any physical interaction keeps immersive mode off
export const IMMERSIVE_INTERACTION_HOLD_MS = 30000;

const active = new Set();
const listeners = new Set();

const emit = () => {
  const blocked = active.size > 0;
  for (const fn of Array.from(listeners)) {
    try { fn(blocked); } catch { /* a listener must never break the UI */ }
  }
};

/** Register (active=true) or release (active=false) a blocker key. */
export const setImmersiveUiBlocker = (key, isActive) => {
  if (!key) return;
  const k = String(key);
  const has = active.has(k);
  if (isActive && !has) {
    active.add(k);
    emit();
  } else if (!isActive && has) {
    active.delete(k);
    emit();
  }
};

/** Convenience for unmount cleanup. */
export const clearImmersiveUiBlocker = (key) => setImmersiveUiBlocker(key, false);

/** Is anything currently holding immersive mode off? */
export const hasImmersiveUiBlocker = () => active.size > 0;

/** Current keys — diagnostics only. */
export const getImmersiveUiBlockers = () => Array.from(active);

/**
 * Subscribe to blocker changes. The callback receives `blocked` (boolean).
 * Returns an unsubscribe function.
 */
export const subscribeImmersiveUiBlockers = (fn) => {
  if (typeof fn !== 'function') return () => {};
  listeners.add(fn);
  return () => { listeners.delete(fn); };
};

// Re-sync marker (Dec 3 2026): the 10:47 w4 push reached Base44's GitHub webhook
// (delivery 3857560194428977152, HTTP 200) but the platform never created a
// checkpoint or preview build for it, so all devices stayed on w3. This
// comment-only change re-fires the webhook so the w4 tree gets built.
