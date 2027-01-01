// ─── Forward a pay variance into the next cycle (owner feature Dec 11 2026) ───
// Owner request: "below the + & Check buttons add a Forward button. This button
// will take the Unpaid or Over Paid amount and forward it to the next pay cycle
// as a bonus. And add a drivers note to the current pay: 'Unpaid/Over paid from
// last pay: $[amount]' and for the next cycle add: 'Rolled over from last pay:
// $[amount]' or 'Over paid from last pay: $[amount]'."
//
// OWNER CORRECTION (Dec 20 2026): "When I click the button, it suddenly sets the
// paid field to the Net amount, which it should not do. Then it inserts
// 'Unpaid/Over paid from last pay: $[Unpaid Amount]' on the current pay notes. It
// should not do this on the current cycles notes. But on the next cycles notes it
// should show, 'Unpaid from last pay: $[Amount]' or 'Over paid from last pay:
// $[Amount]'."
//
// So a Forward tap now does exactly ONE thing: it carries the variance onto the
// NEXT cycle as a signed bonus (underpaid → +amount, overpaid → −amount) and
// writes the matching note on THAT record. This cycle is left completely alone —
// no Paid change, no note — because the money did not settle here, it moved.
//
// Pure helpers so the card, the page and any later export all read one wording.

/** The wording this cycle used to get. Kept so the cleanup below recognises and
 *  removes lines written by older builds; nothing writes it any more. */
export const FORWARDED_VARIANCE_LABEL = 'Unpaid/Over paid from last pay';
/** The wording the next cycle used to get for underpaid money. Legacy only. */
export const ROLLED_OVER_LABEL = 'Rolled over from last pay';
/** Underpaid money landing on the next cycle. */
export const UNDER_PAID_FROM_LAST_LABEL = 'Unpaid from last pay';
/** Money the driver was already given, coming back off the next cycle. */
export const OVER_PAID_FROM_LAST_LABEL = 'Over paid from last pay';
/** OWNER REQUEST (Jan 1 2027): "the forward button also adds a note to the
 *  current payroll period notes for the driver, 'Forwarded to next pay:
 *  $[Unpaid Amount]'. And use this line to make sure that the Forward button no
 *  longer shows for the selected pay period with that note." This is the only
 *  line written on the cycle the money LEAVES. */
export const FORWARDED_TO_NEXT_PAY_LABEL = 'Forwarded to next pay';
/** Wording found on live records written before the labels above settled
 *  (Sharuk 2026-12-16 and Robert 2026-12-16 both carry it). Never written; it
 *  only has to be RECOGNISED so a carry-over is never applied twice. */
export const LEGACY_CARRIED_LABEL = 'Unpaid from last pay';

import { STILL_OWED_MATCH_RX, OVER_PAID_MATCH_RX } from './stillOwedNote';

/** Either owed line ("Still Owed: $X" / "Over Paid: $X") — the slot the forward
 *  line takes over when the money is moved on (owner request Jan 1 2027). */
const isOwedOrOverLine = (line) => {
  const t = String(line || '').trim();
  return STILL_OWED_MATCH_RX.test(t) || OVER_PAID_MATCH_RX.test(t);
};

const escapeRx = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const lineRxFor = (label) => new RegExp(`^${escapeRx(label)}:?\\s*\\$?-?[\\d,]+(\\.\\d+)?\\s*$`, 'i');

/**
 * Put `label: $X` into the notes: replace an existing line with the same label
 * in place, otherwise make it the first line (the same slot rule "Still Owed"
 * uses). Returns whether anything changed so callers can skip a write.
 */
