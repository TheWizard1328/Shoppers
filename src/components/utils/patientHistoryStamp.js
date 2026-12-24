// ─────────────────────────────────────────────────────────────────────────────
// patientHistoryStamp
//
// OWNER REPORT (Dec 23 2026): "we are still having issues with the delivery
// history getting updated when stops are finished."
//
// MEASURED BEFORE CHANGING ANYTHING, on that day's real data: of the 78 patient
// stops finished on Dec 23, only 22 had a delivery_history entry carrying their
// own delivery id — 56 had none. The patients were genuinely delivered to (some
// showed last_delivery_date of 2026-12-22, 2026-12-03, even 2026-06-04 while
// their stop was completed that morning).
//
// WHY: patient delivery_history was only ever written from three places — the
// status-dropdown path (handleStatusUpdate), the batch-save path
// (handleBatchSave) and the return stamp (handleCreateReturn). The button a
// driver actually presses, Complete on the stop card, runs through
// stopCardCompletionActions -> updateDeliveryLocal and never touched the patient
// record at all. So history only appeared when someone happened to use a
// different surface, or when the manual Backfill Patient History tool was run.
//
// THE FIX lives at updateDeliveryLocal, the single gateway every client delivery
// write passes through (offline-first: IDB write, mutation queue, then server),
// so the stop card, tap-and-hold fail, bulk status change and any queued replay
// all stamp the patient the same way. This module holds the stamp itself so it
// can be tested without a browser.
//
// RULES:
//   • only terminal transitions ('completed' | 'failed') on a PATIENT stop
//   • idempotent by delivery id — a replay or a second surface writing the same
//     stop never duplicates the entry (appendToHistory/capHistory also dedupe)
//   • the array stays capped at MAX_HISTORY_ENTRIES (20), newest first
//   • last_delivery_date means LAST DELIVERED, so only a completed entry sets
//     it; a failed stop never claims the patient was delivered to
//   • the patient is re-read from IDB immediately before the merge, so a newer
//     history written by another device is merged rather than stomped
//   • fire-and-forget from the caller: completion latency is unchanged
// ─────────────────────────────────────────────────────────────────────────────
import { buildHistoryEntry, appendToHistory } from './patientHistoryUtils.js';

export const TERMINAL_HISTORY_STATUSES = ['completed', 'failed'];

/**
 * Append (or confirm) a patient's delivery_history entry for a finished stop.
 * Returns { changed, reason?, entries? }. Never throws.
 */
export async function stampPatientHistoryForTerminalDelivery({
  patientId,
  deliveryId,
  deliveryDate,
  actualDeliveryTime,
  status,
} = {}) {
  try {
    if (!patientId || !deliveryId) return { changed: false, reason: 'no patient/delivery' };
    if (!TERMINAL_HISTORY_STATUSES.includes(status)) return { changed: false, reason: 'not terminal' };

    const { offlineDB } = await import('./offlineDatabase');
    const patient = await offlineDB.getById(offlineDB.STORES.PATIENTS, patientId).catch(() => null);
    if (!patient) return { changed: false, reason: 'patient not in idb' };

    const history = Array.isArray(patient.delivery_history) ? patient.delivery_history : [];
    const already = history.some((h) => h && String(h.id) === String(deliveryId));
    if (already) {
      // The entry exists. Still make sure a completed stop has stamped LD, which
      // is the half-fix case: history written but last_delivery_date left stale.
      if (status === 'completed' && deliveryDate && patient.last_delivery_date !== deliveryDate) {
        const { updatePatientLocal } = await import('./offlineMutations');
        await updatePatientLocal(patientId, { last_delivery_date: deliveryDate });
        return { changed: true, reason: 'ld only', entries: history.length };
      }
      return { changed: false, reason: 'already stamped' };
    }

    const entry = buildHistoryEntry(deliveryId, deliveryDate || null, actualDeliveryTime || null, status);
    const next = appendToHistory(history, entry);

    const patch = { delivery_history: next };
    if (status === 'completed' && deliveryDate) {
      patch.last_delivery_date = deliveryDate;
    } else if (!patient.last_delivery_date) {
      // A failed stop never sets LD, but a patient whose only record is this one
      // keeps whatever completed date the merged array already holds.
      const newestCompleted = next.find((h) => h && h.status === 'completed');
      if (newestCompleted?.delivery_date) patch.last_delivery_date = newestCompleted.delivery_date;
    }

    const { updatePatientLocal } = await import('./offlineMutations');
    await updatePatientLocal(patientId, patch);
    return { changed: true, entries: next.length };
  } catch (err) {
    console.warn('[PatientHistoryStamp] failed (non-fatal):', err?.message || err);
    return { changed: false, reason: 'error' };
  }
}

/**
 * Pure helper for tests: what the merged history and LD would become, with no
 * IDB or network involved.
 */
export function mergeHistoryForTerminal({
  history = [],
  deliveryId,
  deliveryDate,
  actualDeliveryTime,
  status,
  lastDeliveryDate = null,
} = {}) {
  const arr = Array.isArray(history) ? history : [];
  if (!deliveryId || !TERMINAL_HISTORY_STATUSES.includes(status)) {
    return { changed: false, history: arr, last_delivery_date: lastDeliveryDate };
  }
  if (arr.some((h) => h && String(h.id) === String(deliveryId))) {
    const ld = status === 'completed' && deliveryDate ? deliveryDate : lastDeliveryDate;
    return { changed: ld !== lastDeliveryDate, history: arr, last_delivery_date: ld };
  }
  const next = appendToHistory(arr, buildHistoryEntry(deliveryId, deliveryDate || null, actualDeliveryTime || null, status));
  let ld = lastDeliveryDate;
  if (status === 'completed' && deliveryDate) {
    ld = deliveryDate;
  } else if (!lastDeliveryDate) {
    const newestCompleted = next.find((h) => h && h.status === 'completed');
    if (newestCompleted?.delivery_date) ld = newestCompleted.delivery_date;
  }
  return { changed: true, history: next, last_delivery_date: ld };
}
