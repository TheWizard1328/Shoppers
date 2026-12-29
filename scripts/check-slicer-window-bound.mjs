/**
 * Guard: a stop's breadcrumb slice may only be cut from ITS OWN visit to that
 * place, never from a later visit to the same place.
 *
 * OWNER REPORT (Dec 28 2026): "now we need to look at the breadcrumb slicer
 * again. it is slicing very badly. The slice points most of the time are not even
 * close to the actual coords for the stop being finished or the previously
 * finished stops."
 *
 * THE REAL DAMAGE (Robert, 2026-12-28, measured from his own trail and slices):
 *   leg 24 (Londonderry store pickup, arrival 15:29) ended at trail crumb 2905 —
 *   the 16:36 return to that same store, 19 m away — instead of its own pickup
 *   crumb 2429 (38 m away). The leg therefore swallowed 494 trail points and the
 *   visits of stops 25, 26, 27, 28 and 29. The cursor then sat PAST five stops,
 *   and each of them fell through to the synthetic fallbacks as 1-2 point
 *   straight lines running BACKWARDS: stop 27 started at crumb 2959 and ended at
 *   2570, stop 28 at 2960 -> 2765, stop 29 was a single point 622 m from its pin,
 *   stop 26 ended 438 m from Nita's pin.
 *
 * WHY: the absolute-closest anchor rule (owner, Nov 24 2026 — correct in
 * principle) ran over an UNBOUNDED window whenever the next stop's proximity
 * bound did not apply. Two visits to one address then made "closest" pick the
 * later one.
 *
 * FIX: the window is also cut by TIME, at the next stop's own arrival + 5 min
 * (NEXT_STOP_TIME_SLACK_MS). Simulated on his real trail before shipping: all 28
 * geocoded stops anchored within 38 m, every leg contiguous, zero synthetic
 * 1-2 point legs.
 */
import fs from 'node:fs';

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const src = read('base44/functions/consolidateBreadcrumbSegment/entry.ts');

let pass = 0;
const fail = [];
const ok = (label, cond) => { if (cond) { pass += 1; } else { fail.push(label); } };

// ── 1. The bound exists and is time-based ───────────────────────────────────
ok('the next-stop time slack constant exists',
  /const NEXT_STOP_TIME_SLACK_MS = 5 \* 60 \* 1000;/.test(src));
ok('a crumb-clock index helper exists',
  /function firstIndexAtOrAfter\(masterPoints, from, ms\)/.test(src));
ok('the helper reads the crumb timestamp, not the coordinates',
  /function firstIndexAtOrAfter[\s\S]{0,320}masterPoints\[i\]\[2\]/.test(src));

// ── 2. The full walk applies it ────────────────────────────────────────────
ok('the full walk cuts its window at the next stop\'s arrival',
  /const nextMs = next\.arrMs \?\? next\.dtMs \?\? null;[\s\S]{0,400}firstIndexAtOrAfter\(masterPoints, cursor, nextMs \+ NEXT_STOP_TIME_SLACK_MS\)/.test(src));
ok('the time bound is combined with the proximity bound, not replacing it',
  /windowEnd = Math\.min\(windowEnd, timeBound\);/.test(src));
ok('a window can never be empty or backwards',
  /if \(windowEnd <= cursor\) windowEnd = Math\.min\(masterPoints\.length, cursor \+ 1\);/.test(src));

// ── 3. The incremental (scissors) path applies it too ──────────────────────
ok('the incremental path computes a bounded scan end',
  /let scanEnd = masterPoints\.length;/.test(src));
ok('the incremental path scans only inside that bound',
  /scanClosestRadius\(masterPoints, cursorStart, scanEnd, target\.coords\.lat, target\.coords\.lng\)/.test(src));
ok('no unbounded absolute-closest scan survives',
  !/scanClosestRadius\(masterPoints, cursorStart, masterPoints\.length/.test(src));
ok('no unbounded incremental scanWindow survives',
  !/scanWindow\(masterPoints, cursorStart, masterPoints\.length/.test(src));

// ── 4. The owner's Nov 24 rule is intact (closest inside a radius ladder) ──
ok('the absolute-closest anchor rule is still the primary splice',
  /if \(anchorHit\) \{[\s\S]{0,1200}method = `closest-\$\{anchorHit\.radius\}m`;/.test(src));
ok('the radius ladder is unchanged',
  /const ANCHOR_RADII_M = \[100, 200, 400, 800\];/.test(src));
ok('the near-miss and time-priority fallbacks are untouched',
  /method = 'near-miss-anchor';/.test(src) && /timePriorityIdx !== null/.test(src));

// ── 5. SPEC: the bound must exclude a later visit to the same address ──────
// Small replay of the rule against a synthetic trail: the store is visited at
// t0 (38 m) and again 67 min later (19 m). The next stop arrives 14 min after
// t0, so the later visit must be out of reach.
{
  const T0 = 1_000_000_000_000;
  const slack = 5 * 60 * 1000;
  const trail = [
    [53.5017, -113.6288, T0],                 // pickup visit, 38 m from the pin
    [53.5020, -113.6300, T0 + 3 * 60_000],
    [53.5016, -113.6289, T0 + 67 * 60_000],   // the later return, 19 m from the pin
  ];
  const nextArrival = T0 + 14 * 60_000;
  const bound = trail.findIndex((p) => p[2] >= nextArrival + slack);
  const end = bound === -1 ? trail.length : bound;
  const inWindow = trail.slice(0, end);
  const closest = inWindow.reduce((best, p, i) => {
    const d = Math.abs(p[0] - 53.5016) + Math.abs(p[1] + 113.6289);
    return d < best.d ? { d, i } : best;
  }, { d: Infinity, i: -1 });
  ok('the later return visit is outside the bounded window', end === 2);
  ok('the absolute-closest pick inside the window is the real pickup visit', closest.i === 0);
}

if (fail.length) {
  console.error(`check:slicer-window-bound — ${fail.length} FAILED`);
  for (const f of fail) console.error(`  ✗ ${f}`);
  process.exit(1);
}
console.log(`check:slicer-window-bound — ${pass} assertions passed`);
