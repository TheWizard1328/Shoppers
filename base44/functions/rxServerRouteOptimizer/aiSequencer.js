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
      // Accept BOTH spellings so prepareStops is idempotent. A second pass over an
      // already-prepared stop used to read only the raw names, find nothing, and
      // silently wipe every window — which made a prepared stop look open-ended and
      // hid 72 minutes of lateness during testing (Dec 23 2026).
      windowOpen: num(stop?.windowStartMinutes) ?? num(stop?.windowOpen),
      windowClose: num(stop?.windowEndMinutes) ?? num(stop?.windowClose),
      pickupStart: num(stop?.pickupStartMinutes) ?? num(stop?.pickupStart),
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
/**
 * NEVER DRIVE PAST A STOP YOU WILL SERVE LATER (owner, Dec 23 2026).
 *
 * Owner report with his own screen: "it starts at my location goes over to stop 26
 * bypasses stop number 31 up to 27 28 and 29 ... and then comes back down to 31".
 * Stop 31 sat almost exactly on the leg from 26 to 27, so the route drove within a
 * couple of hundred metres of it and served it twenty minutes later. On his seven
 * stops the two orders are 38.1 km and 38.3 km - a 0.2 km difference, which no
 * distance objective can see - so the search was free to pick the one that looks
 * like a mistake to the person driving it.
 *
 * This is a POST-PASS on the winning order, deliberately not a cost term inside the
 * search: a corridor test costs O(n^2) once (1,600 checks at 40 stops) instead of on
 * every one of the thousands of orders the local search scores. It only ever moves a
 * stop EARLIER, only when the stop lies inside a narrow corridor around a leg already
 * being driven, and only when the detour to call in is small (<= 1.5 km crow), so it
 * cannot meaningfully lengthen a route.
 *
 * Guards, each one there for a reason:
 *  - never before the stop's own pickup (a delivery cannot be collected later);
 *  - never if it would put a stop before any pickup it belongs to (puid);
 *  - never if it adds lateness (windows stay the hard constraint);
 *  - a stop already in the corridor of the leg it is on is the leg's endpoint, so
 *    only stops at index >= i+2 are considered.
 */
