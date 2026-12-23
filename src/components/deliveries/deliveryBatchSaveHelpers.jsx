export const COMPLETION_STATUSES = ['completed', 'failed', 'returned']; //, 'cancelled'

export const filterValidStagedDeliveries = (stagedDeliveries, allDeliveries) => {
  const items = (stagedDeliveries || []).filter(Boolean);
  return items.filter((delivery, index) => {
    const firstIndex = items.findIndex((item) =>
      item?.id ? item.id === delivery?.id :
      item?.patient_id === delivery?.patient_id &&
      item?.store_id === delivery?.store_id &&
      item?.driver_id === delivery?.driver_id &&
      item?.delivery_date === delivery?.delivery_date &&
      (item?.prescription_number || '') === (delivery?.prescription_number || '') &&
      !!item?.patient_id === !!delivery?.patient_id
    );
    return firstIndex === index;
  });
};

export const splitStagedDeliveriesForBatch = (validStagedDeliveries) => {
  const newDeliveries = validStagedDeliveries.filter((staged) => !staged.id);
  const existingDeliveries = validStagedDeliveries.filter((staged) => {
    if (!staged.id) return false;
    if (COMPLETION_STATUSES.includes(staged.status)) return false;
    return true;
  });

  return { newDeliveries, existingDeliveries };
};

export const applyParentPickupStoreToNewDeliveries = (newDeliveries, allDeliveries) => {
  return newDeliveries.map((delivery) => {
    if (!delivery?.patient_id || !delivery?.puid) return delivery;
    const parentPickup = allDeliveries?.find((item) => item && !item.patient_id && item.stop_id === delivery.puid);
    return parentPickup?.store_id
      ? { ...delivery, store_id: parentPickup.store_id, ampm_deliveries: parentPickup.ampm_deliveries || delivery.ampm_deliveries }
      : delivery;
  });
};

export const calculateSequentialTRAssignments = ({ newItems, existingItems, stores, allDeliveries, deliveryDate, patients }) => {
  const groups = {};
  const assignments = new Map();
  const routePendingUpdates = [];
  const patientMap = new Map((patients || []).filter(Boolean).map((p) => [p.id, p]));

  // Delivery records lack address/unit/distance — join Patient for sort fields
  const resolveSortFields = (delivery) => {
    const patient = delivery.patient_id ? patientMap.get(delivery.patient_id) : null;
    return {
      distance: Number(delivery.distanceFromStore ?? delivery.distance_from_store ?? patient?.distance_from_store),
      address: String(delivery.delivery_address || delivery.address || patient?.address || ''),
      unit: String(delivery.unit_number || patient?.unit_number || ''),
      patient_name: String(delivery.patient_name || patient?.full_name || ''),
    };
  };

  const addToGroup = (delivery) => {
    if (!delivery?.patient_id) return;
    const groupKey = `${delivery.store_id}_${delivery.driver_id}_${delivery.ampm_deliveries || 'AM'}`;
    if (!groups[groupKey]) {
      const store = stores?.find((item) => item && item.id === delivery.store_id);
      const pickup = allDeliveries?.find((item) => item && !item.patient_id && item.store_id === delivery.store_id && item.delivery_date === deliveryDate && item.driver_id === delivery.driver_id && (item.ampm_deliveries || 'AM') === (delivery.ampm_deliveries || 'AM'));
      let pickupTR = store?.base_tracking_number || 0;
      const parsedTR = parseInt(pickup?.tracking_number, 10);
      if (!Number.isNaN(parsedTR)) pickupTR = parsedTR;
      groups[groupKey] = { pickupTR, storeSortOrder: store?.sort_order ?? Infinity, deliveries: [] };
    }
    groups[groupKey].deliveries.push(delivery);
  };

  // 1. New + staged-panel existing items
  [...newItems, ...existingItems].forEach(addToGroup);

  // Track which stops are already represented (by id or tempId) to avoid double-counting
  const representedIds = new Set();
  [...newItems, ...existingItems].forEach((d) => { if (d?.id) representedIds.add(d.id); });

  // 2. Existing PENDING stops already on the route for the same store/driver/ampm/date.
  //    Re-sort ALL pending together (existing + newly transitioned), not just the
  //    newly Staged→Pending ones, so the whole store re-sequences into one clean order.
  (allDeliveries || []).forEach((delivery) => {
    if (!delivery?.patient_id) return;
    if (delivery.delivery_date !== deliveryDate) return;
    if (delivery.status !== 'pending') return;
    if (delivery.id && representedIds.has(delivery.id)) return; // already in staged panel
    addToGroup(delivery);
  });

  // Process store groups in store sort order (each store has its own TR base, so
  // this only affects the order groups are processed — TR# are independent per store).
  Object.values(groups)
    .sort((a, b) => (a.storeSortOrder ?? Infinity) - (b.storeSortOrder ?? Infinity))
    .forEach((group) => {
      [...group.deliveries]
        .sort((a, b) => {
          const fa = resolveSortFields(a);
          const fb = resolveSortFields(b);
          // 1. Distance from store (closest first)
          const aHasDist = Number.isFinite(fa.distance);
          const bHasDist = Number.isFinite(fb.distance);
          if (aHasDist && bHasDist && Math.abs(fa.distance - fb.distance) > 0.01) return fa.distance - fb.distance;
          if (aHasDist && !bHasDist) return -1;
          if (!aHasDist && bHasDist) return 1;
          // 2. Address (alphabetical)
          if (fa.address && fb.address && fa.address !== fb.address) return fa.address.localeCompare(fb.address);
          if (fa.address && !fb.address) return -1;
          if (!fa.address && fb.address) return 1;
          // 3. Unit number (ascending, natural numeric order)
          if (fa.unit !== fb.unit) return fa.unit.localeCompare(fb.unit, undefined, { numeric: true, sensitivity: 'base' });
          // 4. Final tiebreaker: patient name
          return fa.patient_name.localeCompare(fb.patient_name);
        })
        .forEach((delivery, index) => {
          const newTR = String(group.pickupTR + index + 1);
          assignments.set(delivery.id || delivery._tempId, newTR);
          // Route pending stops (already on the route, not in the staged panel) whose
          // TR# changed in the new sort — collect so the caller persists them.
          if (delivery.id && !representedIds.has(delivery.id) && String(delivery.tracking_number || '') !== newTR) {
            routePendingUpdates.push({ id: delivery.id, tracking_number: newTR.padStart(2, '0') });
          }
        });
    });

  return { assignments, routePendingUpdates };
};

