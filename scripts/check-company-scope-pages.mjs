#!/usr/bin/env node
// Every page the owner named must obey the sidebar company pick.
//
// Standing instruction (repeated): "Company scope must reach every page (dashboard,
// Payroll, Route Metrics, Admin Metrics, Patients Store Overview, Patients Patient
// Database): data for the currently selected company only, never falling back to
// all companies."
//
// Dec 23 2026 he added the Routes page: "i now need the Routes page to follow the
// Side bars company selection." The Routes page is the route tab of Deliveries.jsx,
// and it had no company awareness at all: the admin role gate returned the whole
// table and Route Management mode read the unscoped array directly.
//
// This guard fails the build if a named page stops resolving the scope or stops
// filtering its rows through it. Run: node scripts/check-company-scope-pages.mjs
import fs from 'node:fs';

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const fail = [];
const ok = [];
const check = (name, cond, why) => (cond ? ok.push(name) : fail.push(`${name} — ${why}`));

// page → the markers that prove it both RESOLVES the pick and APPLIES it.
const PAGES = [
  ['dashboard', 'src/pages/Dashboard.jsx', [/useCompanyStoreScope\(\)/, /filterDeliveriesByCompanyScope\(/]],
  ['payroll', 'src/pages/DriverPayroll.jsx', [/useCompanyStoreScope\(\)|getEffectiveCompanyIds\(\)/, /scopePayrollDataToCompany\(|filterRowsByCompany\(/]],
  ['route metrics', 'src/pages/DeliveryMetrics.jsx', [/useCompanyStoreScope\(\)/, /filterDeliveriesByCompanyScope\(|filterRowsByCompany\(/]],
  ['admin metrics', 'src/pages/AdminMetrics.jsx', [/useCompanyStoreScope\(\)/, /companyStoreIds|activeCompanyIds/]],
  ['patients', 'src/pages/Patients.jsx', [/useCompanyStoreScope\(\)|getEffectiveCompanyIds\(\)/, /companyStoreIds|activeCompanyIds|getEffectiveCompanyIds\(/]],
  // Dec 23 2026: the Routes page.
  ['routes', 'src/pages/Deliveries.jsx', [/useCompanyStoreScope\(\)/, /filterDeliveriesByCompanyScope\(/]],
];

for (const [label, file, markers] of PAGES) {
  const src = read(file);
  markers.forEach((re, i) => {
    check(`${label} ${i === 0 ? 'resolves the sidebar company' : 'applies it to its rows'}`,
      re.test(src), `${file} no longer matches ${re}`);
  });
}

// The Routes page must not sneak back to the unscoped array on any DISPLAY path.
const routes = read('src/pages/Deliveries.jsx');
check('the routes role gate reads the scoped set',
  /if \(userHasRole\(currentUser, 'admin'\)\) return companyScopedDeliveries\.filter/.test(routes),
  'an admin gate returning allDeliveries shows every company');
check('Route Management mode reads the scoped set',
  /const source = !isDriverOverviewMode \? companyScopedDeliveries : effectiveDeliveries;/.test(routes),
  'this path reads allDeliveries directly and bypasses the role gate');
check('the Driver Overview cards read the scoped set',
  /const deliveriesToUse = companyScopedDeliveries\?\.length > 0 \? companyScopedDeliveries : \[\];/.test(routes));
check('the route lists read the scoped set',
  !/deliveries=\{[^}]*?allDeliveries\.filter\(/.test(routes),
  'a route list still slices the unscoped array');
check('the scope is applied through the shared helper, not hand-rolled',
  /filterDeliveriesByCompanyScope\(allDeliveries, companyStoreIds, activeCompanyIds\)/.test(routes),
  'company_id is authoritative and the helper is what enforces it');
// The card NUMBERS must follow the company too, not just the card list.
check('the driver card stats request carries the company',
  /base44\.functions\.invoke\('getDriverOverviewStats', \{[\s\S]{0,200}?companyIds: scopeCompanyIds\.length > 0 \? scopeCompanyIds : null/.test(routes),
  'the card list was scoped but the numbers came from an all-company backend payload');
check('the stats cache key carries the company',
  /const storeIdsHash = `\$\{storeIdKey\}\|c:\$\{scopeCompanyIds/.test(routes) &&
  /const cacheKey = `\$\{selectedOverviewYear\}-\$\{currentUser\.id\}-\$\{scopeKey\}`/.test(routes),
  'a cached all-company payload would be served for a single-company view');
check('switching company refetches the stats',
  /\}, \[isDriverOverviewMode, selectedOverviewYear, selectedCityId, currentUser\?\.id, activeCompanyIds, companyStoreIds\]\);/.test(routes),
  'without the scope in the deps the previous company\'s numbers stay');
check('switching company clears the previous numbers immediately',
  /if \(lastStatsScopeRef\.current !== scopeKey\) \{\s*\n\s*lastStatsScopeRef\.current = scopeKey;\s*\n\s*setBackendDriverStats\(null\);/.test(routes));

const statsFn = read('base44/functions/getDriverOverviewStats/entry.ts');
check('the stats backend scopes by company_id',
  /const \{ year, storeIds, companyIds, forceRefresh = false \} = await req\.json\(\);/.test(statsFn) &&
  /if \(companySet\.size > 0 && delivery\.company_id\) return companySet\.has\(String\(delivery\.company_id\)\);/.test(statsFn),
  'company_id is authoritative; store_id is only the fallback');
check('the stats backend cache key carries the company',
  /const storeIdsHash = `\$\{storeIdList\.length > 0/.test(statsFn),
  'an all-companies cache row would answer a single-company request');
check('the stats backend applies the scope to every counted delivery',
  /if \(!inScope\(delivery\)\) \{\s*\n\s*return;\s*\n\s*\}/.test(statsFn),
  'the old storeIds-only test let an admin count every company');

// Load/save paths must keep the raw table: scoping a fetch would break mutations.
check('the data load still uses the raw table',
  /const \[allDeliveries, setAllDeliveries\] = useState\(\[\]\);/.test(routes) && /await getData\('Delivery'\)/.test(routes));

console.log(`\ncheck:company-scope-pages — ${ok.length} passed, ${fail.length} failed`);
if (fail.length) { fail.forEach((f) => console.error('  FAIL ' + f)); process.exit(1); }
console.log('  Every named page follows the sidebar company, Routes included');
