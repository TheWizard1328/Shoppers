/**
 * SQUARE SYNC STATUS BUS (owner request Dec 3 2026)
 *
 * "Anytime the page is open and something is syncing up in the background let's
 *  have it do the same thing to the button showing which level of the sync is
 *  being processed at the time with the spinner spinning and the button turning
 *  blue anytime any background sync is happening."
 *
 * Any sync path — the Refresh Square tap, the page-load sync, the sidebar
 * summary reload, the pending-swipe probe, a shared-snapshot pull — reports its
 * stage here, and the Refresh Square button reads it, so the button always
 * names the step that is running even when nobody tapped it.
 *
 * Counter-based: overlapping syncs never clear the button early, because the
 * busy state only ends when the LAST reporter calls end().
 *
 * Labels are deliberately ONE OR TWO WORDS (the owner's rule) — they render
 * inside a button: 'Payments…', 'Catalog…', 'Deliveries…', 'Balances…',
 * 'Snapshot…', 'Swipes…', 'Badge…'.
 */
import { useEffect, useState } from 'react';

const listeners = new Set();
let depth = 0;
let stage = '';
let lastStage = '';

function emit() {
  const state = { busy: depth > 0, stage: depth > 0 ? stage : '', lastStage };
  listeners.forEach((cb) => {
    try { cb(state); } catch { /* a listener never breaks a sync */ }
  });
}

/** Start a sync (optionally naming its first stage). Returns a done() closure. */
export function beginSquareSync(label) {
  depth += 1;
  if (label) { stage = label; lastStage = label; }
  emit();
  let ended = false;
  return function done() {
    if (ended) return;
    ended = true;
    depth = Math.max(0, depth - 1);
    if (depth === 0) stage = '';
    emit();
  };
}

/** Rename the running stage without changing the depth. */
export function setSquareSyncStage(label) {
  if (!label || depth === 0) return;
  stage = label;
  lastStage = label;
  emit();
}

/** Read the current state outside React. */
export function getSquareSyncState() {
  return { busy: depth > 0, stage: depth > 0 ? stage : '', lastStage };
}

export function subscribeSquareSync(cb) {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** React hook: live { busy, stage, lastStage } for the sync button. */
export function useSquareSyncState() {
  const [state, setState] = useState(() => getSquareSyncState());
  useEffect(() => {
    const unsub = subscribeSquareSync(setState);
    // Catch anything that started between render and subscribe.
    setState(getSquareSyncState());
    return unsub;
  }, []);
  return state;
}
