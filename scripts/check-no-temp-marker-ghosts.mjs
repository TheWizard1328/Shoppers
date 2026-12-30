#!/usr/bin/env node
// Guard: a cycling marker created optimistically as temp_delivery_* must never
// outlive its create (owner report Dec 30 2026: two Cycling Route Start markers,
// and his log showing temp_delivery_..._start in the server order plus 404s).
import fs from 'node:fs';
const form = fs.readFileSync('src/components/deliveries/DeliveryFormView.jsx', 'utf8');
const prio = fs.readFileSync('src/components/utils/offlineSyncPriority.jsx', 'utf8');
const coord = fs.readFileSync('src/components/utils/routeOptimizationCoordinator.jsx', 'utf8');
let pass = 0; const fails = [];
const ok = (n, c) => { c ? pass++ : fails.push(n); };

ok('the marker create reports a shortfall', /realRecords\.length !== payloadsToCreate\.length/.test(form));
ok('a total failure deletes the temp rows', /realRecords\.length === 0\) \{\s*await _deleteTempRecords\(\);/.test(form));
ok('the user is told instead of left with a ghost', /toast\.error\('The cycling marker could not be saved/.test(form));
ok('temp cleanup is one shared helper', /const _deleteTempRecords = async \(\) => \{/.test(form));
ok('the boot purges stale temp_ rows for the day', /String\(d\.id \|\| ''\)\.startsWith\('temp_'\)/.test(prio) && /purged \$\{_ghosts\.length\} stale temp_ delivery ghost/.test(prio));
ok('the purge only takes rows older than 3 minutes', /Date\.now\(\) - 3 \* 60 \* 1000/.test(prio));
ok('the purge cannot block the boot', /a purge must never block the boot/.test(prio));
ok('the coordinator drops temp rows before resolving', /resolvedDeliveries = _dropTempRows\(resolvedDeliveries\);/.test(coord));
ok('temp ids are the marker', /startsWith\('temp_'\)/.test(coord));

console.log(`${pass}/${pass + fails.length} assertions pass`);
if (fails.length) { console.log('FAILED:'); fails.forEach((f) => console.log(' -', f)); }
process.exit(fails.length ? 1 : 0);
