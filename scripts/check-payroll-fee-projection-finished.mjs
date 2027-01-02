#!/usr/bin/env node
// OWNER REPORT (Jan 1 2027): "I am seeing another issue on the Payroll page. For
// the App Fee I am seeing an Estimated value for Dec 16-31 of ~$16,837.65. First
// off this is way wrong and second since the pay cycle is finished there should
// not be an estimate any more showing."
//
// Two rules are guarded here:
//   1. The month an app fee is day-scaled across is the PERIOD's month, never the
//      clock's month. On Jan 1 the Dec 16-31 fee 543.15 was scaled by 31/1 and
//      read 16,837.65.
//   2. A finished pay cycle shows its real figures and no bracketed estimate, on
//      the card, the totals box and the phone card.
import fs from 'node:fs';
const read = (p) => fs.readFileSync(p, 'utf8');
const src = read('src/components/payroll/payrollProjection.js');
const card = read('src/components/payroll/PayrollSummaryCard.jsx');
const mobile = read('src/components/payroll/PayrollMobileCard.jsx');
let fail = 0;
const ok = (c, l) => { console.log(`  ${c ? 'ok  ' : 'FAIL'} ${l}`); if (!c) fail++; };

// ── the factor takes the period, and stands down once the period is over ─────
ok(/export function monthlyFeeProjectionFactor\(today = new Date\(\), periodEnd = null\)/.test(src),
  'monthlyFeeProjectionFactor takes the period end');
ok(/if \(end && now > end\) return 1;/.test(src),
  'a finished period scales by 1, i.e. no scaling');
ok(/const basis = end \|\| now;/.test(src),
  'the month comes from the period, not the clock');
ok(/const sameMonth = now\.getFullYear\(\) === basis\.getFullYear\(\) && now\.getMonth\(\) === basis\.getMonth\(\);/.test(src),
  'a period in the clock\'s month counts the days elapsed in that month');
ok(/export function isPeriodInProgress\(periodStart, periodEnd, today = new Date\(\)\)/.test(src),
  'isPeriodInProgress is exported for both cards');
ok(/return now >= start && now <= end;/.test(src),
  'in progress means today sits inside the period');

// ── run the real function: Dec 16-31 seen on Jan 1 must not inflate ──────────
const stripped = src
  .split('\n')
  .filter((line) => !/^\s*import\s/.test(line))
  .join('\n')
  .replace(/^export /gm, '');
const factory = new Function(`${stripped}\nreturn { monthlyFeeProjectionFactor, isPeriodInProgress, toYMD };`);
const api = factory();
const dec17 = new Date(2026, 11, 17);
const jan1 = new Date(2027, 0, 1);
const dec31 = new Date(2026, 11, 31);
const FEE = 543.15;
const feeOn = (today, end) => Math.round(FEE * api.monthlyFeeProjectionFactor(today, end) * 100) / 100;
ok(api.monthlyFeeProjectionFactor(jan1, dec31) === 1,
  'Jan 1 against the Dec 16-31 cycle gives a factor of exactly 1');
ok(feeOn(jan1, dec31) === FEE,
  `the finished cycle's fee stays ${FEE} (was ${Math.round(FEE * 31 * 100) / 100})`);
ok(Math.abs(api.monthlyFeeProjectionFactor(dec17, dec31) - 31 / 17) < 1e-9,
  'Dec 17 against the Dec 16-31 cycle still scales 31/17');
ok(Math.abs(api.monthlyFeeProjectionFactor(jan1, new Date(2027, 0, 31)) - 31) < 1e-9,
  'Jan 1 against the Jan 16-31 cycle still scales the month from day 1');
ok(api.monthlyFeeProjectionFactor(new Date(2027, 0, 31), new Date(2027, 0, 31)) === 1,
  'the last day of the month lands on the real number (factor 1)');
ok(api.isPeriodInProgress('2026-12-16', '2026-12-31', jan1) === false,
  'Dec 16-31 is not in progress on Jan 1');
ok(api.isPeriodInProgress('2026-12-16', '2026-12-31', dec17) === true,
  'Dec 16-31 is in progress on Dec 17');
ok(api.isPeriodInProgress('2027-01-01', '2027-01-15', jan1) === true,
  'Jan 1-15 is in progress on Jan 1');

// ── the card ────────────────────────────────────────────────────────────────
ok(/import \{ projectDriverPayroll, loadProjectionHistory, monthlyFeeProjectionFactor, isPeriodInProgress \} from '\.\/payrollProjection';/.test(card),
  'the card imports the in-progress gate');
ok(/const periodInProgress = useMemo\(\s*\n\s*\(\) => isPeriodInProgress\(currentPeriod\?\.start, currentPeriod\?\.end\),/.test(card),
  'the card asks whether the displayed period is in progress');
ok(/monthlyFeeProjectionFactor\(new Date\(\), currentPeriod\?\.end\)/.test(card),
  'the card hands the period end to the factor');
ok(/if \(!periodInProgress \|\| !isPeriodEndOfMonth \|\| appFeePercentFor\(driverId\) <= 0\) return 0;/.test(card),
  'no per-driver fee estimate once the period is finished');
ok(/const projectedAppFeeTotal = periodInProgress && isPeriodEndOfMonth && appFeeAllocPercentSum > 0 \?/.test(card),
  'no totals-box fee estimate once the period is finished');

// ── the phone card ──────────────────────────────────────────────────────────
ok(/import \{ projectDriverPayroll, loadProjectionHistory, monthlyFeeProjectionFactor, isPeriodInProgress \} from '\.\/payrollProjection';/.test(mobile),
  'the phone card imports the in-progress gate');
ok(/const periodInProgress = isPeriodInProgress\(currentPeriod\?\.start, currentPeriod\?\.end\);/.test(mobile),
  'the phone card asks whether the displayed period is in progress');
ok(/const showProjectedAppFee = periodInProgress && isPeriodEndOfMonth && \(Number\(appFeePercent\) \|\| 0\) > 0;/.test(mobile),
  'the phone card shows no fee estimate once the period is finished');
ok(/monthlyFeeProjectionFactor\(new Date\(\), currentPeriod\?\.end\)/.test(mobile),
  'the phone card hands the period end to the factor');

// ── nothing else may call the factor without a period ───────────────────────
const bareCalls = [...card.matchAll(/monthlyFeeProjectionFactor\(\s*\)/g), ...mobile.matchAll(/monthlyFeeProjectionFactor\(\s*\)/g)];
ok(bareCalls.length === 0, 'no screen calls the factor with the clock alone');

console.log(fail === 0 ? '\nAll fee-projection checks passed.' : `\n${fail} check(s) failed.`);
process.exit(fail === 0 ? 0 : 1);
