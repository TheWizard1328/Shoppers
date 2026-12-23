// ── DMR deliveries (owner rule, Dec 23 2026) ───────────────────────────────
// A DMR stop is a delivery the store hands over already in hand, named with the
// store in brackets, e.g. "DMR (Callingwood)". Two rules, everywhere:
//   1. a DMR delivery is CREATED as in_transit, never Staged/pending;
//   2. no store pickup is ever created for a DMR delivery, because there is
//      nothing to collect from the store.
// The rule lives here so the patient-search path, the immediate Add to Route
// stage, the staged builder, the driver/date re-resolve effect and the save
// path all agree. Matching mirrors the long-standing check in DeliveryForm
// (patient name uppercased and searched for 'DMR'), so existing DMR patients
// keep behaving exactly as before.

export const isDmrDeliveryName = (name) => /DMR/i.test(String(name || ''));

export const isDmrDelivery = (record) =>
  isDmrDeliveryName(record?.patient_name) ||
  isDmrDeliveryName(record?.full_name) ||
  isDmrDeliveryName(record?.patient?.full_name);

/**
 * Status a NEW delivery is staged with.
 * in_transit for ISP/ISD transfers, for a user who picked in_transit by hand
 * (Robert, Sep 4 2026), and always for DMR.
 * Everything else stages as 'Staged' — a draft that previously edited a pending
 * stop must not inherit its status.
 */
export const resolveNewDeliveryStageStatus = ({ isInterStore = false, formData = null, patient = null } = {}) =>
  (isInterStore || formData?.status === 'in_transit' || isDmrDelivery(formData) || isDmrDelivery(patient))
    ? 'in_transit'
    : 'Staged';

/** False only for DMR: nothing is collected at the store, so no pickup exists. */
export const shouldCreateStorePickupForNewDelivery = ({ formData = null, patient = null } = {}) =>
  !(isDmrDelivery(formData) || isDmrDelivery(patient));

// ── DMR pickup + DMR return (owner request, Dec 23 2026) ───────────────────
// "DMR Pickup" is a Delivery Options checkbox (delivery.dmr_pickup). It marks a
// stop where the driver COLLECTS unwanted prescriptions (Dead Meds Return) from
// the patient. Completing such a stop opens a confirmation dialog, in the same
// family as Return / Retry / InterStore drop-off, asking whether to create a DMR
// return so those prescriptions travel back to the store.
//
// The DMR return is an ordinary return stop whose target patient is the store's
// own "DMR (<Store>)" patient. That reuses everything a return already gets: the
// store's default pickup on the destination day, merge into an open stop for the
// same patient, km pay, and route optimization.

/** True when the stop is flagged as a DMR pickup and is a real patient stop. */
export const isDmrPickupStop = (delivery) =>
  !!delivery && delivery.dmr_pickup === true && !!delivery.patient_id && String(delivery.status || '') !== 'cancelled';

const sameStore = (p, storeId) => !!storeId && String(p?.store_id || '') === String(storeId);

/**
 * Find the store's "DMR (<Store>)" patient. Inactive ones count: a store whose
 * DMR patient has not been used for a while is marked inactive, but it is still
 * the right record to return against. An active one wins over an inactive one.
 * Returns null when the store has none (My Store and Rite-Choice today), in
 * which case the prompt is simply not shown.
 */
export function findStoreDmrPatient(patients, storeId) {
  const rows = (patients || []).filter((p) => p && sameStore(p, storeId) && isDmrDeliveryName(p.full_name));
  if (rows.length === 0) return null;
  const active = rows.find((p) => String(p.status || 'active') !== 'inactive');
  return active || rows[0];
}

/** Server fallback when the loaded patient window does not hold the DMR row. */
export async function resolveStoreDmrPatient({ patients, storeId, base44 }) {
  const local = findStoreDmrPatient(patients, storeId);
  if (local) return local;
  if (!storeId || !base44?.entities?.Patient?.filter) return null;
  try {
    const rows = await base44.entities.Patient.filter({ store_id: storeId }, '-created_date', 500);
    return findStoreDmrPatient(rows, storeId);
  } catch (_) {
    return null;
  }
}

/** Driver notes written on the DMR return stop, e.g. "DMR Dropoff for Jane Doe". */
export function buildDmrReturnNotes(patientName) {
  return `DMR Dropoff for ${String(patientName || 'Unknown').trim()}`;
}

/** Line stamped on the pickup stop once its DMR return exists. */
export function buildDmrPickupStamp(targetDateKey) {
  return `DMR return created for ${String(targetDateKey || '').slice(0, 10)}`;
}
