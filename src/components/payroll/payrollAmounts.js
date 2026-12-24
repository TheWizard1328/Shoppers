/**
 * ── THE ONE PLACE PAYROLL MONEY IS READ ──────────────────────────────────────
 * Owner request (Dec 24 2026): "is there a way to fix the swapped net and gross
 * variable names without affecting the actually values so this issue doesn't
 * keep happening?"
 *
 * The Payroll record's two money columns are named backwards from what they hold:
 *
 *   gross_pay  = the amount the driver is PAID. PayrollSummaryCard writes it as
 *                getPeriodNetAmount(base + tax - deductions + bonus + app fee).
 *   net_pay    = the raw delivery base BEFORE any adjustment (grandTotal).
 *
 * Reading them by name caused two real bugs: the sidebar badge added bonus_pay
 * and app_fee_amount on top of gross_pay (both already inside it, $440.25 over),
 * and RxAssist's net ignored the app fee entirely.
 *
 * The fix is additive and value-preserving: `payable_amount` and `base_pay` now
 * carry the same numbers under names that say what they mean, and every reader
 * goes through these helpers. The old columns stay populated (dual-write), so a
 * device holding a cached row, an older build, or a report still works. NOTHING
 * here changes a value — each helper returns the new field when present and the
 * legacy field otherwise.
 */

export const round2 = (value = 0) => Math.round((Number(value) || 0) * 100) / 100;

const has = (row, key) => row != null && row[key] !== undefined && row[key] !== null && row[key] !== '';

/** What the driver is owed for the period, with bonus, app fee, tax and deductions already applied. */
export const getPayableAmount = (row) => (has(row, 'payable_amount') ? Number(row.payable_amount) || 0 : Number(row?.gross_pay) || 0);

/** The raw delivery pay before any adjustment (delivery units, extra km, oversized, after hours). */
export const getBasePay = (row) => (has(row, 'base_pay') ? Number(row.base_pay) || 0 : Number(row?.net_pay) || 0);

/** Still owed = payable minus what has been paid. */
export const getStillOwed = (row) => round2(getPayableAmount(row) - (Number(row?.paid_amount) || 0));

/**
 * The two new columns for a payroll write, derived from a payable + base pair.
 * Writers spread this so the new and legacy names always agree; pass the legacy
 * pair through unchanged and the values are identical by construction.
 */
export const payrollAmountFields = (payable, base) => ({
  payable_amount: round2(payable),
  base_pay: round2(base),
  // Legacy mirrors — kept in step until every reader is off them.
  gross_pay: round2(payable),
  net_pay: round2(base),
});

/** Normalise a row read from a cache or an older build so new names always exist. */
export const withPayrollAmounts = (row) => (row ? { ...row, payable_amount: getPayableAmount(row), base_pay: getBasePay(row) } : row);

/**
 * Write-time normaliser. Every payroll write goes through this so the new and
 * legacy names can never drift apart, whichever name a caller happened to use.
 */
export const normalizePayrollWrite = (payload) => {
  const out = { ...(payload || {}) };
  if (out.payable_amount === undefined && out.gross_pay !== undefined) out.payable_amount = out.gross_pay;
  if (out.base_pay === undefined && out.net_pay !== undefined) out.base_pay = out.net_pay;
  if (out.gross_pay === undefined && out.payable_amount !== undefined) out.gross_pay = out.payable_amount;
  if (out.net_pay === undefined && out.base_pay !== undefined) out.net_pay = out.base_pay;
  return out;
};
