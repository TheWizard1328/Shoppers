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
//   • ANY finished stop moves last_delivery_date, completed or failed (owner
//     rule Dec 23 2026: "Any finished delivery (Complete or fail)"), matching the
//     admin Backfill History & Last Delivery tool, which always took the newest
//     entry whatever its status
//   • the patient is re-read from IDB immediately before the merge, so a newer
//     history written by another device is merged rather than stomped
//   • fire-and-forget from the caller: completion latency is unchanged
// ─────────────────────────────────────────────────────────────────────────────
import { buildHistoryEntry, appendToHistory } from './patientHistoryUtils.js';

export const TERMINAL_HISTORY_STATUSES = ['completed', 'failed'];

/**
 * LD only ever moves FORWARD. A stop finished late for an earlier date (a
 * backdated completion, or a queued offline replay landing after a newer one)
 * must never drag a patient's last delivery date backwards. Dates are
 * YYYY-MM-DD so a plain string compare is chronological.
 */
export function laterDate(a, b) {
  if (!a) return b || null;
  if (!b) return a || null;
  return String(a) >= String(b) ? a : b;
}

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
      const repairedLd = laterDate(deliveryDate, patient.last_delivery_date);
      if (repairedLd && patient.last_delivery_date !== repairedLd) {
        const { updatePatientLocal } = await import('./offlineMutations');
        await updatePatientLocal(patientId, { last_delivery_date: repairedLd });
        return { changed: true, reason: 'ld only', entries: history.length };
      }
      return { changed: false, reason: 'already stamped' };
    }

    const entry = buildHistoryEntry(deliveryId, deliveryDate || null, actualDeliveryTime || null, status);
    const next = appendToHistory(history, entry);

    const patch = { delivery_history: next };
    // OWNER RULE (Dec 23 2026): "Any finished delivery (Complete or fail)" stamps
    // the Last delivery date. A failed stop is a finished stop, so it moves LD
    // exactly like a completed one — the admin Backfill History & Last Delivery
    // tool has always behaved this way (buildCleanHistory takes the newest entry
    // whatever its status), and the live stamp now matches it instead of leaving
    // a failed-today patient reading yesterday.
    const nextLd = laterDate(deliveryDate, patient.last_delivery_date);
    if (nextLd) patch.last_delivery_date = nextLd;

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
    const ld = laterDate(deliveryDate, lastDeliveryDate);
    return { changed: ld !== lastDeliveryDate, history: arr, last_delivery_date: ld };
  }
  const next = appendToHistory(arr, buildHistoryEntry(deliveryId, deliveryDate || null, actualDeliveryTime || null, status));
  // Any finished stop (completed or failed) moves LD — see the owner rule above.
  const ld = laterDate(deliveryDate, lastDeliveryDate);
  return { changed: true, history: next, last_delivery_date: ld };
}