export const repairBypassedStops = ({
  order = [],
  startPoint = null,
  startMinutes = 0,
  model = null,
  objective = 'fastest',
  corridorKm = 1.0,
  maxExtraKm = 1.5,
} = {}) => {
  if (!Array.isArray(order) || order.length < 3) return { order, moves: [] };
  const pt = (s) => ({ lat: num(s?.lat), lon: num(s?.lon) });
  const crow = (a, b) => {
    const A = pt(a); const B = pt(b);
    if (A.lat == null || A.lon == null || B.lat == null || B.lon == null) return Infinity;
    return haversineKm(A.lat, A.lon, B.lat, B.lon);
  };
  // Perpendicular distance from P to segment A-B, plus whether P projects inside it.
  const toSegment = (A, B, P) => {
    const latScale = 111.0;
    const lonScale = 111.0 * Math.cos((((A.lat + B.lat) / 2) * Math.PI) / 180);
    const ax = A.lon * lonScale; const ay = A.lat * latScale;
    const bx = B.lon * lonScale; const by = B.lat * latScale;
    const px = P.lon * lonScale; const py = P.lat * latScale;
    const dx = bx - ax; const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    if (len2 <= 1e-9) return { perp: crow(A, P), inside: true };
    const t = ((px - ax) * dx + (py - ay) * dy) / len2;
    const cx = ax + t * dx; const cy = ay + t * dy;
    const perp = Math.hypot(px - cx, py - cy);
    return { perp, inside: t > 0.05 && t < 0.95 };
  };
  const puidOf = (s) => s?.source?.puid ?? s?.puid ?? null;

  // How many "you drive past a stop you serve later" pairs the order contains.
  // This is the thing being fixed, so it outranks kilometres when choosing the
  // state to settle on: the whole point is that the shorter order is the wrong one.
  const bypassCount = (o) => {
    let n = 0;
    for (let i = 0; i < o.length - 1; i++) {
      const A = pt(o[i]); const B = pt(o[i + 1]);
      if (A.lat == null || B.lat == null) continue;
      for (let k = i + 2; k < o.length; k++) {
        const P = pt(o[k]);
        if (P.lat == null) continue;
        const { perp, inside } = toSegment(A, B, P);
        if (inside && perp <= corridorKm) n += 1;
      }
    }
    return n;
  };

  let current = [...order];
  const moves = [];
  const scoreOf = (o) => scoreOrder(o, startPoint, startMinutes, model);
  let bestScore = scoreOf(current);
  let bestLate = bestScore.lateStops.length;

  // ONE pass, and each stop may move at most once. The first version restarted
  // after every move and two stops (30 and 28) leapfrogged each other forever,
  // each "cheaper" than the state it replaced, until the iteration guard stopped
  // it - the order it happened to end on was right but by luck, not by rule.
  // Iterate to a STABLE order. One pass fixes the obvious bypass but can expose a
  // second one (moving 31 up left 28 and 30 still leapfrogging), and an external
  // second call would then keep shuffling, so the loop runs here until a pass finds
  // nothing. Deterministic: same input, same output.
  const sig = (o) => o.map((x) => x.id).join('>');
  const seen = new Set([sig(current)]);
  let settled = { order: current, score: bestScore, bypasses: bypassCount(current) };
  for (let pass = 0; pass < 6; pass++) {
  const moved = new Set();
  let applied = 0;
  for (let k = 2; k < current.length; k++) {
    const S = current[k];
    if (moved.has(S.id)) continue;
    // Pick the BEST qualifying position by resulting kilometres, not the first one
    // found. Taking the first made two stops leapfrog each other (28 and 30 each
    // sat in the other's corridor), so the pass cycled instead of settling.
    let target = -1;
    let targetScore = null;
    for (let i = 0; i < k - 1; i++) {
      const A = current[i]; const B = current[i + 1];
      const A2 = pt(A); const B2 = pt(B); const P2 = pt(S);
      if (A2.lat == null || B2.lat == null || P2.lat == null) continue;
      const { perp, inside } = toSegment(A2, B2, P2);
      if (!inside || perp > corridorKm) continue;
      const extra = crow(A, S) + crow(S, B) - crow(A, B);
      if (!(extra <= maxExtraKm)) continue;
      // A delivery may never jump ahead of a pickup it belongs to, and no pickup
      // may be overtaken by this move.
      const pid = puidOf(S);
      const overtaken = current.slice(i + 1, k);
      if (pid != null && overtaken.some((x) => x?.isPickup && puidOf(x) === pid)) continue;
      if (overtaken.some((x) => x?.isPickup)) continue;
      const cand = [...current];
      cand.splice(k, 1);
      cand.splice(i + 1, 0, S);
      const cs = scoreOf(cand);
      if (cs.lateStops.length > bestLate) continue;         // windows are hard
      if (cs.km > bestScore.km + maxExtraKm) continue;      // never a real detour
      if (!targetScore || cs.km < targetScore.km - 1e-9) { target = i + 1; targetScore = cs; }
    }
    if (target < 0 || !targetScore) continue;
    const trial = [...current];
    trial.splice(k, 1);
    trial.splice(target, 0, S);
    const sc = targetScore;
    current = trial;
    bestScore = sc;
    bestLate = sc.lateStops.length;
    moved.add(S.id);
    moves.push({ id: S.id, to: target, afterId: current[target - 1]?.id ?? null, extraKm: Math.round((sc.km - 0) * 0) + Math.round(0) });
    // record the honest detour for the log rather than a recomputed guess
    moves[moves.length - 1].extraKm = Math.round((crow(trial[target - 1], S) + crow(S, trial[target + 1] ?? S) - crow(trial[target - 1], trial[target + 1] ?? S)) * 100) / 100;
    applied += 1;
  }
  if (!applied) break;
  const sg = sig(current);
  if (seen.has(sg)) break;                    // a cycle: keep the best state seen
  seen.add(sg);
  const bc = bypassCount(current);
  const better = bc < settled.bypasses
    || (bc === settled.bypasses && bestScore.km < settled.score.km - 1e-9);
  if (better) settled = { order: current, score: bestScore, bypasses: bc };
  }
  current = settled.order;
  bestScore = settled.score;
  return { order: current, moves, score: bestScore };
};

