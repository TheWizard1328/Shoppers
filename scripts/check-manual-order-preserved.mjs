// Guard: a manual drag-reorder must survive the apply, and opening the panel must
// collapse the stats card.
// Owner report Dec 28 2026: "I set the order I want and then as soon as I hit
// re-optimize it suddenly optimizes them in a different order than the ones I set."
import fs from 'node:fs';
const engine = fs.readFileSync('src/components/utils/clientRouteEngine.js', 'utf8');
const coord = fs.readFileSync('src/components/utils/routeOptimizationCoordinator.jsx', 'utf8');
const dialogs = fs.readFileSync('src/components/dashboard/DashboardDialogs.jsx', 'utf8');
const stats = fs.readFileSync('src/components/dashboard/StatsPanel.jsx', 'utf8');
let pass = 0; const fails = [];
const ok = (n, c) => { c ? pass++ : fails.push(n); };

ok('engine accepts skipOrderingPasses, defaulting off', /skipOrderingPasses = false,/.test(engine));
ok('the shared pipeline is gated on it',
  /activeStops = skipOrderingPasses \? activeStops : sharedRunOrderingPasses\(/.test(engine));
ok('the skip is logged so it is visible in a device log',
  /shared ordering passes SKIPPED: manual order kept as given/.test(engine));
ok('coordinator accepts skipOrderingPasses', /skipOrderingPasses = false,/.test(coord));
ok('coordinator forwards it to the engine at both call sites',
  (coord.match(/^\s+skipOrderingPasses,$/gm) || []).length >= 2);
ok('the manual apply is polyline-only',
  /skipOrderingPasses: true,/.test(dialogs) && /preserveExistingOrder: true,/.test(dialogs));
ok('opening the panel collapses the stats card',
  /dispatchEvent\(new CustomEvent\('collapseStatsCard'\)\)/.test(dialogs));
ok('StatsPanel actually listens for that event',
  /addEventListener\('collapseStatsCard'/.test(stats));

console.log('');
if (fails.length) { console.log(`check:manual-order-preserved — ${pass} passed, ${fails.length} failed`); fails.forEach((f) => console.log(`  FAIL ${f}`)); process.exit(1); }
console.log(`check:manual-order-preserved — ${pass} passed, 0 failed`);
console.log('  A manual order survives Apply, and Adjust collapses the stats card');
