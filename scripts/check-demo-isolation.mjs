import fs from 'node:fs';

// ── the policy module itself ────────────────────────────────────────────────
const policySrc = fs.readFileSync('src/components/utils/demoEntityPolicy.js', 'utf8');
fs.writeFileSync('/tmp/policy.mjs', policySrc);
const policy = await import('/tmp/policy.mjs');

let ok = true;
const check = (name, cond, detail = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`);
  if (!cond) ok = false;
};

check('twins cover the generated tables', Object.keys(policy.DEMO_TWIN_ENTITIES).length === 5, Object.values(policy.DEMO_TWIN_ENTITIES).join(','));
// OWNER REPORT (Dec 23 2026): "I see it is showing up as RGistics data because likely
// the Demo Data has no Company ID's. We need to make sure that the Demo Data uses a
// Demo Company ID to separate it from the company data that is already in the system."
check('Company answers its own demo twin, never the real company list',
  policy.DEMO_TWIN_ENTITIES.Company === 'DemoCompany',
  String(policy.DEMO_TWIN_ENTITIES.Company));
check('payroll is hidden in demo mode', policy.isDemoHiddenEntity('Payroll'));
check('square money is hidden in demo mode', policy.isDemoHiddenEntity('SquareLedgerEntry') && policy.isDemoHiddenEntity('SquareBalancesSnapshot'));
check('documents are hidden in demo mode', policy.isDemoHiddenEntity('DriverDocument'));
check('delivery/patient/store/appuser are NOT hidden (they map to twins)', !policy.isDemoHiddenEntity('Delivery') && !policy.isDemoHiddenEntity('Patient') && !policy.isDemoHiddenEntity('Store') && !policy.isDemoHiddenEntity('AppUser'));
check('config stays available in demo mode', !policy.isDemoHiddenEntity('AppSettings') && !policy.isDemoHiddenEntity('City') && !policy.isDemoHiddenEntity('InterStoreLocation'));
check('the company table is demo-scoped in IndexedDB, not shared',
  policy.DEMO_SCOPED_IDB_STORES.has('companies'),
  [...policy.DEMO_SCOPED_IDB_STORES].join(','));
check('demo tables themselves are not hidden', !policy.isDemoHiddenEntity('DemoRoute') && !policy.isDemoHiddenEntity('DemoPatient'));

const stub = policy.buildDemoEmptyEntity('Payroll');
const list = await stub.list();
const filter = await stub.filter({ any: 1 });
const create = await stub.create({ x: 1 });
check('the hidden stand-in answers empty, never real rows', Array.isArray(list) && list.length === 0 && Array.isArray(filter) && filter.length === 0 && create === null);

// ── the IDB read filter, exercised with the real helper logic ───────────────
const dbSrc = fs.readFileSync('src/components/utils/offlineDatabase.jsx', 'utf8');
check('every array-returning IDB read goes through the mode filter',
  (dbSrc.match(/scopeRowsToMode\(/g) || []).length >= 9,
  `${(dbSrc.match(/scopeRowsToMode\(/g) || []).length} call sites`);
check('the cursor readers filter real rows out in demo mode',
  /isDemoModeActiveSync\(\) && d && d\.is_demo !== true/.test(dbSrc) &&
  /!isDemoModeActiveSync\(\) \|\| cursor\.value\?\.is_demo === true/.test(dbSrc));

// ── the entity proxy wires the policy ───────────────────────────────────────
const clientSrc = fs.readFileSync('src/api/base44Client.js', 'utf8');
check('the entity proxy hides real-only tables in demo mode', /isDemoHiddenEntity\(prop\)/.test(clientSrc) && /buildDemoEmptyEntity\(prop\)/.test(clientSrc));
check('the entity proxy still swaps the four twins', /DEMO_TWINS\[prop\]/.test(clientSrc));

// ── caches are keyed by mode ────────────────────────────────────────────────
const lfr = fs.readFileSync('src/components/utils/localFirstReads.jsx', 'utf8');
check('the entity read cache key carries the mode', /isDemoModeActiveSync\(\) \? 'demo' : 'real'/.test(lfr));
check('cache snapshots are scoped per mode', (dbSrc.match(/demo:\$\{scopeKey\}/g) || []).length === 2);

// ── the demo company: scope, generators, cleanup ────────────────────────────
// Generated rows carry the demo company id, and company_id is AUTHORITATIVE in
// filterDeliveriesByCompanyScope, so the company SCOPE itself must become the demo
// company. Otherwise the owner's real pick (RGistics) would scope the app to real
// store ids and every demo row would be filtered out.
const scopeSrc = fs.readFileSync('src/components/utils/companyScope.js', 'utf8');
check('the company scope switches to the demo company in demo mode',
  /if \(isDemoModeActiveSync\(\)\) \{\s*\n\s*return _demoCompanyIds/.test(scopeSrc) &&
  /if \(isDemoModeActiveSync\(\)\) return ensureDemoCompanyStoreScope\(\);/.test(scopeSrc),
  'without this the real company scopes the demo and blanks it');
check('a real company scope is never restored as the demo boot scope',
  /const readPersistedScope = \(\) => \{\s*\n[^}]*isDemoModeActiveSync\(\)\) return null;/.test(scopeSrc));
check('an empty demo scope means unscoped, never hide-everything',
  /storeIds: ids\.size \? ids : null/.test(scopeSrc));
check('the demo company owns its stores both ways',
  /demoCompanies\.forEach/.test(scopeSrc) && /companyIds\.has\(String\(store\.company_id/.test(scopeSrc));

for (const [label, file] of [['city', 'base44/functions/generateDemoData/entry.ts'], ['week', 'base44/functions/generateDemoWeekV2/entry.ts']]) {
  const gen = fs.readFileSync(file, 'utf8');
  check(`the ${label} generator creates a demo company`, /entities\.DemoCompany\.create\(\{/.test(gen));
  check(`the ${label} generator clears the demo company with its dataset`, /'DemoCompany'\]/.test(gen));
  check(`the ${label} generator stamps its stops with the demo company`,
    /company_id: demoCompanyId, is_demo: true/.test(gen) || /row\.company_id = demoCompanyId/.test(gen));
  check(`the ${label} generator stamps its stores and users`, (gen.match(/company_id: demoCompanyId/g) || []).length >= 2);
  check(`the ${label} generator gives the company its store ids`, /store_ids: (stores|\$\(createdStores)/.test(gen) || /store_ids: \(createdStores/.test(gen));
}

const dialogSrc = fs.readFileSync('src/components/demo/DemoModeDialog.jsx', 'utf8');
check('Clear Data wipes the demo company too', /base44\.entities\.DemoCompany\]/.test(dialogSrc));

// ── the flag is resolved before hydration ───────────────────────────────────
const dash = fs.readFileSync('src/pages/Dashboard.jsx', 'utf8');
check('the dashboard resolves demo state before it hydrates', /refreshDemoModeState\(\);\s*\n\s*\} catch/.test(dash));
const ctx = fs.readFileSync('src/components/utils/AppDataContext.jsx', 'utf8');
check('flipping demo mode re-reads the flag before refreshing', /await refreshDemoModeState\(\);\s*\n\s*\} catch \(_\) \{[^}]*\}\s*\n\s*value\.refreshData\?\.\(true\)/.test(ctx));

// ── legacy `@/entities/X` imports must reach the app client, not the plugin's ──
const viteCfg = fs.readFileSync('vite.config.js', 'utf8');
check('vite routes legacy entity imports to the app shim', /rx-legacy-entities-to-app-client/.test(viteCfg) && /legacyEntityShim\.js/.test(viteCfg));
const shim = fs.readFileSync('src/lib/legacyEntityShim.js', 'utf8');
check('the shim is built on the app client (so demo mode applies)', /from '@\/api\/base44Client'/.test(shim));
const imported = new Set();
for (const file of fs.readdirSync('src', { recursive: true })) {
  const f = String(file);
  if (!/\.(js|jsx)$/.test(f)) continue;
  const text = fs.readFileSync(`src/${f}`, 'utf8');
  for (const m of text.matchAll(/import \{\s*([^}]+?)\s*\} from '@\/entities\//g)) {
    m[1].split(',').forEach((n) => imported.add(n.trim()));
  }
}
const missing = [...imported].filter((n) => !new RegExp(`export const ${n} =`).test(shim));
check('every legacy-imported entity has a named export in the shim', missing.length === 0, missing.join(',') || `${imported.size} names`);

console.log(ok ? '\nALL DEMO ISOLATION CHECKS PASSED' : '\nFAILURES ABOVE');
process.exit(ok ? 0 : 1);
