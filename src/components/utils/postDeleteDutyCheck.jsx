/**
 * Checks if a driver has zero active/pending stops remaining for a given date
 * after deletions, and if so:
 *   1. Toggles the driver's driver_status to 'off_duty' via the setDriverStatus backend
 *      function (which handles DriverDailyActivity segment recording with 5-min rounding,
 *      location sharing, isNextDelivery clearing, and WebSocket broadcast)
 *   2. Uses the actual_delivery_time of the last completed stop as the anchor time
 *      so the segment end_time reflects when the driver actually finished, not "now".
 *
 * ON BREAK IS NOT A REASON TO SKIP (owner rule, Robert Dec 8 2026): "if they are on
 * break and any of these happen then all we need to do is set them to off duty
 * because everything else has already been done for their last duty segment." A
 * driver on break has NO open activity segment (the break closed it), so the
 * backend's close step finds nothing to close and only the status, the next-stop
 * flag and location sharing change — exactly what the owner described. The old
 * `currentStatus !== 'on_duty'` gate skipped break entirely, so a driver whose
 * route was deleted or moved while on break stayed on break indefinitely.
 *
 * SINGLE SOURCE OF TRUTH: All DriverDailyActivity segment recording goes through
 * the setDriverStatus backend function. This module does NOT directly manipulate
 * DriverDailyActivity entities.
 *
 * @param {object} params
 * @param {string} params.driverId - The driver's user_id (Delivery.driver_id)
 * @param {string} params.deliveryDate - YYYY-MM-DD
 * @param {Array}  params.remainingDeliveries - Deliveries for this driver/date AFTER deletion
 * @param {Array}  [params.appUsers] - appUsers array (to find the AppUser record)
 * @param {object} params.base44 - Base44 SDK client
 * @returns {Promise<{ toggledOffDuty: boolean, lastStopTime: string|null }>}
 */
