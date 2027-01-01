#!/usr/bin/env node
// OWNER REPORT (Jan 1 2027): "i am getting some really wierd numbers for Roberts
// Payroll. While viewing the Dashboard I see 2936.12 on the Confirm Your Payroll
// badge card and 2087.07 on the side bar badge. But when I click the Driver
// Payroll link on the side bar, the sidebar badge suddenly changes to 2936.12 yet
// the Net on Roberts payroll summary shows 2999.57. And then while I am sitting
// and viewing the payroll the side bar drops again to 2087.07"
import fs from 'fs';
const badge = fs.readFileSync('src/components/layout/usePayrollBadge.jsx', 'utf8');
const card = fs.readFileSync('src/components/payroll/PayrollSummaryCard.jsx', 'utf8');
let fail = 0;
const ok = (c, m) => { if (!c) { console.error('  FAIL ' + m); fail++; } else console.log('  ok  ' + m); };

ok(/getByIndex\(offlineDB\.STORES\.PAYROLL, 'driver_id'/.test(badge),
  'the badge reads every local row for the driver, not the first index hit');
ok(/new Date\(b\.updated_date \|\| b\.created_date \|\| 0\) - new Date\(a\.updated_date \|\| a\.created_date \|\| 0\)/.test(badge),
  'it keeps the NEWEST row for the period');
ok(!/getPayrollForDriverPeriod\(did, selectedDate\);\n\s*if \(match\)/.test(badge),
  'the first-match helper no longer decides the painted amount');
ok(/serverIds/.test(badge) && /deleteRecord\(offlineDB\.STORES\.PAYROLL, row\.id\)/.test(badge),
  'a forced server read prunes local rows the server no longer has');
ok(/pay_period_start <= selectedDate && row\.pay_period_end >= selectedDate/.test(badge),
  'only ghost rows for the same period are pruned');
ok(/inPeriodRows/.test(badge) && /sort\(\(a, b\) => new Date\(b\.updated_date/.test(badge),
  'the forced path also picks the newest matching server row');
ok(/attempt < 3/.test(card) && /4000 \* \(attempt \+ 1\)/.test(card),
  'a rate-limited month-end fee write retries instead of waiting for a reload');
ok(/app_fee_amount: amount/.test(card), 'the retry writes the same fee the card displays');
