// src/components/utils/interStoreDropoffMerge.js
//
// OWNER SPEC (Dec 17 2026), verbatim:
// "when creating interstore drop off these would use the patient version of the
// interstore drop off instead of the interstore ID version. This isn't an issue
// this actually helps us fix several other issues when it comes to dropping off
// multiple interstore pickups back at the same store. Because we need to make sure
// that the driver notes get updated to reflect both interstores being dropped off
// at the same location and we need to make sure that the extra kilometer override
// for the interstore drop off reflects the distance for the interstore pickup
// that's furthest from the store being dropped off at."
//
// The case that matters: two halves of one prescription are collected from two
// different stores and both go back to ONE store (Matthew, Dec 17 2026: ISP Terra
// Losa Centre -> Meadows and ISP Millwoods TC -> Meadows, one drop-off).
//
// So the dialog-created drop-off is now the DESTINATION store's own "(ISD)" patient
// row - the shape the non-ISP pickups always used - instead of an ISD- dual-phone
// leg with no patient. That gives every pickup returning to a store the same
// patient_id, which is what lets the second confirm MERGE into the open drop-off
// (one stop, both store pairs in the notes, the furthest pickup's km) instead of
// creating a twin stop at the same address.
//
// The stop still reads as an interstore stop: its notes always start with
// "InterStore Drop-off", which is what getInterStoreKindOf() classifies on for map
// markers, and the record keeps a patient_id so the editor opens it as a patient
// stop rather than the InterStore form.

const TERMINAL_STATUSES = ['completed', 'failed', 'cancelled'];

const norm = (value) => String(value || '').toLowerCase().replace(/[\s()\-_]/g, '');

/** A store's pseudo patient row: "Meadows(ISD)", "Shoppers 109 & 82 Ave(ISD)". */
export function isIsdPatientRow(patient) {
  return /\(\s*isd\s*\)/i.test(String(patient?.full_name || patient?.patient_name || ''));
}

/**
 * The patient row a drop-off is written to: the DESTINATION store's "(ISD)" row.
 *
 * The pickup's own store_id is the assigned route store, which IS the store the
 * bags go back to (verified Dec 17 2026: both ISP pickups and their drop-off carry
 * the Meadows store id), so the row is matched by name first and by that store
 * second, because some legacy "(ISD)" rows are filed under a store whose name does
 * not match their own.
 */
export function resolveDropoffPatient({ delivery, patients = [], storeName = '', interStoreMatch = null } = {}) {
  if (interStoreMatch?.id) return interStoreMatch;
  const destName = String(delivery?._interstore_dest_name || storeName || '').trim();
  if (!destName) return null;
  const live = (typeof window !== 'undefined' && Array.isArray(window.__appPatients)) ? window.__appPatients : [];
  const pool = [...(patients || []), ...live].filter((p) => p && p.id && isIsdPatientRow(p));
  if (!pool.length) return null;
  const wanted = norm(`${destName}(ISD)`);
  const storeId = delivery?.store_id || '';
  const named = pool.filter((p) => norm(p.full_name || p.patient_name) === wanted);
  if (!named.length) return null;
  return (storeId && named.find((p) => p.store_id === storeId)) || named[0];
}

/** "Terra Losa Centre -> Meadows" - the line the drop-off notes carry per pickup. */
export function buildDropoffPairLine(delivery) {
  const from = String(delivery?._interstore_source_name || '').trim();
  const to = String(delivery?._interstore_dest_name || '').trim();
  if (!from || !to) return '';
  return `${from} -> ${to}`;
}

/** Is this record an interstore drop-off stop (either shape)? */
export function isInterStoreDropoffRecord(record) {
  if (!record) return false;
  const notes = String(record.delivery_notes || '');
  if (/inter\s*store\s*drop\s*-?\s*off/i.test(notes)) return true;
  return String(record.delivery_id || '').toUpperCase().startsWith('ISD-');
}

/**
 * The open drop-off this pickup should merge into, if one exists.
 *
 * Matched on the destination - the patient row when the drop-off has one, else the
 * legacy ISD leg's _interstore_dest_id, else the store id - plus the same driver,
 * the same drop-off day and a non-terminal status, mirroring how a return stop is
 * found (findExistingReturnDelivery).
 */
export function findExistingDropoffStop({ deliveries = [], pickup, dropoffDayKey, dropoffPatient = null } = {}) {
  if (!pickup?.driver_id || !dropoffDayKey) return null;
  const day = String(dropoffDayKey).slice(0, 10);
  const destId = pickup._interstore_dest_id || null;
  const storeId = pickup.store_id || '';
  const candidates = (deliveries || []).filter((d) => {
    if (!d || d.id === pickup.id) return false;
    if (d.driver_id !== pickup.driver_id) return false;
    if (String(d.delivery_date || '').slice(0, 10) !== day) return false;
    if (TERMINAL_STATUSES.includes(String(d.status || ''))) return false;
    if (!isInterStoreDropoffRecord(d)) return false;
    if (dropoffPatient?.id && d.patient_id === dropoffPatient.id) return true;
    if (destId && d._interstore_dest_id === destId) return true;
    if (dropoffPatient?.id && d.patient_id) return false; // a different store's drop-off
    return !!storeId && d.store_id === storeId;
  });
  if (!candidates.length) return null;
  candidates.sort((a, b) => (Number(a.stop_order) || 99999) - (Number(b.stop_order) || 99999));
  return candidates[0];
}

/**
 * Add the second (or third) store pair to a drop-off's notes, directly under the
 * pair lines it already has, so the receiving store sees every interstore going
 * back in one place:
 *
 *   InterStore Drop-off
 *   Terra Losa Centre -> Meadows
 *   Millwoods TC -> Meadows
 *   Picked up earlier today
 */
export function mergeDropoffNotes(existingNotes, pairLine) {
  const base = String(existingNotes || '').trim();
  const line = String(pairLine || '').trim();
  if (!line) return base;
  if (!base) return `InterStore Drop-off\n${line}`;
  const lines = base.split('\n').map((l) => l.trim());
  if (lines.some((l) => norm(l) === norm(line))) return base;
  let insertAt = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i].includes('->')) { insertAt = i + 1; break; }
  }
  if (insertAt < 0) {
    const head = lines.findIndex((l) => /inter\s*store\s*drop\s*-?\s*off/i.test(l));
    insertAt = head >= 0 ? head + 1 : lines.length;
  }
  lines.splice(insertAt, 0, line);
  return lines.filter(Boolean).join('\n');
}

/**
 * A pickup's own distance to the store it is dropped back at. The interstore form
 * stamps paid_km_override from the leg's estimated distance when it creates the
 * pickup, so that is the number the pickup itself pays; the live estimate is only
 * a fallback for rows created without one.
 */
export function pickupDropoffKm(pickup) {
  const override = Number(pickup?.paid_km_override);
  if (Number.isFinite(override) && override > 0) return override;
  const estimate = Number(pickup?.estimated_distance_km);
  if (Number.isFinite(estimate) && estimate > 0) return estimate;
  return null;
}

/** Keep the FURTHEST pickup's distance on the one merged drop-off. */
export function mergeDropoffKm(existingKm, incomingKm) {
  const a = Number(existingKm);
  const b = Number(incomingKm);
  const hasA = Number.isFinite(a) && a > 0;
  const hasB = Number.isFinite(b) && b > 0;
  if (hasA && hasB) return Math.max(a, b);
  if (hasB) return b;
  if (hasA) return a;
  return null;
}
