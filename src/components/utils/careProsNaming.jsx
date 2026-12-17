import { getInterStoreKindOf } from './interStoreDisplayName';

/**
 * CAREPROS NAMING (owner rule, Dec 16 2026) — one place for the rule every
 * screen already follows: a Care Pro stop is named "CP <cp_name>" instead of the
 * stored "CP Home NN" patient name. It applies when care_pros is set on the
 * patient or on the delivery, or the delivery carries cp_envelopes, and a
 * cp_name exists. It NEVER applies to a store pickup, an interstore ISP/ISD
 * stop or a cycling marker, which are named by store or location.
 *
 * Owner follow-up the same day: the Retry and Return dialogs' note previews must
 * use the same naming, and the Return stop's "For: <name>" line (the text that
 * is actually written to the return notes) must match what the dialog showed.
 */
export function isCareProsStop(delivery, patient) {
  if (!delivery && !patient) return false;
  return !!(patient?.care_pros || delivery?.care_pros || Number(delivery?.cp_envelopes || 0) > 0);
}

/** "CP <cp_name>" when the Care Pro rule applies to this stop, else null. */
export function careProsStopName({ delivery, patient } = {}) {
  if (!delivery && !patient) return null;
  if (delivery && getInterStoreKindOf(delivery)) return null;
  if (!isCareProsStop(delivery, patient)) return null;
  const cpName = String(patient?.cp_name || delivery?.cp_name || '').trim();
  return cpName ? `CP ${cpName}` : null;
}

/** Full display name: Care Pro name first, then the patient, then the row's own. */
export function patientStopDisplayName({ delivery, patient } = {}) {
  return careProsStopName({ delivery, patient })
    || patient?.full_name
    || delivery?.patient_name
    || 'Unknown';
}
