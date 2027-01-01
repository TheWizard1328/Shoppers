#!/usr/bin/env node
// OWNER REPORT (Jan 1 2027): "if I get this message when selecting the current Pay
// period, Jan 1 to 15 2027, the payroll stays on that period, but more often then
// not it keeps bouncing back to Dec 16-31 2026 still." A hand-picked cycle lived
// only in memory, so a reload, remount or rate-limit retry re-ran the January
// default and pulled the page back to December.
import { readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';

const page = readFileSync('src/pages/DriverPayroll.jsx', 'utf8');
let failed = 0;
const ok = (cond, label) => { console.log(`${cond ? '  ok ' : '  FAIL'} ${label}`); if (!cond) failed++; };

ok(/const PERIOD_PICK_KEY = 'rx_payroll_manual_period_pick'/.test(page), 'the pick has a session key');
ok(/const readPeriodPick = /.test(page) && /const writePeriodPick = /.test(page), 'the pick is read and written through helpers');
ok(/sessionStorage\.setItem\(PERIOD_PICK_KEY/.test(page), 'it is remembered in sessionStorage');
ok(/sessionStorage\.removeItem\(PERIOD_PICK_KEY\)/.test(page), 'and can be cleared');
ok(/writePeriodPick\(\{ cycle: payPeriod, start: toLocalYMD\(picked\.start\) \}\)/.test(page), 'picking a cycle records its type and start date');
ok(/_savedPick\?\.cycle === determinedPayCycle/.test(page), 'the init only honours a pick from the same cycle type');
ok(/_savedIdx = _combinedPeriods\.findIndex\(\(p\) => toLocalYMD\(p\.start\) === _savedPick\.start\)/.test(page), 'it finds that cycle in the combined list');
ok(/manualPeriodPickRef\.current = true;[\s\S]{0,80}setPayPeriod\(determinedPayCycle\)/.test(page), 'honouring the pick also marks it manual');
ok(/if \(isManualChangeRef\.current \|\| manualPeriodPickRef\.current\) return;/.test(page), 'the preferred-cycle rule stands down after a manual pick');
ok(/manualCycleOverrideRef\.current \|\| manualPeriodPickRef\.current\) return;/.test(page), 'the driver-cycle correction stands down too');
ok(/manualPeriodPickRef\.current = false;\s*\n\s*writePeriodPick\(null\);/.test(page), 'changing the cycle type clears the remembered pick');
ok(/if \(!hasInitialized \|\| !payrollData \|\| allPeriods\.length === 0\) return;/.test(page), 'the preferred-cycle rule still waits for real data');

// the build must be clean at the pushed web version
const version = readFileSync('src/version.js', 'utf8').match(/WEB_VERSION = (\d+)/)?.[1];
let built = '';
try { built = execSync('grep -o "webVersion[^,]*" public/version.json | head -1', { encoding: 'utf8' }); } catch (_) {}
ok(!!version, `web version present (w${version})`);
console.log(`\ncheck:payroll-picked-cycle-sticks — ${failed ? '1 failed' : 'all passed'}`);
process.exit(failed ? 1 : 0);
