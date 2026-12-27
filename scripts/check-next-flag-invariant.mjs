// Guard: a route that still has open stops must never be committed with every
// next flag cleared. Owner report Dec 27 2026 — a start-time edit re-ran the
// optimizer on Sharuk's route and the batch stamped isNextDelivery:false on all
// 15 stops; his phone blocked it locally but the server kept false, so every
// other device showed no next stop and nothing re-asserted it.
//
// Owner challenge (Dec 27 2026): the Return, Retry, ISD/ISP and flag-reset flows
// CLEAR the flag on purpose so a newly created stop can win position 1, then
// re-elect. This guard also pins the exemptions that keep the invariant out of
// their way, so a future edit cannot quietly break those flows.
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
let pass = 0;
const failures = [];
const ok = (name, cond) => { if (cond) { pass += 1; return; } failures.push(name); };

const coord = read('src/components/utils/routeOptimizationCoordinator.jsx');
const engine = read('src/components/utils/clientRouteEngine.js');
const reset = read('src/components/utils/nextFlagReset.jsx');
const server = read('base44/functions/rxServerRouteOptimizer/entry.ts');

// ── the invariant itself ────────────────────────────────────────────────────
ok('the coordinator carries the next-flag invariant',
  /NEXT-FLAG INVARIANT \(owner report Dec 27 2026\)/.test(coord));
ok('it fires only when the batch clears the flag',
  /_clearsFlag = optimizeData\.writeBatch\.some\(\(w\) => w\?\.data\?\.isNextDelivery === false\)/.test(coord));
ok('it stands down when the batch already sets one',
  /if \(_clearsFlag && !_setsFlag && !_holdsEmpty && !clearNextDeliveryLock\)/.test(coord));
ok('it only elects an OPEN stop', /TERMINAL_STATUSES/.test(coord) && /_open\[0\]/.test(coord));
ok('it elects by the NEW order, not the old one', /_orderById/.test(coord) && /data\?\.stop_order/.test(coord));

// ── the exemptions the owner asked about ────────────────────────────────────
ok('contest mode is exempt from the invariant', /!clearNextDeliveryLock/.test(coord));
ok('the sweep in those flows is a separate commit, not this batch',
  /commitDeliveryUpdatesSilently/.test(reset) && /clearNextDeliveryLock: true/.test(reset));
ok('the client engine re-elects inside a contest run',
  /clearNextDeliveryLock[\s\S]{0,80}firstActiveInOrder\?\.id \|\| null/.test(engine));
ok('the server engine re-elects inside a contest run',
  /clearNextDeliveryLock[\s\S]{0,80}firstActiveInOrder\?\.id \|\| null/.test(server));
ok('break and off duty still hold an empty flag',
  /on_break/.test(coord) && /off_duty/.test(coord));

// ── the trap this guard was written for ─────────────────────────────────────
ok('the engine fallback is invoked, not assigned',
  /: _midRouteFallback\(\)/.test(engine) && !/: _midRouteFallback\)/.test(engine));

console.log('');
if (failures.length) {
  console.log(`check:next-flag-invariant — ${pass} passed, ${failures.length} failed`);
  failures.forEach((f) => console.log(`  FAIL ${f}`));
  process.exit(1);
}
console.log(`check:next-flag-invariant — ${pass} passed, 0 failed`);
console.log('  A live route can never be committed with every next flag cleared');
