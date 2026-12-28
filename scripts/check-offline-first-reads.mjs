// Guard: with no signal, or a link too weak to answer, the boot must read
// IndexedDB instead of waiting out online timeouts.
//
// OWNER REPORT Dec 28 2026: "when device is offline or weak signal it seems to
// still be trying to sync from online when it should be syncing from the IDB, or
// if the signal is so weak it is taking too long to get from online." Every write
// path consulted connectionMonitor.canAttemptNetwork(); the boot read path did not,
// so each entity sync burned its own timeout before the dashboard fell back to IDB.
import fs from 'node:fs';

const read = (p) => fs.readFileSync(p, 'utf8');
const pri = read('src/components/utils/offlineSyncPriority.jsx');

let pass = 0;
const failures = [];
const ok = (name, cond) => {
  if (cond) { pass += 1; return; }
  failures.push(name);
};

ok('the priority load consults the connection monitor', /import \{ connectionMonitor \} from '\.\/connectionMonitor'/.test(pri));
ok('a known-bad link returns the IDB snapshot', /if \(!_linkUsable\(\)\) \{[\s\S]{0,220}readIdbSnapshot\(selectedDateStr\)/.test(pri));
ok('the first online step is bounded by a deadline', /IDB_FIRST_DEADLINE_MS\s*=\s*\d+/.test(pri) && /Promise\.race\(\[_firstOnlineStep, _firstDeadline\]\)/.test(pri));
ok('losing the deadline serves IDB instead of waiting', /_firstOutcome === 'deadline'[\s\S]{0,600}readIdbSnapshot\(selectedDateStr\)/.test(pri));
ok('a slow link marks the monitor degraded', /_firstOutcome === 'deadline'[\s\S]{0,900}recordError\('timeout'\)/.test(pri));
ok('the main delivery read falls back to IDB', /_linkUsable\(\)\s*\n?\s*\?\s*await Delivery\.filter/.test(pri) && /offlineDB\.getByDate\(offlineDB\.STORES\.DELIVERIES, selectedDateStr\)/.test(pri));
ok('the remaining entity syncs are gated', (pri.match(/if \(_linkUsable\(\)\) \{/g) || []).length >= 3);
ok('the direct API fallbacks are gated', /_linkUsable\(\) \? await (City|Store|Company)\.list\(\)/.test(pri));
ok('the snapshot reads every store the dashboard needs',
  ['CITIES', 'STORES', 'COMPANIES', 'APP_USERS', 'PATIENTS', 'DELIVERIES'].every((s) => pri.includes(`offlineDB.STORES.${s}`)));
ok('the snapshot drops temp rows so the prune stays safe', /startsWith\('temp_'\)/.test(pri));
ok('an IDB boot is announced, not silent', /status: 'offline_idb'/.test(pri));

console.log('');
if (failures.length) {
  console.log(`check:offline-first-reads — ${pass} passed, ${failures.length} failed`);
  failures.forEach((f) => console.log(`  FAIL ${f}`));
  process.exit(1);
}
console.log(`check:offline-first-reads — ${pass} passed, 0 failed`);
console.log('  A weak or dead link boots from IndexedDB instead of waiting on the network');
