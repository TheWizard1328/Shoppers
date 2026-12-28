/**
 * pendingSwipeDeduction — ONE implementation of "pending swipes reduce the card",
 * shared by the Square Balances page and by the app-wide balances pipeline.
 *
 * WHY (owner report Dec 19 2026): "The drivers Square Balances are off. For Mathew
 * I am seeing $158.26 for BD ... but when I look at the Balances I see $10.31 ...
 * Drivers are not getting the Pending swipe totals calculated into their
 * balances." Two separate bugs produced that:
 *   1. the page's swipe probe was enabled only for the owner, so a driver's own
 *      Balances page never fetched the swipes and never subtracted them, and
 *   2. the shared summary (sidebar badge, hover balloon, forecast) had no swipe
 *      term at all, so it showed the pre-swipe number for EVERY role.
 * A store card has one balance, so the deduction now lives here and both
 * consumers call it. Nothing in this file reads or writes anything.
 *
 * The three double-count guards are the owner's own reports, ported verbatim:
 *   - a swipe that existed BEFORE the last true-up is already inside the balance
 *     he typed (Dec 11 2026, Londonderry 60.99 instead of 125.47),
 *   - a swipe whose item name resolves to a COD already listed as uncollected is
 *     that same COD (Dec 2 2026, Barb Ostashek 71.85), and
 *   - a logged swipe whose cents match a COD already deducting here is the same
 *     money (Dec 11 2026, Guy Gravel 45.42).
 */

import { edmontonBusinessDayKey } from '@/components/utils/albertaTime';

/**
 * Base44 stamps created_date as UTC with NO zone marker ("2026-12-11T04:53:53"),
 * and JS reads a bare date-time as LOCAL, which made every swipe logged today
 * look newer than a true-up taken hours earlier. Stamp it UTC unless the string
 * already carries a zone.
 */
export function swipeStampMs(row) {
  const raw = row?.created_at || row?.created_date || row?.swiped_at || null;
  if (!raw) return NaN;
  const str = String(raw).trim();
  const hasZone = /(?:z|[+-]\d{2}:?\d{2})$/i.test(str);
  const t = new Date(hasZone ? str : `${str}Z`).getTime();
  return Number.isFinite(t) ? t : NaN;
}

/** "MM/DD(ABBREV)-Patient" as Square item names are written. */
function parseCatalogItemName(raw) {
  const str = String(raw || '');
  const m = str.match(/^\s*(\d{1,2})\/(\d{1,2})\s*\(([A-Za-z]{2,4})\)\s*-?\s*(.*)$/);
  if (!m) return null;
  return { month: Number(m[1]), day: Number(m[2]), abbrev: m[3].toUpperCase(), patientName: (m[4] || '').trim() };
}

function catalogDateFromName(parsed, todayStr) {
  if (!parsed) return null;
  const [y, m, d] = String(todayStr || '').split('-').map(Number);
  if (!y || !m || !d) return null;
  const pad = (n) => String(n).padStart(2, '0');
  let year = y;
  // A name dated later in the year than today belongs to last year (December
  // items read in January).
  if (parsed.month > m + 1) year = y - 1;
  return `${year}-${pad(parsed.month)}-${pad(parsed.day)}`;
}

/**
 * The true-up recorded each counted COD as "store_id|patient_id|cents". Map those
 * cents onto the Square location so the same money is still recognised after the
 * true-up, when the item name may be gone.
 */
export function countedCodCentsByLocOf(countedKeys, storeToLoc) {
  const out = {};
  for (const k of countedKeys || []) {
    const parts = String(k || '').split('|');
    const storeId = parts[0];
    const cents = Number(parts[2]);
    if (!storeId || !Number.isFinite(cents) || !cents) continue;
    const locId = storeToLoc?.get?.(String(storeId)) || null;
    if (!locId) continue;
    (out[locId] = out[locId] || new Set()).add(Math.round(cents));
  }
  return out;
}

/**
 * When a delivery's COD became KNOWN, for retiring a logged swipe.
 *
 * OWNER REPORT (Dec 20 2026): "I entered a Pending swipe last night for $66.96,
 * That COD was finally entered into the system for Doris Ahl in the last hour.
 * but the Sync did not match the COD to collect to the pending swipe like it
 * used to in the past." The delivery row already existed (created 2026-12-19
 * 22:52Z); the 66.96 COD was only put on it at 2026-12-20 18:22Z, hours AFTER
 * the swipe was logged at 08:08Z. The match test read
 * `created_date || updated_date`, so created_date always won, the COD looked
 * OLDER than the swipe, and the guard that exists to stop a swipe clearing the
 * instant it saves refused the real match.
 *
 * So: for a COD that is still uncollected, a later update IS the COD being
 * entered, and the later stamp is the truth. A COD already collected keeps its
 * creation stamp, because the collected path owns "a collection newer than the
 * log" and a later edit must not fake one.
 */
export function codKnownAtMs(row) {
  const created = swipeStampMs({ created_date: row?.created_date });
  const updated = swipeStampMs({ created_date: row?.updated_date });
  const collected = !!(row?.cod_confirmed_collected);
  if (!Number.isFinite(created)) return Number.isFinite(updated) ? updated : NaN;
  if (collected) return created;
  return Number.isFinite(updated) ? Math.max(created, updated) : created;
}

