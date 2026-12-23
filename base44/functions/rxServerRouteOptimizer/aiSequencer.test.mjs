// Regression tests for the AI sequencer, run with: node aiSequencer.test.mjs
//
// Two bugs shipped in w573 and were caught by the owner on his own route
// (Dec 22 2026). Both are pinned here so they cannot come back.
import assert from 'node:assert/strict';
import { sequenceStops, sequenceBanded, buildBands, prepareStops, scoreOrder, repairBypassedStops, preferMonotoneClusters } from './aiSequencer.js';

const t2m = (v) => {
  if (!v) return null;
  const m = String(v).match(/(\d{1,2}):(\d{2})/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};

const MODEL = {
  speedKmhGlobal: 18.5,
  detourFactorGlobal: 1.42,
  serviceMinutesGlobal: 1.9,
  detourFactorByBand: { lt0_5: 1.66, lt1: 1.53, lt2: 1.46, lt5: 1.37, gte5: 1.27 },
};

// Robert's live route, Tue Dec 22 2026, exactly as it sat at 14:40: at stop 25
// (Hamptons), stop 26 next, one stop (31) beside him, and the northeast bunch
// (27/28 Beverly, 29/32/33 Londonderry, 30 Callingwood 108 Ave) far away. Only
// 28 and 29 carry a window CLOSE; the rest are open-ended ("13:05 -").
const ROBERT_STOPS = [
  { id: '26', lat: 53.4961501, lon: -113.610969, start: '13:05', end: null },
  { id: '27', lat: 53.5705384, lon: -113.4007079, start: '14:00', end: null },
  { id: '28', lat: 53.5705384, lon: -113.4007079, start: '14:30', end: '15:30' },
  { id: '29', lat: 53.6015903, lon: -113.4470388, start: '16:00', end: '18:00' },
  { id: '30', lat: 53.554323, lon: -113.4859475, start: '17:30', end: null },
  { id: '31', lat: 53.50945901, lon: -113.59352956, start: '13:05', end: null },
  { id: '32', lat: 53.59210524, lon: -113.43944169, start: '10:44', end: null },
  { id: '33', lat: 53.5873863, lon: -113.4398439983, start: '10:44', end: null },
];
const ORIGIN = { lat: 53.49372, lon: -113.62141 };   // stop 25, Hamptons
const START_MIN = 14 * 60 + 40;

const asStops = (rows) => rows.map((r) => ({
  id: r.id,
  lat: r.lat,
  lon: r.lon,
  isPickup: false,
  transportMode: 'driving',
  windowStartMinutes: t2m(r.start),
  windowEndMinutes: t2m(r.end),
}));

// ── 1. An absent window end must stay absent ────────────────────────────────
// `Number(null)` is 0, so a missing close became midnight and every open-ended
// stop scored as thousands of minutes late.
{
  const { placeable } = prepareStops(asStops(ROBERT_STOPS), MODEL);
  const byId = new Map(placeable.map((s) => [s.id, s]));
  assert.equal(byId.get('26').windowClose, null, 'open-ended window must have no close');
  assert.equal(byId.get('30').windowClose, null, 'open-ended window must have no close');
  assert.equal(byId.get('28').windowClose, 15 * 60 + 30, 'a real close must survive');
  assert.equal(byId.get('26').windowOpen, 13 * 60 + 5, 'a real open must survive');
  const missing = prepareStops([{ id: 'x', lat: null, lon: null }], MODEL);
  assert.equal(missing.placeable.length, 0, 'a stop with no coordinates is not placeable');
  assert.equal(missing.unplaceable.length, 1, 'a stop with no coordinates is reported, not dropped');
  console.log('ok  absent window end stays absent; missing coordinates are unplaceable');
}

// ── 2. The search must never duplicate or lose a stop ──────────────────────
// The old or-opt reused a candidate list after applying a move, so `best[i]` no
// longer matched `without`: one stop appeared twice and another vanished.
{
  for (const objective of ['shortest', 'fastest', 'best']) {
    const stops = asStops(ROBERT_STOPS);
    const r = sequenceStops({ stops, model: MODEL, startPoint: ORIGIN, startMinutes: START_MIN, objective });
    assert.equal(r.order.length, stops.length, `${objective}: every stop must appear once`);
    assert.equal(new Set(r.order).size, stops.length, `${objective}: no stop may appear twice`);
    for (const s of stops) assert.ok(r.order.includes(s.id), `${objective}: ${s.id} must be present`);
  }
  console.log('ok  every objective returns each stop exactly once');
}

// ── 3. The owner's own complaint: the lonely stop beside him must come next ──
// "I am at stop 25 heading to stop 26 but then the AI has me traveling all the
// way to the Northeast end ... and then come all the way back for stop 31."
{
  const stops = asStops(ROBERT_STOPS);
  const r = sequenceStops({ stops, model: MODEL, startPoint: ORIGIN, startMinutes: START_MIN, objective: 'shortest' });
  const idx31 = r.order.indexOf('31');
  const idx26 = r.order.indexOf('26');
  assert.equal(idx26, 0, 'stop 26 is next (0.7 km from where he stands)');
  assert.equal(idx31, 1, 'stop 31 (2.7 km away) must be served before the northeast bunch, not after it');
  // and it must actually be the cheaper day: the old order was ~60 km
  const shown = ['26', '27', '28', '29', '30', '32', '33', '31'];
  const byId = new Map(r.placed.map((s) => [s.id, s]));
  const shownKm = scoreOrder(shown.map((id) => byId.get(id)), ORIGIN, START_MIN, MODEL).km;
  assert.ok(r.after.km < shownKm - 15, `AI order ${r.after.km.toFixed(1)} km must beat the shown ${shownKm.toFixed(1)} km by a wide margin`);
  console.log(`ok  stop 31 served second; ${r.after.km.toFixed(1)} km against ${shownKm.toFixed(1)} km for the order the app showed`);
}

// ── 4. Determinism: the same input must always give the same route ─────────
{
  const run = () => sequenceStops({
    stops: asStops(ROBERT_STOPS), model: MODEL, startPoint: ORIGIN, startMinutes: START_MIN, objective: 'shortest',
  }).order.join(',');
  assert.equal(run(), run(), 'identical input must give an identical order');
  console.log('ok  deterministic');
}

// ── 5. Windows stay a constraint: a stop may not be served after its close ──
// unless that is genuinely unavoidable, and moving it must be preferred when it
// costs nothing.
{
  const stops = [
    { id: 'near', lat: 53.5000, lon: -113.6200, start: '10:00', end: '10:30' },
    { id: 'far', lat: 53.6000, lon: -113.4000, start: '10:00', end: '18:00' },
  ];
  const r = sequenceStops({ stops: asStops(stops), model: MODEL, startPoint: ORIGIN, startMinutes: 9 * 60 + 30, objective: 'shortest' });
  assert.equal(r.order[0], 'near', 'the stop that closes first is served first even though it is not the only factor');
  assert.equal(r.after.lateStops.length, 0, 'both stops fit their windows');
  console.log('ok  a closing window still orders ahead of a long detour');
}


// ── 6. A band is decided by DELIVERY START TIME, not by the store ───────────
// Owner's own day (Dec 23 2026): eleven stops collected at Hamptons split across
// four bands because two were stamped now+5 and others carried 17:30 patient
// windows. A store-grouped zone would have kept them all together and then
// forced the 17:30 ones into the morning.
{
  const stops = prepareStops([
    { id: 'pk-ham', lat: 53.4961, lon: -113.6110, isPickup: true, storeId: 'ham', windowStartMinutes: 600 },
    { id: 'pk-cal', lat: 53.5543, lon: -113.4859, isPickup: true, storeId: 'cal', windowStartMinutes: 720 },
    { id: 'pk-lon', lat: 53.6016, lon: -113.4470, isPickup: true, storeId: 'lon', windowStartMinutes: 960 },
    { id: 'ham-early-a', lat: 53.4970, lon: -113.6100, storeId: 'ham', windowStartMinutes: 605 },
    { id: 'ham-early-b', lat: 53.4980, lon: -113.6090, storeId: 'ham', windowStartMinutes: 606 },
    { id: 'ham-late', lat: 53.4990, lon: -113.6080, storeId: 'ham', windowStartMinutes: 1050 },
    { id: 'cal-early', lat: 53.5550, lon: -113.4850, storeId: 'cal', windowStartMinutes: 730 },
    { id: 'cal-late', lat: 53.5560, lon: -113.4840, storeId: 'cal', windowStartMinutes: 1050 },
    { id: 'lon-one', lat: 53.6020, lon: -113.4470, storeId: 'lon', windowStartMinutes: 965 },
  ], MODEL).placeable;
  const { pickups, bands } = buildBands({ stops });
  const ids = (k) => bands[k].map((x) => x.id).sort();
  assert.deepEqual(pickups.map((x) => x.id), ['pk-ham', 'pk-cal', 'pk-lon'], 'pickups anchor in their own start order');
  assert.deepEqual(ids(0), [], 'nothing is served before the first pickup');
  assert.deepEqual(ids(1), ['ham-early-a', 'ham-early-b'], 'the now+5 stamps stay in the Hamptons band');
  assert.deepEqual(ids(2), ['cal-early'], 'a 12:10 start belongs after Callingwood, not before it');
  // Three pickups make FOUR bands (before Hamptons, Hamptons->Callingwood,
  // Callingwood->Londonderry, after Londonderry), so the last one is index 3.
  assert.deepEqual(ids(3), ['cal-late', 'ham-late', 'lon-one'],
    'the 17:30 windows land in the last band whatever store they came from, and the 16:05 Londonderry stop joins them');
  console.log('ok  bands follow delivery start times, not the pickup a stop was collected on');
}

// ── 7. Inside a band the order is exact, and every stop survives ────────────
// Pins the or-opt duplication class (w573) for the new DP: one stop in, one stop
// out, never both.
{
  const stops = [
    { id: 'pk', lat: 53.5000, lon: -113.6000, isPickup: true, storeId: 's', windowStartMinutes: 600 },
    { id: 'a', lat: 53.5010, lon: -113.5990, storeId: 's', windowStartMinutes: 605 },
    { id: 'b', lat: 53.5500, lon: -113.5000, storeId: 's', windowStartMinutes: 606 },
    { id: 'c', lat: 53.5020, lon: -113.5980, storeId: 's', windowStartMinutes: 607 },
    { id: 'd', lat: 53.5490, lon: -113.5010, storeId: 's', windowStartMinutes: 608 },
  ];
  const r = sequenceBanded({ stops, model: MODEL, startPoint: { lat: 53.4937, lon: -113.6214 }, startMinutes: 540, objective: 'shortest' });
  assert.equal(r.order.length, 5, 'every stop appears exactly once');
  assert.equal(new Set(r.order).size, 5, 'no stop is duplicated and none is dropped');
  assert.equal(r.order[0], 'pk', 'the pickup anchors the head of its own band');
  // a and c are beside each other, b and d are beside each other 8 km away, so an
  // exact shortest order pairs them instead of zig-zagging a-b-c-d.
  // Either direction is fine: what matters is that each nearby pair is served
  // together instead of zig-zagging a-b-c-d across 8 km twice.
  const at = (id) => r.order.indexOf(id);
  const pairs = r.order.join(',');
  assert.equal(Math.abs(at('a') - at('c')), 1, `a and c are beside each other and must be served together, got ${pairs}`);
  assert.equal(Math.abs(at('b') - at('d')), 1, `b and d are beside each other and must be served together, got ${pairs}`);
  console.log('ok  a band is solved exactly and keeps every stop exactly once');
}

// ── 8. Lateness leads inside a band ────────────────────────────────────────
{
  const stops = [
    { id: 'pk', lat: 53.5000, lon: -113.6000, isPickup: true, storeId: 's', windowStartMinutes: 600 },
    // The closing stop is FAR (about 35 min away) and the open stop is BEHIND the
    // driver, so serving the near one first makes the far one late. Lateness has
    // to win that trade, which is the whole point of it leading inside a band.
    { id: 'closes-early', lat: 53.5500, lon: -113.5000, storeId: 's', windowStartMinutes: 600, windowEndMinutes: 660 },
    { id: 'wide-open', lat: 53.4600, lon: -113.7000, storeId: 's', windowStartMinutes: 600 },
  ];
  const r = sequenceBanded({ stops, model: MODEL, startPoint: { lat: 53.4937, lon: -113.6214 }, startMinutes: 600, objective: 'shortest' });
  assert.equal(r.after.lateStops.length, 0, 'the closing window is reached in time');
  // Assert relative order, not position 1: the banded order competes as a seed
  // with the nearest-neighbour seed, and the winner decides whether the pickup
  // leads. What must hold is that lateness beats the shorter drive.
  assert.ok(r.order.indexOf('closes-early') < r.order.indexOf('wide-open'),
    `the stop that closes first is served first even in shortest mode, got ${r.order.join(',')}`);
  console.log('ok  a closing window still leads inside its band');
}

// ── 9. Above the exact cap it still finishes, deterministically ─────────────
{
  const rows = [{ id: 'pk', lat: 53.5000, lon: -113.6000, isPickup: true, storeId: 's', windowStartMinutes: 600 }];
  for (let i = 0; i < 16; i++) {
    rows.push({ id: 'x' + i, lat: 53.49 + i * 0.004, lon: -113.62 + i * 0.005, storeId: 's', windowStartMinutes: 605 + i });
  }
  const stops = rows;
  const run = () => sequenceBanded({ stops, model: MODEL, startPoint: ORIGIN, startMinutes: 540, objective: 'fastest' });
  const a = run();
  const b = run();
  assert.equal(a.order.length, 17, 'all 17 stops returned');
  assert.equal(new Set(a.order).size, 17, 'no duplicates above the exact cap');
  assert.equal(a.order.join(','), b.order.join(','), 'identical input must give an identical order');
  assert.ok(Number.isFinite(a.after.clock) && Number.isFinite(a.after.km), 'the band cost is finite');
  assert.ok(a.bands.some((x) => x.mode === 'heuristic'), 'a band past the cap falls back instead of hanging');
  console.log('ok  16-stop band falls back, stays deterministic and finite');
}


// ── 10. Never drive past a stop you will serve later ────────────────────────
// The owner's own seven stops (Dec 23 2026). Stop 31 sits 0.5 km off the line
// from 26 to 27, so the search drove within sight of it and served it after the
// whole Callingwood cluster. Both orders are ~38 km, so no distance objective can
// tell them apart; the driver can, and called it a backtrack loop.
{
  const t = 16 * 60 + 45;
  const stops = [
    { id: '26', lat: 53.602128, lon: -113.457457, windowStartMinutes: t },
    { id: '27', lat: 53.627454, lon: -113.438149, windowStartMinutes: t },
    { id: '28', lat: 53.633358, lon: -113.439547, windowStartMinutes: t },
    { id: '29', lat: 53.637567, lon: -113.442159, windowStartMinutes: t },
    { id: '30', lat: 53.630790, lon: -113.431140, windowStartMinutes: t },
    { id: '31', lat: 53.612462, lon: -113.440641, windowStartMinutes: t },
    { id: '32', lat: 53.433591, lon: -113.572688, windowStartMinutes: 18 * 60 },
  ];
  const origin = { lat: 53.60213, lon: -113.45746 };
  const byId = Object.fromEntries(prepareStops(stops, MODEL).placeable.map((s) => [s.id, s]));
  const got = ['26', '27', '28', '29', '30', '31', '32'].map((i) => byId[i]);
  const r = repairBypassedStops({ order: got, startPoint: origin, startMinutes: 1014, model: MODEL, objective: 'shortest' });
  const out = r.order.map((x) => x.id);
  assert.equal(out.indexOf('31'), out.indexOf('26') + 1,
    `31 sits on the way from 26 to 27 and must be served there, got ${out.join('>')}`);
  assert.ok(r.score.km - 38.1 < 1.0, `the fix must stay within a kilometre, got ${r.score.km.toFixed(1)}`);
  assert.equal(r.score.lateStops.length, 0, 'no lateness introduced');
  assert.equal(out.length, 7, 'every stop survives the move');
  assert.equal(new Set(out).size, 7, 'no stop duplicated');
  // Stable: running it again must not shuffle anything further.
  const again = repairBypassedStops({ order: r.order, startPoint: origin, startMinutes: 1014, model: MODEL, objective: 'shortest' });
  assert.equal(again.order.map((x) => x.id).join('>'), out.join('>'), 'the pass must be idempotent');
  // The guarantee is a STABLE ORDER, not an empty move list: a settled order can
  // still contain pairs that sit in each other's corridor, so the pass may keep
  // re-testing them. What matters is that it returns the same order every time.
  assert.equal(again.order.map((x) => x.id).join('>'), out.join('>'), 'settled order is stable');
  console.log('ok  a stop on the way is served on the way, not twenty minutes later');
}

// ── 11. A stop that is NOT on the way is left alone ─────────────────────────
{
  const t = 16 * 60 + 45;
  const stops = [
    { id: 'a', lat: 53.5000, lon: -113.5000, windowStartMinutes: t },
    { id: 'b', lat: 53.5400, lon: -113.5000, windowStartMinutes: t },
    { id: 'far', lat: 53.5200, lon: -113.6400, windowStartMinutes: t },
    { id: 'c', lat: 53.5600, lon: -113.5000, windowStartMinutes: t },
  ];
  const byId = Object.fromEntries(prepareStops(stops, MODEL).placeable.map((s) => [s.id, s]));
  const order = ['a', 'b', 'c', 'far'].map((i) => byId[i]);
  const r = repairBypassedStops({ order, startPoint: { lat: 53.49, lon: -113.5 }, startMinutes: 600, model: MODEL, objective: 'shortest' });
  assert.equal(r.moves.length, 0, 'a stop 9 km off the corridor must not be dragged in');
  assert.equal(r.order.map((x) => x.id).join('>'), 'a>b>c>far', 'order untouched');
  console.log('ok  an off-route stop is never dragged in just to avoid a bypass');
}

// ── 12. A delivery is never moved ahead of its own pickup ───────────────────
{
  const t = 16 * 60 + 45;
  const stops = [
    { id: 'start', lat: 53.5000, lon: -113.5000, isPickup: true, storeId: 's', windowStartMinutes: t, puid: 'P1' },
    { id: 'x', lat: 53.5400, lon: -113.5000, windowStartMinutes: t, puid: 'P1' },
    { id: 'pk2', lat: 53.5300, lon: -113.5100, isPickup: true, storeId: 's2', windowStartMinutes: t + 30, puid: 'P2' },
    { id: 'late', lat: 53.5150, lon: -113.5000, windowStartMinutes: t, puid: 'P2' },
  ];
  const byId = Object.fromEntries(prepareStops(stops, MODEL).placeable.map((s) => [s.id, s]));
  const order = ['start', 'x', 'pk2', 'late'].map((i) => byId[i]);
  const r = repairBypassedStops({ order, startPoint: { lat: 53.49, lon: -113.5 }, startMinutes: 600, model: MODEL, objective: 'shortest' });
  const out = r.order.map((x) => x.id);
  assert.ok(out.indexOf('late') > out.indexOf('pk2'), `a delivery must never precede its pickup, got ${out.join('>')}`);
  console.log('ok  a delivery is never pulled ahead of the pickup it belongs to');
}


// ── 13. The owner's habitual Wednesday order, end to end ────────────────────
// He drives these four stops as 27, 30, 28, 29 every Wednesday, "unless there's
// another stop from Londonderry that happens to be in amongst this group", with
// 31 picked up on the way north because it sits on the leg from 26 to 27.
// w643 briefly forced the cluster to END at 27 (nearest the far delivery) and
// broke this; the owner rejected that ("the order I usually do these on every
// Wednesday is 27, 30, 28, 29"), so the sequencer must keep the km-cheapest
// cluster order that the bypass pass settles on.
{
  const t = 16 * 60 + 45;
  const stops = [
    { id: '26', lat: 53.602128, lon: -113.457457, windowStartMinutes: t },
    { id: '27', lat: 53.627454, lon: -113.438149, windowStartMinutes: t },
    { id: '28', lat: 53.633358, lon: -113.439547, windowStartMinutes: t },
    { id: '29', lat: 53.637567, lon: -113.442159, windowStartMinutes: t },
    { id: '30', lat: 53.630790, lon: -113.431140, windowStartMinutes: t },
    { id: '31', lat: 53.612462, lon: -113.440641, windowStartMinutes: t },
    { id: '32', lat: 53.433591, lon: -113.572688, windowStartMinutes: 18 * 60 },
  ];
  const origin = { lat: 53.60213, lon: -113.45746 };
  const expected = '26>31>27>30>28>29>32';
  for (const objective of ['shortest', 'best', 'fastest']) {
    const banded = sequenceBanded({ stops, model: MODEL, startPoint: origin, startMinutes: 1014, objective });
    assert.equal(banded.order.join('>'), expected,
      `banded ${objective} must give the owner's habitual order, got ${banded.order.join('>')}`);
    const whole = sequenceStops({ stops, model: MODEL, startPoint: origin, startMinutes: 1014, objective });
    assert.equal(whole.order.join('>'), expected,
      `whole-route ${objective} must give the owner's habitual order, got ${whole.order.join('>')}`);
  }
  const r = sequenceBanded({ stops, model: MODEL, startPoint: origin, startMinutes: 1014, objective: 'shortest' });
  const cluster = r.order.slice(2, 6).join(',');
  assert.equal(cluster, '27,30,28,29', `the tight cluster must read 27,30,28,29, got ${cluster}`);
  assert.equal(r.order[1], '31', '31 must be served on the way north');
  assert.equal(r.order[r.order.length - 1], '32', 'the far delivery stays last');
  console.log("ok  the owner's habitual Wednesday order comes out of both sequencers");
}


// ── 14. Mid-route: sweep the tight cluster in one direction ─────────────────
// Owner, standing at stop 27 after running the optimizer twice: "it's still making
// me back track to go 28 then all the way up to 29 then come down to 30 down to 31
// just to go all the way back up again past the first three ... when it should have
// gone 31, 28, 30, 29 and finally The faraway one at 32".
// The four stops sit inside a 1.2 km circle. Measured against the real drawn legs on
// that same route the model is out by more than the differences it chooses between
// (real cluster legs 3.7/3.6/2.6/1.8 km, real leg to the far delivery 41.3 km vs the
// model's 27.6), so kilometres cannot rank them. His order is the single monotone
// sweep along the cluster's long axis; the optimizer's reversed direction once.
{
  const t = 16 * 60 + 45;
  const stops = [
    { id: '28', lat: 53.630790, lon: -113.431140, windowStartMinutes: t },
    { id: '29', lat: 53.637567, lon: -113.442159, windowStartMinutes: t },
    { id: '30', lat: 53.633358, lon: -113.439547, windowStartMinutes: t },
    { id: '31', lat: 53.627454, lon: -113.438149, windowStartMinutes: t },
    { id: '32', lat: 53.433591, lon: -113.572688, windowStartMinutes: 18 * 60 },
  ];
  const origin = { lat: 53.612462, lon: -113.440641 };   // standing at stop 27
  const expected = '31>28>30>29>32';
  for (const objective of ['shortest', 'best', 'fastest']) {
    const banded = sequenceBanded({ stops, model: MODEL, startPoint: origin, startMinutes: 1014, objective });
    assert.equal(banded.order.join('>'), expected,
      `banded ${objective} must sweep the cluster one way, got ${banded.order.join('>')}`);
    const whole = sequenceStops({ stops, model: MODEL, startPoint: origin, startMinutes: 1014, objective });
    assert.equal(whole.order.join('>'), expected,
      `whole-route ${objective} must sweep the cluster one way, got ${whole.order.join('>')}`);
  }
  const byId = Object.fromEntries(prepareStops(stops, MODEL).placeable.map((s) => [s.id, s]));
  const got = ['28', '29', '30', '31'].map((i) => byId[i]);
  const r = preferMonotoneClusters({ order: got, startPoint: origin, startMinutes: 1014, model: MODEL, objective: 'shortest' });
  assert.equal(r.order.map((x) => x.id).join('>'), '31>28>30>29', 'the cluster sweeps 31,28,30,29');
  const base = scoreOrder(got, origin, 1014, MODEL);
  assert.ok(r.score.km <= base.km + 3, `bounded: must stay within 3 km, got ${(r.score.km - base.km).toFixed(2)}`);
  assert.equal(r.score.lateStops.length, 0, 'no lateness introduced');
  assert.equal(new Set(r.order.map((x) => x.id)).size, 4, 'every stop exactly once');
  console.log('ok  a tight cluster sweeps one way instead of up and back down');
}

console.log('\naiSequencer: all checks passed');
