// check:engine-display-single-source
//
// OWNER REPORT (Dec 29 2026): tap and hold on the manual route optimization FAB
// "says the wrong mode when it switches to each mode". His video showed the badge
// on S while the bubble read "AI model ON". The badge, the button colour and the
// bubble's colour came from a per-component hook that only caught up on a 30 s
// poll, while the bubble's words came from the cycle's return value.
//
// This guard pins the cure: ONE shared store, the cycle publishes the engine it
// WROTE, the hook listens for it, the bubble carries its own engine, and a second
// hold cannot race the first.
import fs from 'node:fs';

let failed = 0;
const ok = (name, cond) => {
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${name}`);
  if (!cond) failed += 1;
};
const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

const mod = read('src/components/utils/serverOptimizationMode.js');
const fab = read('src/components/dashboard/RouteActionButtons.jsx');

ok('one module-level engine store exists', /let _engineStore = \{ mode: 'client', writtenAt: 0 \};/.test(mod));
ok('the store has a publish function with a stale-write guard',
  /const _publishEngine = \(mode, writtenAt = 0\) => \{[\s\S]*?writtenAt < _engineStore\.writtenAt\) return;/.test(mod));
ok('a synchronous reader of the displayed engine is exported', /export const getDisplayedOptimizationEngine = \(\) => _engineStore\.mode;/.test(mod));
ok('the hook starts from the shared store, not a fixed client', /const \[mode, setMode\] = useState\(_engineStore\.mode\);/.test(mod));
ok('the hook subscribes to the store', /_engineListeners\.add\(listener\);/.test(mod) && /_engineListeners\.delete\(listener\);/.test(mod));
ok('the hook LISTENS for optimizationEngineChanged (it had no listener before)',
  /addEventListener\('optimizationEngineChanged', onEngineChanged\)/.test(mod)
  && /removeEventListener\('optimizationEngineChanged', onEngineChanged\)/.test(mod));
// five call sites: the writer + poll + settings-saved + websocket echo + the cycle event
ok('every refresh path publishes through the store', (mod.match(/_publishEngine\(/g) || []).length === 5
  && /_publishEngine\(active, startedAt\)/.test(mod)
  && /_publishEngine\(freshMode, startedAt\)/.test(mod)
  && /_publishEngine\(m, startedAt\)/.test(mod)
  && /if \(m\) _publishEngine\(m, Date\.now\(\)\)/.test(mod));
ok('no refresh path calls the old per-component setMode with a polled value',
  !/if \(!cancelled\) setMode\(active\);/.test(mod) && !/if \(!cancelled\) setMode\(freshMode\);/.test(mod));

// The writer publishes what it WROTE, not a re-read that a weak connection turns into 'client'.
ok('the writer publishes the engine it wrote', /const resolved = next;[\s\S]*?_publishEngine\(next, Date\.now\(\)\);/.test(mod));
ok('the writer no longer re-resolves through the weak-network path',
  !/const resolved = await forceResolveOptimizationMode\(user\);/.test(mod));
ok('the weak-network short-circuit still exists for routing (only the DISPLAY write changed)',
  /if \(getWeakNetworkReason\(\)\) return 'client';/.test(mod));

// Single flight.
ok('the cycle is single-flight', /let _cycleInFlight = null;/.test(mod) && /if \(_cycleInFlight\) return _cycleInFlight;/.test(mod));
ok('the in-flight latch is always released', /finally \{\s*_cycleInFlight = null;/.test(mod));
ok('the cycle order is still client -> server -> ai', /OPTIMIZATION_ENGINES = \['client', 'server', 'ai'\];/.test(mod));
ok('the cycle stays owner-gated', /if \(!user \|\| !isAppOwner\(user\)\) return null;\n  \/\/ Single flight/.test(mod));

// The FAB.
ok('the bubble carries the engine it names', /setHoldBalloon\(\{ text, tone, engine \}\);/.test(fab));
ok('the done bubble is shown with the returned engine', /showHoldBalloon\(holdLabel, 'done', 2600, mode\);/.test(fab));
ok('the bubble colour comes from the engine it names', /\(holdBalloon\.engine \|\| optimizationEngineMode\) === 'ai'/.test(fab));
ok('the bubble words still come from the returned engine', /const holdLabel = mode === 'ai' \? 'AI model ON'/.test(fab));

// Behavioural check on the pure cycle order and the stale-write rule, replicated
// from the module so a refactor of either breaks this guard.
const ENGINES = ['client', 'server', 'ai'];
const next = (cur) => ENGINES[(ENGINES.indexOf(cur) + 1) % ENGINES.length];
ok('client -> server', next('client') === 'server');
ok('server -> ai', next('server') === 'ai');
ok('ai -> client', next('ai') === 'client');

let store = { mode: 'client', writtenAt: 0 };
const publish = (mode, at = 0) => {
  if (!ENGINES.includes(mode)) return;
  if (at && at < store.writtenAt) return;
  store = { mode, writtenAt: at || store.writtenAt };
};
publish('ai', 1000);
publish('server', 900); // a poll that STARTED before the write must lose
ok('a poll that started before a local write cannot undo it', store.mode === 'ai');
publish('client', 1100);
ok('a later write wins', store.mode === 'client');

if (failed) {
  console.error(`\ncheck:engine-display-single-source — ${failed} FAILED`);
  process.exit(1);
}
console.log('\ncheck:engine-display-single-source — all passed');
