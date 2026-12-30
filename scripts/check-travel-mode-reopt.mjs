#!/usr/bin/env node
// Guard: a travel-mode toggle on a stop card must re-optimize and regenerate the
// polylines (owner report Dec 30 2026: stop #15 kept its position, nothing ran).
import fs from 'node:fs';
const src = fs.readFileSync('src/components/dashboard/handleQuickTravelModeChange.jsx', 'utf8');
let pass = 0; const fails = [];
const ok = (n, c) => { c ? pass++ : fails.push(n); };

ok('the toggle still runs the optimizer', /await performRouteOptimization\(\{/.test(src));
ok('the toggle no longer pins the order', !/preserveExistingOrder:\s*true/.test(src));
ok('the reason is documented', /HERE sequencing SKIPPED: preserveExistingOrder/.test(src));
ok('it runs the normal engine path', /source: 'travel_mode_toggle'/.test(src));
ok('it can run while the driver is not on duty', /bypassDriverStatus: true/.test(src));
ok('the new mode is in the set handed to the engine', /transport_mode: newMode, finished_leg_transport_mode: newMode \}/.test(src));
ok('the record is written before optimizing', /await updateDeliveryLocal\(delivery\.id, \{/.test(src));

console.log(`${pass}/${pass + fails.length} assertions pass`);
if (fails.length) { console.log('FAILED:'); fails.forEach((f) => console.log(' -', f)); }
process.exit(fails.length ? 1 : 0);
