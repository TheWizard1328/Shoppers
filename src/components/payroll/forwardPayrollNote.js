// ─── Forward a pay variance into the next cycle (owner feature Dec 11 2026) ───
// Owner request: "below the + & Check buttons add a Forward button. This button
// will take the Unpaid or Over Paid amount and forward it to the next pay cycle
// as a bonus. And add a drivers note to the current pay: 'Unpaid/Over paid from
// last pay: $[amount]' and for the next cycle add: 'Rolled over from last pay:
// $[amount]' or 'Over paid from last pay: $[amount]'."
//
// So one tap does three things:
//   1. settles THIS cycle by setting Paid to what was owed, so the variance the
//      card was showing is gone (it moved, it was not forgiven);
//   2. stamps the current record's driver notes with the exact wording above;
//   3. carries the amount into the NEXT cycle as a signed bonus (underpaid →
//      +amount, overpaid → −amount) with the rollover note on that record.
//
// Pure helpers so the card, the page and any later export all read one wording.

export const FORWARDED_VARIANCE_LABEL = 'Unpaid/Over paid from last pay';
export const ROLLED_OVER_LABEL = 'Rolled over from last pay';
export const OVER_PAID_FROM_LAST_LABEL = 'Over paid from last pay';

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
  const otherLabels = [FORWARDED_VARIANCE_LABEL, ROLLED_OVER_LABEL, OVER_PAID_FROM_LAST_LABEL]
    .filter((l) => l !== label);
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

/** Note for the pay cycle the money is leaving: "Unpaid/Over paid from last pay: $X". */
export const applyForwardedVarianceToNotes = (notes, amount) =>
  setNoteLine(notes, FORWARDED_VARIANCE_LABEL, amount);

/**
 * Note for the pay cycle the money lands on. Underpaid money reads
 * "Rolled over from last pay: $X"; money the driver was already given reads
 * "Over paid from last pay: $X".
 */
export const applyRolloverToNotes = (notes, signedAmount) =>
  setNoteLine(notes, Number(signedAmount) < 0 ? OVER_PAID_FROM_LAST_LABEL : ROLLED_OVER_LABEL, signedAmount);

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
