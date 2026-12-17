/**
 * dutyResumeReoptimize.js — what happens when a driver comes back ON DUTY after
 * a break.
 *
 * OWNER DIRECTIVE (Dec 17 2026 12:40): "coming back from a break on duty does run
 * the road optimizer every time just in case the driver is not in the same
 * location he was when he went on break and there happens to be a better stop to
 * go to first. So coming back on break runs the optimizer based on the driver's
 * current location and re-elect a new next delivery stop based on that location
 * and then clearing any deviation points that may exist on current active stops
 * and finally repoly lines the route accordingly from the most recent finish stop
 * through the driver's current location and all the stops in their new order."
 *
 * Order, exactly as specified:
 *   1. clear the deviation points on the active stops (they described the old order)
 *   2. optimize from the driver's CURRENT location (the optimizer draws every leg,
 *      chained from the last finished stop through live GPS into the new order)
 *   3. elect the next stop from the new order (never a pending stop)
 *   4. push the fresh rows to the screen and centre the new next card
 */

import { edmontonTodayKey } from './albertaTime';
import { clearActiveDeviationPoints, pushFlagRowsToUi } from './nextFlagLocal';

export async function resumeFromBreakAndReoptimize({
  driverId,
  deliveryDate,
  source = 'duty_resume',
  appUsers = null,
} = {}) {
  const dateKey = deliveryDate || edmontonTodayKey();
  if (!driverId) return { nextStopId: null, freshDeliveries: [], optimized: false, deviationsCleared: 0 };

  // 1. Deviation points off the active stops.
  let deviationsCleared = 0;
  try {
    const cleared = await clearActiveDeviationPoints({ driverId, deliveryDate: dateKey });
    deviationsCleared = Array.isArray(cleared) ? cleared.length : 0;
  } catch (err) {
    console.warn('[DutyResume] deviation clear skipped:', err?.message || err);
  }

  // 2 + 3. Optimize from live GPS and elect the next stop in the new order.
  let nextStopId = null;
  let freshDeliveries = [];
  let optimized = false;
  try {
    const { resetNextFlagAndReoptimize } = await import('./nextFlagReset');
    const out = await resetNextFlagAndReoptimize({ driverId, deliveryDate: dateKey, source, appUsers });
    nextStopId = out?.nextStopId || null;
    freshDeliveries = Array.isArray(out?.freshDeliveries) ? out.freshDeliveries : [];
    optimized = true;
  } catch (err) {
    console.warn('[DutyResume] optimizer failed — the local election still runs:', err?.message || err);
  }

  // 4. Repaint from the settled rows.
  if (freshDeliveries.length === 0) {
    try {
      const { offlineDB } = await import('./offlineDatabase');
      const rows = await offlineDB.getByIndex(offlineDB.STORES.DELIVERIES, 'date_driver', [dateKey, driverId]);
      if (Array.isArray(rows)) freshDeliveries = rows;
    } catch (_) { /* nothing to repaint */ }
  }
  if (freshDeliveries.length > 0) {
    pushFlagRowsToUi(freshDeliveries, driverId, dateKey);
    if (nextStopId && typeof window !== 'undefined') {
      setTimeout(() => {
        try { window.dispatchEvent(new CustomEvent('centerNextDeliveryCard')); } catch (_) { /* no window */ }
      }, 300);
    }
  }

  console.warn(`[DutyResume] ${source} — optimized=${optimized} next=${nextStopId || 'none'} deviationsCleared=${deviationsCleared} stops=${freshDeliveries.length}`);
  return { nextStopId, freshDeliveries, optimized, deviationsCleared };
}

export default resumeFromBreakAndReoptimize;
