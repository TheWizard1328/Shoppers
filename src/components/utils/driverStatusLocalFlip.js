/**
 * driverStatusLocalFlip — the instant, local-first half of a duty-status change.
 *
 * OWNER REPORT (Dec 3 2026): "when the driver says yes to switch to on break, or
 * yes to go on duty again, everything seems to update correctly, especially for
 * other devices — the websocket transmissions update the other devices quite
 * quickly — but the local device for the driver on their primary device all of
 * these status updates are a bit slow, it's like it's waiting for some of the
 * background sync managers to update the UI ... sometimes it looks as though the
 * driver is on break or has returned back on duty but the toggle is stuck in the
 * previous state until a refresh cycle."
 *
 * The DriverStatusToggle and the Start-button path (stopCardDutyToggle) both
 * write the AppUser record into IndexedDB and fire the three UI events
 * (appUserUpdated / driverLocationsUpdated / driverStatusChanged) themselves, so
 * their toggle snaps immediately. The auto idle / break detector only called the
 * backend setDriverStatus function, so the ONLY thing that could move the toggle
 * on the driver's own device was the next realtime/background sync — which is
 * exactly the lag he described.
 *
 * This helper is that same local flip, extracted so any non-React caller (the
 * auto idle detector) can apply it the same way, in the same order, with the
 * same events. The backend call still runs afterwards as the source of truth; a
 * failure reverts through this same helper so the toggle can never sit on a
 * status the server refused.
 */
import { offlineDB } from './offlineDatabase';

/**
 * Flip a driver's duty status locally: IDB record + the three UI events.
 * Returns { previousStatus, updated } or null when it could not run.
 */
export async function applyDriverStatusLocally({ userId, newStatus, seedUser = null } = {}) {
  if (!userId || !newStatus) return null;

  let record = null;
  try {
    const rows = await offlineDB.getByIndex(offlineDB.STORES.APP_USERS, 'user_id', userId).catch(() => []);
    record = (Array.isArray(rows) && rows[0]) || null;
  } catch { record = null; }

  const previousStatus = record?.driver_status || null;
  const nowIso = new Date().toISOString();
  const updated = {
    ...(record || {}),
    user_id: userId,
    driver_status: newStatus,
    updated_date: nowIso,
    // A missing local record still gets a usable shell (the toggle reads
    // driver_status and the user's name off this object).
    ...(seedUser && !record?.user_name ? { user_name: seedUser.full_name || seedUser.user_name || '' } : {}),
    ...(record?.id ? { id: record.id } : {}),
  };

  try { await offlineDB.save(offlineDB.STORES.APP_USERS, updated); } catch { /* non-fatal */ }

  // GOING ON BREAK CLEARS THE NEXT-DELIVERY FLAG ON THE SCREEN TOO (owner report
  // Dec 17 2026 12:40). The backend clears the flag when the status becomes
  // on_break, but this device kept painting it: the current leg came off the map
  // while the stop's yellow badge stayed until the refresh spinner was tapped.
  // Clear it here in the same action — IDB, one silent commit and a UI push — so
  // the marker drops exactly when the leg does. Non-blocking: a break must never
  // fail on flag bookkeeping.
  if (newStatus === 'on_break') {
    try {
      const { clearNextFlagsLocally } = await import('./nextFlagLocal');
      const { edmontonTodayKey } = await import('./albertaTime');
      const clearedIds = await clearNextFlagsLocally({ driverId: userId, deliveryDate: edmontonTodayKey() });
      if (clearedIds.length > 0) {
        console.warn(`[driverStatusLocalFlip] on_break — cleared the next-delivery flag on ${clearedIds.length} stop(s) locally`);
      }
    } catch (err) {
      console.warn('[driverStatusLocalFlip] break flag clear skipped:', err?.message || err);
    }
  }

  // Same three events, same order as DriverStatusToggle / stopCardDutyToggle.
  try { window.dispatchEvent(new CustomEvent('appUserUpdated', { detail: { appUser: updated } })); } catch { /* no window */ }
  try { window.dispatchEvent(new CustomEvent('driverLocationsUpdated', { detail: { appUsers: [updated], mergeMode: 'merge' } })); } catch { /* no window */ }
  try { window.dispatchEvent(new CustomEvent('driverStatusChanged', { detail: { userId, newStatus } })); } catch { /* no window */ }

  return { previousStatus, updated };
}

export default applyDriverStatusLocally;