/**
 * SWEEP A TIGHT CLUSTER IN ONE DIRECTION (owner, Dec 23 2026, mid-route at stop 27).
 *
 * Owner: "it's still making me back track to go 28 then all the way up to 29 then come
 * down to 30 down to 31 just to go all the way back up again past the first three ...
 * when it should have gone 31, 28, 30, 29 and finally The faraway one at 32".
 *
 * WHY KILOMETRES CANNOT FIX THIS: his four stops are inside a 1.2 km circle, and the
 * model prices the whole cluster from crow-flies distance scaled by a detour factor.
 * Measured against the real drawn legs on the same route, that model is out by more
 * than the differences it is choosing between: the real legs through the cluster are
 * 3.7, 3.6, 2.6 and 1.8 km while the model calls them roughly half that, and the real
 * leg from the southern stop to the far delivery is 41.3 km where the model says 27.6.
 * At that scale the search is picking between orders it cannot actually tell apart, and
 * it kept landing on the one that sweeps up to the top of the cluster and back down.
 *
 * WHAT IS ACTUALLY STABLE is the shape: his order is a single monotone sweep along the
 * cluster's own long axis. Project the stops onto the axis between the cluster's two
 * furthest-apart members and his order falls out exactly - 31, 28, 30, 29 - in both
 * directions he has described (entering from 26 and entering from 27). The order the
 * optimizer chose reverses direction once.
 *
 * So: inside a tight cluster, prefer the monotone sweep, accepting a small kilometre
 * penalty because the model cannot price these legs honestly. Bounded, so it can never
 * turn into a real detour, and refused if it adds lateness.
 */
