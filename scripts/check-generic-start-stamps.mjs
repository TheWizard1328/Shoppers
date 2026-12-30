#!/usr/bin/env node
// Guard (owner rule Dec 30 2026): "stops are getting stamped at accept time only
// because it helps to order them after the pickup ... I also get stamped with the
// cycling route and marker plus 5 minutes ... That's all these timestamps are used
// for when accepting stops, they're not an absolute because eventually these
// delivery start times are going to become past times."
// EVERY stamp the app writes for ordering must be recorded as inferred, so it
// cannot gate a sequencer. A genuine patient/dispatcher promise stays explicit.
import fs from 'node:fs';
let pass = 0; const fails = [];
const ok = (n, c) => { c ? pass++ : fails.push(n); };
const read = (p) => fs.readFileSync(p, 'utf8');

const acceptAll = read('src/components/utils/acceptAllBatchPipeline.jsx');
const acceptOne = read('src/components/common/stopCardCompletionActions.js');
const form = read('src/components/deliveries/DeliveryFormView.jsx');
const quick = read('src/components/dashboard/handleQuickTravelModeChange.jsx');
const resolver = read('src/components/utils/cyclingAcceptAnchor.js');

// the resolver knows every generic source by name
['accept_plus_5', 'cycling_marker_accept_plus_5', 'cycling_stop_accept_plus_5', 'driving_stop_behind_loop_exit']
  .forEach((src) => ok(`resolver names ${src}`, resolver.includes(`'${src}'`)));
ok('resolver still reports the two promises', /'own_promise'/.test(resolver) && /'patient_promise'/.test(resolver));

// Accept All
ok('Accept All never stamps a generic start as a promise', !/time_window_inferred: false,/.test(acceptAll));
ok('Accept All derives the flag from the resolver', /time_window_inferred: startResolution\.source !== 'own_promise'/.test(acceptAll));

// Accept Single
ok('Accept Single records the flag', /time_window_inferred: singleStartInferred,/.test(acceptOne));
ok('Accept Single derives it from the resolver source', /_singleRes\.source !== 'own_promise' && _singleRes\.source !== 'patient_promise'/.test(acceptOne));
ok('Accept Single marks a now+5 fallback as inferred', /: !projectedDelivery\.delivery_time_start;/.test(acceptOne));

// mode switches (form, twice, and the quick toggle)
ok('the form marks a mode-switch stamp as inferred', (form.match(/updates\.time_window_inferred = true;/g) || []).length === 2);
ok('the quick toggle marks its stamp as inferred', /delivery_time_start: modeSwitchStart, time_window_inferred: true/.test(quick));
ok('the rule is documented at the stamp sites', /generic clock value/.test(form) && /never a patient promise/.test(quick));

// the sequencers must consume it
const server = read('base44/functions/rxServerRouteOptimizer/entry.ts');
const client = read('src/components/utils/clientRouteEngine.js');
const rules = read('base44/functions/rxServerRouteOptimizer/routeRules.js');
ok('the server never gates an inferred stop', /if \(!_windowIsInferred && \(stop\.isPickup !== true/.test(server));
ok('the client never gates an inferred stop', /if \(!_windowIsInferred && \(!isPickupStop/.test(client));
ok('the ladder groups inferred stops together', /if \(inferredOf\(s\)\) return 'soft';/.test(rules));

console.log(`${pass}/${pass + fails.length} assertions pass`);
if (fails.length) { console.log('FAILED:'); fails.forEach((f) => console.log(' -', f)); }
process.exit(fails.length ? 1 : 0);
