#!/usr/bin/env node
// Guard (owner rule Dec 30 2026): a delivery start time the APP stamped
// (time_window_inferred) is initial ordering, never an absolute constraint.
// It must not gate the sequencer in either engine, must not switch the HERE
// request into window mode, and must not form its own time band.
import fs from 'node:fs';
const client = fs.readFileSync('src/components/utils/clientRouteEngine.js', 'utf8');
const server = fs.readFileSync('base44/functions/rxServerRouteOptimizer/entry.ts', 'utf8');
const payload = fs.readFileSync('src/components/utils/serverOptimizationMode.js', 'utf8');
const rules = fs.readFileSync('base44/functions/rxServerRouteOptimizer/routeRules.js', 'utf8');
let pass = 0; const fails = [];
const ok = (n, c) => { c ? pass++ : fails.push(n); };

ok('the server payload carries the inferred flag', /windowInferred: d\.time_window_inferred === true/.test(payload));
ok('the server never gates an inferred stop', /if \(!_windowIsInferred && \(stop\.isPickup !== true/.test(server));
ok('the client never gates an inferred stop', /if \(!_windowIsInferred && \(!isPickupStop/.test(client));
ok('the client reads the flag from both shapes', /stop\?\.delivery\?\.time_window_inferred === true\s*\n\s*\|\| stop\?\.time_window_inferred === true/.test(client));
ok('the server only enters window mode for a real window', /const includeTimeWindows = routeStops\.some\(\(s\) => s\.windowStart[\s\S]{0,220}s\.windowInferred !== true\);/.test(server));
ok('the client only enters window mode for a real window', /includeTimeWindows: \(seqStops \|\| \[\]\)\.some\(/.test(client));
ok('the client no longer hardcodes window mode on', !/currentMinutes, includeTimeWindows: true,/.test(client));
ok('the ladder reads the inferred flag', /inferredOf = \(s\) => s\?\.windowInferred === true \|\| s\?\.time_window_inferred === true/.test(rules));
ok('an inferred stop forms one distance-ordered group', /if \(inferredOf\(s\)\) return 'soft';/.test(rules));
ok('the owner reason is documented in both engines', /just initial ordering/.test(client) && /just initial ordering/.test(server));

console.log(`${pass}/${pass + fails.length} assertions pass`);
if (fails.length) { console.log('FAILED:'); fails.forEach((f) => console.log(' -', f)); }
process.exit(fails.length ? 1 : 0);
