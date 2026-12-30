import { getVisiblePickupSlotsForDate } from '../utils/ampmUtils';
import { edmontonTodayKey } from '@/components/utils/albertaTime';
import { isAppOwner } from '@/components/utils/userRoles';

export const resolveDefaultDriverForNewDelivery = ({
  currentUser,
  stores,
  drivers,
  allDrivers,
  deliveryDate,
  initialDriverId,
  userHasRole,
  getDriverNameForStorage,
  scheduledDriverMap = {},  // override-first map: storeId -> driverId (built from DriverScheduleOverride → store default)
  allDeliveries = []
}) => {
  if (!currentUser || !stores || !drivers) {
    return { driverId: '', driverName: '' };
  }

  const isDriver = userHasRole(currentUser, 'driver');
  const isDispatcher = userHasRole(currentUser, 'dispatcher');
  const isAdmin = userHasRole(currentUser, 'admin');

  if (isDriver && !isAdmin && !isDispatcher) {
    const resolvedDriverId = initialDriverId && initialDriverId !== 'all' ? initialDriverId : currentUser.id;
    const currentUserDriver = (allDrivers || []).find((driver) => driver?.id === resolvedDriverId);

    if (currentUserDriver) {
      return {
        driverId: resolvedDriverId,
        driverName: getDriverNameForStorage(currentUserDriver)
      };
    }
  }

  // ── THE APP OWNER NEVER INHERITS A STORE'S SCHEDULED DRIVER ───────────────
  // OWNER REPORT (Dec 30 2026): "What is it that I keep getting Sharuk's name
  // selected for the driver when I open the Add to Route form. I am an
  // administrator and the app owner, I should be getting all drivers selected,
  // otherwise it should be my name selected by default." and "this is why I have
  // tomorrow's date selected". Tomorrow's schedule names Sharuk for the store, so
  // every Add Route opened on him. The owner sees every driver, so the form now
  // opens on All Drivers (an empty driver_id renders the 'All Drivers' entry).
  // The one thing that still wins is a specific driver the dashboard is already
  // watching TODAY, and when a single driver has to be named it is the owner's own.
  if (isAppOwner(currentUser)) {
    const todayKeyOwner = edmontonTodayKey();
    const ownerDateKey = deliveryDate || todayKeyOwner;
    const wantedOwnerDriverId = initialDriverId && initialDriverId !== 'all' ? initialDriverId : null;
    if (ownerDateKey === todayKeyOwner && wantedOwnerDriverId) {
      const watchingDriver = (allDrivers || []).find((d) =>
        d && (d.id === wantedOwnerDriverId || d.user_id === wantedOwnerDriverId)
      );
      if (watchingDriver) {
        return { driverId: watchingDriver.id, driverName: getDriverNameForStorage(watchingDriver) };
      }
    }
    const ownerSelf = (allDrivers || []).find((d) =>
      d && (String(d.id) === String(currentUser.id) || String(d.user_id) === String(currentUser.id))
    );
    return {
      driverId: '',
      driverName: '',
      allDriversDefault: true,
      ownerSelfDriverId: ownerSelf?.id || null,
    };
  }

  // OWNER REQUEST (Dec 2 2026): a dispatcher working the dashboard with one
  // driver selected expects a new stop to land on THAT driver, not on whoever
  // the schedule says. This wins over the 3-tier lookup below; the driver field
  // in the form stays editable so they can still hand the stop to someone else.
  //
  // OWNER REPORT (Dec 12 2026) narrows it to TODAY: Londonderry filed two
  // Wednesday stops and both landed on Sharuk, the driver on duty today, because
  // the dashboard's selected driver beat the schedule for a date that is not
  // today. The selected driver is about the route being watched right now, so it
  // only answers for today's date. Any other date belongs to that date's own
  // schedule and is resolved by the block below.
  const todayKey = edmontonTodayKey();
  const selectedDateKey = deliveryDate || todayKey;
  const isTodayDate = selectedDateKey === todayKey;

  if ((isDispatcher || isAdmin) && isTodayDate) {
    const wantedDriverId = initialDriverId && initialDriverId !== 'all' ? initialDriverId : null;
    if (wantedDriverId) {
      const selectedDriver = (allDrivers || []).find((d) =>
        d && (d.id === wantedDriverId || d.appUserId === wantedDriverId || d.user_id === wantedDriverId)
      );
      if (selectedDriver) {
        return {
          driverId: selectedDriver.id,
          driverName: getDriverNameForStorage(selectedDriver)
        };
      }
    }
  }

  // Admins & dispatchers: resolve with 3-tier priority:
  //   1. Driver who already has a store pickup for the store on this date
  //   2. DriverScheduleOverride (via scheduledDriverMap, keyed by store_id — slot-agnostic)
  //   3. Store's default driver for the date's day-of-week slot
  // Admins without store_ids fall through to empty (resolved when a patient is selected).
  if (isDispatcher || isAdmin) {
    const relevantStoreIds = (currentUser.store_ids || []);
    if (relevantStoreIds.length === 0) return { driverId: '', driverName: '' };

    const selectedDate = new Date((deliveryDate || edmontonTodayKey()) + 'T00:00:00');
    const dayOfWeek = selectedDate.getDay();
    const prefix = dayOfWeek === 6 ? 'saturday' : dayOfWeek === 0 ? 'sunday' : 'weekday';

    for (const storeId of relevantStoreIds) {
      const store = stores.find((s) => s && s.id === storeId);
      if (!store) continue;

      // Priority 1: Driver who already has a store pickup for this store on this date
      const existingPickupDriverId = deliveryDate && allDeliveries.length > 0
        ? (allDeliveries.find((d) =>
            d && !d.patient_id &&
            d.store_id === storeId &&
            d.delivery_date === deliveryDate &&
            d.driver_id &&
            !['cancelled', 'failed'].includes(d.status)
          )?.driver_id || null)
        : null;

      // Priority 2: DriverScheduleOverride (pre-built map takes override → store default)
      const overrideDriverId = scheduledDriverMap[storeId];

      // Priority 3: Store default driver for AM slot, fall back to PM
      const storeDefaultDriverId =
        store[`${prefix}_am_driver_id`] ||
        store[`${prefix}_pm_driver_id`] ||
        null;

      const driverId = existingPickupDriverId || overrideDriverId || storeDefaultDriverId;
      if (!driverId) continue;

      const driver = (allDrivers || drivers || []).find((d) => d && (d.id === driverId || d.user_id === driverId));
      if (driver) {
        return {
          driverId: driver.id,
          driverName: getDriverNameForStorage(driver)
        };
      }
    }
  }

  return { driverId: '', driverName: '' };
};

export const expandStoresForTimeSlots = ({ stores, deliveryDate, now = new Date() }) => {
  // Slot visibility is dictated by the 2:00 PM cutoff (see getVisiblePickupSlotsForDate):
  // today before 2 PM → both slots; today at/after 2 PM → PM only; future/past dates → both.
  // Unlike the old behavior, BOTH slots are always offered per store even when the store has
  // no scheduled driver for that slot — dispatchers can still create after-hours pickups
  // (e.g. a PM pickup for an AM-only store); the form just requires manual driver selection.
  const visibleSlots = getVisiblePickupSlotsForDate(deliveryDate, now);

  const processedStores = [];

  (stores || []).forEach((store) => {
    if (!store) return;

    visibleSlots.forEach((slot) => {
      processedStores.push({
        ...store,
        id: `${store.id}_${slot}`,
        name: `${store.name} [${slot}]`,
        _originalStoreId: store.id,
        _timeSlot: slot
      });
    });
  });

  return processedStores;
};