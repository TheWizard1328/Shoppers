/**
 * updateNoticeStamp — the "Update installed" balloon's trigger.
 *
 * OWNER RULE (Dec 17 2026): "the update has been installed message balloon ...
 * let's make sure that it clears itself after 5 minutes. It's currently it stays
 * on the screen permanently unless the balloon itself is clicked" and "make sure
 * it only appears after a restart if the balloon for an update is available was
 * clicked before the restart".
 *
 * OWNER CORRECTION (Dec 17 2026): the confirmation appears when EITHER the user
 * clicked the update-available balloon (green arrow balloon, desktop sidebar
 * balloon, Settings update action, patient portal update button) OR the app
 * restarted itself to apply an update (the idle/backgrounded auto-apply and the
 * preview host reloading onto a new build). Any other restart — a plain reload,
 * a crash, a normal cold launch — stamps nothing, so it greets the user with no
 * balloon at all.
 */
const STAMP_KEY = 'rxdeliver_update_requested_at';
const LEGACY_KEY = 'rxdeliver_auto_updated_at';
// A restart lands within seconds of the tap; anything older is a stale stamp.
export const UPDATE_NOTICE_WINDOW_MS = 15 * 60 * 1000;

export function markUpdateRequestedByUser() {
  try { localStorage.setItem(STAMP_KEY, String(Date.now())); } catch { /* storage blocked — no confirmation */ }
}

/** Reads and consumes the stamp. Returns the tap time in ms, or 0 when the
 *  restart was not requested by the user. */
export function takeUpdateRequestedByUser() {
  let ts = 0;
  try {
    ts = Number(localStorage.getItem(STAMP_KEY)) || 0;
    localStorage.removeItem(STAMP_KEY);
    // A pre-w313 build may have left the old auto-update stamp behind; it must
    // never raise a confirmation nobody clicked for.
    localStorage.removeItem(LEGACY_KEY);
  } catch { /* storage blocked */ }
  if (!ts || Date.now() - ts > UPDATE_NOTICE_WINDOW_MS) return 0;
  return ts;
}
