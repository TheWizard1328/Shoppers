const FINISHED_PICKUP_STATUSES = ['completed', 'failed', 'cancelled'];

const isSameStore = (pickup, storeId) => pickup && pickup.store_id === storeId;
const isSameDriver = (pickup, driverId) => pickup && pickup.driver_id === driverId;
const isSameDate = (pickup, deliveryDate) => pickup && pickup.delivery_date === deliveryDate;
// A REAL store pickup stop is a Delivery with no patient. Two other kinds of
// stop are also patient-less but are NOT store pickups:
//   • InterStore transfers (ISP pickup / ISD drop) — they carry the store's id
//     and date, so they used to be offered as pickup targets.
//   • cycling route start/end markers.
// Owner report Nov 6 2026: the Meadows store dropdown in Edit Delivery (and in
// Bulk Edit) showed a phantom second slot — "Meadows [PM]" plus "Meadows [PM]
// (14:28)" and "Meadows [PM] (14:42)" — because that afternoon's Meadows
// InterStore pickup (14:28) sat beside the real Meadows pickup (14:42). Neither
// is a pickup target: only the genuine pickup record is.
const isInterStoreStop = (delivery) => {
  if (!delivery) return false;
  const deliveryId = String(delivery.delivery_id || '');
  if (/^IS[PD]/i.test(deliveryId)) return true;
  if (delivery._interstore_source_id || delivery._interstore_dest_id || delivery._interstore_stop_type) return true;
  // OWNER REPORT (Dec 4 2026): a patient delivery whose notes or name mention an
  // interstore leg is NOT an interstore stop. Only a container with no patient
  // (a transfer leg) can be identified by its notes.
  if (String(delivery.patient_id || '').trim() || delivery.patient_name) return false;
  const firstLine = String(delivery.delivery_notes || '').split('\n')[0];
  return /interstore/i.test(firstLine);
};

const isPickup = (delivery) => !!delivery && !delivery.patient_id
  && delivery.is_cycling_marker !== true
  && !isInterStoreStop(delivery);
const normalizeTimeSlot = (pickup) => pickup?.ampm_deliveries || 'AM';
const buildPickupOptionId = (pickup) => pickup?.id || pickup?.stop_id || pickup?.puid || pickup?._tempId || '';

export const formatPickupTime = (value) => {
  if (!value) return '';
  if (/^\d{2}:\d{2}$/.test(value)) return value;
  const parsed = new Date(value);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false });
  }
  const match = String(value).match(/(\d{2}:\d{2})/);
  return match ? match[1] : '';
};

const buildPickupOptionLabel = (storeName, timeSlot, pickup) => {
  const status = String(pickup?.status || '').toLowerCase();
  const timeValue = FINISHED_PICKUP_STATUSES.includes(status)
    ? pickup?.actual_delivery_time
    : status === 'en_route'
      ? pickup?.delivery_time_eta
      : '';
  // OWNER REPORT (Nov 11 2026): a real pickup left the dropdown as a second,
  // identical-looking "Kingsway [AM]" beside the plain slot option, so the
  // dispatcher could not tell the live pickup (09:00 start) from the
  // create-a-new-truck option. A pending pickup now falls back to its
  // scheduled delivery_time_start, so the record that already exists is the
  // one carrying a time.
  const timeLabel = formatPickupTime(timeValue) || formatPickupTime(pickup?.delivery_time_start);
  return timeLabel
    ? `${storeName} [${timeSlot}] (${timeLabel})`
    : `${storeName} [${timeSlot}]`;
};

