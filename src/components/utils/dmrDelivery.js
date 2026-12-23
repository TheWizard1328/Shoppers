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
