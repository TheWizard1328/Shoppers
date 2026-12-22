/**
 * aiSequencer.js — the AI engine's ORDERING half.
 *
 * OWNER'S DESIGN (Dec 22 2026), in his words: "I just want the new AI model to
 * help optimize and organize the route. We still need to polyline it using the
 * Google or here apis which then gives us our current etas and distance between
 * stops."
 *
 * So this module does ONE job: decide the order of the stops. It never draws a
 * polyline, never invents a distance the driver sees and never sets an ETA. The
 * provider pass still runs afterwards and returns the real geometry, per-leg
 * kilometres and durations, and the ETA ladder is built from those exactly as it
 * is today. If the provider answers, its numbers win.
 *
 * WHAT IT COSTS A LEG: kilometres come from the fitted detour factor (road
 * distance per crow-flies km, banded), minutes come from the fitted speed for
 * the hour of day the leg is actually driven, and the door time comes from the
 * fitted service minutes for that store. All three are measured from this app's
 * own history (rxRouteLearner -> AppSettings 'ai_route_model'). No provider call
 * is made to sequence.
 *
 * WINDOW RULES (unchanged from the rest of the app): a stop may be reached up
 * to 30 minutes before its window opens (it waits, it is not penalised), and its
 * window CLOSE is exact. A pickup is anchored to its START and may run early
 * within the existing 120-minute flex, which is what keeps pickups in ascending
 * start order without pinning the drive.
 */

const DETOUR_DEFAULT = 1.42;
const SPEED_DEFAULT = 18.5;
const SERVICE_DEFAULT = 1.9;
const EARLY_LEEWAY_MIN = 30;
const PICKUP_FLEX_MIN = 120;