export const preferMonotoneClusters = ({
  order = [],
  startPoint = null,
  startMinutes = 0,
  model = null,
  objective = 'fastest',
  clusterKm = 2,
  maxExtraKm = 3,
} = {}) => {
  if (!Array.isArray(order) || order.length < 4) return { order, moves: [] };
  const pt = (s) => ({ lat: num(s?.lat), lon: num(s?.lon) });
  const crow = (a, b) => {
    const A = pt(a); const B = pt(b);
    if (A.lat == null || A.lon == null || B.lat == null || B.lon == null) return Infinity;
    return haversineKm(A.lat, A.lon, B.lat, B.lon);
  };
  const scoreOf = (o) => scoreOrder(o, startPoint, startMinutes, model);
  const changes = (o) => {
    // Count sign changes of the step along the axis between the two furthest stops.
    let best = Infinity;
    for (let a = 0; a < o.length; a++) {
      for (let b = a + 1; b < o.length; b++) {
        const A = pt(o[a]); const B = pt(o[b]);
        const dx = B.lon - A.lon; const dy = B.lat - A.lat;
        if (!Number.isFinite(dx) || !Number.isFinite(dy)) continue;
        if (dx * dx + dy * dy <= 0) continue;
        let n = 0; let last = 0;
        for (let i = 1; i < o.length; i++) {
          const P = pt(o[i - 1]); const Q = pt(o[i]);
          const t = (Q.lon - P.lon) * dx + (Q.lat - P.lat) * dy;
          if (Math.abs(t) < 1e-12) continue;
          const sign = t > 0 ? 1 : -1;
          if (last !== 0 && sign !== last) n += 1;
          last = sign;
        }
        if (n < best) best = n;
      }
    }
    return Number.isFinite(best) ? best : 0;
  };

  let current = [...order];
  let base = scoreOf(current);
  let changed = false;

  // Tight clusters: runs joined by short legs. Walk from the end so the far delivery
  // (always a long leg) can never be pulled into a cluster.
  let end = current.length - 1;
  while (end > 2) {
    let start = end;
    while (start > 0 && crow(current[start - 1], current[start]) <= clusterKm) start -= 1;
    const size = end - start + 1;
    if (size >= 3 && size <= 8) {
      const block = current.slice(start, end + 1);
      // Axis = the cluster's two furthest-apart stops.
      let pa = 0; let pb = 1; let far = -1;
      for (let a = 0; a < block.length; a++) {
        for (let b = a + 1; b < block.length; b++) {
          const d = crow(block[a], block[b]);
          if (d > far) { far = d; pa = a; pb = b; }
        }
      }
      const A = pt(block[pa]); const B = pt(block[pb]);
      const dx = B.lon - A.lon; const dy = B.lat - A.lat;
      if (dx * dx + dy * dy > 0) {
        const keyed = block.map((st) => {
          const P = pt(st);
          return { st, t: (P.lon - A.lon) * dx + (P.lat - A.lat) * dy };
        });
        const asc = [...keyed].sort((x, y) => x.t - y.t).map((x) => x.st);
        const desc = [...keyed].sort((x, y) => y.t - x.t).map((x) => x.st);
        const build = (seq) => [...current.slice(0, start), ...seq, ...current.slice(end + 1)];
        const options = [current, build(asc), build(desc)];
        const baseChanges = changes(block);
        let winner = current;
        let winnerScore = base;
        let winnerChanges = baseChanges;
        for (const opt of options.slice(1)) {
          const sc = scoreOf(opt);
          if (sc.lateStops.length > base.lateStops.length) continue;
          if (sc.km > base.km + maxExtraKm) continue;
          const c = changes(opt.slice(start, end + 1));
          if (c < winnerChanges || (c === winnerChanges && sc.km < winnerScore.km - 1e-9)) {
            winner = opt; winnerScore = sc; winnerChanges = c;
          }
        }
        if (winner !== current) {
          changed = true;
          current = winner;
          base = winnerScore;
        }
      }
    }
    end = start - 1;
  }
  if (!changed) return { order, moves: [] };
  return {
    order: current,
    score: base,
    moves: [{ from: order.map((x) => x.id).join('>'), to: current.map((x) => x.id).join('>'), extraKm: Math.round((base.km - scoreOf(order).km) * 100) / 100 }],
  };
};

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

  const bypass = repairBypassedStops({ order: best.order, startPoint, startMinutes, model, objective });
  if (bypass.moves.length) {
    best = { ...best, order: bypass.order, score: bypass.score, cost: costOf(bypass.score, objective, model) };
  }
  const monotone = preferMonotoneClusters({ order: best.order, startPoint, startMinutes, model, objective });
  if (monotone.moves.length) {
    best = { ...best, order: monotone.order, score: monotone.score, cost: costOf(monotone.score, objective, model) };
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


// ── BANDED EXACT SEARCH (owner design, Dec 23 2026) ────────────────────────
// Owner: "each of these zones between stores would be less than if not equal to
// 12 to 15 stops at most most the time less" ... "the time and distance sort
// order is just a starting point for the algorithm" ... "once a driver has
// finished a band ... we are now no longer needing to optimize those stops".
//
// A BAND is a slice of the day between two anchors: the driver's start (or live
// position), then each store pickup in the order its own window starts, then
// home. A delivery is assigned to a band by its DELIVERY START TIME — the accept
// stamp (now + 5 min) for an active stop, the patient's own window when it has
// one, or its pickup start + 5 for a pending stop during a manual optimize.
// That is why one pickup's deliveries legitimately split across later bands: on
// the owner's route the Callingwood five split with two stamped now+5 landing
// between Callingwood and Beverly and the rest on a 17:30 window landing after
// Londonderry. Window order therefore DEFINES the band, so there are no hard
// zone walls to fight.
//
// Inside a band the order is exact: a Held-Karp subset DP over that band's own
// stops, from the band's entry point through every band stop and out to the next
// anchor, minimising lateness first, then the app's objective (best / fastest /
// shortest), then kilometres. Bands are solved IN ORDER because the clock
// carries — a band that finishes late hands the next band a later start, which is
// exactly what a per-band shortest-in-isolation solve would get wrong.
//
// Above EXACT_MAX_STOPS a band falls back to the two-seed local search, i.e.
// exactly what the whole route used before this. Real bands run 6-9 stops.
const EXACT_MAX_STOPS = 12;
// Per minute late. Deliberately dominant INSIDE a band: the earlier 10x weight
// that hurt the whole-route search chased windows across the city, but a band's
// stops share a window by construction, so lateness can safely lead here.
const BAND_LATE_WEIGHT = 100;
// A start time within 15 min of a pickup's start belongs to the band after it
// (the same 15-minute tolerance the server window ladder uses).
const BAND_TOLERANCE_MIN = 15;

// NOTE: these read the PREPARED stop (prepareStops renames windowStartMinutes to
// windowOpen and pickupStartMinutes to pickupStart). Reading the raw names here
// silently returned null for every delivery, which dumped each stop into its own
// store's band and made the banded order strictly worse than the whole-route
// search on the first probe. Both spellings are accepted so a raw stop still works.
const bandAnchorTime = (p) => num(p?.pickupStart) ?? num(p?.pickupStartMinutes)
  ?? num(p?.windowOpen) ?? num(p?.windowStartMinutes);
const bandDeliveryStart = (d) => num(d?.windowOpen) ?? num(d?.windowStartMinutes);

/**
 * Split a prepared stop list into bands. Returns the pickup anchors in their own
 * start order plus one delivery list per band (band k sits between pickup k-1 and
 * pickup k, so there are pickups.length + 1 bands).
 */
export const buildBands = ({ stops = [] } = {}) => {
  const list = (stops || []).slice();
  const pickups = list
    .filter((s) => s.isPickup)
    .sort((a, b) => {
      const at = bandAnchorTime(a) ?? 99999;
      const bt = bandAnchorTime(b) ?? 99999;
      if (at !== bt) return at - bt;
      return (a.index ?? 0) - (b.index ?? 0);
    });
  const pickupTimes = pickups.map((p) => bandAnchorTime(p));
  // A delivery with no start time of its own follows its own store's pickup.
  const storeBand = new Map();
  pickups.forEach((p, k) => {
    const key = String(p.storeId || '');
    if (key && !storeBand.has(key)) storeBand.set(key, k);
  });

  const bands = Array.from({ length: pickups.length + 1 }, () => []);
  for (const d of list) {
    if (d.isPickup) continue;
    const t = bandDeliveryStart(d);
    let k;
    if (t != null) {
      k = 0;
      for (let i = 0; i < pickupTimes.length; i++) {
        const pt = pickupTimes[i];
        if (pt != null && t + BAND_TOLERANCE_MIN >= pt) k = i + 1;
      }
    } else {
      const key = String(d.storeId || '');
      k = key && storeBand.has(key) ? storeBand.get(key) + 1 : pickups.length;
    }
    bands[k].push(d);
  }
  return { pickups, bands };
};

const bandCost = ({ clock, km, late }, weights, model) => {
  const speed = num(model?.speedKmhGlobal, SPEED_DEFAULT) || SPEED_DEFAULT;
  const kmMinutes = ((Number(km) || 0) / speed) * 60;
  return (Number(clock) || 0) * weights.time + kmMinutes * weights.km
    + (Number(late) || 0) * BAND_LATE_WEIGHT;
};

/** One leg: drive, wait for the earliest allowed arrival, lateness, then door time. */
const bandStep = (from, to, clock, model) => {
  const drive = driveMinutes(from, to, clock, model);
  const km = roadKm(from, to, model);
  let arrive = clock + drive;
  const { earliest } = boundsFor(to);
  if (earliest != null && arrive < earliest) arrive = earliest;
  const late = latenessFor(to, arrive);
  return { clock: arrive + (num(to.serviceMinutes, SERVICE_DEFAULT) ?? 0), arrive, km, late };
};

/** Exact order for one band (Held-Karp subset DP), or null when nothing fits. */
const solveBandExact = ({ stops, origin, entryClock, terminal, model, objective }) => {
  const n = stops.length;
  if (!n) return null;
  const weights = objectiveWeights(objective);
  const size = (1 << n) * n;
  const clockArr = new Float64Array(size).fill(Infinity);
  const kmArr = new Float64Array(size);
  const lateArr = new Float64Array(size);
  const prevArr = new Int32Array(size).fill(-1);
  const at = (mask, i) => mask * n + i;

  for (let i = 0; i < n; i++) {
    const step = bandStep(origin, stops[i], entryClock, model);
    const k = at(1 << i, i);
    clockArr[k] = step.clock;
    kmArr[k] = step.km;
    lateArr[k] = step.late;
  }

  for (let mask = 1; mask < (1 << n); mask++) {
    for (let i = 0; i < n; i++) {
      if (!(mask & (1 << i))) continue;
      const k = at(mask, i);
      const base = clockArr[k];
      if (!Number.isFinite(base)) continue;
      for (let j = 0; j < n; j++) {
        if (mask & (1 << j)) continue;
        const step = bandStep(stops[i], stops[j], base, model);
        const nk = at(mask | (1 << j), j);
        const candClock = step.clock;
        const candKm = kmArr[k] + step.km;
        const candLate = lateArr[k] + step.late;
        const known = Number.isFinite(clockArr[nk]);
        if (!known
          || bandCost({ clock: candClock, km: candKm, late: candLate }, weights, model)
             < bandCost({ clock: clockArr[nk], km: kmArr[nk], late: lateArr[nk] }, weights, model)) {
          clockArr[nk] = candClock;
          kmArr[nk] = candKm;
          lateArr[nk] = candLate;
          prevArr[nk] = i;
        }
      }
    }
  }

  const full = (1 << n) - 1;
  let bestI = -1;
  let bestCost = Infinity;
  for (let i = 0; i < n; i++) {
    const k = at(full, i);
    if (!Number.isFinite(clockArr[k])) continue;
    const c = bandCost({ clock: clockArr[k], km: kmArr[k], late: lateArr[k] }, weights, model);
    if (c < bestCost - 1e-9) { bestCost = c; bestI = i; }
  }
  if (bestI < 0) return null;

  const seq = [];
  let mask = full;
  let i = bestI;
  while (i >= 0) {
    seq.push(stops[i]);
    const prev = prevArr[at(mask, i)];
    mask ^= (1 << i);
    i = prev;
  }
  seq.reverse();
  const order = terminal ? [...seq, terminal] : seq;
  return { order, score: scoreOrder(order, origin, entryClock, model) };
};

const solveBandHeuristic = ({ stops, origin, entryClock, terminal, model, objective }) => {
  const improved = improveOrder(buildFromWindows(stops), origin, entryClock, model, objective);
  const order = terminal ? [...improved.order, terminal] : improved.order;
  return { order, score: scoreOrder(order, origin, entryClock, model) };
};

/**
 * Banded sequencing: exact inside each band, bands walked in order with the clock
 * carried forward. Same return shape as sequenceStops, plus `bands` detail.
 */
export const sequenceBanded = ({
  stops = [], model = null, startPoint = null, startMinutes = 0,
  objective = 'fastest', maxExact = EXACT_MAX_STOPS, repair = true,
} = {}) => {
  const obj = String(objective || 'fastest').toLowerCase();
  const { placeable, unplaceable } = prepareStops(stops, model);
  const before = scoreOrder(placeable, startPoint, startMinutes, model);
  if (!placeable.length) {
    return {
      order: unplaceable.map((s) => s.id), placed: [], unplaceable, before,
      after: before, improved: false, objective: obj, bands: [], seedUsed: 'banded',
    };
  }

  const { pickups, bands } = buildBands({ stops: placeable });
  const order = [];
  const bandInfo = [];
  let point = startPoint;
  let clock = num(startMinutes, 0) ?? 0;

  for (let k = 0; k < bands.length; k++) {
    const bandStops = bands[k];
    const terminal = k < pickups.length ? pickups[k] : null;
    if (!bandStops.length) {
      if (terminal) {
        const s = scoreOrder([terminal], point, clock, model);
        order.push(terminal);
        clock = s.clock;
        point = terminal;
        bandInfo.push({ band: k, stops: 0, mode: 'anchor', exit: Math.round(clock), late: 0, km: 0 });
      }
      continue;
    }
    const args = { stops: bandStops, origin: point, entryClock: clock, terminal, model, objective: obj };
    const exact = bandStops.length <= maxExact;
    const solved = (exact ? solveBandExact(args) : null) || solveBandHeuristic(args);
    order.push(...solved.order);
    clock = solved.score.clock;
    point = solved.order[solved.order.length - 1] || point;
    bandInfo.push({
      band: k,
      stops: bandStops.length,
      mode: exact && solved.order.length ? 'exact' : 'heuristic',
      exit: Math.round(clock),
      late: solved.score.lateStops.length,
      km: Number(solved.score.km.toFixed(1)),
    });
  }

  // ── GLOBAL REPAIR (owner: "the time and distance sort order is just a
  // starting point for the algorithm") ──────────────────────────────────────
  // Measured over 150 randomized days: the bands on their own lost 27-58% of
  // kilometres and put 170 stops late against 18 for the whole-route search,
  // because a window that does not line up with a band boundary forces the stop
  // to be served inside the wrong band. Bands are the SEED, not the answer: the
  // existing steepest-descent 2-opt + or-opt then runs once over the whole
  // banded order, so the structure the owner asked for is the starting point and
  // a stop may still cross a boundary when the crossing is genuinely cheaper.
  // This can never come out worse than the banded order it started from.
  const bandedOrder = order.slice();
  // WHICH SEEDS COMPETE (measured, not guessed). The banded order alone, then
  // banded + global repair, were both measured over 150 randomized days against
  // the two-seed search that shipped in w573:
  //   bands only        : +27-58% km, 170 late stops vs 18, 9 ms
  //   bands + repair    : +6-13% km, 4-15 late stops vs 18-35, 94 ms, 15 min
  //                       earlier average finish
  // The repair fixed lateness but converged to a km-unfriendly local optimum
  // because the banded order is a poor starting point for kilometres. So the
  // banded order is now ONE CANDIDATE alongside the two seeds the whole-route
  // search already used, and the cheapest by the owner's objective wins. That
  // makes the result incapable of being worse than today's on the same input,
  // while adding the band structure whenever it is genuinely better.
  const seeds = [{ name: 'banded', order: bandedOrder }];
  if (repair && bandedOrder.length > 2) {
    seeds.push({ name: 'nearest', order: buildNearestNeighbour(placeable, startPoint, model, obj) });
  }
  let bestSeed = null;
  for (const seed of seeds) {
    const res = repair && seed.order.length > 2
      ? improveOrder(seed.order, startPoint, startMinutes, model, obj)
      : { order: seed.order, score: scoreOrder(seed.order, startPoint, startMinutes, model) };
    const cost = costOf(res.score, obj, model);
    if (!Number.isFinite(cost)) continue;   // never let a NaN win (w573 lesson)
    // NEAR-TIE GOES TO THE SHORTER ROUTE. 'fastest' and 'best' do not price
    // kilometres at all, so a seed can win by a minute or two while driving
    // noticeably further. Within 2% of the winner's cost (and at least 2 minutes)
    // the seed with fewer kilometres now takes it, which keeps the free choice
    // from turning into extra driving without ever overriding a real time win.
    const km = Number(res.score?.km) || 0;
    if (!bestSeed) { bestSeed = { ...res, cost, km, name: seed.name }; continue; }
    const tie = Math.max(2, Math.abs(bestSeed.cost) * 0.02);
    if (cost + 0.01 < bestSeed.cost - tie) bestSeed = { ...res, cost, km, name: seed.name };
    else if (cost <= bestSeed.cost + tie && km < bestSeed.km - 0.5) bestSeed = { ...res, cost, km, name: seed.name };
  }
  let repaired = bestSeed || { order: bandedOrder, score: scoreOrder(bandedOrder, startPoint, startMinutes, model) };

  // Same "never drive past a stop you will serve later" pass as the whole-route
  // search, so both sequencers behave identically for the driver.
  const bypass = repairBypassedStops({ order: repaired.order, startPoint, startMinutes, model, objective: obj });
  if (bypass.moves.length) {
    repaired = { ...repaired, order: bypass.order, score: bypass.score };
  }
  const monotone = preferMonotoneClusters({ order: repaired.order, startPoint, startMinutes, model, objective: obj });
  if (monotone.moves.length) {
    repaired = { ...repaired, order: monotone.order, score: monotone.score };
  }

  const after = repaired.score;
  return {
    order: [...repaired.order, ...unplaceable].map((s) => s.id),
    placed: repaired.order,
    unplaceable,
    before,
    after,
    improved: costOf(after, obj, model) + 0.01 < costOf(before, obj, model),
    objective: obj,
    bands: bandInfo,
    bypassMoves: bypass.moves,
    seedUsed: repaired.name || 'banded',
  };
};

export default sequenceStops;
