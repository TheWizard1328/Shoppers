#!/usr/bin/env node
// OWNER REQUEST (Jan 1 2027): "we also need to make sure that the Payroll page,
// and Admin Metrics default to the previous year if the last payroll for the
// previous year is not yet finalized and the current month is Jan."
import fs from 'fs';
const util = fs.readFileSync('src/components/payroll/previousYearRollover.jsx', 'utf8');
const page = fs.readFileSync('src/pages/DriverPayroll.jsx', 'utf8');
const admin = fs.readFileSync('src/pages/AdminMetrics.jsx', 'utf8');
let fail = 0;
const ok = (c, m) => { if (!c) { console.error('  FAIL ' + m); fail++; } else console.log('  ok  ' + m); };

// ── the shared rule ──────────────────────────────────────────────────────────
ok(/export const previousYearRollover/.test(util), 'one shared rollover helper');
ok(/if \(now\.getMonth\(\) !== 0\) return \{ applies: false/.test(util), 'it only applies in January');
ok(/admin_finalized_at && record\.admin_finalized_by/.test(util), 'finalized means an admin stamped it');
ok(/const applies = rows\.length > 0 && rows\.some\(\(r\) => !isPayrollAdminFinalized\(r\)\)/.test(util),
  'it applies only when a previous-year row is still unfinalized');
ok(/return \{ applies, year: applies \? prevYear : currentYear, rows \}/.test(util), 'it returns the year to open on');
ok(/getRecordsInIndexRange\([\s\S]{0,160}STORES\.PAYROLL/.test(util), 'it reads the cached payroll rows first');
ok(/base44\.entities\.Payroll\.list/.test(util), 'and falls back to the server on a cache miss');
ok(/startsWith\(String\(year\)\)/.test(util), 'only rows whose period ENDS in that year count');

// ── Payroll page ─────────────────────────────────────────────────────────────
ok(/import \{ isPayrollAdminFinalized, previousYearRollover \} from '@\/components\/payroll\/previousYearRollover'/.test(page),
  'the Payroll page uses the shared helper');
ok(/let year = new Date\(\)\.getFullYear\(\);/.test(page) && /let periods = calculateAllPeriods\(year, determinedPayCycle\);/.test(page),
  'the year and periods can be redirected');
ok(/if \(today\.getMonth\(\) === 0\) \{/.test(page), 'the page checks the month before choosing');
ok(/openedOnPreviousYear = true;/.test(page), 'a successful rollover is remembered');
ok(/determinedPeriodIndex = Math\.max\(0, prevPeriods\.length - 1\);/.test(page), 'it opens that year\'s LAST period');
ok(/setSelectedYear\(year\);/.test(page), 'the picker follows the rollover year');
ok(/if \(openedOnPreviousYear\) throw new Error\('rollover decided the period'\)/.test(page),
  'the earlier-period preference cannot override the rollover');
ok(/if \(!openedOnPreviousYear\) determinedPeriodIndex = idxClose;/.test(page),
  'a failed offline read cannot overwrite the rollover period');

// ── Admin Metrics ────────────────────────────────────────────────────────────
ok(/import \{ previousYearRollover \} from '@\/components\/payroll\/previousYearRollover'/.test(admin),
  'Admin Metrics uses the same helper');
ok(/const \[yearResolved, setYearResolved\] = useState\(false\);/.test(admin), 'its default year waits for the check');
ok(/const rollover = await previousYearRollover\(\);/.test(admin), 'it asks the helper');
ok(/if \(rollover\.applies\) target = rollover\.year;/.test(admin), 'it opens the previous year when unfinalized');
ok(/setSelectedYear\(String\(target\)\);\s*\n\s*setYearResolved\(true\);/.test(admin), 'it publishes the resolved year once');
ok(/if \(hasAccess && initialCitySet && selectedCityId && yearResolved\)/.test(admin),
  'the first metrics fetch waits for the resolved year');
ok(/\[hasAccess, initialCitySet, selectedCityId, selectedYear, yearResolved, fetchMetrics\]/.test(admin),
  'the resolved year is in the fetch deps');

console.log(`\ncheck:january-payroll-rollover — ${fail === 0 ? 'all passed' : fail + ' failed'}`);
process.exit(fail === 0 ? 0 : 1);
