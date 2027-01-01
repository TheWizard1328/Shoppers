#!/usr/bin/env node
// OWNER REPORT (Jan 1 2027): "the sidebar driver payroll badge needs the same WS
// updates as the Confirm Your Payroll card does. because it currently waits till
// the refresh manager updates it." Plus: opening the payroll page dropped the
// badge from 2999.57 to 2087.07 until a manual sync, and the page failed to load
// the most recent unfinalized cycle of the previous year in a new year.
import fs from 'fs';
const badge = fs.readFileSync('src/components/layout/usePayrollBadge.jsx', 'utf8');
const page = fs.readFileSync('src/pages/DriverPayroll.jsx', 'utf8');
let fail = 0;
const ok = (c, m) => { if (!c) { console.error('  FAIL ' + m); fail++; } else console.log('  ok  ' + m); };

// ── A) the badge follows the broadcast ───────────────────────────────────────
ok(/window\.addEventListener\('payrollUpdated', onPayrollEvent\)/.test(badge),
  'the sidebar badge listens to the payroll broadcast');
ok(/window\.addEventListener\('payrollRecordsUpdated', onPayrollEvent\)/.test(badge),
  'and to the local payroll records event');
ok(/setCurrentPayrollGrossPay\(Number\(amount\)\)/.test(badge),
  'it paints the broadcast amount immediately instead of waiting for a refresh');
ok(/isCompletePayrollRecord/.test(badge) && /r\.bonus_pay !== undefined && r\.app_fee_amount !== undefined/.test(badge),
  'a partial payroll payload can never overwrite the amount');
ok(/rec\.pay_period_start <= selectedDate && rec\.pay_period_end >= selectedDate/.test(badge),
  'only a record for the selected period paints');
ok(/offlineDB\.save\(offlineDB\.STORES\.PAYROLL, rec\)/.test(badge),
  'the offline mirror takes the broadcast record too');

// ── B) a partial row can never beat a complete one ───────────────────────────
ok(/const _newestPayrollRow = \(rows\)/.test(badge), 'one ranker decides which local row paints');
ok(/_payrollRowRank\(b\) - _payrollRowRank\(a\)/.test(badge), 'a complete row outranks an incomplete one');
ok(/hasPayable \? 2 : 0/.test(badge) && /hasFullSet \? 1 : 0/.test(badge),
  'payable_amount and the full money set are the completeness marks');
ok(!/getPayrollForDriverPeriod\(did, selectedDate\)/.test(badge),
  'the first-index-hit helper is no longer what the badge paints from');

// ── C) the page syncs the cycle it is showing ────────────────────────────────
ok(/const _selectedMonths = getSelectedPeriodMonths\(currentPeriod\)/.test(page),
  'the payroll fetch takes the months of the SELECTED cycle');
ok(/pageMonths = refreshMonthsList\.length[\s\S]{0,120}_selectedMonths\.length \? _selectedMonths/.test(page),
  'and prefers them over today\'s month');
ok(!/refreshMonthsList\.length \? refreshMonthsList : \[new Date\(\)\.getMonth\(\) \+ 1\]/.test(page),
  'a January page load no longer fetches January while showing December');

console.log(`\ncheck:payroll-badge-live-and-cycle-sync — ${fail === 0 ? 'all passed' : fail + ' failed'}`);
process.exit(fail ? 1 : 0);
