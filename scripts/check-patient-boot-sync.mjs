#!/usr/bin/env node
// Guard: a patient created or edited on another device must reach a phone that
// was CLOSED at the time, without opening the Patient Database page (owner
// report Dec 30 2026).
import fs from 'fs';
const src = fs.readFileSync('src/components/utils/offlineSyncPriority.jsx', 'utf8');
const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
let pass = 0, fail = 0;
const ok = (n, c) => { if (c) { pass++; console.log(`  ok  ${n}`); } else { fail++; console.log(`  FAIL ${n}`); } };

const bootStart = code.indexOf('const loadPriorityData');
const bootEnd = code.indexOf('loadPriorityData\n', bootStart + 10);
const boot = code.slice(bootStart, bootStart + 12000);
const refresh = code.slice(0, bootStart);

ok('the boot pass pulls recently updated patients', /Patient\.list\('-updated_date', 200\)/.test(boot));
ok('the refresh pass pulls them too', /Patient\.list\('-updated_date', 200\)/.test(refresh));
ok('the boot pull is an upsert into the patient store', /bulkSave\(offlineDB\.STORES\.PATIENTS, _cleanRecent\)/.test(boot));
ok('the boot pull merges them into the patient list', /recently updated patients merged on boot/.test(boot));
ok('the boot pull does not depend on a city filter', !/if \(filters\?\.city_id\)[\s\S]{0,400}_recentPatients/.test(boot));
ok('the boot pull never deletes patients', !/deleteRecord[\s\S]{0,200}_cleanRecent/.test(boot));
ok('a failed read cannot break the boot', /recent patient read failed/.test(boot));
ok('temp_ rows are never saved', /!String\(p\.id\)\.startsWith\('temp_'\)/.test(boot));

console.log(`\n${pass}/${pass + fail} assertions pass`);
process.exit(fail ? 1 : 0);
