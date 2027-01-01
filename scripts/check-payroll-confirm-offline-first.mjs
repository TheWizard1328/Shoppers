#!/usr/bin/env node
// OWNER (Jan 1 2027): "if we are using an offline first path for the app then we
// should not be getting any rate limits. We read and write offline first then sync
// with the online." A confirm must land on the device with no network round trip
// and survive a refused server write.
import fs from 'node:fs';
const read = (p) => fs.readFileSync(p, 'utf8');
const banner = read('src/components/payroll/PayrollConfirmBanner.jsx');
const reg = read('src/components/utils/offlineEntityRegistry.jsx');
const muts = read('src/components/utils/offlineMutations.jsx');
const shim = read('src/lib/legacyEntityShim.js');
const proc = read('src/components/utils/offlineSyncMutationProcessor.jsx');
let fail = 0;
const ok = (c, l) => { console.log(`  ${c ? 'ok  ' : 'FAIL'} ${l}`); if (!c) fail++; };

// the confirm never calls the server directly
ok(!/await base44\.entities\.Payroll\.update\(/.test(banner), 'the confirm no longer PUTs Payroll directly');
ok(/offlineDB\.save\(offlineDB\.STORES\.PAYROLL, localRecord\)/.test(banner), 'the confirm writes IndexedDB first');
ok(/await updatePayrollLocal\(target\.id, patch\)/.test(banner), 'the server write goes through the durable local-first helper');
ok(/await offlineDB\.addPendingMutation\(\{[\s\S]{0,200}entity: 'Payroll'/.test(banner),
  'a refused write is queued rather than thrown away');
ok(/setTarget\(null\);[\s\S]{0,400}updatePayrollLocal/.test(banner), 'the strip clears before the network write');
ok(/queued \? 'Payroll confirmed — syncing when the signal allows'/.test(banner), 'a queued confirm says it is syncing, not that it failed');
ok(/bumpOnlineStamp\(year, cityId, 'payroll-confirm'\)/.test(banner), 'the confirm publishes the payroll stamp');
ok(/payrollRecordsUpdated/.test(banner), 'other devices are told about the confirm');

// Payroll is a real offline entity now
ok(/export const Payroll = entityProxy\('Payroll'\);/.test(shim), 'the entity shim exposes Payroll');
ok(/import \{ Payroll \} from '@\/entities\/Payroll';/.test(reg), 'the registry imports it');
ok(/Payroll: 'PAYROLL',/.test(reg), 'Payroll maps to the PAYROLL store');
ok(/  Payroll\n\};/.test(reg), 'Payroll has a server client');
ok(/'Payroll'\]/.test(reg), 'Payroll is a mutation entity name');
ok(/export const updatePayrollLocal = \(recordId, updates\) => updateGenericEntityLocal\(\{ entityName: 'Payroll'/.test(muts),
  'one helper reads IDB, writes IDB, then syncs');

// a queued payroll write is not abandoned like an ordinary mutation
ok(/const PAYROLL_MAX_RETRIES = 10;/.test(proc), 'payroll keeps retrying past the 3-attempt cap');
ok(/mutation\?\.entity === 'Payroll'[\s\S]{0,80}PAYROLL_MAX_RETRIES/.test(proc), 'the cap applies to every Payroll mutation');

console.log(`\ncheck:payroll-confirm-offline-first — ${fail ? `${fail} failed` : 'all passed'}`);
process.exit(fail ? 1 : 0);
