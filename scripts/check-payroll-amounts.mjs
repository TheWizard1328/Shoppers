#!/usr/bin/env node
// PAYROLL MONEY NAMES (owner request Dec 24 2026): "is there a way to fix the
// swapped net and gross variable names without affecting the actually values so
// this issue doesn't keep happening?"
// The columns are named backwards from what they hold, and two writers used
// OPPOSITE conventions, which is how the sidebar double counted bonus + app fee
// and how the assistant's net ignored the app fee. payable_amount and base_pay
// now carry the same numbers under names that mean one thing everywhere, and
// every reader goes through src/components/payroll/payrollAmounts.js.
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const read = (p) => readFileSync(join(root, p), 'utf8');
let pass = 0; const fails = [];
const ok = (label, cond) => { if (cond) pass += 1; else fails.push(label); };

const helper = read('src/components/payroll/payrollAmounts.js');
const badge = read('src/components/layout/usePayrollBadge.jsx');
const sync = read('src/components/utils/payrollEntitySync.jsx');
const card = read('src/components/payroll/PayrollSummaryCard.jsx');
const calc = read('base44/functions/calculateDriverPayroll/entry.ts');
const arrears = read('base44/functions/payrollArrearsCheck/entry.ts');
const assist = read('base44/functions/rxAssistChat/entry.ts');
const schema = read('base44/entities/Payroll.jsonc');

