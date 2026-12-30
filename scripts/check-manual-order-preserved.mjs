// Guard: a manual drag-reorder must survive the apply, and opening the panel must
// collapse the stats card.
// Owner report Dec 28 2026: "I set the order I want and then as soon as I hit
// re-optimize it suddenly optimizes them in a different order than the ones I set."
import fs from 'node:fs';
const engine = fs.readFileSync('src/components/utils/clientRouteEngine.js', 'utf8');
const coord = fs.readFileSync('src/components/utils/routeOptimizationCoordinator.jsx', 'utf8');
const dialogs = fs.readFileSync('src/components/dashboard/DashboardDialogs.jsx', 'utf8');
const stats = fs.readFileSync('src/components/dashboard/StatsPanel.jsx', 'utf8');
const som = fs.readFileSync('src/components/utils/stopOrderManager.jsx', 'utf8');
const repLine = fs.readFileSync('src/components/utils/repolylineActiveRoute.js', 'utf8');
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

// ── second pass (Dec 28 2026): the first fix gated ONE of five re-sequencers ──
ok('the repair block honours skipOrderingPasses', /if \(routeStops\.length > 1 && !skipOrderingPasses\) \{/.test(engine));
ok('the pickup-before-pending enforcer honours it', /if \(!skipOrderingPasses\) \{\s*const _beforeIds = routeStops\.map/.test(engine));
ok('stopOrderManager takes a preserveOrder argument', /providedDeliveries = null, preserveOrder = false\)/.test(som));
ok('preserveOrder skips the pickup-before-pending re-assert', /if \(preserveOrder\) throw new Error\('preserveOrder'\)/.test(som));
ok('preserveOrder skips the active-first regroup', /preserveOrder \? \[\.\.\.sortedIncomplete\]/.test(som));
ok('the coordinator passes preserveOrder to the renumber', /freshDeliveries, skipOrderingPasses === true\)/.test(coord));
ok('a manual run does not split pending into a tail', /_sequencedPending = skipOrderingPasses === true\s*\?\s*\[\]/.test(coord));
ok('the Adjust button collapses the stats card itself', /setIsExpanded\(false\);\s*setShowQuickAdjustments\(true\);/.test(stats));

ok('a manual order never takes the server/AI route', /!forceClientEngine\s*&&\s*skipOrderingPasses !== true/.test(coord));
ok('the server answer is not re-sequenced by the client rules for a manual run (it never reaches that path)',
  /skipOrderingPasses !== true/.test(coord));


// ── polyline-only apply (owner directive Dec 28 2026) ──
ok('polylineOnly is a coordinator parameter', /polylineOnly = false,/.test(coord));
ok('the server/AI engine never runs for a polyline-only apply', /&& polylineOnly !== true\s*\n/.test(coord));
ok('the client engine never runs for a polyline-only apply', /if \(!engineResult && polylineOnly !== true\)/.test(coord));
ok('a polyline-only apply hands the write path an empty batch so the repolyline runs', /writeBatch: \[\],\s*\n\s*polylineOnly: true,/.test(coord));
ok('the Quick Adjustments apply requests polylineOnly', /polylineOnly: true,/.test(dialogs));
ok('the repolyline chains in stop_order', /sort\(\(a, b\) => \(Number\(a\.stop_order\)/.test(repLine));

// A POLYLINE-ONLY APPLY MUST NOT DIE ON THE ENGINE GATE (owner report Dec 30 2026:
// "i just did a manual route reorder and the order is correct but the polyline did
// not get redrawn to the new order"). His device logged
// "[RouteOptimization] admin_reset_polylines — engine FAILED: unknown": polylineOnly
// skips the client engine by design, so engineResult was undefined and the success
// gate fired before the synthetic result was built, returning early with no redraw.
const iPoly = coord.indexOf('if (polylineOnly === true) {');
const iGate = coord.indexOf('if (!engineResult?.success) {');
ok('the polyline-only result is built before the engine success gate', iPoly > 0 && iGate > 0 && iPoly < iGate);
ok('the polyline-only result declares success', /if \(polylineOnly === true\) \{[\s\S]{0,900}?success: true,/.test(coord));
ok('the redraw receives the resolved deliveries', /deliveries: _flagNormalizedDeliveries,/.test(coord));
ok('no engine leg-count gate survives before the redraw', !/_enginePolyLegs\s*>\s*0/.test(coord));

console.log('');
if (fails.length) { console.log(`check:manual-order-preserved — ${pass} passed, ${fails.length} failed`); fails.forEach((f) => console.log(`  FAIL ${f}`)); process.exit(1); }
console.log(`check:manual-order-preserved — ${pass} passed, 0 failed`);
console.log('  A manual order survives Apply, and Adjust collapses the stats card');
