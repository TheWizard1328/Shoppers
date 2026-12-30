#!/usr/bin/env node
// Guard: the SHADOW Square balances page must never publish into the shared
// caches the live Balances page reads (owner request Dec 30 2026).
import fs from 'fs';
const read = (p) => fs.readFileSync(p, 'utf8');
const code = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log(`  ok  ${name}`); } else { fail++; console.log(`  FAIL ${name}`); } };

const view = code(read('src/components/square/SquareBalancesView.jsx'));
const page = read('src/pages/SquareBalancesShadow.jsx');
const cfg = read('src/pages.config.js');
const side = read('src/components/layout/AppSidebar.jsx');

ok('the view takes a shadowMode flag', /export default function SquareBalancesView\(\{ currentUser, visibleLocationIds = null, shadowMode = false \}\)/.test(view));
const publishes = [
  ['rows snapshot', /if \(!shadowMode\) persistRowsToSnapshot\(codCollectedTodayRef\.current \|\| \{\}, out\);/],
  ['catalogue snapshot', /if \(!shadowMode\) persistRowsToSnapshot\(out, catalogUncollectedByLocRef\.current \|\| \{\}\);/],
  ['summary snapshot (seed)', /if \(!shadowMode\) mergeRowsIntoSummarySnapshot\(currentUser\?\.id \|\| null, snap\)/],
  ['summary snapshot (merge)', /if \(!shadowMode\) mergeRowsIntoSummarySnapshot\(currentUser\?\.id \|\| null, \{/],
  ['balances publish', /if \(!shadowMode\) publishFromBalancesPage\(snap,/],
];
for (const [name, re] of publishes) ok(`shadowMode gates the ${name}`, re.test(view));
ok('no unguarded persistRowsToSnapshot call remains', (view.match(/(?<!shadowMode\) )persistRowsToSnapshot\(/g) || []).length === 0);
ok('no unguarded publishFromBalancesPage call remains', (view.match(/(?<!shadowMode\) )publishFromBalancesPage\(/g) || []).length === 0);

ok('the shadow page renders the SAME view', /<SquareBalancesView currentUser=\{currentUser\} visibleLocationIds=\{null\} shadowMode \/>/.test(page));
const live = read('src/pages/SquareBalances.jsx');
ok('the shadow page uses the live page\'s centred max-w-7xl column', /flex-1 overflow-y-auto mx-auto w-full px-4 py-4 max-w-7xl/.test(page) && /flex-1 overflow-y-auto mx-auto w-full px-4 py-4 max-w-7xl/.test(live));
ok('the shadow page carries the same title row and refund badge', /<DispatcherRefundBanner/.test(page) && /text-2xl font-bold/.test(page));
ok('the shadow page is App Owner / admin only', /isAppOwner\(currentUser\) \|\| userHasRole\(currentUser, "admin"\)/.test(page));
ok('the shadow page is registered', /const SquareBalancesShadow = lazy\(\(\) => import\('\.\/pages\/SquareBalancesShadow'\)\);/.test(cfg) && /"SquareBalancesShadow": SquareBalancesShadow,/.test(cfg));
ok('the sidebar link exists', /createPageUrl\('SquareBalancesShadow'\)/.test(side));
ok('the sidebar link is App Owner only', /\{isAppOwner\(currentUser\) && \(\(\) => \{\s*\n\s*const shadowActive = currentPageName === 'SquareBalancesShadow';/.test(side));
ok('the sidebar link sits under the live link', side.indexOf("createPageUrl('SquareBalancesShadow')") > side.indexOf("data-square-balances-link"));

console.log(`\n${pass}/${pass + fail} assertions pass`);
process.exit(fail ? 1 : 0);
