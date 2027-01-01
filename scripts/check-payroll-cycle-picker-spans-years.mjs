#!/usr/bin/env node
// OWNER SPEC (Jan 1 2027): "we no longer need the year picker. Lets instead have
// the pay cycle picker between the left and right chevrons buttons always show all
// available pay periods for the selected cycle with the most recent period at the
// top even if it is a different year."
import fs from 'node:fs';
const page = fs.readFileSync('src/pages/DriverPayroll.jsx', 'utf8');
const grid = fs.readFileSync('src/components/payroll/DriverPayrollGrid.jsx', 'utf8');
let fails = 0;
const ok = (cond, label) => { if (!cond) { fails++; console.error('  FAIL ' + label); } else console.log('  ok  ' + label); };

ok(!/Year Filter/.test(page) && !/years\.map\(\(year\)/.test(page), 'the year picker is gone from the Payroll page');
ok(/currentYear - 3, currentYear - 2, currentYear - 1, currentYear/.test(page), 'the window is four calendar years, oldest first');
ok(/years\.flatMap\(\(y\) => calculateAllPeriods\(y, payPeriod\)\)/.test(page), 'the period list is built from every year in the window');
ok(/filter\(\(p\) => p\.start <= now\)/.test(page), 'a cycle that has not started yet is not offered');
ok(/\}, \[years, payPeriod\]\);/.test(page), 'the list rebuilds on the cycle type, not on a year pick');
ok(/currentPeriod\?\.start\?\.getFullYear\?\.\(\)/.test(page) && /setSelectedYear\(y\)/.test(page), 'the year follows the chosen cycle so crossing a year refetches');
ok(/findIndex\(\(p\) => p\.start\.getTime\(\) === _chosenPeriod\.start\.getTime\(\)\)/.test(page), 'the init maps its chosen cycle into the combined list by date');
ok(/const next = Math\.max\(0, selectedPeriodIndex - 1\);/.test(page) && /const next = Math\.min\(allPeriods\.length - 1, selectedPeriodIndex \+ 1\);/.test(page),
  'the chevrons still step the combined list');
ok(/list\.reverse\(\)/.test(grid), 'the picker lists the newest cycle first');
ok(/All \{payPeriod\} cycles/.test(grid), 'the picker header no longer names one year');
ok(/format\(period\.end, 'MMM d, yyyy'\)/.test(grid), 'each row shows its year so mixed years read clearly');
ok(/newest first/.test(grid), 'the picker tooltip says newest first');

if (fails) { console.error(`\ncheck:payroll-cycle-picker-spans-years — ${fails} failed`); process.exit(1); }
console.log('\ncheck:payroll-cycle-picker-spans-years — all passed');
