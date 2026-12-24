#!/usr/bin/env node
// OWNER REPORT (Dec 23 2026): "we need to fix the Refresh button on the Admin
// Utilities Data - Companies page. it is not updating the data on the page, or it
// may not be updating the IDB on each device correctly. The Desktop(PWA) still
// shows the 20 Stores and 321 patients with no Company ID's."
//
// Two faults, both invisible in a build:
//  1. Refresh called load({ preferIdb: true }) — the same call the mount makes — so
//     on any device whose cache already held rows it re-read that cache and the
//     numbers could never change. It never asked the server and never repaired IDB.
//  2. Regular mode's IDB read returned every row, including the is_demo rows the
//     demo generators cache in the SAME store, so a device that had run a demo
//     counted demo stores and patients as real (15 real stores + 5 demo = 20).
import fs from 'node:fs';

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const fail = [];
const ok = [];
const check = (name, cond, why) => (cond ? ok.push(name) : fail.push(`${name} — ${why}`));

const tab = read('src/components/admin/CompanyDataTab.jsx');
const admin = read('src/pages/AdminUtilities.jsx');
const db = read('src/components/utils/offlineDatabase.jsx');

// 1. Refresh must reconcile with the server, never re-read the cache.
check('Refresh asks the server, not the cache',
  /await load\(\{ preferIdb: false, writeBack: true \}\)/.test(tab),
  'preferIdb:true is the mount call and can never change a number');
check('Refresh no longer re-reads the cache',
  !/const handleRefresh[\s\S]{0,400}?load\(\{ preferIdb: true \}\)/.test(tab),
  'that is the exact bug he reported');

// 2. The authoritative read must be able to prove it finished.
check('a server read reports whether it completed',
  /return \{ rows, from: 'server', complete \}/.test(tab) && /let complete = false;/.test(tab),
  'without this a reconcile could prune the cache against a half-read table');
check('a failed page is not mistaken for an empty table',
  !/base44\.entities\[cfg\.entity\]\.list\('-created_date', PAGE, page \* PAGE\)\.catch\(\(\) => \[\]\)/.test(tab) &&
  /catch \{\s*\n\s*\/\/ A failed page is NOT an empty table[\s\S]{0,120}?return \{ rows, from: 'server', complete: false \};/.test(tab),
  'a swallowed error would look like "the server has no rows" and wipe the cache');

// 3. The cache repair must upsert, prune only real rows, and stay small-table only.
check('the cache repair upserts the server rows',
  /offlineDB\.bulkSave\(cfg\.store, rows\.slice\(i, i \+ 400\)\)/.test(tab),
  'stale rows must be overwritten with the stamped ones');
check('the cache repair drops rows the server no longer has',
  /!live\.has\(String\(r\.id\)\)/.test(tab) && /offlineDB\.deleteRecord\(cfg\.store, row\.id\)/.test(tab),
  'a deleted store otherwise keeps counting itself under "no company"');
check('the cache repair never deletes demo rows',
  /!r\.is_demo && !live\.has/.test(tab),
  'demo rows share the store and are not this button\'s to delete');
check('only small reference tables are rewritten',
  /const WRITE_BACK = new Set\(\['stores', 'appUsers', 'interStores', 'payrolls'\]\)/.test(tab) &&
  !/WRITE_BACK = new Set\(\[[^\]]*'patients'/.test(tab) && !/WRITE_BACK = new Set\(\[[^\]]*'deliveries'/.test(tab),
  'patients and deliveries are tens of thousands of rows and belong to the sync');

// 4. Both refresh paths must reach the tab.
check('the header Refresh reaches the Companies tab',
  /<CompanyDataTab refreshSignal=\{dataRefreshSignal\} \/>/.test(admin) &&
  /setDataRefreshSignal\(\(n\) => n \+ 1\)/.test(admin),
  'the tab keeps its own counts, so a parent re-render alone never updated them');
check('the tab reacts to the signal exactly once per bump',
  /if \(lastSignalRef\.current === refreshSignal\) return;/.test(tab),
  'a loop here would hammer the server on every render');

// 5. Attribution: a company owns its stores two ways.
check('stores are attributed by the company store_ids list too',
  /companyRows\.forEach[\s\S]{0,220}?store_ids[\s\S]{0,160}?storeCompany\[id\] = String\(c\.id\)/.test(tab),
  'a store stamped only on the company side must not dump its patients in the blank bucket');
check('the blank bucket is not labelled as a real company',
  !/RGistics \(default\)/.test(tab) && /No company ID \(unassigned\)/.test(tab),
  'payroll blanks are mapped to RGistics separately, so a blank is genuinely unassigned');

// 6. The other half of "20 Stores": demo rows must not answer regular mode.
check('regular-mode IDB reads exclude demo rows',
  /if \(!isDemoModeActiveSync\(\)\) return rows\.filter\(\(row\) => !row \|\| row\.is_demo !== true\);/.test(db),
  '15 real stores + 5 cached demo stores is where 20 came from');
check('demo-mode IDB reads still return only demo rows',
  /return rows\.filter\(\(row\) => row && row\.is_demo === true\);/.test(db));

console.log(`\ncheck:company-data-refresh — ${ok.length} passed, ${fail.length} failed`);
if (fail.length) { fail.forEach((f) => console.error('  FAIL ' + f)); process.exit(1); }
console.log('  Refresh reconciles the page and the device cache, and demo rows stay out of regular mode');
