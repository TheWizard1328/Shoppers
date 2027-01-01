// ── January rollover: open on LAST year's last payroll while it is unfinalized ─
// OWNER REQUEST (Jan 1 2027): "we also need to make sure that the Payroll page,
// and Admin Metrics default to the previous year if the last payroll for the
// previous year is not yet finalized and the current month is Jan."
//
// On the first day of January the new year's first pay period is empty, while
// the period that actually needs attention is the one that just closed on
// Dec 31. Both pages now ask this module before they pick a default year, so a
// half-finished December never hides behind an empty January.
//
// A payroll row counts as finalized only when an admin stamped it
// (admin_finalized_at + admin_finalized_by) — the same predicate the Driver
// Activity / Payroll page already uses for its "prefer the previous period"
// rule, kept here so every reader agrees.
import { base44 } from '@/api/base44Client';
import { offlineDB } from '@/components/utils/offlineDatabase';

export const isPayrollAdminFinalized = (record) =>
  !!(record && record.admin_finalized_at && record.admin_finalized_by);

/** Rows whose pay period ENDS inside `year` — i.e. that year's own payroll. */
const endsInYear = (rows, year) => (rows || []).filter(
  (r) => r && String(r.pay_period_end || '').startsWith(String(year))
);

const rowsFromIdb = async (year) => {
  try {
    const rows = await Promise.race([
      offlineDB.getRecordsInIndexRange(
        offlineDB.STORES.PAYROLL,
        'pay_period_start',
        `${year}-11-15`,
        `${year}-12-31`
      ),
      new Promise((_, rej) => setTimeout(() => rej(new Error('rollover idb timeout')), 5000)),
    ]);
    return endsInYear(rows, year);
  } catch {
    return [];
  }
};

const rowsFromServer = async (year) => {
  try {
    const rows = await base44.entities.Payroll.list('-pay_period_start', 400);
    return endsInYear(rows, year);
  } catch {
    return [];
  }
};

/**
 * The previous year's payroll rows (IDB first, server on a cache miss).
 * Only ever called in January, so the extra read happens once a year.
 */
export const previousYearPayrollRows = async (year) => {
  const local = await rowsFromIdb(year);
  if (local.length > 0) return local;
  return rowsFromServer(year);
};

/**
 * True when the current month is January AND the previous year still has a
 * payroll row that no admin has finalized. Returns the rows so a caller can
 * reuse them (the Payroll page filters them by city/driver).
 */
export const previousYearRollover = async (now = new Date()) => {
  const currentYear = now.getFullYear();
  if (now.getMonth() !== 0) return { applies: false, year: currentYear, rows: [] };
  const prevYear = currentYear - 1;
  const rows = await previousYearPayrollRows(prevYear);
  const applies = rows.length > 0 && rows.some((r) => !isPayrollAdminFinalized(r));
  return { applies, year: applies ? prevYear : currentYear, rows };
};
