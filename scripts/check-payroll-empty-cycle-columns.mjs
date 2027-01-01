#!/usr/bin/env node
// OWNER REPORT (Jan 1 2027): "on a payroll where there is no finished deliveries
// there is usually no store columns being shown. We need to make sure that the
// active store columns are still shown. Also if I try to select the current pay
// cycle, Jan 1 to 15 2027, it keeps bouncing back to Dec 16-31 2026."
import fs from 'fs';
let fail = 0;
const ok = (cond, name) => { if (!cond) fail++; console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${name}`); };

const page = fs.readFileSync('src/pages/DriverPayroll.jsx', 'utf8');
const grid = fs.readFileSync('src/components/payroll/DriverPayrollGrid.jsx', 'utf8');
const fn = fs.readFileSync('base44/functions/getAdminMetricsAndPayrollData/entry.ts', 'utf8');

// store columns survive a thin payload
ok(/const allStores = Array\.isArray\(payrollData\?\.stores\)/.test(page), 'the store list is built from the payload list');
ok(/const activeStores = allStores\.filter\(\(s\) => s && s\.status !== 'inactive'\)/.test(page), 'inactive stores are still dropped');
ok(/const scoped = selectedCityId \? activeStores\.filter/.test(page), 'the city scope is applied when it can be');
ok(/const list = scoped\.length \? scoped : \(activeStores\.length \? activeStores : allStores\)/.test(page), 'an empty scope falls back to every active store');
ok(!/if \(!payrollData\?\.stores \|\| !selectedCityId\) return \[\];/.test(page), 'a missing city no longer blanks the columns');
ok(/allStoresForPayload\.length/.test(fn), 'the backend ships the whole store list');
ok(/store\.status !== 'inactive' \|\| relevantStoreIds\.includes\(store\.id\)/.test(fn), 'backend keeps inactive stores that actually have stops');
ok(/const CACHE_VERSION = '10';/.test(fn), 'the cache version is bumped so old narrowed payloads are not reused');

// a manual cycle pick must win
ok(/const manualPeriodPickRef = useRef\(false\);/.test(page), 'a manual pick is remembered');
ok(/const handleSelectPeriod = useCallback\(\(idx\) => \{/.test(page), 'the picker has its own handler');
ok(/manualPeriodPickRef\.current = true;\s*\n\s*triedPreviousPeriodRef\.current = true;/.test(page), 'picking a cycle marks it as chosen');
ok(/onSelectPeriod=\{handleSelectPeriod\}/.test(page), 'the grid uses that handler');
ok(/if \(manualPeriodPickRef\.current\) return;/.test(page), 'the auto-select-previous rule stands down after a manual pick');
ok(/manualPeriodPickRef\.current = false;/.test(page), 'changing the cycle type clears the manual choice');
ok(/if \(idx !== selectedPeriodIndex && onSelectPeriod\) onSelectPeriod\(idx\);/.test(grid), 'the grid still reports the picked index');

console.log(`\ncheck:payroll-empty-cycle-columns — ${fail === 0 ? 'all passed' : fail + ' failed'}`);
process.exit(fail === 0 ? 0 : 1);