export const attachTrackingNumbers = ({ newDeliveries, existingDeliveries, stores, allDeliveries, deliveryDate, patients }) => {
  const deliveriesWithCorrectStores = applyParentPickupStoreToNewDeliveries(newDeliveries, allDeliveries);
  const { assignments: trAssignments, routePendingUpdates } = calculateSequentialTRAssignments({
    newItems: deliveriesWithCorrectStores,
    existingItems: existingDeliveries.filter((delivery) => delivery?.status === 'Staged'),
    stores,
    allDeliveries,
    deliveryDate,
    patients
  });

  return {
    deliveriesWithTRs: deliveriesWithCorrectStores.map((delivery) => ({
      ...delivery,
      tracking_number: trAssignments.get(delivery.id || delivery._tempId) ?? delivery.tracking_number
    })),
    existingDeliveriesWithTRs: existingDeliveries.map((delivery) => delivery?.status === 'Staged'
      ? { ...delivery, tracking_number: trAssignments.get(delivery.id || delivery._tempId) ?? delivery.tracking_number }
      : delivery),
    routePendingUpdates
  };
};

import { isInterStoreDelivery } from '../utils/interStoreDisplayName';

// Local now+5 (HH:mm) — matches the now+5 convention used by handleStatusUpdate
// in_transit/en_route transitions and the Accept All pipeline.
const _nowPlus5Local = () => {
  const n = new Date();
  const m = n.getHours() * 60 + n.getMinutes() + 5;
  return `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};

// OWNER REPORT (Dec 4 2026): a patient delivery whose name or notes merely
// MENTION an interstore leg ("(ISP)", "(ISD)", "InterStore") was activating as
// in_transit, i.e. it was treated as an inter-store edit. Inter-store identity is
// the ISP-/ISD- id prefix plus the explicit _interstore_* fields; free text is
// never evidence. A record with a patient_id is a patient delivery, full stop.
const isInterStoreRecord = (d) => {
  if (!d) return false;
  if (String(d.patient_id || '').trim()) return false;
  if (/^IS[PD]-/i.test(String(d.delivery_id || ''))) return true;
  return !!(d._interstore_source_id || d._interstore_dest_id || d._interstore_stop_type);
};

export const getStagedActivationStatus = (delivery) => {
  if (delivery.status !== 'Staged') return delivery.status;

  const isInterStore = isInterStoreDelivery(delivery.delivery_id);
  let newStatus;
  if (isInterStore) {
    newStatus = 'in_transit';
  } else if (!delivery.patient_id) {
    newStatus = 'en_route';
  } else {
    newStatus = isInterStoreRecord(delivery) ? 'in_transit' : 'pending';
  }

  return newStatus;
};

export const buildExistingDeliveryBatchUpdate = (delivery) => {
  // For directly-edited deliveries (not Staged activations), preserve the status the user set.
  const isDirectEdit = delivery._wasEdited && delivery.status !== 'Staged';
  const finalStatus = isDirectEdit ? delivery.status : getStagedActivationStatus(delivery);

  // In-transit activations keep any existing start (patient windows win);
  // blank starts get now+5 — consistent with handleStatusUpdate in_transit
  // transitions (previously stamped plain 'now', Robert Sep 4 2026).
  const resolvedStartTime = !isDirectEdit && finalStatus === 'in_transit' && !delivery.delivery_time_start
    ? _nowPlus5Local()
    : delivery.delivery_time_start;

  const base = {
    status: finalStatus,
    finished_leg_transport_mode: delivery.finished_leg_transport_mode || 'driving',
    delivery_time_start: resolvedStartTime,
    delivery_time_end: delivery.delivery_time_end || '',
    delivery_notes: delivery.delivery_notes || '',
    prescription_number: delivery.prescription_number || '',
    cod_total_amount_required: delivery.cod_total_amount_required || 0,
    delivery_instructions: delivery.delivery_instructions || '',
    tracking_number: delivery.tracking_number || '99',
    isNextDelivery: delivery.isNextDelivery && !['completed', 'failed', 'cancelled', 'pending'].includes(finalStatus),
    signature_needed: delivery.signature_needed || false,
    fridge_item: delivery.fridge_item || false,
    oversized: delivery.oversized || false,
    dmr_pickup: delivery.dmr_pickup || false,
    barcode_values: Array.isArray(delivery.barcode_values) ? delivery.barcode_values : [],
    receipt_barcode_values: Array.isArray(delivery.receipt_barcode_values) ? delivery.receipt_barcode_values : [],
    no_charge: delivery.no_charge || false,
    extra_time: delivery.extra_time || 0,
    paid_km_override: delivery.paid_km_override ?? null,
    store_id: delivery.store_id || '',
    ampm_deliveries: delivery.ampm_deliveries || null,
    puid: delivery.puid || ''
  };

  // For direct edits, also persist the time fields the user explicitly set
  if (isDirectEdit) {
    if (delivery.arrival_time !== undefined) base.arrival_time = delivery.arrival_time;
    if (delivery.actual_delivery_time !== undefined) base.actual_delivery_time = delivery.actual_delivery_time;
  }

  return base;
};

export const getDeliveryReadyForSave = (delivery) => {
  if (delivery.status === 'Staged') {
    const { patient_name, patient_phone, unit_number, store_phone, delivery_stop_id, mailbox_ok, call_upon_arrival, ring_bell, dont_ring_bell, back_door, _wasEdited, ...deliveryPayload } = delivery;
    const activated = { ...deliveryPayload, status: getStagedActivationStatus(delivery) };
    // Staged → in_transit activation (ISP/ISD): blank start gets now+5
    if (activated.status === 'in_transit' && !activated.delivery_time_start) {
      activated.delivery_time_start = _nowPlus5Local();
    }
    return activated;
  }

  // User explicitly set in_transit before clicking Add (Robert, Sep 4 2026) —
  // keep the status verbatim; stamp a blank start with now+5 so the new
  // in_transit record has the same start-time semantics as every other
  // in_transit transition.
  if (delivery.status === 'in_transit' && !delivery.delivery_time_start) {
    return { ...delivery, delivery_time_start: _nowPlus5Local() };
  }
  return delivery;
};

export const getDeliveriesReadyForDB = (newDeliveries, deliveriesWithTRs) => {
  if (newDeliveries.length === 0) return [];
  return deliveriesWithTRs.map(getDeliveryReadyForSave);
};