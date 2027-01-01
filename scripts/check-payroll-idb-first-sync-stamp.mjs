#!/usr/bin/env node
// OWNER SPEC (Jan 1 2027): "on every Pay period change it is running the pay roll
// sync and the sync keeps bouncing the page back to Dec 16-31 2026 or hits rate
// limits and stays on the Jan 1 to 15 2027. The Payroll page is supposed to pull
// from the IDB data first always, then check to see if the data has been synced
// recently."
import fs from 'node:fs';
import path from 'node:path';

const page = fs.readFileSync(path.join(process.cwd(), 'src/pages/DriverPayroll.jsx'), 'utf8');
let fails = 0;
const ok = (cond, label) => { console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${label}`); if (!cond) fails++; };

ok(/const PAYROLL_SYNC_FRESH_MS = 5 \* 60 \* 1000;/.test(page), 'the freshness window is five minutes');
ok(/const payrollSyncStampKey = \(year, cityId\) => `rxdeliver_payroll_sync_at:\$\{year\}:\$\{cityId\}`;/.test(page),
  'one stamp per year and city');
ok(/const readPayrollSyncStamp = \(year, cityId\)/.test(page) && /const writePayrollSyncStamp = \(year, cityId\)/.test(page),
  'the stamp can be read and written');
ok(/writePayrollSyncStamp\(selectedYear, selectedCityId\);/.test(page), 'a successful sync stamps the year and city');
ok(/const gotOffline = await loadOfflinePayroll\(selectedYear, selectedCityId\)/.test(page), 'IDB is read first, always');
const loadIdx = page.indexOf('await loadOfflinePayroll(selectedYear, selectedCityId)');
const stampIdx = page.indexOf('const _stamp = readPayrollSyncStamp(selectedYear, selectedCityId);');
ok(loadIdx > 0 && stampIdx > loadIdx, 'the freshness check happens AFTER the IDB paint');
ok(/if \(offlineBase && _stamp > 0 && \(Date\.now\(\) - _stamp\) < PAYROLL_SYNC_FRESH_MS\) return;/.test(page),
  'a fresh stamp means no network read on a period change');
ok(/const _demandStamp = readPayrollSyncStamp\(selectedYear, selectedCityId\);/.test(page),
  'the on-demand period sync respects the stamp too');
ok(/const stamp = readPayrollSyncStamp\(selectedYear, selectedCityId\);[\s\S]{0,200}PAYROLL_SYNC_FRESH_MS\) return;/.test(page),
  'the quiet five-minute sync respects the stamp too');
ok(/const markManualPeriod = useCallback\(\(idx\) => \{/.test(page), 'one helper marks a hand pick');
ok(/const goToPrevPeriod = useCallback\(\(\) => \{[\s\S]{0,300}markManualPeriod\(next\);/.test(page),
  'the previous chevron marks a hand pick');
ok(/const goToNextPeriod = useCallback\(\(\) => \{[\s\S]{0,300}markManualPeriod\(next\);/.test(page),
  'the next chevron marks a hand pick');
ok(/if \(picked\?\.start\) writePeriodPick\(\{ cycle: payPeriod, start: toLocalYMD\(picked\.start\) \}\);/.test(page),
  'a chevron step is remembered across reloads');
ok(/manualPeriodPickRef\.current = true;/.test(page), 'the hand pick stands the defaults down');
ok(/if \(!hasInitialized \|\| !isPayrollPageActive \|\| !selectedCityId\) return;/.test(page), 'the load effect still needs a city');

console.log(`\ncheck:payroll-idb-first-sync-stamp — ${fails ? `${fails} failed` : 'all passed'}`);
process.exit(fails ? 1 : 0);