const setNoteLine = (notes, label, amount) => {
  const line = `${label}: $${Math.abs(Number(amount) || 0).toFixed(2)}`;
  const current = String(notes || '');
  const lines = current.length ? current.split('\n') : [];
  const rx = lineRxFor(label);
  // A record can only carry one rollover line: clear the other wording first.
  const otherLabels = [
    FORWARDED_VARIANCE_LABEL, ROLLED_OVER_LABEL, UNDER_PAID_FROM_LAST_LABEL, OVER_PAID_FROM_LAST_LABEL
  ].filter((l) => l !== label);
  const cleaned = lines.filter((l) => !otherLabels.some((other) => lineRxFor(other).test(l.trim())));
  const idx = cleaned.findIndex((l) => rx.test(l.trim()));
  if (idx >= 0) {
    if (cleaned[idx].trim() === line && cleaned.length === lines.length) return { notes: current, changed: false };
    cleaned[idx] = line;
    return { notes: cleaned.join('\n'), changed: true };
  }
  cleaned.unshift(line);
  return { notes: cleaned.join('\n'), changed: true };
};

/** LEGACY, no longer written: the current cycle keeps its notes untouched
 *  (owner Dec 20 2026). Exported only so old call sites keep compiling. */
export const applyForwardedVarianceToNotes = (notes, amount) =>
  setNoteLine(notes, FORWARDED_VARIANCE_LABEL, amount);

/**
 * Note for the pay cycle the money lands on. Underpaid money reads
 * "Unpaid from last pay: $X"; money the driver was already given reads
 * "Over paid from last pay: $X".
 */
export const applyRolloverToNotes = (notes, signedAmount) =>
  setNoteLine(notes, Number(signedAmount) < 0 ? OVER_PAID_FROM_LAST_LABEL : UNDER_PAID_FROM_LAST_LABEL, signedAmount);

/**
 * Does this record already carry a "from last pay" line? Only a Forward tap ever
 * writes one, so the NEXT cycle's own note is a durable marker that a variance
 * was already carried over - it survives a reload, another device and a new
 * session, unlike the in-memory guard on the page.
 */
/**
 * OWNER REQUEST (Jan 1 2027): does THIS cycle already say the money was sent on?
 * Only a Forward tap writes this line, so it hides the Forward button for the
 * selected pay period, survives a reload and another device, and comes back if
 * the line is removed from the notes.
 */
export const hasForwardedToNextLine = (notes) =>
  String(notes || '')
    .split('\n')
    .some((line) => lineRxFor(FORWARDED_TO_NEXT_PAY_LABEL).test(line.trim()));

/**
 * The current cycle's "Forwarded to next pay: $X" line.
 *
 * OWNER REQUEST (Jan 1 2027): "now when the forward button is clicked I need the
 * Still owed line in the driver notes replaced with the Forwarded to next pay
 * line." Once the money is moved on, the owed line no longer describes this
 * cycle, so the forward line TAKES ITS SLOT instead of being added beside it:
 * "Still Owed: $2130.15" becomes "Forwarded to next pay: $2130.15", and a record
 * holding both (Robert's live Dec 1-15 does) collapses to the forward line.
 * Any other notes are left exactly where they are, and writing the same amount
 * twice changes nothing.
 */
export const applyForwardedToNextPayToNotes = (notes, amount) => {
  const line = `${FORWARDED_TO_NEXT_PAY_LABEL}: $${Math.abs(Number(amount) || 0).toFixed(2)}`;
  const current = String(notes || '');
  const lines = current.length ? current.split('\n') : [];
  const isForward = (l) => lineRxFor(FORWARDED_TO_NEXT_PAY_LABEL).test(String(l || '').trim());
  const slot = lines.findIndex((l) => isForward(l) || isOwedOrOverLine(l));
  const kept = lines.filter((l) => !isForward(l) && !isOwedOrOverLine(l));
  const at = slot >= 0 ? Math.min(slot, kept.length) : 0;
  kept.splice(at, 0, line);
  const next = kept.join('\n');
  return { notes: next, changed: next !== current };
};

/**
 * Does this record carry a carry-over of ANY wording, including the older
 * 'Unpaid from last pay' line that live records still hold? Used only by the
 * Forward tap's duplicate guard, so money is never carried onto a cycle twice.
 * Deliberately NOT used to hide the Forward button: the owner wants the button
 * on a closed cycle whose money is still unpaid, whatever the next cycle says.
 */
export const hasAnyCarryLine = (notes) => {
  if (hasRolloverLine(notes)) return true;
  return String(notes || '')
    .split('\n')
    .some((line) => lineRxFor(LEGACY_CARRIED_LABEL).test(line.trim()));
};

