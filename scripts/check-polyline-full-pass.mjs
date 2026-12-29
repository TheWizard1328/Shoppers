/**
 * Guard: polyline generation is COMPLETE, UNCONDITIONAL and never reuses stored legs.
 *
 * OWNER DIRECTIVE (Dec 28 2026): "when polylines are generated they need to be
 * generated completely from the first active stop through to the last active stop
 * no skipping and no checking to see if there is already an encoded polyline no
 * checking to see if that encoded polyline matches in any way to the one that was
 * just generated and in one pass unless there's a cycling loop present then it's
 * two passes for the polyline generator."
 *
 * The failure this locks out: a PARTIAL chain reading as covered. The coordinator
 * counted the legs the engine had produced and, if there were any, skipped the
 * full pass — so the cycling two-pass draw (or a provider hiccup mid-chain) left
 * later stops holding an old leg anchored at a stop that was no longer their
 * predecessor, and nothing ever redrew them (Robert, Dec 28: the Cycling Route
 * Start marker kept a 28.52 km leg drawn from the store).
 */
import fs from 'node:fs';

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
let pass = 0;
const fail = [];
const ok = (name, cond) => { if (cond) pass += 1; else fail.push(name); };

const coord = read('src/components/utils/routeOptimizationCoordinator.jsx');
const repoly = read('src/components/utils/repolylineActiveRoute.js');
const gen = read('src/components/utils/routePolylineGenerator.js');

// ── 1. The coordinator always runs the full pass ─────────────────────────────
ok('coordinator calls repolylineActiveRoute', /await repolylineActiveRoute\(/.test(coord));
ok('coordinator has NO engine-legs coverage gate', !/_enginePolyLegs\s*>/.test(coord));
ok('coordinator does not gate the pass on existing geometry',
  !/if\s*\(\s*[^)]*encoded_polyline[^)]*\)\s*\{\s*(?:const \{[^}]*repolylineActiveRoute|await import\('\.\/repolylineActiveRoute'\))/.test(coord));
ok('coordinator documents the always-full rule', /ALWAYS FULL REPOLYLINE/.test(coord));

// The call must not sit inside a branch that depends on produced legs: find the
// import of repolylineActiveRoute and walk back to the nearest if/else chain.
{
  const at = coord.indexOf("await import('./repolylineActiveRoute')");
  ok('repolyline import exists', at > -1);
  const before = coord.slice(Math.max(0, at - 4000), at);
  // the nearest control statement guarding it must be a try, not an if on leg count
  const lastGuard = before.match(/(?:^|\n)\s*(if|else if|else|try)\b[^\n]*/g) || [];
  const last = (lastGuard[lastGuard.length - 1] || '').trim();
  ok('full pass is not behind an if/else on coverage', /^try\b/.test(last) || last === '');
}

// ── 2. repolylineActiveRoute: whole active set, no reuse, no staleness test ──
ok('repolyline chains every active stop in stop_order',
  /ACTIVE_STATUSES\.has\(String\(d\.status \|\| ''\)\.toLowerCase\(\)\)\)\s*\n\s*\.sort\(\(a, b\) => \(Number\(a\.stop_order\)/.test(repoly));
ok('repolyline has no stamp-staleness skip', !/isLegOrderStampStale/.test(repoly));
ok('repolyline never skips a stop that already has a leg',
  !/encoded_polyline[\s\S]{0,120}continue;/.test(repoly));
ok('repolyline never compares new geometry with stored geometry',
  !/encoded_polyline\s*===|encoded_polyline\s*!==/.test(repoly));
ok('repolyline redraws every chained stop (legPatch per stop)', /const _legPatch = \(delivery, seg, encoded\)/.test(repoly));
ok('repolyline groups by transport mode (one pass per mode)', /const _modeOf = \(c\) =>/.test(repoly));
ok('repolyline documents the one-chained-request rule', /ONE CHAINED REQUEST FOR THE WHOLE ACTIVE SET/.test(repoly));

// ── 3. The generator itself never reuses stored geometry ────────────────────
ok('generator keeps ALWAYS REGENERATE policy', /ALWAYS REGENERATE/.test(gen));
ok('generator polyTargets is the full target list', /const polyTargets = stopsToPolyline;/.test(gen));
ok('generator has no order-unchanged short-circuit', !/orderUnchangedForPolylines\s*&&/.test(gen));

// ── 4. The stored-leg reuse helper must not be wired into generation ────────
ok('isLegOrderStampStale is not used to skip generation', !/isLegOrderStampStale\(/.test(gen) || /export const isLegOrderStampStale/.test(gen));

// ── 5. THREE SEQUENCERS, ONE GENERATOR (owner directive Dec 28 2026) ─────────
// "there are three separate route sequencers, one for the client side one for
// the server side and one for the AI optimizer but all of them call a single
// polyline generator."
const entry = read('base44/functions/rxServerRouteOptimizer/entry.ts');
const serverMode = read('src/components/utils/serverOptimizationMode.js');
const engine = read('src/components/utils/clientRouteEngine.js');

ok('three sequencers exist: client engine', /export async function optimizeRouteClientSide/.test(engine));
ok('three sequencers exist: server engine', /rxServerRouteOptimizer/.test(entry));
ok('three sequencers exist: AI branch on the same server call', /optimizationEngine = .*'ai'/.test(serverMode));
ok('server sequencer can defer its geometry to the client', /_deferGeometryToClient/.test(entry));
ok('server sequencer honours the request flag', /deferPolylineToClient/.test(entry));
ok('server sequencer does not write legs when deferring',
  /\.\.\.\(!_deferGeometryToClient && !isPending && !isCoLocated && seg\?\.encoded_polyline/.test(entry));
ok('server sequencer never clears a leg when deferring',
  /\.\.\.\(!_deferGeometryToClient && !isNextStop/.test(entry));
ok('client asks the server engines to defer', /request\.deferPolylineToClient = true/.test(serverMode));
ok('client sequencer defers its own drawing pass', /deferPolylinePasses/.test(engine));
ok('coordinator passes deferPolylinePasses to the client engine', /deferPolylinePasses: true/.test(coord));
ok('only ONE module generates legs for the map',
  /generateRoutePolylines/.test(gen) && !/export (async )?function drawFullActiveChain/.test(repoly));

if (fail.length) {
  console.error(`\ncheck-polyline-full-pass FAILED (${fail.length}):`);
  fail.forEach((f) => console.error('  ✗', f));
  process.exit(1);
}
console.log(`check-polyline-full-pass: ${pass} assertions passed`);
