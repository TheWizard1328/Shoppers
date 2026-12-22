/**
 * pickupWindowDefaults.jsx
 *
 * OWNER SPEC (Dec 22 2026): "Now for the add pickup tab on the add to Route form I
 * also need delivery start time and delivery end time options right above the pickup
 * note section. I need to make sure that these times are saved to the pickup once
 * it's created they should also have a default set of times entered in once a pickup
 * location has been selected based on the current time of day using the stores
 * default a.m. or p.m. pickup times if available. If that selected store has already
 * been completed for the a.m. then it will use the PM times if the PM time is already
 * completed then we will use a 6:00 p.m. to 7:00 p.m. time."
 *
 * The rule, in order:
 *   1. Pick the slot the clock is in right now: before the store's AM window closes
 *      it is AM, otherwise PM. (A store with no AM window configured falls back to a
 *      noon boundary, which is what its AM/PM split effectively is.)
 *   2. If that store is already COMPLETED for that slot on that date, take the other
 *      slot instead — the AM run is done, so the next pickup for it is the PM one.
 *   3. If both slots are completed, use 18:00-19:00.
 *
 * "Completed" means the store has rows for that date and slot and every one of them
 * is terminal: nothing is left to pick up in that slot. Staged rows (not yet saved)
 * count as live, so a pickup the user just staged is never treated as done.
 *
 * Times come from the store's own configured window for that slot (weekday /
 * Saturday / Sunday, AM or PM). Only when the store has no window configured does
 * this fall back to 09:00-12:00 (AM) or 13:00-17:00 (PM), matching the older
 * resolvePickupTimeWindow defaults.
 */

const TERMINAL_STATUSES = ['completed', 'failed', 'cancelled', 'returned'];

const toMinutes = (value) => {
  if (!value || typeof value !== 'string' || !value.includes(':')) return null;
  const [hours, minutes] = value.split(':').map(Number);
  if (Number.isNaN(hours) || Number.isNaN(minutes)) return null;
  return hours * 60 + minutes;
};

/** The store's configured window for one slot on one date. */
export const getStoreSlotWindow = (store, deliveryDate, timeSlot) => {
  const dayOfWeek = new Date(`${deliveryDate || ''}T00:00:00`).getDay();
  const isSaturday = dayOfWeek === 6;
  const isSunday = dayOfWeek === 0;
  const slot = String(timeSlot || 'AM').toUpperCase();

  if (slot === 'PM') {
    if (isSaturday) return { start: store?.saturday_pm_start || '', end: store?.saturday_pm_end || '' };
    if (isSunday) return { start: store?.sunday_pm_start || '', end: store?.sunday_pm_end || '' };
    return { start: store?.weekday_pm_start || '', end: store?.weekday_pm_end || '' };
  }

  if (isSaturday) return { start: store?.saturday_am_start || '', end: store?.saturday_am_end || '' };
  if (isSunday) return { start: store?.sunday_am_start || '', end: store?.sunday_am_end || '' };
  return { start: store?.weekday_am_start || '', end: store?.weekday_am_end || '' };
};

const slotRows = (storeId, deliveryDate, timeSlot, allDeliveries, stagedDeliveries) => {
  const slot = String(timeSlot || '').toUpperCase();
  const matches = (row) => {
    if (!row) return false;
    if (String(row.store_id || '') !== String(storeId || '')) return false;
    if (String(row.delivery_date || '').slice(0, 10) !== String(deliveryDate || '').slice(0, 10)) return false;
    return String(row.ampm_deliveries || '').toUpperCase() === slot;
  };
  const live = (allDeliveries || []).filter(matches);
  const staged = (stagedDeliveries || []).filter(matches);
  return { live, staged };
};

/**
 * A slot is finished when the store has rows in it and none of them can still be
 * picked up. A staged row is always live (it is not saved yet).
 */
export const isSlotCompleted = ({ storeId, deliveryDate, timeSlot, allDeliveries = [], stagedDeliveries = [] }) => {
  const { live, staged } = slotRows(storeId, deliveryDate, timeSlot, allDeliveries, stagedDeliveries);
  if (staged.length > 0) return false;
  if (live.length === 0) return false;
  return live.every((row) => TERMINAL_STATUSES.includes(String(row.status || '').toLowerCase()));
};

const slotDefaults = (timeSlot) => (
  String(timeSlot || '').toUpperCase() === 'PM'
    ? { start: '13:00', end: '17:00' }
    : { start: '09:00', end: '12:00' }
);

/**
 * The default pickup window for a store the user just selected.
 * Returns { start, end, slot, bothCompleted, usedStoreWindow }.
 */
export const resolvePickupDefaultWindow = ({
  store,
  deliveryDate,
  allDeliveries = [],
  stagedDeliveries = [],
  now = new Date(),
}) => {
  const storeId = store?._originalStoreId || store?.id || '';

  // 1. Which slot is the clock in? Before the store's AM window closes it is AM.
  const amWindow = getStoreSlotWindow(store, deliveryDate, 'AM');
  const amEndMinutes = toMinutes(amWindow.end) ?? toMinutes(amWindow.start);
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  const preferredSlot = amEndMinutes !== null && nowMinutes < amEndMinutes ? 'AM' : (amEndMinutes === null && nowMinutes < 12 * 60 ? 'AM' : 'PM');
  const otherSlot = preferredSlot === 'AM' ? 'PM' : 'AM';

  // 2. Skip a slot this store has already finished; both finished means 6 to 7 PM.
  const preferredDone = isSlotCompleted({ storeId, deliveryDate, timeSlot: preferredSlot, allDeliveries, stagedDeliveries });
  const otherDone = isSlotCompleted({ storeId, deliveryDate, timeSlot: otherSlot, allDeliveries, stagedDeliveries });

  if (preferredDone && otherDone) {
    return { start: '18:00', end: '19:00', slot: preferredSlot, bothCompleted: true, usedStoreWindow: false };
  }

  const slot = preferredDone ? otherSlot : preferredSlot;
  const window = getStoreSlotWindow(store, deliveryDate, slot);
  const fallback = slotDefaults(slot);

  return {
    start: window.start || fallback.start,
    end: window.end || fallback.end,
    slot,
    bothCompleted: false,
    usedStoreWindow: !!window.start,
  };
};

export default resolvePickupDefaultWindow;