export const hasRolloverLine = (notes) => {
  const labels = [FORWARDED_VARIANCE_LABEL, ROLLED_OVER_LABEL, UNDER_PAID_FROM_LAST_LABEL, OVER_PAID_FROM_LAST_LABEL];
  return String(notes || '')
    .split('\n')
    .some((line) => labels.some((label) => lineRxFor(label).test(line.trim())));
};

/**
 * The signed bonus a "from last pay" line already represents, so a changed
 * variance can be swapped for the old one instead of stacking on top of it:
 * underpaid money is a POSITIVE bonus on the next cycle, money the driver was
 * already given is NEGATIVE. Returns null for the older, sign-ambiguous wordings
 * ("Unpaid/Over paid from last pay", "Rolled over from last pay") so callers can
 * leave a hand-written amount alone.
 */
export const rolloverSignedAmount = (notes) => {
  const lines = String(notes || '').split('\n');
  const amountOn = (line) => {
    const m = /\$?\s*(-?[\d,]+(?:\.\d+)?)\s*$/.exec(line);
    return m ? Math.round(Math.abs(Number(m[1].replace(/,/g, ''))) * 100) / 100 : null;
  };
  for (const raw of lines) {
    const line = raw.trim();
    if (lineRxFor(UNDER_PAID_FROM_LAST_LABEL).test(line)) return amountOn(line);
    if (lineRxFor(OVER_PAID_FROM_LAST_LABEL).test(line)) {
      const amount = amountOn(line);
      return amount === null ? null : -amount;
    }
  }
  return null;
};

/** Remove every rollover line, leaving the record's other notes untouched. */
export const clearRolloverLines = (notes) => {
  const labels = [FORWARDED_VARIANCE_LABEL, ROLLED_OVER_LABEL, UNDER_PAID_FROM_LAST_LABEL, OVER_PAID_FROM_LAST_LABEL, FORWARDED_TO_NEXT_PAY_LABEL];
  return String(notes || '')
    .split('\n')
    .filter((line) => !labels.some((label) => lineRxFor(label).test(line.trim())))
    .join('\n');
};

const parseDateOnly = (value) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value || ''));
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0, 0);
};

const formatDateOnly = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/**
 * The pay period that follows the one on `record`, from its own cycle type and
 * end date. Weekly/biweekly run end+1 for 7/14 days; semimonthly flips between
 * the 1st-15th and 16th-end halves; monthly is the whole next month.
 * @returns {{start: string, end: string}|null} 'YYYY-MM-DD' pair, or null when
 *   the record has no usable end date.
 */
export const nextPayPeriodFor = (record) => {
  const end = parseDateOnly(record?.pay_period_end);
  if (!end) return null;
  const type = String(record?.pay_period_type || 'monthly').toLowerCase();

  if (type === 'weekly' || type === 'biweekly') {
    const step = type === 'weekly' ? 7 : 14;
    const start = new Date(end);
    start.setDate(start.getDate() + 1);
    const stop = new Date(start);
    stop.setDate(stop.getDate() + (step - 1));
    return { start: formatDateOnly(start), end: formatDateOnly(stop) };
  }

  if (type === 'semimonthly') {
    if (end.getDate() <= 15) {
      const start = new Date(end.getFullYear(), end.getMonth(), 16, 12);
      const stop = new Date(end.getFullYear(), end.getMonth() + 1, 0, 12);
      return { start: formatDateOnly(start), end: formatDateOnly(stop) };
    }
    const start = new Date(end.getFullYear(), end.getMonth() + 1, 1, 12);
    const stop = new Date(end.getFullYear(), end.getMonth() + 1, 15, 12);
    return { start: formatDateOnly(start), end: formatDateOnly(stop) };
  }

  // monthly (and anything unrecognised)
  const start = new Date(end.getFullYear(), end.getMonth() + 1, 1, 12);
  const stop = new Date(end.getFullYear(), end.getMonth() + 2, 0, 12);
  return { start: formatDateOnly(start), end: formatDateOnly(stop) };
};
