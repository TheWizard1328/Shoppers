/**
 * autoDutyOnArrival — OWNER REQUEST (Dec 1 2026):
 * "if a driver is off duty or on break and is detected that they've just arrived
 * at the stop in their route which is their next or first stop that it
 * automatically marks them back on duty".
 *
 * This is the SAME arrival feature that stamps arrival_time and drops immersive
 * mode (arrivalTimeDetector), just no longer gated to on-duty drivers. It runs on
 * the three trigger points the tracker already has:
 *   • boot / first GPS fix        (updateLocationInDatabase -> heartbeat)
 *   • foreground resume           (same path, via the web-only refresh / resume fix)
 *   • live approach               (every heartbeat)
 *
 * Rules (owner spec):
 *  1. Only the ONE stop flagged isNextDelivery for today is ever evaluated.
 *     Zero or two-plus flagged stops → do nothing and warn.
 *  2. Arrival must be proven before any duty change: either arrival_time is
 *     already stamped on that stop, or the driver has stayed inside the arrival
 *     geofence for the dwell window (so driving PAST a stop never clocks them in).
 *  3. The flip goes through the real setDriverStatus backend (the only place that
 *     records DriverDailyActivity segments), so the on-duty segment opens normally.
 *  4. Optimistic IDB + UI events first, reverted if the backend write fails.
 *  5. One flip per stop, never two in flight (boot + resume + heartbeat overlap).
 *
 * NOTE: console.warn is used on purpose — Terser strips console.log in production.
 */

const DWELL_MS = 30000; // same 30s stationary window the on-duty arrival flow uses

const dwellStartedAt = new Map(); // stopId -> first in-geofence timestamp
const flippedStopIds = new Set(); // stops this session already clocked the driver in at
let flipInFlight = false;

const resetDwell = () => dwellStartedAt.clear();

/**
 * @returns {Promise<{flipped: boolean, stopId?: string, dwellSeconds?: number} | null>}
 */