export const getStorePickupOptions = ({
  store,
  allDeliveries = [],
  stagedDeliveries = [],
  driverId,
  deliveryDate,
  officialStoreOptions = []
}) => {
  if (!store?.id || !deliveryDate) return officialStoreOptions;

  const existingPickups = [...allDeliveries, ...stagedDeliveries]
    .filter((delivery) =>
      isPickup(delivery) &&
      isSameStore(delivery, store.id) &&
      isSameDate(delivery, deliveryDate) &&
      (!driverId || isSameDriver(delivery, driverId))
    )
    // Cancelled/failed pickups are dead stops — never offer them as attach targets.
    // Completed pickups stay (labelled with their actual delivery time) so late
    // deliveries can still be attached to a recently-finished pickup.
    .filter((delivery) => !['cancelled', 'failed'].includes(String(delivery?.status || '').toLowerCase()))
    .sort((a, b) => {
      const aFinished = FINISHED_PICKUP_STATUSES.includes(String(a?.status || '').toLowerCase());
      const bFinished = FINISHED_PICKUP_STATUSES.includes(String(b?.status || '').toLowerCase());
      if (aFinished !== bFinished) return aFinished ? 1 : -1;
      const slotOrder = { AM: 0, PM: 1 };
      const slotDiff = (slotOrder[normalizeTimeSlot(a)] ?? 99) - (slotOrder[normalizeTimeSlot(b)] ?? 99);
      if (slotDiff !== 0) return slotDiff;
      const aUpdated = new Date(a?.updated_date || a?.created_date || 0).getTime();
      const bUpdated = new Date(b?.updated_date || b?.created_date || 0).getTime();
      return bUpdated - aUpdated;
    });

  const optionMap = new Map();

  existingPickups.forEach((pickup) => {
    const optionId = buildPickupOptionId(pickup);
    if (!optionId) return;
    optionMap.set(optionId, {
      ...store,
      id: optionId,
      name: buildPickupOptionLabel(store.name, normalizeTimeSlot(pickup), pickup),
      _originalStoreId: store.id,
      _timeSlot: normalizeTimeSlot(pickup),
      _pickupStatus: pickup.status,
      _pickupId: pickup.id,
      _pickupStopId: pickup.stop_id,
      _pickupPuid: pickup.puid
    });
  });

  const existingPickupBaseStoreIds = new Set(existingPickups.map((pickup) => pickup?.store_id).filter(Boolean));
  // Slots already represented by a REAL pickup record are not offered again as
  // a bare "Store [SLOT]" option (owner report Nov 11 2026: the dropdown listed
  // Kingsway [AM] twice). A slot with no pickup still gets its plain option so
  // it can create one (e.g. tomorrow's PM).
  const pickupSlotKeys = new Set(existingPickups.map(
    (pickup) => `${String(pickup?.store_id || '')}|${normalizeTimeSlot(pickup)}`
  ));

  officialStoreOptions.forEach((option) => {
    if (!option?.id) return;
    const optionBaseStoreId = option._originalStoreId || option.id;
    const isBaseStoreOption = !option._timeSlot && option.id === optionBaseStoreId;
    if (isBaseStoreOption && existingPickupBaseStoreIds.has(optionBaseStoreId)) return;
    if (option._timeSlot && pickupSlotKeys.has(`${optionBaseStoreId}|${option._timeSlot}`)) return;
    if (!optionMap.has(option.id)) {
      optionMap.set(option.id, option);
    }
  });

  return Array.from(optionMap.values());
};

export const getRoutePickupsForStore = ({ allDeliveries = [], stagedDeliveries = [], storeId, driverId, deliveryDate }) => {
  return [...allDeliveries, ...stagedDeliveries]
    .filter((delivery) =>
      isPickup(delivery) &&
      isSameStore(delivery, storeId) &&
      isSameDriver(delivery, driverId) &&
      isSameDate(delivery, deliveryDate)
    )
    .sort((a, b) => {
      const aFinished = FINISHED_PICKUP_STATUSES.includes(String(a?.status || '').toLowerCase());
      const bFinished = FINISHED_PICKUP_STATUSES.includes(String(b?.status || '').toLowerCase());
      if (aFinished !== bFinished) return aFinished ? 1 : -1;
      const aUpdated = new Date(a?.updated_date || a?.created_date || 0).getTime();
      const bUpdated = new Date(b?.updated_date || b?.created_date || 0).getTime();
      return bUpdated - aUpdated;
    });
};

// Convert an "HH:mm" or ISO time value to minutes-of-day for comparison.
const toMinutesOfDay = (value) => {
  if (!value) return null;
  const s = String(value);
  const m = s.match(/(\d{1,2}):(\d{2})/);
  if (m) return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
  const d = new Date(s);
  if (!Number.isNaN(d.getTime())) return d.getHours() * 60 + d.getMinutes();
  return null;
};

