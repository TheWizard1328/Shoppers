/**
 * WHICH STOP OWNS THE CURRENT LEG (owner report Dec 29 2026).
 *
 * "the Callingwood pickup marker ... seems to have 1 too many deviation points.
 * Seems when the pickup was the next stop and the cycling loop markers were
 * created the system added a deviation point corresponding to the pickups
 * current previous stop and a second deviation point for the new previous stop,
 * ie the cycling start pin."
 *
 * The deviation monitor used to take the lowest stop_order among
 * en_route/in_transit stops as "the next stop". That breaks the moment a stop is
 * inserted AHEAD of an in-flight one: creating the cycling loop markers gives
 * the start marker a lower stop_order but leaves it `pending`, so it is not "in
 * flight" and the pickup behind it stayed the monitor's target. The driver then
 * drove from the previous stop to the pin, and every metre of that drive was
 * measured against the PICKUP's line, which begins at the pin.
 *
 * On Robert's 2026-12-29 route that stamped two points on the Callingwood pickup
 * (TR#20): one at the previous stop's own doorstep (0 m from TR#04, Jenifer
 * Ast, 859 Proctor Wynd) at 10:36:39, and one 4 m from the pin at 10:45:04 —
 * exactly the "one for its current previous stop and one for the new previous
 * stop" the owner described. With the flag respected, the same drive measures
 * against the START MARKER's leg, whose origin IS that previous stop (150 m
 * rule drops the point) and whose destination IS the pin (100 m rule drops the
 * other), so neither is ever recorded.
 *
 * The flagged stop IS the current leg: the app keeps exactly one next flag, and
 * the arrival stamp, the current-leg regen and the polyline chain all use it.
 * A flagged stop with no drawn leg yet yields no measurement at all, which is
 * the safe answer for a marker created seconds ago.
 */
const IN_FLIGHT_STATUSES = ['en_route', 'in_transit'];
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled']);

export function pickCurrentLegStop(todayDeliveries) {
  const flagged = (todayDeliveries || []).find(
    (d) => d && d.isNextDelivery === true && !TERMINAL_STATUSES.has(String(d.status || '').toLowerCase())
  );
  if (flagged) return flagged;
  return (todayDeliveries || [])
    .filter((d) => IN_FLIGHT_STATUSES.includes(String(d.status || '').toLowerCase()))
    .sort((a, b) => (a.stop_order || 0) - (b.stop_order || 0))[0] || null;
}

export { IN_FLIGHT_STATUSES };
