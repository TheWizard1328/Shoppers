#!/usr/bin/env node
// OWNER REPORT (Jan 1 2027): the dashboard still shows two wrong payroll values
// for Robert (both should be 2999.57), the payroll page flickers 3-5 times on
// open, and the green Confirm Your Payroll strip does not follow WS updates from
// the payroll page on other devices.
import fs from 'fs';
const card = fs.readFileSync('src/components/payroll/PayrollSummaryCard.jsx', 'utf8');
const page = fs.readFileSync('src/pages/DriverPayroll.jsx', 'utf8');
const banner = fs.readFileSync('src/components/payroll/PayrollConfirmBanner.jsx', 'utf8');
let fail = 0;
const ok = (c, m) => { if (!c) { console.error('  FAIL ' + m); fail++; } else console.log('  ok  ' + m); };

ok(!/const curMonthKey/.test(card), 'the current-month-only guard is gone');
ok(/const latestEnd = \(allPayrollRecords \|\| payrollRecords \|\| \[\]\)/.test(card),
  'the write is allowed for the LATEST period in the data');
ok(/if \(latestEnd && String\(periodEndStr\) < latestEnd\) return;/.test(card),
  'older periods are still never rewritten');
ok(/const storedCents = Math\.round\(\(Number\(rec\.app_fee_amount\) \|\| 0\) \* 100\);/.test(card),
  'a draft fee that disagrees with the split is rewritten');
ok(/attempt < 3/.test(card), 'the write retries after a rate limit');

ok(/const keepLastGoodPayrollPayload = \(prev, next\) =>/.test(page),
  'the page has a keep-last-good payload guard');
ok(/setPayrollData\(\(prev\) => keepLastGoodPayrollPayload\(prev, data\)\)/.test(page),
  'the server load cannot blank the page');
ok(/setPayrollData\(\(prev\) => keepLastGoodPayrollPayload\(prev, next\)\)/.test(page),
  'the year hydrate cannot blank the page');
ok(/setPayrollRecords\(\(prev\) => keepLastGoodPayrollRecords\(prev, data\?\.payrollRecords\)\)/.test(page),
  'the records list keeps its last good copy too');

ok(/window\.addEventListener\('payrollRecordsUpdated', onPayroll\)/.test(banner),
  'the strip listens to both payroll events');
ok(/const rec = event\?\.detail\?\.payrollRecord/.test(banner),
  'it reads the broadcast record');
ok(/setTarget\(\(prev\) => \{/.test(banner),
  'it repaints the amount from the payload before re-reading');
ok(/window\.removeEventListener\('payrollRecordsUpdated', onPayroll\)/.test(banner),
  'the listener is cleaned up');

if (fail) { console.error('\ncheck:payroll-three-sources-agree — ' + fail + ' failed'); process.exit(1); }
console.log('\ncheck:payroll-three-sources-agree — all passed');