/**
 * Choose which existing route pickup a newly-selected patient should attach to.
 *
 * Rule:
 *  1. Consider only pickups that are not completed (cancelled/failed are already
 *     filtered upstream). These are the "available" attach targets.
 *  2. Sort them by delivery_time_start ascending (earliest first).
 *  3. If the patient has a time-window start, attach to the latest pickup whose
 *     start is at or before that window — so the delivery lands inside the window.
 *     e.g. patient time start 13:00 + pickups at 09:05 / 12:08 / 16:30 → 12:08.
 *  4. Otherwise (no patient window, or no pickup falls before it) attach to the
 *     earliest available pickup.
 */
export const choosePickupForNewDelivery = ({ pickups = [], fallbackPickup, patientTimeStart = null } = {}) => {
  const available = (pickups || []).filter(
    (pickup) => !FINISHED_PICKUP_STATUSES.includes(String(pickup?.status || '').toLowerCase())
  );
  if (available.length === 0) return fallbackPickup || null;

  const sorted = [...available].sort((a, b) => {
    const am = toMinutesOfDay(a?.delivery_time_start);
    const bm = toMinutesOfDay(b?.delivery_time_start);
    if (am === null && bm === null) return 0;
    if (am === null) return 1;  // pickups without a start sort last (stable)
    if (bm === null) return -1;
    return am - bm;
  });

  if (patientTimeStart) {
    const patientMin = toMinutesOfDay(patientTimeStart);
    if (patientMin !== null) {
      const inWindow = sorted.filter((pickup) => {
        const pm = toMinutesOfDay(pickup?.delivery_time_start);
        return pm !== null && pm <= patientMin;
      });
      if (inWindow.length > 0) return inWindow[inWindow.length - 1];
    }
  }

  return sorted[0];
};

export const buildPickupSelectValue = (pickup) => {
  if (!pickup) return '';
  return pickup.id || pickup.stop_id || pickup.puid || pickup._tempId || '';
};

export const buildPendingNewPickup = ({ store, formData, driverName, stopId }) => ({
  patient_id: '',
  patient_name: 'Pickup',
  store_id: store.id,
  store_name: store.name,
  store_abbreviation: store.abbreviation,
  store_phone: store.phone || '',
  delivery_date: formData.delivery_date,
  driver_id: formData.driver_id,
  driver_name: driverName || formData.driver_name || '',
  ampm_deliveries: formData.ampm_deliveries || 'AM',
  status: 'en_route',
  stop_id: stopId,
  puid: stopId,
  delivery_address: store.address,
  latitude: store.latitude,
  longitude: store.longitude,
  extra_time: formData.extra_time || 15,
  _tempId: `pending-pickup-${stopId}`,
  _pendingCreate: true
});

/**
 * Build attachable pickup-record options (one per existing pickup) for a set of stores.
 * Used by the bulk edit dialog so dispatchers can attach stops to a specific pickup,
 * not just a store/slot combination. Labels show the pickup's live time:
 * delivery_time_eta for en_route pickups, actual_delivery_time for completed ones.
 * Cancelled/failed pickups are excluded — dead stops are never attach targets.
 */
export const buildPickupRecordOptions = ({ stores = [], allDeliveries = [], deliveryDate, driverId = null }) => {
  if (!deliveryDate) return [];
  const storeMap = new Map((stores || []).filter(Boolean).map((s) => [s.id, s]));
  return (allDeliveries || [])
    .filter((d) =>
      d &&
      !d.patient_id &&
      d.delivery_date === deliveryDate &&
      storeMap.has(d.store_id) &&
      !['cancelled', 'failed'].includes(String(d?.status || '').toLowerCase()) &&
      (d.stop_id || d.puid) &&
      (!driverId || String(d.driver_id) === String(driverId))
    )
    .map((pickup) => {
      const store = storeMap.get(pickup.store_id);
      const timeSlot = normalizeTimeSlot(pickup);
      const pickupStopId = pickup.stop_id || pickup.puid || null;
      return {
        // Value format matches the bulk-edit storeChoice contract (storeId::slot),
        // extended with the pickup's stop id so the selection attaches to THIS pickup.
        value: `${store.id}::${timeSlot}::${pickupStopId}`,
        storeId: store.id,
        slot: timeSlot,
        pickupStopId,
        label: buildPickupOptionLabel(store.name, timeSlot, pickup)
      };
    });
};