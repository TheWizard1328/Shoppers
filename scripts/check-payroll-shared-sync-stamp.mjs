#!/usr/bin/env node
// OWNER DESIGN (Jan 1 2027): "we should be stamping both the IDB and online DB's
// with a last synced stamp so that if the stamps match then no sync is done. But
// the online stamp needs to be updated by which ever device sends an update ...
// Same with the Manual sync ... and any device that recieves a WS update for the
// payroll should also recieve that same stamp."
import fs from 'node:fs';
const read = (p) => fs.readFileSync(p, 'utf8');
const mod = read('src/components/payroll/payrollSyncStamp.jsx');
const page = read('src/pages/DriverPayroll.jsx');
const card = read('src/components/payroll/PayrollSummaryCard.jsx');
let fail = 0;
const ok = (c, l) => { console.log(`  ${c ? 'ok  ' : 'FAIL'} ${l}`); if (!c) fail++; };

// the stamp is a token, not a clock
ok(/export const makeStampToken = /.test(mod), 'the stamp mints an opaque token');
ok(/crypto\.randomUUID/.test(mod), 'tokens come from randomUUID when available');
ok(!/Date\.now\(\) >/.test(mod), 'no device-clock ordering is used to decide freshness');
ok(/export const stampScope = \(year, cityId\)/.test(mod), 'the scope is year + city');
ok(/PAYROLL_STAMP_SETTING_KEY = 'payroll_sync_stamp'/.test(mod), 'the online stamp lives in AppSettings');
ok(/export const readOnlineStamp = /.test(mod) && /export const bumpOnlineStamp = /.test(mod), 'the online stamp can be read and published');
ok(/export const adoptOnlineStamp = /.test(mod), 'a device adopts the shared token after a gather');
ok(/base44\.entities\.AppSettings\.create/.test(mod) && /base44\.entities\.AppSettings\.update/.test(mod),
  'a new token is created when the scope has never been stamped');
ok(/payrollSyncStampChanged/.test(mod), 'publishing a token wakes this device at once');

// the page compares before it gathers
ok(/localStampIsFresh\(selectedYear, selectedCityId\)\) return;/.test(page), 'inside five minutes there is no read at all');
ok(/_local\.token === _online/.test(page), 'matching stamps skip the gather');
ok(/writeLocalStamp\(selectedYear, selectedCityId, _online\); \/\/ restart the window/.test(page), 'a match restarts the window instead of syncing');
ok(/bumpOnlineStamp\(selectedYear, selectedCityId, 'manual-sync'\)/.test(page), 'a manual sync publishes a new token');
ok(/readOnlineStamp\(selectedYear, selectedCityId\)\.catch\(\(\) => null\)[\s\S]{0,600}fetchPayroll\(true, false/.test(page),
  'a moved stamp pulls once');
ok(/payrollSyncStampChanged/.test(page), 'the page listens for its own stamp broadcasts');
ok(/sync_token: syncToken \|\| null/.test(page), 'the IDB cache record carries the token it was written with');
ok(/if \(cached\?\.sync_token\) writeLocalStamp\(year, cityId, cached\.sync_token\);/.test(page),
  'loading the IDB copy adopts the token it was saved with');
ok(/clearLocalStamp\(year, cityId\);/.test(page), 'an unstamped IDB copy cannot claim freshness');
ok(/const _syncToken = await adoptOnlineStamp\(selectedYear, selectedCityId, 'gather'\)/.test(page),
  'the gather stamps before the payload lands');

// a payroll write publishes the stamp
ok(/bumpOnlineStamp\(currentPeriod\?\.start\?\.getFullYear\?\.\(\)/.test(card), 'a payroll write publishes a new token');
ok(/import \{ bumpOnlineStamp \} from '@\/components\/payroll\/payrollSyncStamp';/.test(card), 'the card imports it');

// a finished stop publishes the stamp (owner: "Yes that is a good idea to do")
const mut = read('src/components/utils/offlineMutations.jsx');
ok(/export const bumpPayrollStampForStop = \(cityId = null, at = null\)/.test(mod), 'a finished stop can publish the stamp');
ok(/const readCachedCityId = \(\) => \{/.test(mod), 'the city comes from the cached AppUser, no extra read');
ok(/STOP_BUMP_THROTTLE_MS = 60 \* 1000/.test(mod), 'the bump is throttled to one a minute');
ok(/_stopBumpTimer\.has\(scope\)\) return;/.test(mod), 'a burst keeps one trailing bump');
ok(/if \(now\.getMonth\(\) === 0\) years\.add\(now\.getFullYear\(\) - 1\);/.test(mod),
  'January publishes last year as well, for a stop finished after midnight');
ok(/\['completed', 'failed', 'cancelled', 'returned'\]\.includes\(updates\.status\)/.test(mut),
  'the delivery gateway publishes on a terminal status');
ok(/import\('@\/components\/payroll\/payrollSyncStamp'\)/.test(mut), 'it is loaded lazily so the hot path stays light');
ok(!/await bumpPayrollStampForStop/.test(mut), 'the completion never waits on the stamp');

console.log(`\ncheck:payroll-shared-sync-stamp — ${fail ? `${fail} failed` : 'all passed'}`);
process.exit(fail ? 1 : 0);
