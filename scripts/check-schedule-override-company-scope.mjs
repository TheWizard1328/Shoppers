#!/usr/bin/env node
// OWNER REQUEST (Dec 31 2026): "now the schedual override page, it too needs to
// follow the selected company on the side bar."
// The Scheduling / schedule-override page (src/pages/DriverScheduleCalendar.jsx)
// must show only the picked company's stores, their slot overrides and their
// stops, and must never fall back to every company.
import fs from 'node:fs';
const page = fs.readFileSync('src/pages/DriverScheduleCalendar.jsx', 'utf8');
let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log('  ok  ' + name); } else { fail++; console.log('  FAIL ' + name); } };

ok('the page reads the shared company pick',
  /import \{[^}]*useCompanyStoreScope[^}]*\} from '@\/components\/utils\/companyScope'/.test(page)
  && /const \{ storeIds: companyStoreIds, companyIds: activeCompanyIds \} = useCompanyStoreScope\(\);/.test(page));

ok('the raw store list is kept separate from the visible one',
  /const \[allStores, setAllStores\] = useState\(\[\]\);/.test(page)
  && /setAllStores\(/.test(page)
  && /const stores = useMemo\(/.test(page));

ok('visible stores are the picked company only',
  /filterRowsByCompany\(allStores, activeCompanyIds\)/.test(page)
  && /companyStoreSet\.has\(String\(st\?\.id\)\)/.test(page));

ok('a picked company never falls back to every store',
  /const scopeActive = !!\(activeCompanyIds && activeCompanyIds\.size > 0\);/.test(page)
  && /const companyStoreSet = scopeActive \? \(companyStoreIds \|\| null\) : null;/.test(page));

ok('slot overrides are scoped to the company stores',
  /const scopedOverrides = useMemo\(\(\) => \(companyStoreSet/.test(page)
  && /scopedOverrides\.forEach/.test(page)
  && /\}, \[scopedOverrides\]\);/.test(page));

ok('the override read itself is scoped',
  /setOverrides\(companyStoreSet\s*\n\s*\? \(all \|\| \[\]\)\.filter\(\(o\) => companyStoreSet\.has\(String\(o\?\.store_id\)\)\)/.test(page));

ok('per-day deliveries are scoped before they land in state',
  /filterDeliveriesByCompanyScope\(deliveries \|\| \[\], companyStoreSet, getEffectiveCompanyIds\(\)\)/.test(page));

ok('both loaders reload when the company pick changes',
  /\}, \[viewMode, companyStoreSet\]\);/.test(page)
  && (page.match(/\}, \[viewMode, companyStoreSet\]\);/g) || []).length >= 2);

ok('live delivery rows from another company are ignored',
  /if \(companyStoreSet && d\?\.store_id && !companyStoreSet\.has\(String\(d\.store_id\)\)\) return;/.test(page));

ok('live override rows from another company are ignored',
  /if \(companyStoreSet && o\?\.store_id && !companyStoreSet\.has\(String\(o\.store_id\)\)\) return;/.test(page));

ok('both live subscriptions re-bind to the current scope',
  (page.match(/\}, \[companyStoreSet\]\);/g) || []).length >= 2);

console.log(`\ncheck:schedule-override-company-scope — ${pass} assertions passed${fail ? `, ${fail} FAILED` : ''}`);
process.exit(fail ? 1 : 0);
