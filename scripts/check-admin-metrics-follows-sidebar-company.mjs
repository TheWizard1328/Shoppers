#!/usr/bin/env node
// OWNER (Jan 1 2027): "the Admin Metrics does not need the Company filter and
// should use the company selection from the side bar selection."
import fs from 'node:fs';
const page = fs.readFileSync('src/pages/AdminMetrics.jsx', 'utf8');
let fail = 0;
const ok = (c, l) => { console.log(`  ${c ? 'ok  ' : 'FAIL'} ${l}`); if (!c) fail++; };

ok(!/CompanyFilterSelect/.test(page), 'the page no longer renders its own company filter');
ok(!/from '@\/components\/common\/CompanyFilterSelect'/.test(page), 'and no longer imports it');
ok(/useCompanyStoreScope\(\)/.test(page), 'it still resolves the shared company scope');
ok(/const \{ storeIds: companyStoreIds, companyIds: activeCompanyIds \} = useCompanyStoreScope\(\);/.test(page),
  'the scope comes from the shared sidebar selection');
ok(/const companyScopeStoreIds = useMemo\(\(\) => \{/.test(page), 'a company store set is derived');
ok(/scopeMetricsToStores\(rawMetricsData, companyScopeStoreIds/.test(page), 'every metric is narrowed through it');
ok(/companyStoreSet \|\| \(storeFilterActive/.test(page) || /companyScopeStoreIds \|\| \(storeFilterActive/.test(page),
  'company scope wins over the manual store filter');

console.log(`\ncheck:admin-metrics-follows-sidebar-company — ${fail ? `${fail} failed` : 'all passed'}`);
process.exit(fail ? 1 : 0);