// ABSENT IS NOT ZERO (owner report Dec 22 2026). `Number(null)` is 0 and
// `Number.isFinite(0)` is true, so a missing window end became "closes at
// 00:00". Every open-ended window on Robert's route ("13:05 -", "14:00 -") was
// therefore scored as thousands of minutes late, which outweighed distance by
// roughly 150 to 1 and left the search optimising noise: it kept the
// window-sorted seed and sent him 17 km northeast before doubling back to the
// one stop beside him. An absent value must stay absent.
const num = (v, fallback = null) => {
  if (v === null || v === undefined || v === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

const haversineKm = (aLat, aLon, bLat, bLon) => {
  const vals = [aLat, aLon, bLat, bLon].map((v) => Number(v));
  if (!vals.every((v) => Number.isFinite(v))) return null;
  const R = 6371;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(vals[2]) - toRad(vals[0]);
  const dLon = toRad(vals[3]) - toRad(vals[1]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(vals[0])) * Math.cos(toRad(vals[2])) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};

/** Detour factor for a crow-flies distance, from the fitted bands. */
const detourFor = (crowKm, model) => {
  const bands = model?.detourFactorByBand || {};
  const pick = (key) => num(bands[key]);
  if (!(crowKm > 0)) return num(model?.detourFactorGlobal, DETOUR_DEFAULT);
  if (crowKm < 0.5) return pick('lt0_5') ?? num(model?.detourFactorGlobal, DETOUR_DEFAULT);
  if (crowKm < 1) return pick('lt1') ?? num(model?.detourFactorGlobal, DETOUR_DEFAULT);
  if (crowKm < 2) return pick('lt2') ?? num(model?.detourFactorGlobal, DETOUR_DEFAULT);
  if (crowKm < 5) return pick('lt5') ?? num(model?.detourFactorGlobal, DETOUR_DEFAULT);
  return pick('gte5') ?? num(model?.detourFactorGlobal, DETOUR_DEFAULT);
};

/** Urban speed for the hour of day the leg is driven, from the fitted table. */
const speedFor = (clockMinutes, model) => {
  const hour = Math.floor(((Math.round(clockMinutes) % 1440) + 1440) % 1440 / 60);
  const byHour = model?.speedKmhByHour || {};
  const direct = num(byHour[hour]);
  if (direct) return direct;
  const global = num(model?.speedKmhGlobal, SPEED_DEFAULT);
  return global || SPEED_DEFAULT;
};

/** Service minutes at the door for that store. */
const serviceFor = (stop, model) => {
  const byStore = model?.serviceMinutesByStore || {};
  const fitted = stop?.storeId ? num(byStore[stop.storeId]) : null;
  if (fitted != null) return fitted;
  return num(model?.serviceMinutesGlobal, SERVICE_DEFAULT) ?? SERVICE_DEFAULT;
};

/**
 * Normalise the caller's stops into what the sequencer needs. Anything without
 * usable coordinates is returned in `unplaceable` and appended in caller order
 * at the end, never silently dropped.
 */
export const prepareStops = (stops = [], model = null) => {
  const placeable = [];
  const unplaceable = [];
  (stops || []).forEach((stop, index) => {
    const lat = num(stop?.lat);
    const lon = num(stop?.lon ?? stop?.lng);
    const prepared = {
      id: stop?.id ?? `idx-${index}`,
      index,
      lat,
      lon,
      isPickup: !!stop?.isPickup,
      storeId: stop?.storeId || stop?.store_id || null,
      windowOpen: num(stop?.windowStartMinutes),
      windowClose: num(stop?.windowEndMinutes),
      pickupStart: num(stop?.pickupStartMinutes),
      transportMode: String(stop?.transportMode || 'driving').toLowerCase(),
      serviceMinutes: serviceFor(stop, model),
      source: stop,
    };
    if (lat == null || lon == null) unplaceable.push(prepared);
    else placeable.push(prepared);
  });
  return { placeable, unplaceable };
};

/**
 * Earliest the stop may be served, and the latest it may be served.
 * A pickup is anchored on its start with the existing flex; a delivery gets the
 * 30-minute early leeway and an exact close.
 */
const boundsFor = (stop) => {
  if (stop.isPickup && stop.pickupStart != null) {
    return { earliest: stop.pickupStart - PICKUP_FLEX_MIN, latest: null };
  }
  const earliest = stop.windowOpen != null ? stop.windowOpen - EARLY_LEEWAY_MIN : null;
  const latest = stop.windowClose != null ? stop.windowClose : null;
  return { earliest, latest };
};

/** Minutes of lateness (0 when the stop is reached inside its window). */
const latenessFor = (stop, arrival) => {
  const { latest } = boundsFor(stop);
  if (latest == null) return 0;
  return Math.max(0, arrival - latest);
};

/** Drive minutes between two points at a given clock time. */
export const driveMinutes = (from, to, clockMinutes, model) => {
  const crow = haversineKm(from.lat, from.lon, to.lat, to.lon);
  if (!(crow >= 0)) return 0;
  const roadKm = crow * detourFor(crow, model);
  const speed = speedFor(clockMinutes, model);
  return (roadKm / speed) * 60;
};

/** Road kilometres between two points under the fitted detour factor. */
export const roadKm = (from, to, model) => {
  const crow = haversineKm(from.lat, from.lon, to.lat, to.lon);
  if (!(crow >= 0)) return 0;
  return crow * detourFor(crow, model);
};

/** Walk an order and report the clock, the lateness and the kilometres. */
export const scoreOrder = (order = [], startPoint = null, startMinutes = 0, model = null) => {
  let clock = num(startMinutes, 0);
  let point = startPoint;
  let km = 0;
  let driveTotal = 0;
  let lateMinutes = 0;
  const lateStops = [];
  const rows = [];
  for (const stop of order) {
    const drive = point ? driveMinutes(point, stop, clock, model) : 0;
    const legKm = point ? roadKm(point, stop, model) : 0;
    clock += drive;
    km += legKm;
    driveTotal += drive;
    const { earliest } = boundsFor(stop);
    let wait = 0;
    if (earliest != null && clock < earliest) {
      wait = earliest - clock;
      clock = earliest;
    }
    const late = latenessFor(stop, clock);
    if (late > 0.5) {
      lateMinutes += late;
      lateStops.push({ id: stop.id, minutes: Math.round(late) });
    }
    rows.push({ id: stop.id, arrival: Math.round(clock), wait: Math.round(wait), late: Math.round(late), km: Number(legKm.toFixed(2)) });
    clock += num(stop.serviceMinutes, SERVICE_DEFAULT) ?? 0;
    point = stop;
  }
  return { clock, km, driveMinutes: driveTotal, lateMinutes, lateStops, rows };
};

// Windows are the CONSTRAINT; distance and time are the OBJECTIVE. An earlier
// build weighted lateness 10x and let it drive the search, which chased windows
// across the map: measured on 217 real routes it produced 38% MORE kilometres
// than plain nearest neighbour and 8% more than the order the drivers actually
// drove. Lateness is now a moderate penalty on top of drive minutes, so the
// search keeps the window order while refusing to zig-zag to shave a late stop.
const LATE_WEIGHT = 3;

// ── BEST / FASTEST / SHORTEST (owner, Dec 22 2026) ────────────────────────
// "And it needs to follow the same rules from the app settings for best,
// fastest and shortest route options too." The app stores exactly one of those
// on the shared 'route_optimization' AppSettings row as polylineRoutePreference
// (polylineRoutePrefs.js), and the provider pass already honours it. The model
// must weigh its order the same way, so the three mean here what they mean
// there:
//   fastest  -> least time on the road (the fitted speed-by-hour table is the
//               traffic model: 16 km/h at 15:00 costs more than 25 km/h at 19:00)
//   shortest -> fewest kilometres, time only as a tie-break
//   best     -> least time, but distance counts at a quarter weight, so a
//               marginally quicker detour does not win on time alone
// Kilometres are converted to minute-equivalents at the fitted global speed so
// the two terms share a unit. Windows stay a constraint in every mode: the app's
// own rule is that time windows must be respected regardless of route type.
const OBJECTIVES = {
  fastest: { time: 1, km: 0 },
  shortest: { time: 0.05, km: 1 },
  best: { time: 1, km: 0.25 },
};

export const ROUTE_OBJECTIVES = Object.keys(OBJECTIVES);

const objectiveWeights = (objective) => OBJECTIVES[String(objective || '').toLowerCase()] || OBJECTIVES.fastest;

// Cost of a finished order under the chosen objective, plus a moderate penalty
// for every minute a stop lands after its window close. Must be finite for every
// score — an earlier build referenced a field scoreOrder never returned, so every
// comparison was NaN and the search silently kept the window-sorted seed (68%
// MORE kilometres on the same 217 routes).
const costOf = (score, objective = 'fastest', model = null) => {
  const weights = objectiveWeights(objective);
  const speed = num(model?.speedKmhGlobal, SPEED_DEFAULT) || SPEED_DEFAULT;
  const kmMinutes = ((Number(score?.km) || 0) / speed) * 60;
  const timeMinutes = Number(score?.clock) || 0;
  return timeMinutes * weights.time + kmMinutes * weights.km
    + (Number(score?.lateMinutes) || 0) * LATE_WEIGHT;
};

/** Re-walk an order tracking drive minutes only (no service, no waiting). */
const driveOnly = (order, startPoint, model) => {
  let point = startPoint;
  let drive = 0;
  for (const stop of order) {
    drive += point ? driveMinutes(point, stop, 720, model) : 0;
    point = stop;
  }
  return drive;
};

const buildFromWindows = (stops) => [...stops].sort((a, b) => {
  const ac = a.windowClose ?? 99999;
  const bc = b.windowClose ?? 99999;
  if (ac !== bc) return ac - bc;
  const ao = a.windowOpen ?? 99999;
  const bo = b.windowOpen ?? 99999;
  if (ao !== bo) return ao - bo;
  return a.index - b.index;
});

const buildNearestNeighbour = (stops, startPoint, model, objective = 'fastest') => {
  const weights = objectiveWeights(objective);
  const byDistance = weights.km >= weights.time;
  const remaining = stops.slice();
  const out = [];
  let point = startPoint;
  while (remaining.length) {
    let bestIdx = 0;
    let bestKm = Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const km = byDistance ? roadKm(point, remaining[i], model) : driveMinutes(point, remaining[i], 720, model);
      if (km < bestKm - 1e-9) {
        bestKm = km;
        bestIdx = i;
      }
    }
    const chosen = remaining.splice(bestIdx, 1)[0];
    out.push(chosen);
    point = chosen;
  }
  return out;
};

/**
 * Local search: 2-opt segment reversal plus single-stop relocation (or-opt).
 *
 * STEEPEST DESCENT, ONE MOVE PER PASS. An earlier version applied a move the
 * moment it found one and kept scanning with the candidate list it had already
 * built, so the list and the live order drifted apart: `without` was missing one
 * stop while `best[i]` had become a different stop, and the result carried one
 * stop TWICE and dropped another entirely (seen on Robert's route, Dec 22 2026).
 * Now every candidate in a pass is measured against the same unchanged order and
 * only the single best move is applied before the next pass.
 */
const improveOrder = (seed, startPoint, startMinutes, model, objective = 'fastest', maxPasses = 8) => {
  let best = seed.slice();
  let bestScore = scoreOrder(best, startPoint, startMinutes, model);
  let bestCost = costOf(bestScore, objective, model);

  for (let pass = 0; pass < maxPasses; pass++) {
    let moveOrder = null;
    let moveScore = null;
    let moveCost = bestCost;

    // 2-opt: reverse a segment.
    for (let i = 0; i < best.length - 1; i++) {
      for (let j = i + 1; j < best.length; j++) {
        const candidate = [...best.slice(0, i), ...best.slice(i, j + 1).reverse(), ...best.slice(j + 1)];
        const score = scoreOrder(candidate, startPoint, startMinutes, model);
        const cost = costOf(score, objective, model);
        if (cost + 0.01 < moveCost) {
          moveCost = cost;
          moveScore = score;
          moveOrder = candidate;
        }
      }
    }

    // Or-opt: lift one stop and reinsert it elsewhere.
    for (let i = 0; i < best.length; i++) {
      const without = [...best.slice(0, i), ...best.slice(i + 1)];
      for (let j = 0; j < without.length; j++) {
        if (j === i) continue;
        const candidate = [...without.slice(0, j), best[i], ...without.slice(j)];
        const score = scoreOrder(candidate, startPoint, startMinutes, model);
        const cost = costOf(score, objective, model);
        if (cost + 0.01 < moveCost) {
          moveCost = cost;
          moveScore = score;
          moveOrder = candidate;
        }
      }
    }

    if (!moveOrder) break;
    best = moveOrder;
    bestScore = moveScore;
    bestCost = moveCost;
  }
  return { order: best, score: bestScore, cost: bestCost };
};

/**
 * Sequence the stops: two deterministic seeds (window order and nearest
 * neighbour), each improved by 2-opt + or-opt, best result wins.
 */
export const sequenceStops = ({ stops = [], model = null, startPoint = null, startMinutes = 0, objective = 'fastest' } = {}) => {
  const { placeable, unplaceable } = prepareStops(stops, model);
  if (placeable.length <= 2) {
    return {
      order: [...placeable, ...unplaceable].map((s) => s.id),
      placed: placeable,
      unplaceable,
      before: null,
      after: scoreOrder(placeable, startPoint, startMinutes, model),
      improved: false,
      seeds: [],
    };
  }

  const before = scoreOrder(placeable, startPoint, startMinutes, model);
  const seeds = [
    { name: 'window', order: buildFromWindows(placeable) },
    { name: 'nearest', order: buildNearestNeighbour(placeable, startPoint, model, objective) },
  ];

  let best = null;
  for (const seed of seeds) {
    const result = improveOrder(seed.order, startPoint, startMinutes, model, objective);
    if (!best || result.cost + 0.01 < best.cost) best = { ...result, seed: seed.name };
  }

  return {
    order: [...best.order, ...unplaceable].map((s) => s.id),
    placed: best.order,
    unplaceable,
    before,
    after: best.score,
    improved: costOf(best.score, objective, model) + 0.01 < costOf(before, objective, model),
    seeds: seeds.map((s) => s.name),
    seedUsed: best.seed,
    objective: String(objective || 'fastest').toLowerCase(),
  };
};

export default sequenceStops;
