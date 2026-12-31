// ─────────────────────────────────────────────────────────────────────────────
// returnReopenOnDelete.js — DELETING A RETURN RE-OPENS THE FAILURES IT HANDLED
//
// OWNER REQUEST (Dec 30 2026): "when a return delivery is deleted ... update the
// patients failed delivery which would be the name of the patient within the
// notes of the return and have that failed deliveries notes have the return tag
// removed so that the buttons become active again for retry and return and also
// the retry return badge updates on the stats card as well."
//
// OWNER'S MATCHING RULE (Dec 30 2026): "each return holds the name of a patient
// plus the date of the original failed delivery along with a store that the
// return is going back to — with all three of these we can precisely find the
// exact failed delivery based on name date and store. If there are multiple
// names in the notes for the return then we would undo the return for all those
// patients in the return."
//
// So a return stop's notes are the key. A patient return is written as
//     For: Dianne Bourgeois [Dec 01, 26]
//     And: <second patient> [...]      (one line per merged patient)
//     (RTN)
// and the store is the return's own store_id. Verified against the owner's live
// returns (Dec 8-30 2026, 31 returns): store + failure date + the date the return
// was placed resolves 26 of 26 in-window names to EXACTLY ONE failed original.
//
// WHY THE RETURN-PLACED DATE IS THE THIRD PART OF THE KEY, not the name alone:
// a failed delivery's own notes often carry no name at all (the row is a
// placeholder/alternate-location stop and its patient record is gone — real rows
// read just "[FAILED] Patient Unavailable\n[Returned] [Today]"), so the name
// cannot be read back off the original. But every return stamps returned_at on
// the original (owner rule Dec 29 2026), so "returned on the day THIS return was
// placed" identifies it precisely. The note tag is the fallback for rows stamped
// before that rule existed. The name then only breaks a tie, and when two
// patients were genuinely returned from the same store for the same failure date
// both are re-opened — which is exactly the owner's "undo the return for all
// those patients" rule.
//
// Re-opening means: clear returned_at / cod_returned_at and strip ONLY the app's
// own "[Returned] [date]" line (never the driver's text). The failed-deliveries
// list and the red count on the stats card both read hasMatchingReturn, so the
// card comes back, Retry/Return go live again and the badge recounts from the
// same refresh — no separate badge work.
// ─────────────────────────────────────────────────────────────────────────────
import { base44 } from '@/api/base44Client';
import { updateDeliveryLocal } from './offlineMutations';
import { invalidate } from './dataManager';

import {
  parseReturnedPatients, returnPlacedDayKey, stripReturnTag, isPatientReturn,
} from './returnNoteParsing';

export { parseReturnedPatients, returnPlacedDayKey, stripReturnTag, isPatientReturn, edmontonDayKey } from './returnNoteParsing';

/**
 * Re-open every failed delivery this return stop was carrying.
 * Read-only until it finds matches; then one patch per original.
 * Returns { reopened: [ids], skipped: [{name, reason}] }.
 */
export async function reopenFailedOriginalsForReturn(deletedDelivery) {
  const result = { reopened: [], skipped: [] };
  try {
    if (!deletedDelivery || !isPatientReturn(deletedDelivery)) return result;
    const storeId = deletedDelivery.store_id;
    const placedDay = String(deletedDelivery.delivery_date || '').slice(0, 10);
    if (!storeId || !placedDay) return result;
    const patients = parseReturnedPatients(deletedDelivery.delivery_notes);
    if (!patients.length) return result;

    const seen = new Set();
    for (const patient of patients) {
      if (seen.has(patient.failedDate + '|' + patient.name.toLowerCase())) continue;
      seen.add(patient.failedDate + '|' + patient.name.toLowerCase());

      const rows = await base44.entities.Delivery.filter(
        { store_id: storeId, delivery_date: patient.failedDate },
        '-delivery_date', 200,
      ).catch(() => []);
      // Only failures that are STILL marked returned: a failure with no return
      // marker is already on the list, and a failure that was retried stays
      // hidden through hasMatchingRetry.
      const failed = (Array.isArray(rows) ? rows : []).filter((r) => r
        && String(r.status || '').toLowerCase() === 'failed'
        && r.id !== deletedDelivery.id
        && (r.returned_at || r.cod_returned_at || /\[(?:Returned|DMR Return)\]/i.test(String(r.delivery_notes || ''))));

      // Part three of the key: the original was returned on the day THIS return
      // was placed. Exact stamp wins; a "Today" tag is the fallback.
      const exact = failed.filter((r) => returnPlacedDayKey(r) === placedDay);
      const todayTagged = failed.filter((r) => returnPlacedDayKey(r) === 'TODAY');
      let targets = exact.length ? exact : todayTagged;

      // Name only breaks a tie, and only when it actually resolves something.
      if (targets.length > 1) {
        const named = targets.filter((r) => String(r.delivery_notes || '').toLowerCase().includes(patient.name.toLowerCase()));
        if (named.length === 1) targets = named;
      }
      if (!targets.length) {
        result.skipped.push({ name: patient.name, reason: 'no failed original still marked returned for that store and date' });
        continue;
      }

      for (const target of targets) {
        const patch = { returned_at: '' };
        if (target.cod_returned_at) patch.cod_returned_at = '';
        const stripped = stripReturnTag(target.delivery_notes);
        if (stripped !== String(target.delivery_notes || '').trim()) patch.delivery_notes = stripped;
        const ok = await updateDeliveryLocal(target.id, patch).then(() => true).catch(() => false);
        if (ok) result.reopened.push(target.id);
        else result.skipped.push({ name: patient.name, reason: 'write failed for ' + target.id });
      }
    }

    if (result.reopened.length) {
      invalidate('Delivery');
      // The failed-deliveries list and its red badge read the shared refund
      // inputs reader, so drop it too, then announce the change.
      import('./refundBannerReads').then((m) => m.invalidateRefundBannerReads?.()).catch(() => {});
      try {
        window.dispatchEvent(new CustomEvent('deliveriesUpdated', {
          detail: { triggeredBy: 'return_deleted', reopenedIds: result.reopened },
        }));
      } catch (_) { /* noop */ }
    }
    return result;
  } catch (e) {
    console.warn('[returnReopenOnDelete] failed:', e?.message || e);
    return result;
  }
}
