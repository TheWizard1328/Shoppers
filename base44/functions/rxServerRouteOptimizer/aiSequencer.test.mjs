// Regression tests for the AI sequencer, run with: node aiSequencer.test.mjs
//
// Two bugs shipped in w573 and were caught by the owner on his own route
// (Dec 22 2026). Both are pinned here so they cannot come back.
import assert from 'node:assert/strict';
import { sequenceStops, prepareStops, scoreOrder } from './aiSequencer.js';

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

console.log('\naiSequencer: all checks passed');
