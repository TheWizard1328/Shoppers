// ── FAILED-DELIVERIES LIST (owner feature, Dec 29 2026) ──────────────────────
// The owner's spec, in his words:
//   "determine over the course of the past 7 days if there's any deliveries that
//    have been failed that don't have a return or a successful retry"
//   "a failed delivery has been marked return or retried and the retry or the
//    return are successful they would naturally be removed from this list
//    because they would find a matching retry or return"
//   "only one card should always be present with the most recent date"
//
// So the list is one card per failure CHAIN, never two: a failure that has a
// matching retry drops out (its retry now owns the delivery), and if that retry
// fails it becomes the single card carrying the newer date.
//
// MATCHING IS DATA, NOT NOTE TEXT. Until Dec 29 2026 only COD deliveries stamped
// their retry/return (cod_retried_at, cod_retry_delivery_id, cod_returned_at);
// every other delivery left just the "[Retried]"/"[Returned]" note. retried_at,
// retry_delivery_id and returned_at are now written for every retry and return,
// and the note markers are kept as the fallback for deliveries stamped before
// that change.

export const FAILED_LIST_WINDOW_DAYS = 7;

const RETRY_NOTE = /\[Retried\]/i;
const RETURN_NOTE = /\[Returned\]|\[DMR Return\]/i;
const TERMINAL = new Set(['completed', 'failed', 'cancelled']);

/** The business day key ('YYYY-MM-DD') a delivery is filed under. */
export const deliveryDayKey = (d) => String(d?.delivery_date || '').slice(0, 10);

/** True when this failure has been retried (any delivery, COD or not). */
export function hasMatchingRetry(d) {
  if (!d) return false;
  if (d.retried_at || d.retry_delivery_id || d.cod_retried_at || d.cod_retry_delivery_id) return true;
  return RETRY_NOTE.test(String(d.delivery_notes || ''));
}

/** True when this failure has been marked Return (any delivery, COD or not). */
export function hasMatchingReturn(d) {
  if (!d) return false;
  if (d.returned_at || d.cod_returned_at) return true;
  return RETURN_NOTE.test(String(d.delivery_notes || ''));
}

/** 'YYYY-MM-DD' plus n days, done at noon so DST never moves the key. */
export function addDaysKey(key, days) {
  const base = String(key || '').slice(0, 10);
  const m = base.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return base;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0));
  dt.setUTCDate(dt.getUTCDate() + Number(days || 0));
  return dt.toISOString().slice(0, 10);
}

/** A driver's route for a date counts as finished when every stop is terminal. */
export function isRouteFinished(deliveriesForDriverDate) {
  const list = (Array.isArray(deliveriesForDriverDate) ? deliveriesForDriverDate : []).filter((d) => d && d.id);
  if (!list.length) return false;
  return list.every((d) => TERMINAL.has(String(d.status || '').toLowerCase()));
}

/**
 * OWNER RULE (Dec 29 2026): "this will be simplified even further by only
 * retrying or returning for the selected date unless the route is finished and
 * thus the retry or the return of the added to the next date."
 * The action lands on the date the dashboard is showing; only a finished route
 * pushes it to the following day.
 */
export function resolveActionDateKey({ selectedDateKey, driverRouteDeliveries, todayKey }) {
  const key = String(selectedDateKey || todayKey || '').slice(0, 10);
  if (!key) return key;
  return isRouteFinished(driverRouteDeliveries) ? addDaysKey(key, 1) : key;
}

/**
 * The list itself: failures in the window with no matching retry and no matching
 * return, newest first, one entry per failure chain.
 *
 * @param {object}   args
 * @param {Array}    args.deliveries   candidate deliveries (status 'failed' at minimum)
 * @param {string}   args.todayKey     'YYYY-MM-DD' in Edmonton business days
 * @param {number}   [args.windowDays] defaults to 7
 * @param {string}   [args.driverId]   scope to one driver (a driver sees only their own)
 */
export function buildFailedDeliveryList({ deliveries, todayKey, windowDays = FAILED_LIST_WINDOW_DAYS, driverId = null } = {}) {
  const today = String(todayKey || '').slice(0, 10);
  const floor = addDaysKey(today, -Math.abs(Number(windowDays) || FAILED_LIST_WINDOW_DAYS));
  const out = [];
  for (const d of Array.isArray(deliveries) ? deliveries : []) {
    if (!d || !d.id) continue;
    if (String(d.status || '').toLowerCase() !== 'failed') continue;
    const day = deliveryDayKey(d);
    if (!day || !today) continue;
    if (day < floor || day > today) continue;
    if (driverId && String(d.driver_id || '') !== String(driverId)) continue;
    // A store-to-store leg is not a patient stop; there is nothing to re-deliver.
    if (d._interstore_source_id || d._interstore_dest_id) continue;
    if (hasMatchingRetry(d) || hasMatchingReturn(d)) continue;
    out.push({
      id: String(d.id),
      delivery_date: day,
      driver_id: d.driver_id || null,
      driver_name: d.driver_name || '',
      patient_id: d.patient_id || null,
      patient_name: d.patient_name || '',
      store_id: d.store_id || null,
      tracking_number: d.tracking_number ? String(d.tracking_number) : '',
      cod_amount: Number(d.cod_total_amount_required || 0) || 0,
      notes: String(d.delivery_notes || ''),
      delivery: d
    });
  }
  // Newest failure first; same-day ties keep a stable, deterministic order.
  out.sort((a, b) => (a.delivery_date === b.delivery_date
    ? String(b.id).localeCompare(String(a.id))
    : (a.delivery_date < b.delivery_date ? 1 : -1)));
  return out;
}

/**
 * The name the driver actually knows this stop by. A delivery filed against a
 * hospital or store pseudo-patient (e.g. "Royal Alec Hospital(CW)") carries the
 * real patient on a "For <name>" note line, and that is what the card must show.
 * OWNER REPORT (Dec 29 2026): "we are missing the patient name on the first row".
 */
export function extractForName(notes) {
  const text = String(notes || '');
  const m = text.match(/^\s*For:\s*(.+?)\s*(?:\[|$)/m) || text.match(/^\s*For\s+([A-Z][^\n\[]+?)\s*(?:\[|$)/m);
  if (!m) return '';
  const name = String(m[1]).trim();
  // A pickup instruction ("FOR PICKUP OF 4 PACKS BACK TO PHARMACY ...") is
  // shouting, not a name: reject anything with no lower-case letter in it.
  if (!/[a-z]/.test(name)) return '';
  return name;
}

/** Best available patient name: the "For" note line, then the record name. */
export function displayNameFor(item, resolvedPatientName = '') {
  const forName = extractForName(item?.notes);
  if (forName) return forName;
  const own = String(item?.patient_name || '').trim();
  if (own) return own;
  return String(resolvedPatientName || '').trim();
}
