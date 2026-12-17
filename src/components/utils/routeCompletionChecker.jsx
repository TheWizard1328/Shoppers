const FINISHED_STATUSES = ['completed', 'failed', 'cancelled'];
const ACTIVE_STATUSES = ['in_transit', 'en_route'];

// Local hour (24h) at which a finished route locks: Edit/Restart/Delete stop
// being offered to the driver for that day. App Owner and admin are exempt.
const ROUTE_LOCK_HOUR_LOCAL = 21;

const getLocalDateString = () => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
};

export function isRouteCompleted(delivery, allDeliveries) {
  if (!delivery || !allDeliveries || !Array.isArray(allDeliveries)) return false;
  if (!FINISHED_STATUSES.includes(delivery.status)) return false;

  const driverDeliveriesForDate = allDeliveries.filter((d) => {
    if (!d) return false;
    return d.delivery_date === delivery.delivery_date && d.driver_id === delivery.driver_id;
  });

  if (driverDeliveriesForDate.length === 0) return false;

  const hasActiveStops = driverDeliveriesForDate.some((d) => ACTIVE_STATUSES.includes(d.status));
  if (hasActiveStops) return false;

  const now = new Date();
  const currentHour = now.getHours();
  const todayDateString = getLocalDateString();
  // OWNER RULE (Nov 17 2026): the route locks for the driver at 9:00 PM local,
  // not 8:00 PM. Until that hour the driver can still edit finished stops even
  // after the last one is completed.
  const isAfterLockHour = currentHour >= ROUTE_LOCK_HOUR_LOCAL;
  const isRouteDateInPast = String(delivery.delivery_date || '') < todayDateString;

  return isAfterLockHour || isRouteDateInPast;
}

// OWNER RULE (Dec 16 2026): "when clicking the Retry or Return buttons on a
// failed stop, only the Cancel & Tomorrow buttons should show if the driver's
// route complete and the time is after 8pm". After 8pm on a finished route a
// retry or a return can no longer go out today, so the Today / Confirm choice
// is withheld and the note previews show only the Tomorrow variant.
//
// Deliberately NOT isRouteCompleted(): that one also waits for the 9pm route
// lock and only looks for in_transit/en_route stops. Here "route complete"
// means every stop that driver has on that date is finished (completed, failed
// or cancelled), whatever the hour.
export const TOMORROW_ONLY_HOUR_LOCAL = 20;

export function isDriverRouteFinished(delivery, allDeliveries) {
  if (!delivery || !Array.isArray(allDeliveries)) return false;
  if (!FINISHED_STATUSES.includes(delivery.status)) return false;
  const route = allDeliveries.filter((d) => d
    && d.delivery_date === delivery.delivery_date
    && d.driver_id === delivery.driver_id);
  if (route.length === 0) return false;
  return route.every((d) => FINISHED_STATUSES.includes(d.status));
}

export function isTomorrowOnlyWindow(delivery, allDeliveries, now = new Date()) {
  if (!isDriverRouteFinished(delivery, allDeliveries)) return false;
  return now.getHours() >= TOMORROW_ONLY_HOUR_LOCAL;
}