/** A swipe the last true-up already reconciled must never deduct again. */
export function isSwipeAlreadyReconciled({ locId, row, countedCentsByLoc, truedUpAt, storeToLoc }) {
  const tu = truedUpAt ? new Date(truedUpAt).getTime() : null;
  const at = swipeStampMs(row);
  // (1) A swipe that already existed when the true-up was taken is inside the
  // real card balance the owner typed.
  if (tu != null && Number.isFinite(at)) return at <= tu;
  // (2) No timestamp: fall back to the money identity the true-up recorded.
  const set = countedCentsByLoc?.[String(locId)];
  if (!set || !set.size) return false;
  if (!set.has(Math.round(Number(row?.amount_cents || 0)))) return false;
  if (tu == null) return true;
  const parsed = parseCatalogItemName(row?.item_name);
  const day = parsed ? catalogDateFromName(parsed, edmontonBusinessDayKey(new Date())) : null;
  return day ? day <= edmontonBusinessDayKey(new Date(tu)) : false;
}

const normKey = (name, amount) => {
  const n = String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  return n ? `${n}|${Math.round(Number(amount || 0) * 100)}` : '';
};

/**
 * Cents a location's card must lose to swipes that are on the card but not yet a
 * delivery. `squareRows` are Square's own live swipes for the location,
 * `manualRows` the logged ones (any location), `listedKeys` the "name|cents" of
 * CODs already listed as uncollected for the location and `deductedCents` the
 * cents already deducting as CODs there.
 */
export function pendingSwipeCentsFor({
  locId,
  squareRows = [],
  manualRows = [],
  listedKeys = null,
  deductedCents = null,
  countedCentsByLoc = null,
  truedUpAt = null,
  storeToLoc = null,
}) {
  const reconciled = (row) => isSwipeAlreadyReconciled({ locId, row, countedCentsByLoc, truedUpAt, storeToLoc });
  const squareCents = (squareRows || [])
    .filter((r) => {
      if (reconciled(r)) return false;
      if (!listedKeys || !listedKeys.size) return true;
      const parsed = parseCatalogItemName(r?.item_name);
      const k = normKey(parsed?.patientName || r?.item_name, Number(r?.amount_cents || 0) / 100);
      return !(k && listedKeys.has(k));
    })
    .reduce((sum, r) => sum + Math.round(Number(r.amount_cents || 0)), 0);
  const manualCents = (manualRows || [])
    .filter((r) => String(r.location_id || '') === String(locId))
    .filter((r) => !reconciled(r))
    .filter((r) => {
      const cents = Math.round(Number(r.amount_cents || 0));
      // Same money as a COD already deducting here: never charge the card twice.
      if (cents > 0 && deductedCents && deductedCents.has(cents)) return false;
      return true;
    })
    .reduce((sum, r) => sum + Math.round(Number(r.amount_cents || 0)), 0);
  return { cents: squareCents + manualCents, squareCents, manualCents };
}

/**
 * DISMISSALS HAND THE MONEY BACK (owner rule, Dec 25 2026).
 *
 * "we need to make sure that if a pending swipe is Dismisses even after a true
 * up that the amount is returned to the card always."
 *
 * A logged pending swipe deducts from the card while it sits open. Dismissing it
 * means the charge was never real, so the card must get that amount back — and
 * that has to hold even when the swipe predates the last true-up, where the
 * deduction is baked into the balance the owner typed and there is nothing left
 * to release. So a dismissal is a CREDIT, not just the absence of a deduction.
 *
 * The credit is status-based, so it survives every later true-up: once a swipe is
 * dismissed, its amount stays back on the card and can never be deducted again.
 * Only dismissals from SWIPE_DISMISS_CREDIT_SINCE onward are credited, so rows
 * dismissed before this rule existed do not move historical balances.
 *
 * Guards mirror the open-swipe path: a dismissal whose cents are still deducting
 * as a COD at that location is the same money and is skipped, never credited
 * twice. (Londonderry, Dec 25 2026: the $103.57 swipe dismissed at 19:34Z was
 * dated Dec 22, inside the Dec 23 true-up, so dismissing it moved nothing and
 * the card stayed at $18.64.)
 */
export const SWIPE_DISMISS_CREDIT_SINCE = '2026-12-25T19:00:00Z';

export function dismissedSwipeCreditCentsFor({
  locId,
  rows = [],
  deductedCents = null,
  since = SWIPE_DISMISS_CREDIT_SINCE,
  truedUpAt = null,
}) {
  const from = new Date(String(since)).getTime();
  if (!Number.isFinite(from)) return 0;
  return (rows || [])
    .filter((r) => String(r?.status || '') === 'dismissed')
    .filter((r) => String(r?.location_id || '') === String(locId))
    .filter((r) => {
      const at = new Date(String(r?.cleared_at || '')).getTime();
      if (!Number.isFinite(at) || at < from) return false;
      // TRUE-UP CUTOFF (owner report Dec 28 2026 — the $150.79 vs $41.13 bug).
      // A true-up types the REAL Square card balance, so it already reflects any
      // money a dismissal returned BEFORE it. Crediting such a dismissal again
      // adds the same money twice: Londonderry's $103.57 (dismissed 19:34Z) and
      // Callingwood's $6.09 (dismissed 19:57:40Z) both predated the 19:58:05Z
      // true-up and inflated the cards by exactly $109.66 — 150.79 - 109.66 =
      // the $41.13 the owner says is correct. Only a dismissal AFTER the latest
      // true-up returns money that is not already in the typed balance.
      const tuMs = new Date(String(truedUpAt || '')).getTime();
      if (Number.isFinite(tuMs) && at < tuMs) return false;
      return true;
    })
    .filter((r) => {
      const cents = Math.round(Number(r?.amount_cents || 0));
      if (!(cents > 0)) return false;
      // Same money still deducting as a COD here: never hand it back twice.
      if (deductedCents && deductedCents.has(cents)) return false;
      return true;
    })
    .reduce((sum, r) => sum + Math.round(Number(r.amount_cents || 0)), 0);
}
