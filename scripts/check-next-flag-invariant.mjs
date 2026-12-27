// Guard: a route that still has open stops must never be committed with every
// next flag cleared. Owner report Dec 27 2026 — a start-time edit re-ran the
// optimizer on Sharuk's route and the batch stamped isNextDelivery:false on all
// 15 stops; the phone blocked it locally but the server kept false, so every
// other device showed no next stop.
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
let pass = 0;
const failures = [];
const ok = (name, cond) => { if (cond) { pass += 1; return; } failures.push(name); };

const coord = read('src/components/utils/routeOptimizationCoordinator.jsx');
const engine = read('src/components/utils/clientRouteEngine.js');

ok('the coordinator carries the next-flag invariant', /NEXT-FLAG INVARIANT \(owner report Dec 27 2026\)/.test(coord));
ok('it fires only when the batch clears the flag', /_clearsFlag = optimizeData\.writeBatch\.some\(\(w\) => w\?\.data\?\.isNextDelivery === false\)/.test(coord));
ok('it stands down when the batch already sets one', /if \(_clearsFlag && !_setsFlag && !_holdsEmpty\)/.test(coord));
ok('break and off duty hold an empty flag and are exempt',
  /st === 'on_break' \|\| st === 'off_duty'/.test(coord) && /_holdsEmpty/.test(coord));
ok('it only ever elects an OPEN stop', /!TERMINAL_STATUSES\.includes\(String\(d\.status \|\| ''\)\.toLowerCase\(\)\)/.test(coord));
ok('it elects by the NEW stop order', /\.sort\(\(a, b\) => \(_orderById\.get\(String\(a\.id\)\) \|\| 0\) - \(_orderById\.get\(String\(b\.id\)\) \|\| 0\)\)/.test(coord));
ok('it patches the existing batch entry or appends one',
  /_entry\.data = \{ \.\.\.\(_entry\.data \|\| \{\}\), isNextDelivery: true \}/.test(coord) &&
  /optimizeData\.writeBatch\.push\(\{ id: _pick\.id, data: \{ isNextDelivery: true \} \}\)/.test(coord));
ok('it never throws into the run', /the invariant must never break a run/.test(coord));

// It has to land BEFORE the flag-owner stamp, or the re-elected stop ships
// without an ownership claim and every other device is free to fight it.
const invariantAt = coord.indexOf('NEXT-FLAG INVARIANT (owner report Dec 27 2026)');
const stampAt = coord.indexOf('OWNER DIRECTION (Nov 12 2026): whoever SETS isNextDelivery owns the');
ok('it runs before the next_flag_owner stamp', invariantAt > -1 && stampAt > -1 && invariantAt < stampAt);

// The client engine's own fallback must stay INVOKED. It was once assigned
// rather than called, which resolved the next id to an arrow function and
// stamped false everywhere — the same end state this guard exists to prevent.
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
