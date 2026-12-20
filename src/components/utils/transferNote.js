/**
 * Transfer driver-note text, one grammar for the writer and the readers.
 *
 * OWNER SPEC (Dec 20 2026): the note used to read
 *   "Delivery Transferred from Sharuk on 2026-12-18"   (driver moved)
 *   "Delivery Transferred from 2026-12-18"             (date moved only)
 * The owner wants the words "Delivery" and "Transferred from" gone and the line
 * to name where the stop went:
 *   "Trans Sharuk to Mathew on 2026-12-18"
 *   "Trans Mathew to Sharuk on 2026-12-19"
 * A date-only move has no second driver, so it records the two dates instead:
 *   "Trans Sharuk 2026-12-18 to 2026-12-19"
 *
 * Records written before this change still carry the old wording, so the parser
 * accepts both. Kept dependency-free so it can be unit tested outside Vite.
 */

const iso = (v) => String(v || '').trim().slice(0, 10);

/**
 * Build the note line for a transfer.
 * @param {object} args
 * @param {boolean} args.driverChanged the stop moved to another driver
 * @param {string} args.oldDriverName driver it is leaving
 * @param {string} args.toDriverName driver it is going to
 * @param {string} args.fromDate the date it is leaving (ISO yyyy-mm-dd)
 * @param {string} args.nextDate the date it is going to (ISO yyyy-mm-dd)
 * @returns {string} the line to append to delivery_notes
 */
export const buildTransferNoteLine = ({
  driverChanged = false,
  oldDriverName = '',
  toDriverName = '',
  fromDate = '',
  nextDate = '',
} = {}) => {
  const from = String(oldDriverName || '').trim();
  const to = String(toDriverName || '').trim();
  const startDate = iso(fromDate);
  const endDate = iso(nextDate);

  // The owner's format: "Trans <from> to <to> on <date>".
  if (driverChanged && from && to) return `Trans ${from} to ${to} on ${startDate}`;

  // Date-only move (or a driver we cannot name): show where it went.
  const subject = from || to;
  const movedDate = endDate && endDate !== startDate;
  if (subject) {
    if (movedDate) return `Trans ${subject} ${startDate} to ${endDate}`;
    return startDate ? `Trans ${subject} on ${startDate}` : `Trans ${subject}`;
  }
  if (movedDate) return `Trans ${startDate} to ${endDate}`;
  // Nothing at all to record: the caller appends nothing.
  return startDate ? `Trans ${startDate}` : '';
};

/** True when a driver-note line is a transfer marker (new or legacy wording). */
export const isTransferNoteLine = (line) => /^(?:Delivery Transferred from |Trans )/.test(String(line || '').trim());

/**
 * Parse a transfer note line.
 * @returns {{from:string|null,to:string|null,on:string|null,previousDate:string|null,legacy:boolean,dateOnly:boolean}|null}
 */
export const parseTransferNoteLine = (line) => {
  const text = String(line || '').trim();
  if (!text) return null;

  // New, date-only move: "Trans <name?> <fromDate> to <toDate>".
  let m = text.match(/^Trans (.*?)(\d{4}-\d{2}-\d{2}) to (\d{4}-\d{2}-\d{2})$/);
  if (m) {
    return {
      from: m[1].trim() || null,
      to: null,
      on: m[3],
      previousDate: m[2],
      legacy: false,
      dateOnly: true,
    };
  }

  // New, driver move: "Trans <from> to <to> on <date>".
  m = text.match(/^Trans (.+?) to (.+?)(?: on (.+))?$/);
  if (m) {
    return {
      from: m[1].trim() || null,
      to: m[2].trim() || null,
      on: (m[3] || '').trim() || null,
      previousDate: null,
      legacy: false,
      dateOnly: false,
    };
  }

  // Legacy: "Delivery Transferred from <driver> on <date>" / "...from <date>".
  m = text.match(/^Delivery Transferred from (.+?)(?: on (\d{4}-\d{2}-\d{2}))?$/);
  if (m) {
    const hasDriver = !!m[2];
    return {
      from: hasDriver ? m[1].trim() : null,
      to: null,
      on: (hasDriver ? m[2] : m[1]).trim() || null,
      previousDate: null,
      legacy: true,
      dateOnly: !hasDriver,
    };
  }

  return null;
};