export async function checkAndToggleOffDutyAfterDelete({
  driverId,
  deliveryDate,
  remainingDeliveries,
  appUsers = [],
  base44,
}) {
  if (!driverId || !deliveryDate) return { toggledOffDuty: false, lastStopTime: null };

  const FINISHED_STATUSES = ['completed', 'failed', 'cancelled'];

  // Active/pending = anything NOT in a finished state
  const activePending = (remainingDeliveries || []).filter(
    (d) => d && !FINISHED_STATUSES.includes(d.status)
  );

  if (activePending.length > 0) {
    return { toggledOffDuty: false, lastStopTime: null };
  }

  console.log('🔓 [PostDelete] Zero active/pending stops remaining — toggling driver off duty:', driverId);

  // Find the last completed stop's actual_delivery_time (for logging only)
  const completedStops = (remainingDeliveries || [])
    .filter((d) => d && d.status === 'completed' && d.actual_delivery_time)
    .sort((a, b) => new Date(b.actual_delivery_time) - new Date(a.actual_delivery_time));

  const lastStopTime = completedStops.length > 0
    ? completedStops[0].actual_delivery_time
    : null;

  if (lastStopTime) {
    console.log('⏱️ [PostDelete] Last completed stop time:', lastStopTime);
  }

  // Resolve the driver's AppUser. Callers that already hold the live appUsers array
  // pass it in; when they do not (or it is stale and missing this driver) ask the
  // server rather than guessing — an unresolvable driver must not be silently left
  // on duty, which is what the old `appUsers = []` default did.
  let driverAppUser = (appUsers || []).find((au) => au?.user_id === driverId) || null;
  if (!driverAppUser) {
    try {
      const found = await base44.entities.AppUser.filter({ user_id: driverId });
      driverAppUser = (found || [])[0] || null;
    } catch (err) {
      console.warn('⚠️ [PostDelete] Could not resolve driver AppUser:', err?.message || err);
    }
  }
  const currentStatus = driverAppUser?.driver_status;

  // ON DUTY or ON BREAK both get flipped off duty. Only an already off-duty driver
  // is left alone (nothing to close, nothing to clear). See the break rule above.
  if (currentStatus !== 'on_duty' && currentStatus !== 'on_break') {
    console.log(`ℹ️ [PostDelete] Driver already ${currentStatus || 'off_duty'} — skipping setDriverStatus`);
    return { toggledOffDuty: false, lastStopTime };
  }

  // Route through setDriverStatus backend — it handles:
  //   - DriverDailyActivity segment recording with 5-min rounding (off_duty → ceil)
  //   - Using last delivery time as anchor (so segment end_time = last stop, not now)
  //   - AppUser update + WebSocket broadcast
  //   - isNextDelivery flag clearing
  try {
    await base44.functions.invoke('setDriverStatus', {
      newStatus: 'off_duty',
      targetUserId: driverId,
      selectedDate: deliveryDate,
      source: 'route_deleted',
      reason: currentStatus === 'on_break'
        // Break already ended the duty segment, so this is a status-only flip.
        ? 'no stops left after the route was deleted while on break'
        : 'no stops left after the route was deleted',
    });
    console.log('✅ [PostDelete] setDriverStatus off_duty succeeded for driver:', driverId);

    // OWNER REPORT (Dec 10 2026): "it was supposed to mark me off duty and it
    // didn't, I had to do it manually." The DutyStatusLog shows the automatic
    // flip DID fire (01:39:38, source route_deleted) yet the driver's very next
    // manual toggle an minute later logged from_status on_duty, so the flip did
    // not stick. Confirm it against the server and re-assert once; a silent
    // no-op is exactly the failure he experienced.
    try {
      const verify = async () => {
        const rows = await base44.entities.AppUser.filter({ user_id: driverId });
        return String((rows || [])[0]?.driver_status || '').toLowerCase();
      };
      let stuck = await verify();
      if (stuck === 'on_duty' || stuck === 'on_break') {
        console.warn(`⚠️ [PostDelete] off_duty did not stick (server still ${stuck}) — re-asserting once`);
        await base44.functions.invoke('setDriverStatus', {
          newStatus: 'off_duty',
          targetUserId: driverId,
          selectedDate: deliveryDate,
          source: 'route_deleted',
          reason: 're-asserting the automatic off duty after the first flip did not stick',
        });
        stuck = await verify();
      }
      if (stuck === 'on_duty' || stuck === 'on_break') {
        console.warn(`⚠️ [PostDelete] driver ${driverId} is STILL ${stuck} after a retry — off-duty flip failed`);
      } else {
        console.log('✅ [PostDelete] confirmed off_duty on the server:', stuck || 'off_duty');
      }
    } catch (verifyErr) {
      console.warn('⚠️ [PostDelete] could not confirm off_duty:', verifyErr?.message || verifyErr);
    }

    // Keep the 60-second accidental-tap guard in step with an AUTOMATIC flip.
    // Without a fresh stamp the guard compares the driver's next tap against the
    // older break/on-duty stamp and reads it as a mis-tap, so a driver put off duty
    // this way could not tap back on duty inside the guard window. Only devices that
    // already stamp this driver are written, so a dispatcher's device never claims
    // the driver's own stamp.
    try {
      const { readStatusSince, writeStatusSince } = await import('./statusSince');
      if (readStatusSince(driverId)) writeStatusSince(driverId, 'off_duty');
    } catch (_) { /* the guard simply keeps its previous stamp */ }

    // Optimistic local UI update
    if (driverAppUser?.id) {
      window.dispatchEvent(new CustomEvent('driverLocationsUpdated', {
        detail: {
          appUsers: [{ ...driverAppUser, driver_status: 'off_duty', location_tracking_enabled: false }],
          singleUpdate: true,
        },
      }));
    }
  } catch (err) {
    console.warn('⚠️ [PostDelete] setDriverStatus failed:', err?.message || err);
    // Fallback: direct AppUser update (no segment recording, but at least update status)
    if (driverAppUser?.id) {
      try {
        await base44.entities.AppUser.update(driverAppUser.id, {
          driver_status: 'off_duty',
          location_tracking_enabled: false,
        });
        window.dispatchEvent(new CustomEvent('driverLocationsUpdated', {
          detail: {
            appUsers: [{ ...driverAppUser, driver_status: 'off_duty', location_tracking_enabled: false }],
            singleUpdate: true,
          },
        }));
      } catch (fallbackErr) {
        console.warn('⚠️ [PostDelete] Fallback AppUser update also failed:', fallbackErr?.message);
      }
    }
  }

  return { toggledOffDuty: true, lastStopTime };
}
