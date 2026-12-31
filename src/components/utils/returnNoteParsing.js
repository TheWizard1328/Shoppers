// ─────────────────────────────────────────────────────────────────────────────
// returnNoteParsing.js — the pure half of "deleting a return re-opens its
// failures" (owner request Dec 30 2026). No app imports, so the guard can test
// it in plain Node exactly as it runs in the app.
//
// A patient return's notes are the key to the failures it carries:
//     For: Dianne Bourgeois [Dec 01, 26]
//     And: <merged patient> [Dec 02, 26]
//     (RTN)
// and the store is the return's own store_id. Verified on the owner's live
// returns (31 returns, Dec 8-30 2026): store + failure date + the day the return
// was placed resolves every in-window name to exactly one failed original.
// ─────────────────────────────────────────────────────────────────────────────
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
// The app has written the return marker several ways over time: "[Returned]
// [Today]", "[Returned] [Dec 29, 26]" and the older "[Returned] From Yesterday".
// The line must OPEN with the bracket tag, so driver prose that merely says
// "returned to pharmacy" is never touched, and the date wording after it does not
// matter. [Retried] and [Redelivery] are RETRY markers and are never removed.
const RETURN_TAG_LINE = /^\s*\[(?:Returned|DMR Return)\](?:\s|\[|$)/i;
const RETURN_MARKER = /\[(?:Returned|DMR Return)\]/i;
const RETURN_IDENTITY = /\(RTN\)/i;
const DMR_IDENTITY = /DMR\s+Dropoff\s+for/i;

/** The Edmonton calendar day of an ISO timestamp ('YYYY-MM-DD'), or null. */
export function edmontonDayKey(ts) {
  const raw = String(ts || '').trim();
  if (!raw) return null;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toLocaleDateString('en-CA', { timeZone: 'America/Edmonton' });
}

/** Every patient this return stop covers, each with ITS OWN failure date. */
export function parseReturnedPatients(notes) {
  const out = [];
  for (const line of String(notes || '').split('\n')) {
    const m = line.match(/^\s*(?:For:|And:)\s*(.+?)\s*\[([A-Za-z]{3})\s+(\d{1,2}),\s*(\d{2})\]\s*$/);
    if (!m) continue;
    const mon = MONTHS[String(m[2]).toLowerCase()];
    if (!mon) continue;
    out.push({
      name: String(m[1]).trim(),
      failedDate: `20${m[4]}-${String(mon).padStart(2, '0')}-${String(Number(m[3])).padStart(2, '0')}`,
    });
  }
  return out;
}

/** The day a failed original was marked returned (stamp first, note tag after). */
export function returnPlacedDayKey(failedRow) {
  const stamped = edmontonDayKey(failedRow?.returned_at) || edmontonDayKey(failedRow?.cod_returned_at);
  if (stamped) return stamped;
  const m = String(failedRow?.delivery_notes || '').match(/\[(?:Returned|DMR Return)\]\s*\[([^\]]+)\]/i);
  if (!m) return null;
  const text = String(m[1]).trim();
  if (/^today$/i.test(text)) return 'TODAY';
  const d = text.match(/^([A-Za-z]{3})\s+(\d{1,2}),\s*(\d{2})$/);
  const mon = d ? MONTHS[d[1].toLowerCase()] : null;
  return mon ? `20${d[3]}-${String(mon).padStart(2, '0')}-${String(Number(d[2])).padStart(2, '0')}` : null;
}

/** True when the row still carries a return marker (stamp or the app's tag). */
export function isMarkedReturned(failedRow) {
  return Boolean(failedRow?.returned_at || failedRow?.cod_returned_at || RETURN_MARKER.test(String(failedRow?.delivery_notes || '')));
}

/** Remove ONLY the app's own "[Returned] [date]" line, keeping every other line. */
export function stripReturnTag(notes) {
  return String(notes || '')
    .split('\n')
    .filter((line) => !RETURN_TAG_LINE.test(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/\s+$/, '');
}

/** True when this record IS a patient return stop (a DMR meds return is not). */
export function isPatientReturn(delivery) {
  const notes = String(delivery?.delivery_notes || '');
  return RETURN_IDENTITY.test(notes) && !DMR_IDENTITY.test(notes);
}

/**
 * Pick the failed originals this return stop was carrying, for one patient line.
 * Order of decision, from the owner's rule plus the real data:
 *   1. same store, same failure date, still marked returned;
 *   2. returned on the day THIS return was placed (exact stamp, then a "Today" tag);
 *   3. the patient name breaks a tie only when it resolves to exactly one.
 * Returning every candidate is deliberate: the owner's rule is "undo the return
 * for all those patients", and a failure left hidden forever is the bug.
 */
export function selectFailedOriginals(candidates, { patientName, placedDay, excludeId = null }) {
  const pool = (Array.isArray(candidates) ? candidates : []).filter((r) => r
    && r.id !== excludeId
    && String(r.status || '').toLowerCase() === 'failed'
    && isMarkedReturned(r));
  const exact = pool.filter((r) => returnPlacedDayKey(r) === placedDay);
  const todayTagged = pool.filter((r) => returnPlacedDayKey(r) === 'TODAY');
  let targets = exact.length ? exact : todayTagged;
  if (targets.length > 1 && patientName) {
    const named = targets.filter((r) => String(r.delivery_notes || '').toLowerCase().includes(String(patientName).toLowerCase()));
    if (named.length === 1) targets = named;
  }
  if (targets.length) return targets;

  // LEGACY MARKERS (owner note Dec 30 2026): older rows read "[Returned] From
  // Yesterday", whose day cannot be parsed, so they never match the placed day.
  // At this store and failure date there is exactly one such row and nothing else
  // the return could be carrying, so it re-opens; when there are several, the
  // name has to resolve it.
  const undated = pool.filter((r) => !returnPlacedDayKey(r));
  if (!undated.length) return [];
  if (undated.length === 1 && pool.length === 1) return undated;
  if (patientName) {
    const namedUndated = undated.filter((r) => String(r.delivery_notes || '').toLowerCase().includes(String(patientName).toLowerCase()));
    if (namedUndated.length === 1) return namedUndated;
  }
  return [];
}
