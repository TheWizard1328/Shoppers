/**
 * SECONDARY-LOCATION PATIENT DELIVERY (owner direction Dec 29 2026):
 * "since you were able to pull the correct patient name from the notes of a
 * technically nonpatient delivery that helps us to identify this as a patient
 * delivery to a secondary or alternate location, like a hospital in this case,
 * and thus we should look for the actual patient's regular record to the retry
 * or return."
 *
 * A hospital drop is filed against a placeholder patient ("Royal Alec
 * Hospital(CW)") whose address is the hospital, and the real person rides on a
 * "For <name>" note line. That note name is the only way back to the patient's
 * own record, so it is resolved here — and it is resolved STRICTLY by the name
 * on the delivery's own store, because this app holds six different "Juanita
 * Ferris" records across three stores and three addresses. A name that matches
 * more than one record at the store is refused rather than guessed.
 *
 * SUPERSEDED (owner direction Dec 29 2026): "Juanita Ferris was not created as
 * her actual patient delivery instead it recreated the Royal Alec Hospital(CW)
 * stop." w808 kept the failed stop's own location and carried only the name, so
 * the redelivery stayed the hospital placeholder. The resolved record is now
 * used as the retry's patient_id: a patient stop's coordinates come from its
 * patient record, so the redelivery is filed, labelled and drawn as the real
 * patient's delivery at her own address.
 */
import { base44 } from '@/api/base44Client';
import { extractForName } from './failedDeliveryList';

const CACHE_TTL_MS = 10 * 60 * 1000;
const patientCache = new Map();

export const normalizePatientName = (name) => String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * The real patient's name when this delivery is a secondary-location drop, else
 * null. A stop whose own patient name already IS the note name is not a
 * secondary-location drop; nothing to resolve.
 */
export function secondaryLocationName(delivery) {
  const forName = extractForName(delivery?.delivery_notes);
  if (!forName) return null;
  const own = normalizePatientName(delivery?.patient_name);
  if (own && own === normalizePatientName(forName)) return null;
  return forName;
}

/** The patient's own record, from an already-loaded patients list. */
export function findSecondaryLocationPatientSync({ delivery, patients }) {
  const name = secondaryLocationName(delivery);
  if (!name) return null;
  const key = normalizePatientName(name);
  const storeId = String(delivery?.store_id || '');
  const matches = (patients || []).filter((p) =>
    p && normalizePatientName(p.full_name) === key && String(p.store_id || '') === storeId
  );
  return matches.length === 1 ? matches[0] : null;
}

/**
 * The patient's own record, read from the server when the loaded list does not
 * hold it. Exactly one match at the delivery's store or nothing.
 */
export async function resolveSecondaryLocationPatient({ delivery, patients }) {
  const name = secondaryLocationName(delivery);
  if (!name) return null;
  const local = findSecondaryLocationPatientSync({ delivery, patients });
  if (local) return local;
  const cacheKey = `${delivery?.store_id || ''}|${normalizePatientName(name)}`;
  const hit = patientCache.get(cacheKey);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.patient;
  try {
    const rows = await base44.entities.Patient.filter(
      { full_name: name, store_id: delivery?.store_id }, '-created_date', 10
    );
    const key = normalizePatientName(name);
    const matches = (rows || []).filter((p) =>
      p && normalizePatientName(p.full_name) === key && String(p.store_id || '') === String(delivery?.store_id || '')
    );
    const patient = matches.length === 1 ? matches[0] : null;
    patientCache.set(cacheKey, { at: Date.now(), patient });
    return patient;
  } catch {
    return null;
  }
}

/** The name to print on a retry or return: the real patient, else the record. */
export function secondaryLocationDisplayName({ delivery, patients, resolvedPatient }) {
  const real = findSecondaryLocationPatientSync({ delivery, patients }) || resolvedPatient;
  if (real?.full_name) return real.full_name;
  return secondaryLocationName(delivery) || '';
}