// schema
ok('Payroll declares payable_amount', /"payable_amount"\s*:\s*\{/.test(schema));
ok('Payroll declares base_pay', /"base_pay"\s*:\s*\{/.test(schema));
ok('the legacy descriptions are marked LEGACY', (schema.match(/LEGACY NAME/g) || []).length >= 2);

// the helper is the only place the mapping lives
ok('helper prefers the new name and falls back to the legacy one',
  /payable_amount.*\?\s*Number\(row\.payable_amount\)[\s\S]*?row\?\.gross_pay/.test(helper.replace(/\n/g, ' ')));
ok('helper exposes payable/base/still-owed/normalise',
  ['getPayableAmount', 'getBasePay', 'getStillOwed', 'normalizePayrollWrite'].every((n) => helper.includes(`export const ${n}`)));

// no reader adds the adjustments a second time
ok('the sidebar reads the helper, never the raw column', badge.includes('getPayableAmount(') && !/Number\(p\?\.gross_pay\)/.test(badge));
ok('no reader adds bonus or app fee on top of the payable',
  !/payable_amount[^;]*\+\s*[^;]*bonus_pay/.test(badge + sync + card));

// every writer keeps both pairs in step
ok('PayrollSummaryCard normalises every save', card.includes('normalizePayrollWrite(rounded)'));
ok('the entity sync writes both pairs', /payable_amount: round2\(getPeriodNetAmount/.test(sync) && /base_pay: round2\(data\.grandTotal\)/.test(sync));
ok('calculateDriverPayroll writes both pairs', /payable_amount: netPay/.test(calc) && /base_pay: grossPay/.test(calc));
ok('calculateDriverPayroll keeps payable in step on update', /payable_amount: updatedNetPay/.test(calc));

// backend readers
ok('the arrears check reads payable_amount first', /r\.payable_amount \?\? r\.gross_pay/.test(arrears));
ok('the assistant prefers payable_amount', /payable_amount != null \? qNum\(r\.payable_amount\)/.test(assist));
ok('the assistant can query both new columns', /payable_amount: 'number', base_pay: 'number'/.test(assist));
// the assistant must not filter on a column Payroll does not have
const payrollSpec = assist.slice(assist.indexOf('Payroll: {'), assist.indexOf('AppUser: {'));
ok('the assistant does not filter Payroll by driver_name (no such column)', !/driver_name/.test(payrollSpec));


// ── app fees are part of the payroll snapshot (owner report Dec 24 2026) ─────
const feeSnap = readFileSync(join(root, 'src/components/payroll/payrollFeeSnapshot.js'), 'utf8');
const payrollCard = readFileSync(join(root, 'src/components/payroll/PayrollSummaryCard.jsx'), 'utf8');
ok('the fee snapshot module exists with sync read and write', /export function readFeeSnapshot/.test(feeSnap) && /export function writeFeeSnapshot/.test(feeSnap));
ok('the snapshot never computes money', !/getPeriodNetAmount|appFeePercent \*|Math\.round\(.*100\)/.test(feeSnap));
ok('the page hydrates fees from the snapshot', /useState\(\(\) => feeSnapshot\.adminMetricsFeeTotals \|\| null\)/.test(card) && /useState\(\(\) => Number\(feeSnapshot\.appFeesPerDelivery\)/.test(card));
ok('the backend fee pool is saved back into the snapshot', /writeFeeSnapshot\(feeScopeKey, \{ adminMetricsFeeTotals: pool \}\)/.test(card));
ok('a scope switch re-hydrates from that scope\'s own snapshot', /useEffect\(\(\) => \{\s*const snap = readFeeSnapshot\(feeScopeKey\)/.test(card));
ok('the snapshot is declared BEFORE the state that reads it (TDZ trap)', (() => {
  const decl = payrollCard.indexOf('const feeSnapshot = useMemo(');
  const firstUse = payrollCard.search(/useState\(\(\) => (feeSnapshot|Number\(feeSnapshot)/);
  return decl > 0 && firstUse > 0 && decl < firstUse;
})());


// ── the fee pool must be fresh, and must explain its own arithmetic ──────────
const metricsFn = readFileSync(join(root, 'base44/functions/getAdminMetricsAndPayrollData/entry.ts'), 'utf8');
const metricsPanel = readFileSync(join(root, 'src/components/admin/StoreMetricsPanel.jsx'), 'utf8');
ok('the current month is not cached for hours', /CURRENT_MONTH_CACHE_TTL_MS = 3 \* 60 \* 1000;/.test(metricsFn));
ok('a manual refresh bypasses the metrics cache', /bypassCache: options\.forceFresh === true/.test(metricsFn) && /forceFresh: shouldManualFullRefresh === true/.test(metricsFn));
ok('the pool reports its billable count per month', /monthlyBillable: Array\(12\)\.fill\(0\)/.test(metricsFn) && /monthlyBillable\[monthIndex\] \+= 1/.test(metricsFn));
ok('the merged pool sums monthlyBillable too', /monthlyBillable: Array\(12\)\.fill\(0\)\.map/.test(metricsFn));
ok('Admin Metrics refreshes itself instead of waiting for a click', /setInterval\(\(\) => \{ if \(!document\.hidden\) loadMetrics\(false\); \}, 90 \* 1000\)/.test(metricsPanel));
ok('Admin Metrics re-gathers on focus', /window\.addEventListener\('focus', onFocus\)/.test(metricsPanel));
ok('the payroll page re-gathers the pool on focus', /const refreshPool = \(\) =>/.test(card) && /forceRefreshCurrentYear: true/.test(card));
ok('the fee row shows the billable count', /selectedMonthBillableCount != null/.test(card) && /billable/.test(card));


// ── opening either page must update the current month ───────────────────────
ok('the stored current month may not sit stale', /const CURRENT_MONTH_SUMMARY_MAX_AGE_MS = 60 \* 1000;/.test(metricsFn));
ok('a stale current month is rebuilt on a plain load', /currentMonthRowAgeMs > CURRENT_MONTH_SUMMARY_MAX_AGE_MS/.test(metricsFn) && /refreshCurrentMonthSummary === true\s*\n\s*\|\| summaryRecords\.length < 12\s*\n\s*\|\| currentMonthRowAgeMs/.test(metricsFn));
ok('the age comes from the row updated_date', /currentMonthRow\?\.updated_date/.test(metricsFn));
ok('the panel refresh does not force a full-year rebuild', /loadMetrics\(false\); \}, 90 \* 1000\)/.test(metricsPanel));
ok('the refresh button still forces', /onClick=\{\(\) => loadMetrics\(true\)\}/.test(metricsPanel));

console.log(`\ncheck:payroll-amounts — ${pass} passed, ${fails.length} failed`);
if (fails.length) { for (const f of fails) console.log('  FAIL', f); process.exit(1); }
console.log('  Payroll money has one meaning and one reader');