export async function checkAutoDutyOnArrival({
  latitude,
  longitude,
  driverId,
  deliveryDate,
  trigger = 'heartbeat',
} = {}) {
  if (!latitude || !longitude || !driverId || !deliveryDate) return null;
  if (flipInFlight) return null;

  try {
    const { offlineDB } = await import('./offlineDatabase');

    // ── 1. Only off-duty / on-break drivers are candidates ──────────────────
    // IDB is the boot-time source of truth for the driver's own status.
    const userRows = await offlineDB
      .getByIndex(offlineDB.STORES.APP_USERS, 'user_id', driverId)
      .catch(() => []);
    const status = String(userRows?.[0]?.driver_status || '').toLowerCase();
    if (status !== 'off_duty' && status !== 'on_break') {
      resetDwell();
      return null;
    }

    // ── 2. Exactly one flagged next stop for today ──────────────────────────
    const routeRows = await offlineDB
      .getByCompoundIndex(offlineDB.STORES.DELIVERIES, 'date_driver', [deliveryDate, driverId])
      .catch(() => []);
    const todayRows = (routeRows || []).filter((d) => d && d.delivery_date === deliveryDate);
    const flagged = todayRows.filter((d) => d.isNextDelivery === true);
    if (flagged.length !== 1) {
      if (flagged.length > 1) {
        console.warn(
          `[AutoDuty] skipped — ${flagged.length} stops flagged isNextDelivery for ${deliveryDate} (driver ${driverId}); needs exactly one`
        );
      }
      resetDwell();
      return null;
    }

    const stop = flagged[0];
    const stopStatus = String(stop.status || '').toLowerCase();
    if (!['en_route', 'in_transit'].includes(stopStatus)) return null;
    if (flippedStopIds.has(stop.id)) return null;

    // ── 3. Resolve the stop's coordinates + geofence (winter-mode aware) ────
    const { arrivalTimeDetector } = await import('./arrivalTimeDetector');
    const target = await arrivalTimeDetector.getActiveStopTarget(
      latitude,
      longitude,
      driverId,
      deliveryDate
    );
    if (!target || String(target.id) !== String(stop.id)) return null;

    if (!target.within) {
      dwellStartedAt.delete(stop.id);
      return null;
    }

    // ── 4. Arrival evidence: already stamped, or dwell satisfied ────────────
    // arrival_time already on the stop means the app has proven this arrival
    // (e.g. they arrived on duty, went off duty while parked) — flip right away.
    const alreadyArrived = !!stop.arrival_time;
    let dwellSeconds = 0;
    if (!alreadyArrived) {
      const startedAt = dwellStartedAt.get(stop.id) ?? Date.now();
      if (!dwellStartedAt.has(stop.id)) dwellStartedAt.set(stop.id, startedAt);
      const dwelled = Date.now() - startedAt;
      dwellSeconds = Math.round(dwelled / 1000);
      if (dwelled < DWELL_MS) {
        console.warn(
          `[AutoDuty] ${trigger}: inside geofence at stop ${stop.id} for ${dwellSeconds}s of ${Math.round(DWELL_MS / 1000)}s — waiting before flipping on duty`
        );
        return { flipped: false, stopId: stop.id, dwellSeconds };
      }
    }

    // ── 5. Stamp the arrival FIRST, then flip the duty status ───────────────
    flipInFlight = true;
    flippedStopIds.add(stop.id);

    try {
      await arrivalTimeDetector
        .checkImmediateArrival(latitude, longitude, driverId, deliveryDate)
        .catch((arrErr) => {
          console.warn('[AutoDuty] arrival stamp failed (duty flip continues):', arrErr?.message || arrErr);
        });

      const nowIso = new Date().toISOString();
      const existingRecord = userRows?.[0] || null;

      // Optimistic IDB + UI snap (same shape ensureDriverOnline uses).
      let optimisticApplied = false;
      if (existingRecord && status !== 'on_duty') {
        try {
          await offlineDB.save(offlineDB.STORES.APP_USERS, {
            ...existingRecord,
            driver_status: 'on_duty',
            location_tracking_enabled: true,
            updated_date: nowIso,
          });
          optimisticApplied = true;
          window.dispatchEvent(new CustomEvent('appUserUpdated', { detail: { appUser: { ...existingRecord, driver_status: 'on_duty' } } }));
          window.dispatchEvent(new CustomEvent('driverLocationsUpdated', { detail: { appUsers: [{ ...existingRecord, driver_status: 'on_duty' }], mergeMode: 'merge' } }));
          window.dispatchEvent(new CustomEvent('driverStatusChanged', { detail: { userId: driverId, newStatus: 'on_duty', source: 'auto_arrival' } }));
        } catch (idbErr) {
          console.warn('[AutoDuty] optimistic flip failed (backend still runs):', idbErr?.message || idbErr);
        }
      }

      // OWNER REQUEST (Dec 4 2026): the reason names the stop (store pickup,
      // patient, cycling marker or inter-store stop) instead of printing a raw
      // delivery id into the duty log and the Edit Activity Segments dialog.
      const { describeStopForReason } = await import('./stopReferenceName');
      const stopLabel = await describeStopForReason(stop);
      const { setDriverStatus } = await import('@/functions/setDriverStatus');
      await setDriverStatus({
        newStatus: 'on_duty',
        selectedDate: deliveryDate,
        source: 'auto_arrival',
        reason: `arrival geofence dwell at ${stopLabel}`,
      });

      console.warn(
        `[AutoDuty] ${trigger}: flipped ON DUTY at stop ${stop.id} (was ${status}, dwell ${alreadyArrived ? 'already arrived' : `${dwellSeconds}s`})`
      );
      resetDwell();
      return { flipped: true, stopId: stop.id, dwellSeconds };
    } catch (flipErr) {
      flippedStopIds.delete(stop.id);
      // Revert the optimistic record so the toggle never shows a status the server rejected.
      try {
        const prev = userRows?.[0];
        if (prev) {
          await offlineDB.save(offlineDB.STORES.APP_USERS, { ...prev, driver_status: status });
          window.dispatchEvent(new CustomEvent('appUserUpdated', { detail: { appUser: { ...prev, driver_status: status } } }));
          window.dispatchEvent(new CustomEvent('driverStatusChanged', { detail: { userId: driverId, newStatus: status, source: 'auto_arrival_revert' } }));
        }
      } catch (_) { /* revert is best-effort */ }
      console.warn('[AutoDuty] on-duty flip failed, reverted:', flipErr?.message || flipErr);
      return null;
    } finally {
      flipInFlight = false;
    }
  } catch (err) {
    console.warn('[AutoDuty] check skipped (non-fatal):', err?.message || err);
    return null;
  }
}

/** Test/debug helper — clears per-session state. */
export function resetAutoDutyState() {
  dwellStartedAt.clear();
  flippedStopIds.clear();
  flipInFlight = false;
}
