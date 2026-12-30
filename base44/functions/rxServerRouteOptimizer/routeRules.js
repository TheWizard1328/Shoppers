// ─────────────────────────────────────────────────────────────────────────────
// routeRules.js — THE SINGLE RULE BASE for route optimization + polyline
// generation. OWNER DIRECTIVE (Oct 21 2026): "one set of rules, two engines".
//
// Imported by BOTH engines:
//   • CLIENT  — clientRouteEngine.js, serverOptimizationMode.js,
//              routePolylineGenerator.js (bundled by Vite)
//   • SERVER  — rxServerRouteOptimizer/entry.ts (Deno, relative import)
//
// RULE: every sequencing/window/polyline-eligibility/dwell rule lives HERE and
// ONLY here. Engines pass shape adapters (plain accessors) — they must never
// re-implement a rule. If you change route behavior, you change this file.
//
// PARITY CHECKLIST (owner directive Oct 30 2026: "any changes that I make to the
// route optimizer should be mirrored both client and server side ... eventually
// we would be getting rid of the client side"). Before shipping ANY optimizer
// change, confirm BOTH engines pick it up:
//   1. Sequencing inputs      → resolveSequenceSearch() here (client v13 had its
//                              own copy; that is exactly how the order drifted)
//   2. Window bands / 2h sort → windowBandSort / windowBandOfStop here
//   3. ISP-before-ISD, pickup-before-pending → enforceIspBeforeIsd /
//                              enforcePickupBeforePendingDeliveries here
//   4. Dwell + same-address   → dwellMinutesForStop / isSameAddressAnchor here
//   5. Polyline eligibility   → isPolylineEligibleStop here
//   6. ETA ladder             → client calculateRealTimeETA chain, mirrored in
//                              entry.ts; window floors + dwell caps must match
// If a rule cannot live here (HERE/Google request shape), keep the mapping in a
// resolver function in THIS file and call it from both engines.
// ─────────────────────────────────────────────────────────────────────────────

// 2-hour chronology bands (owner rule Oct 5 2026)
export const TIME_BAND_MINUTES = 120;

// Dwell + same-address rules (owner ladder rules)
export const SAME_ADDRESS_TRAVEL_MINUTES = 2;
export const PICKUP_DWELL_MINUTES = 15;
export const DELIVERY_DWELL_MINUTES = 5;
export const SAME_ADDRESS_KM = 0.05;

// ─── Route preference → HERE sequence search (OWNER DIRECTIVE Oct 30 2026) ───
// "Any changes that I make to the route optimizer should be mirrored both client
// and server side." The Fastest / Shortest / Best preference used to be applied
// by each engine on its own (the client in v13, the server not at all) — exactly
// the drift this file exists to prevent. BOTH engines now call this one helper:
//   fastest  → mode=fastest,  improveFor=time      (quickest total drive)
//   shortest → mode=shortest, improveFor=distance   (fewest total km)
//   best     → mode=fastest,  improveFor=time       (quality is rejected by v8)
// Traffic awareness adds HERE's traffic flag to the FASTEST modes only: HERE's
// shortest mode has no traffic weighting, so it is omitted there rather than
// silently degrading the request.
export const ROUTE_PREFERENCE_VALUES = ['fastest', 'shortest', 'best'];

export function resolveSequenceSearch({ routePreference, trafficAware, transportMode = 'car' } = {}) {
  const pref = ROUTE_PREFERENCE_VALUES.includes(routePreference) ? routePreference : 'fastest';
  // HERE's traffic flag is a CAR concept. WINTER MODE (owner rule Dec 1 2026)
  // routes cycling legs as pedestrian, and asking for traffic on a pedestrian
  // search is not valid, so it is dropped for every non-car mode here - one rule
  // for both engines (this file is the shared resolver).
  const _isCarMode = String(transportMode || 'car') === 'car';
  const traffic = trafficAware === true && _isCarMode;
  if (pref === 'shortest') {
    return { preference: pref, traffic: false, mode: `shortest;${transportMode}`, improveFor: 'distance' };
  }
  // OWNER REPORT Nov 12 2026 (verified against the live HERE endpoint): v8
  // findsequence2 answers 400 "Parameter 'improveFor' only accepts 'time' or
  // 'distance'" for improveFor=quality, so the "best" preference used to make
  // EVERY sequencing call fail and the route fell back to crow-flies ordering.
  // "best" now asks for time and keeps HERE's balanced default through the
  // traffic flag, which is what quality was meant to express.
  return {
    preference: pref,
    traffic,
    mode: `fastest;${transportMode};traffic:${traffic ? 'enabled' : 'disabled'}`,
    improveFor: 'time',
  };
}

// ─── Cycling loop pending? (OWNER DIRECTIVE Nov 12 2026) ────────────────────
// "We should be smart enough to realize that the only cycling marker is the
// cycling route END marker, which is the starting marker for the remaining
// driving route. There are no cycling markers prior to it, so we should just be
// optimizing from the end marker onward."
// A cycling shape only exists while there is at least one real cycling DELIVERY
// left to ride. Once the loop is done (or before it starts on a route that only
// carries the markers), the start/end markers are plain DRIVING waypoints: the
// end marker is simply where driving resumes. Both engines use this one test so
// the split, the leg modes and the polyline call count can never disagree.
export function hasPendingCyclingLoop(stops = []) {
  return (Array.isArray(stops) ? stops : []).some((s) => {
    if (!s) return false;
    const isMarker = s.isCyclingMarker === true || s.delivery?.is_cycling_marker === true;
    if (isMarker) return false;
    const mode = String(s.transportMode ?? s.delivery?.transport_mode ?? '').toLowerCase();
    return mode === 'cycling';
  });
}

// Missing/invalid time → Infinity (both engines' canonical semantics).
export function parseTimeToMinutes(timeStr) {
  if (!timeStr || typeof timeStr !== 'string') return Infinity;
  const parts = timeStr.split(':');
  if (parts.length < 2) return Infinity;
  const h = parseInt(parts[0], 10);
  const m = parseInt(parts[1], 10);
  if (isNaN(h) || isNaN(m)) return Infinity;
  return h * 60 + m;
}

export function formatMinutesToTime(totalMinutes) {
  const m = Math.max(0, Math.round(Number(totalMinutes) || 0));
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

// Crow-flies distance in km (pure math, shared by both engines).
// ── RULE: degenerate (zero-length) legs — SHARED, both engines ───────────────
// OWNER REPORT (Nov 20 2026): "there's an interstore with a store pickup directly
// after it at the same location and it's just drawing a straight line for the
// isNextDelivery stop, which happens to be an interstore drop off."
// Both providers collapse consecutive duplicate waypoints: HERE Router v8 (and
// Google Directions) return FEWER sections/legs than were requested, so every
// section after the duplicate is read at the wrong index. The section that ends
// up with no data is filled with a crow-flies straight line, which is exactly the
// symptom. Fix: never SEND a duplicate waypoint, and expand the response back to
// one section per original leg with a zero-length section for the collapsed pair.
// Every downstream consumer keeps its 1:1 leg/section index math.
export const DEGENERATE_LEG_KM = 0.05;

const _encodeCoords = (coords) => {
  let lastLat = 0, lastLng = 0, out = '';
  const enc = (value) => {
    let v = value < 0 ? (-value * 2 - 1) : (value * 2);
    let str = '';
    while (v >= 0x20) { str += String.fromCharCode((0x20 + (v % 0x20)) + 63); v = Math.floor(v / 0x20); }
    return str + String.fromCharCode(v + 63);
  };
  for (const [lat, lng] of coords) {
    const latE5 = Math.round(Number(lat) * 1e5);
    const lngE5 = Math.round(Number(lng) * 1e5);
    out += enc(latE5 - lastLat) + enc(lngE5 - lastLng);
    lastLat = latE5;
    lastLng = lngE5;
  }
  return out;
};

/**
 * Splits a waypoint list into the points to actually request and a per-leg flag
 * marking legs whose two ends sit on top of each other.
 *   points[i] -> points[i+1] is degenerate when degenerate[i] === true.
 */
export function splitDegenerateLegs(points = []) {
  const pts = (points || []).map((p) => ({ lat: Number(p?.lat), lon: Number(p?.lon) }));
  const degenerate = [];
  const requestPoints = [];
  for (let i = 0; i < pts.length; i += 1) {
    if (i > 0) {
      // REVERTED (Nov 30 2026): treating every non-identical pair as a real leg
      // let an arrived driver's GPS-to-stop leg (~50 m) through as a genuine
      // request, which replaced the whole current-leg chain with a stub and
      // visually DELETED the active leg. Back to the distance threshold.
      const d = crowFliesKm(pts[i - 1], pts[i]);
      degenerate.push(Number.isFinite(d) && d <= DEGENERATE_LEG_KM);
    }
    if (i === 0 || degenerate[i - 1] === false) requestPoints.push(pts[i]);
  }
  return { requestPoints, degenerate };
}

/**
 * Expands provider sections (one per REQUESTED leg) back to one entry per ORIGINAL
 * leg. Collapsed legs get a zero-length section so indexes stay aligned.
 */
export function expandDegenerateSections({ points = [], degenerate = [], sections = [], transportMode = 'driving' }) {
  const out = [];
  let cursor = 0;
  for (let i = 0; i < points.length - 1; i += 1) {
    if (degenerate[i]) {
      // OWNER RULE (Nov 20 2026): at a CLUSTERED location the FIRST stop in the
      // order owns the polyline that arrives at the cluster; every other stop at
      // that location gets NO polyline; the last one there is the origin of the
      // next leg. So a collapsed leg carries no geometry at all (null, never a
      // 2-point stub) and is flagged degenerate_leg so both generators skip
      // their straight-line recovery for it.
      out.push({
        encoded_polyline: null,
        estimated_distance_km: 0,
        estimated_duration_minutes: 0,
        transport_mode: transportMode,
        degenerate_leg: true,
      });
    } else {
      out.push(sections[cursor] ?? null);
      cursor += 1;
    }
  }
  return out;
}

export function crowFliesKm(a, b) {
  if (!a || !b) return Infinity;
  const R = 6371;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = (((b.lon ?? b.lng) - (a.lon ?? a.lng)) * Math.PI) / 180;
  const s = Math.sin(dLat / 2) ** 2 +
    Math.cos((a.lat * Math.PI) / 180) * Math.cos((b.lat * Math.PI) / 180) *
    Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

// ── RULE: the ACCEPT STAMP is distance-aware ────────────────────────────────
// OWNER DIRECTIVE (Dec 24 2026): "that delivery start time for the deliveries
// when they're being accepted should get stamped with these times that I'm
// suggesting ... not an in-memory time stamp but an actual delivery time stamp.
// This is why the accept all path would first sort all the accepted stops based
// on their distance from store then stamp them with these new time stamps for the
// delivery start times then sort them based on those times so that this way all
// of these stops get sorted not only into the time windows but within those
// windows are sorted based on the distance from the store in order to give the
// optimizer fairly decent starting order to begin its optimization."
//
// WHY A RAMP AND NOT A STEP AT THE RADIUS: this value is not a private sort key.
// It is stored on the record, printed on the stop card, and read as a HARD FLOOR
// by enforceFloorChronology, the driving-tail ladder and the band seed. A cliff
// at the radius would stamp two stops a block apart 30-60 minutes apart, and a
// hard floor can never be undone afterwards. The ramp is continuous and monotone
// in distance, so it produces exactly "nearest the store first" with no wall.
//
// WHY DISTANCE FROM ITS OWN STORE AND NOT TOWARDS THE NEXT PICKUP: at accept time
// the next pickup is not settled and it moves once the driver starts, so a
// direction baked into a persisted stamp goes stale. The store is fixed.
export const ACCEPT_STAMP_BASE_MIN = 5;
export const ACCEPT_STAMP_NEAR_KM = 3;
export const ACCEPT_STAMP_MIN_PER_KM = 2.5;
export const ACCEPT_STAMP_MAX_OFFSET_MIN = 60;

/** Minutes added to the accept clock for a stop this far from its own store. */
export function acceptStampOffsetMinutes(distanceKm) {
  const d = Number(distanceKm);
  if (!Number.isFinite(d) || d <= ACCEPT_STAMP_NEAR_KM) return ACCEPT_STAMP_BASE_MIN;
  const ramp = ACCEPT_STAMP_BASE_MIN + (d - ACCEPT_STAMP_NEAR_KM) * ACCEPT_STAMP_MIN_PER_KM;
  return Math.min(ACCEPT_STAMP_MAX_OFFSET_MIN, Math.round(ramp));
}

/**
 * The delivery start a freshly ACCEPTED stop should carry: the batch's accept
 * clock plus a distance offset from its own store, then the cycling loop's say
 * (w688) so an accepted stop can never be stamped inside a loop it is not part
 * of. Returns minutes-from-midnight, or null when the accept clock is unknown.
 */
export function distanceAcceptStamp({
  acceptMinutes = null,
  distanceKm = null,
  isCyclingStop = false,
  loopStartMinutes = null,
  loopEndMinutes = null,
} = {}) {
  // Number(null) is 0, so a missing clock must be rejected BEFORE coercing.
  const base = acceptMinutes == null || acceptMinutes === '' ? null : Number(acceptMinutes);
  if (base != null && !Number.isFinite(base)) return null;
  if (base == null) return null;
  const stamped = base + acceptStampOffsetMinutes(distanceKm);
  const looped = resolvePendingLoopStart({
    isCyclingStop,
    stopStartMinutes: stamped,
    loopStartMinutes,
    loopEndMinutes,
  });
  // null means "this route has no loop", NOT zero o'clock: Number(null) is 0 and
  // a bare Number.isFinite(Number(x)) check would stamp midnight.
  if (looped == null) return stamped;
  const n = Number(looped);
  return Number.isFinite(n) ? n : stamped;
}

// ── RULE: pickup-window inheritance ──────────────────────────────────────────
// The single formula both engines use: a windowless patient delivery inherits
// its pickup's window START + 5 min. Returns the formatted window or null.
export function inheritedPickupWindowStart(pickupWindowStart) {
  const m = parseTimeToMinutes(pickupWindowStart);
  if (m === Infinity || m <= 0) return null;
  return formatMinutesToTime(m + 5);
}
// A patient delivery with NO window of its own inherits its pickup's window
// START + 5 min (Accept All stamps now+5 on windowless deliveries; windowless
// stops must never sort before their pickup's window band).
// Adapters: patientOf(s), puidOf(s), windowOf(s), setWindowOf(s, w),
//           isPickupOf(s), pickupKeyOf(s), pickupWindowOf(s) (optional override)
export function inheritPickupWindows(stops, adapters) {
  const {
    patientOf = (s) => s.patientId,
    puidOf = (s) => s.puid,
    windowOf = (s) => s.windowStart,
    setWindowOf = (s, w) => { s.windowStart = w; },
    isPickupOf = (s) => s.isPickup,
    pickupKeyOf = (s) => s.stopId,
    pickupWindowOf = null,
  } = adapters || {};

  const pickupWindowByStopId = new Map();
  for (const s of stops || []) {
    if (!isPickupOf(s)) continue;
    const w = pickupWindowOf ? pickupWindowOf(s) : windowOf(s);
    pickupWindowByStopId.set(pickupKeyOf(s), { start: w ?? null });
  }
  let inherited = 0;
  for (const s of stops || []) {
    if (!patientOf(s) || !puidOf(s)) continue;
    const own = windowOf(s);
    if (own && parseTimeToMinutes(own) !== Infinity) continue;
    const w = inheritedPickupWindowStart(pickupWindowByStopId.get(puidOf(s))?.start);
    if (w) {
      setWindowOf(s, w);
      inherited++;
    }
  }
  return inherited;
}

// ── RETIRED (Nov 3 2026): windowBandSort / enforceWindowDeadlines ───────────
// OWNER SPEC, verbatim: "we are basically supposed to use the time windows as
// gates for ordering meaning deliveries must be done after the delivery start
// time anytime after the delivery start time and if there is a delivery end
// time the optimizer should be able to place that stop anywhere prior to that
// end time and not have to hoist it first if there's time to get to it with
// other stops before it."
// Both helpers below are NO LONGER CALLED by either engine. Windows now travel
// with the HERE waypoint payload (both sides, ±30-minute sway, past starts
// clamped to the current time, pickups never gated), so HERE sequences by road
// while honouring them and no post-hoc band sort or hoist pass runs at all.
// Measured on the real Nov 3 route: the old banded order drove 142.2 km, this
// is 122.3 km. Kept only as reference — do NOT re-wire them.

// ── RULE: 2-hour window-band chronology sort (RETIRED — see above) ───────────
// BAND = the stop's EARLIEST SERVABLE TIME (owner rule Oct 5 2026): no window,
// or a window already open (TODAY routes only) → the "now" band (earliest);
// a future window → its window's chronological band. Stable — ties keep the
// caller's order (HERE drive-time order). Returns the sorted array.
// windowOf(s): the stop's window-start string (or null).
export function windowBandOfStop(stop, { routeIsToday, currentMinutes, windowOf }) {
  const nowBand = Math.floor(currentMinutes / TIME_BAND_MINUTES);
  const m = parseTimeToMinutes(windowOf(stop) || '');
  if (!Number.isFinite(m) || m <= 0) return nowBand; // no window → servable now
  if (routeIsToday && m <= currentMinutes) return nowBand; // window already open → servable now
  return Math.floor(m / TIME_BAND_MINUTES); // future window → chronological band
}

export function windowBandSort(stops, { routeIsToday, currentMinutes, windowOf }) {
  const bandOf = (stop) => windowBandOfStop(stop, { routeIsToday, currentMinutes, windowOf });
  const inputOrder = new Map((stops || []).map((s, i) => [s, i]));
  return [...(stops || [])].sort((a, b) => {
    const bandDiff = bandOf(a) - bandOf(b);
    if (bandDiff !== 0) return bandDiff;
    // OWNER SPEC (Nov 3 2026) SUPERSEDES the Oct 30 "closes first" hoist:
    // "deliveries must be done after the delivery start time, anytime after
    // the delivery start time, and if there is a delivery END time the
    // optimizer should be able to place that stop ANYWHERE prior to that end
    // time and not have to hoist it first if there's time to get to it with
    // other stops before it."
    // So inside a band the road order (HERE drive time) now decides, full stop.
    // A stop is no longer pulled to the front because its window merely closes
    // sooner — that hoist is what sent the owner's 13:30-15:30 stop 10 km east
    // first, back west for six stops, then east again past it for two more.
    // Deadline protection moved to enforceWindowDeadlines below, which lifts a
    // stop only when the forward clock proves it would otherwise arrive late.
    return (inputOrder.get(a) ?? 0) - (inputOrder.get(b) ?? 0);
  });
}

// ── RULE: window STARTS gate the clock, window ENDS are deadlines ────────────
// OWNER SPEC (Nov 3 2026), verbatim: "we are basically supposed to use the time
// windows as gates for ordering meaning deliveries must be done after the
// delivery start time anytime after the delivery start time and if there is a
// delivery end time the optimizer should be able to place that stop anywhere
// prior to that end time and not have to hoist it first if there's time to get
// to it with other stops before it."
// Walks the order with a forward clock (wait for a start that has not opened
// yet, then add leg + dwell) and lifts ONLY a stop the simulation proves will
// arrive after its own window end. The lift is the smallest one that fixes the
// violation (nearest earlier slot first) and it never increases the total
// number of late stops. No end time → never lifted, ever.
// Adapters: startOf(s), endOf(s), coordsOf(s) -> {lat,lng}|null or legMinutes(a,b).
export function enforceWindowDeadlines(stops, {
  currentMinutes,
  startOf,
  endOf,
  coordsOf,
  legMinutes,
  dwellMinutes = 2,
  averageSpeedKph = 32,
  maxLifts = 6,
} = {}) {
  const toMin = (v) => {
    const m = parseTimeToMinutes(v || '');
    return Number.isFinite(m) && m > 0 ? m : NaN;
  };
  const legMin = (a, b) => {
    try {
      if (legMinutes) {
        const m = legMinutes(a, b);
        if (Number.isFinite(m) && m >= 0) return m;
      }
      const ca = coordsOf ? coordsOf(a) : null;
      const cb = coordsOf ? coordsOf(b) : null;
      if (ca && cb && Number.isFinite(ca.lat) && Number.isFinite(cb.lat)) {
        const dLat = ((cb.lat - ca.lat) * Math.PI) / 180;
        const dLng = ((cb.lng - ca.lng) * Math.PI) / 180;
        const h = Math.sin(dLat / 2) ** 2
          + Math.cos((ca.lat * Math.PI) / 180) * Math.cos((cb.lat * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
        const km = 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)));
        return Math.max(1, Math.round((km / Math.max(10, averageSpeedKph)) * 60));
      }
    } catch (_) { /* fall through to the generic hop */ }
    return 5;
  };
  const simulate = (arr) => {
    let t = Number.isFinite(currentMinutes) ? currentMinutes : 0;
    const arrivals = [];
    let violations = 0;
    for (let i = 0; i < arr.length; i++) {
      if (i > 0) t += legMin(arr[i - 1], arr[i]);
      const st = toMin(startOf ? startOf(arr[i]) : null);
      if (Number.isFinite(st) && t < st) t = st; // gate: never before the start
      arrivals.push(t);
      const en = toMin(endOf ? endOf(arr[i]) : null);
      if (Number.isFinite(en) && t > en) violations++;
      t += dwellMinutes;
    }
    return { arrivals, violations };
  };

  let out = [...(stops || [])];
  if (out.length < 2) return out;
  let sim = simulate(out);
  for (let lift = 0; lift < maxLifts && sim.violations > 0; lift++) {
    let riskIdx = -1;
    for (let i = 0; i < out.length; i++) {
      const en = toMin(endOf ? endOf(out[i]) : null);
      if (Number.isFinite(en) && sim.arrivals[i] > en) { riskIdx = i; break; }
    }
    if (riskIdx <= 0) break; // nothing earlier to lift past
    const risky = out[riskIdx];
    const riskyEnd = toMin(endOf ? endOf(risky) : null);
    let applied = false;
    for (let j = riskIdx - 1; j >= 0; j--) {
      const cand = out.slice();
      cand.splice(riskIdx, 1);
      cand.splice(j, 0, risky);
      const candSim = simulate(cand);
      const riskyOnTime = !Number.isFinite(riskyEnd) || candSim.arrivals[j] <= riskyEnd;
      if (riskyOnTime && candSim.violations < sim.violations) {
        out = cand;
        sim = candSim;
        applied = true;
        break;
      }
    }
    if (!applied) break;
  }
  return out;
}

// Gate for the band sort: does ANY stop carry a real future-ish window?
// windowOf(s) as above. Returns true when at least one stop has a
// resolvable window start > 00:00.
export function hasTimeWindows(stops, windowOf) {
  return (stops || []).some((s) => {
    const m = parseTimeToMinutes(windowOf(s) || '');
    return Number.isFinite(m) && m > 0;
  });
}

// ── RULE: ISP-before-ISD ordering constraint ──────────────────────────────────
// InterStore deliveries (ISD) must never precede their source pickup (ISP);
// ISD.puid === ISP.stop_id. Fixpoint swap loop, stable otherwise.
// Adapters: idOf(s), deliveryIdOf(s), puidOf(s), stopIdOf(s)
export function enforceIspBeforeIsd(stops, adapters) {
  const {
    idOf = (s) => s.id,
    deliveryIdOf = (s) => s.deliveryId,
    puidOf = (s) => s.puid,
    stopIdOf = (s) => s.stopId,
  } = adapters || {};
  let ordered = [...(stops || [])];
  const ispByStopId = new Map(ordered
    .filter((s) => String(deliveryIdOf(s) || '').startsWith('ISP'))
    .map((s) => [String(stopIdOf(s)), s]));
  let swapped = true;
  while (swapped) {
    swapped = false;
    for (let i = 0; i < ordered.length; i++) {
      const stop = ordered[i];
      if (String(deliveryIdOf(stop) || '').startsWith('ISD') && puidOf(stop)) {
        const linkedISP = ispByStopId.get(String(puidOf(stop)));
        if (!linkedISP) continue;
        const ispIdx = ordered.findIndex((s) => idOf(s) === idOf(linkedISP));
        if (ispIdx > i) {
          const tmp = ordered[i];
          ordered[i] = ordered[ispIdx];
          ordered[ispIdx] = tmp;
          swapped = true;
          break;
        }
      }
    }
  }
  return ordered;
}

// ── RULE: pending deliveries follow their pickup (LIVE route) ────────────────
// A PENDING patient stop cannot be delivered before its source pickup is
// visited (puid → pickup stop on the same route). In-hand stops (en_route /
// in_transit) are NOT constrained (owner rule Oct 1 2026). Fixpoint swap,
// mirrors enforceIspBeforeIsd. Adapters: idOf, patientOf, puidOf,
// statusOf, isPickupOf, pickupKeyOf.
export function enforcePickupBeforePendingDeliveries(stops, adapters) {
  const {
    idOf = (s) => s.id,
    patientOf = (s) => s.patientId,
    puidOf = (s) => s.puid,
    statusOf = (s) => s.status,
    isPickupOf = (s) => s.isPickup,
    pickupKeyOf = (s) => s.stopId,
  } = adapters || {};
  let ordered = [...(stops || [])];
  const pickupByKey = new Map(ordered.filter((s) => isPickupOf(s)).map((s) => [String(pickupKeyOf(s)), s]));
  let swapped = true;
  while (swapped) {
    swapped = false;
    for (let i = 0; i < ordered.length; i++) {
      const stop = ordered[i];
      const isPending = String(statusOf(stop) || '').toLowerCase() === 'pending';
      if (!isPending || !patientOf(stop) || !puidOf(stop)) continue;
      const pickup = pickupByKey.get(String(puidOf(stop)));
      if (!pickup) continue;
      const pIdx = ordered.findIndex((s) => idOf(s) === idOf(pickup));
      if (pIdx > i) {
        const tmp = ordered[i];
        ordered[i] = ordered[pIdx];
        ordered[pIdx] = tmp;
        swapped = true;
        break;
      }
    }
  }
  return ordered;
}

// ─────────────────────────────────────────────────────────────────────────────
// RULE: an IN-HAND stop is never dragged behind its own pickup
// (owner directive Nov 3 2026: "it is the delivery must be after pickup rule
// I think. even though this stop is already in transit. That status should
// negate the pickup before delivery rule.")
//
// The pickup-first constraint exists because the driver cannot hand over meds
// still sitting on the store shelf. A stop that is en_route/in_transit already
// HAS its meds in hand, so the constraint does not apply to it at all: its own
// window decides its position, exactly like every other in-hand stop.
//
// TWO GATES ADDED (owner report Dec 23 2026). He started a route with the
// Hamptons pickup as #1 and next, accepted its 7 pending deliveries, and the
// pickup fell to #7: "So it needs to stop clearing the next stop flag when
// Accepting stops." Accept stamps each accepted stop with now+5 as its start
// (01:46), which is earlier than the pickup's own window (10:00), so this lift
// read every one of them as "leads" and moved them all ahead of the pickup that
// feeds them. The meds are NOT in hand in that case: the pickup has not been
// collected and its window has not even opened. So a lift is now refused when
//   · the pickup is PINNED as the route's next stop (the driver is driving to
//     it), or
//   · the pickup's window start is still in the FUTURE relative to the route
//     clock, i.e. the store is not collecting yet.
// The Nov 25 transferred-stop case (meds collected earlier, pickup window
// already open) still lifts exactly as before.
//
// RUns LAST, after the window bands / pickup swaps / ISP-ISD passes, so no
// earlier swap can leave an in-hand stop sitting behind its own pickup. Only
// lifts the delivery AHEAD of the pickup; never pushes anything else around.
//   · in-hand delivery whose pickup is AHEAD of it, and
//   · (its start is blank — in-hand blanks lead the route) or
//   · (its start is at/before the pickup's start),
// moves to just before that pickup. A stop whose window opens AFTER the
// pickup's window stays put: it was sequenced there on purpose.
// ── RULE: PICKUP WINDOW SEQUENCE (owner directive Nov 4 2026) ───────────────
// "The delivery time windows for pickups are only designed to make sure the
// pickups are in the right sequence before a route starts, and to keep them in
// the right sequence throughout the day. When it comes to live sequencing the
// delivery END times for pickups aren't absolute — all that matters is that
// pickups are sequenced in the right order based on their pickup START windows."
//
// So: unfilled pickups are ordered by their window START relative to each
// other, start only (never an end), every time the route is sequenced —
// including mid-day retries and live re-optimizations. Everything that is not
// an unfilled pickup keeps its position, so geography between pickups survives.
/**
 * OWNER RULE (Dec 9 2026): "start making it so that the sequencer uses the
 * current time in memory for any delivery start times that are in the past."
 * A start time that has already passed is not an ordering fact — it is a floor
 * already met, so it reads as NOW. Without this, a stale 15:00 stamp keeps
 * dragging its stop to the front of a 4 pm route ahead of 16:15 starts, even
 * though every one of them is simply "deliver now" and none carries an end
 * time to respect. Callers pass todayMinutes only on TODAY's route; future and
 * historical routes keep their real chronology.
 */
export function floorMinutesAtNow(startMinutes, todayMinutes) {
  // A blank start is NOT midnight: Number(null) and Number('') are 0, and a
  // floor of 0 would sort a timeless stop to the front of the day. Only a real
  // number (or numeric string) is a floor at all.
  if (startMinutes === null || startMinutes === undefined || startMinutes === '') return null;
  const s = Number(startMinutes);
  const n = Number(todayMinutes);
  if (!Number.isFinite(s)) return null;
  if (!Number.isFinite(n)) return s;
  return s < n ? n : s;
}

export function enforcePickupWindowOrder(stops, adapters) {
  const {
    isPickupOf = (s) => s.isPickup,
    statusOf = (s) => s.status,
    startOf = (s) => s.deliveryTimeStart,
    parseStart = null,
  } = adapters || {};
  const parse = parseStart || ((v) => {
    const m = String(v || '').trim().match(/^(\d{1,2}):(\d{2})/);
    return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
  });
  const CLOSED = new Set(['completed', 'failed', 'cancelled', 'returned']);
  const isOpenPickup = (s) => !!isPickupOf(s) && !CLOSED.has(String(statusOf(s) || '').toLowerCase());
  let ordered = [...(stops || [])];
  if (ordered.filter(isOpenPickup).length < 2) return ordered;
  let guard = 0;
  let moved = true;
  while (moved && guard < 200) {
    moved = false;
    guard += 1;
    const idxs = ordered.reduce((acc, s, i) => (isOpenPickup(s) ? acc.concat(i) : acc), []);
    for (let k = 0; k < idxs.length - 1; k++) {
      const a = ordered[idxs[k]];
      const b = ordered[idxs[k + 1]];
      const sa = parse(startOf(a));
      const sb = parse(startOf(b));
      if (Number.isFinite(sa) && Number.isFinite(sb) && sb < sa) {
        ordered.splice(idxs[k + 1], 1);
        ordered.splice(idxs[k], 0, b);
        moved = true;
        break;
      }
    }
  }
  return ordered;
}

export function enforceInHandBeforeItsPickup(stops, adapters) {
  const {
    idOf = (s) => s.id,
    patientOf = (s) => s.patientId,
    puidOf = (s) => s.puid,
    statusOf = (s) => s.status,
    isPickupOf = (s) => s.isPickup,
    pickupKeyOf = (s) => s.stopId,
    startOf = (s) => s.deliveryTimeStart,
    parseStart = null,
    latOf = (s) => s.lat,
    lngOf = (s) => s.lng,
    nextOf = (s) => s.isNextDelivery,
    nowMinutes = null,
  } = adapters || {};
  const parse = parseStart || ((v) => {
    const m = String(v || '').trim().match(/^(\d{1,2}):(\d{2})/);
    return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
  });
  const IN_HAND = new Set(['en_route', 'in_transit']);
  const ptOf = (s) => {
    const lat = Number(latOf(s));
    const lng = Number(lngOf(s));
    return Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
  };
  const meters = (a, b) => {
    if (!a || !b) return null;
    const rad = Math.PI / 180;
    const dLat = (b.lat - a.lat) * rad;
    const dLng = (b.lng - a.lng) * Math.cos(((a.lat + b.lat) / 2) * rad);
    return Math.sqrt(dLat * dLat + dLng * dLng) * 6371000;
  };
  /**
   * OWNER DIRECTIVE (Nov 25 2026): "if a stop is transferred to a new date and a
   * pickup already exists for its store the pickup-before-delivery rule does not
   * apply because the stop is already in transit, so it can be optimized
   * anywhere on the road including before it's picked up if that makes the route
   * shorter or faster." So the lift no longer drops the stop in the slot
   * immediately before its pickup: it goes to the CHEAPEST slot of the run ahead
   * of the pickup (never behind it). Without coordinates it falls back to the
   * old immediately-before behaviour.
   */
  const cheapestSlotBefore = (list, stop, pickupIdx) => {
    const stopPt = ptOf(stop);
    if (!stopPt || pickupIdx <= 0) return pickupIdx;
    let bestIdx = pickupIdx;
    let bestCost = Infinity;
    for (let pos = 0; pos < pickupIdx; pos++) {
      const prev = pos > 0 ? ptOf(list[pos - 1]) : null;
      const next = ptOf(list[pos]);
      const toStop = meters(prev, stopPt) ?? meters(next, stopPt) ?? 0;
      const fromStop = meters(stopPt, next) ?? 0;
      const replaced = meters(prev, next) ?? 0;
      const cost = toStop + fromStop - replaced;
      if (cost < bestCost) { bestCost = cost; bestIdx = pos; }
    }
    return bestIdx;
  };
  let ordered = [...(stops || [])];
  const pickupByKey = new Map(ordered.filter((s) => isPickupOf(s)).map((s) => [String(pickupKeyOf(s)), s]));
  if (pickupByKey.size === 0) return ordered;
  let guard = 0;
  let moved = true;
  while (moved && guard < 200) {
    moved = false;
    guard += 1;
    for (let i = 0; i < ordered.length; i++) {
      const stop = ordered[i];
      if (isPickupOf(stop) || !patientOf(stop) || !puidOf(stop)) continue;
      if (!IN_HAND.has(String(statusOf(stop) || '').toLowerCase())) continue;
      const pickup = pickupByKey.get(String(puidOf(stop)));
      if (!pickup) continue;
      const pIdx = ordered.findIndex((s) => idOf(s) === idOf(pickup));
      if (pIdx < 0 || pIdx > i) continue; // pickup already after the stop (or absent)
      // The pinned next stop is never jumped by its own deliveries.
      if (nextOf(pickup) === true) continue;
      const dStart = parse(startOf(stop));
      const pStart = parse(startOf(pickup));
      // A pickup whose window has not opened yet has not been collected: the
      // meds cannot be in hand, so nothing of that puid runs ahead of it.
      const clockNow = Number(nowMinutes);
      if (Number.isFinite(pStart) && Number.isFinite(clockNow) && pStart > clockNow) continue;
      const leads = !Number.isFinite(dStart) || !Number.isFinite(pStart) || dStart <= pStart;
      if (!leads) continue;
      ordered.splice(i, 1);
      const target = ordered.findIndex((s) => idOf(s) === idOf(pickup));
      ordered.splice(cheapestSlotBefore(ordered, stop, target), 0, stop);
      moved = true;
      break;
    }
  }
  return ordered;
}

// ── RULE: cycling block structure (owner report Nov 3 2026) ──────────────────
// A cycling loop is ONE contiguous block in the route:
//     [cycling START marker] → [every cycling-mode stop] → [cycling END marker]
// and every non-cycling stop is AFTER the end marker (leading pickups / already
// finished work excepted — they are the loop's origin and stay in front).
//
// Symptom that produced this rule: Robert's route came back with the END marker
// at position 9, one driving delivery right behind it, and the three remaining
// cycling stops scattered at 11-13 — driving stops "optimized before the
// cycling stops instead of after the cycling end marker" — from BOTH the manual
// optimize FAB and the Start button. Every earlier pass (window bands, pickup
// follow, ISP/ISD, unit micro-sort, in-hand repair) sorts stops individually and
// has no idea the loop is structural, so ANY of them can pull a driving stop
// into the block. This rule runs LAST in both engines: it takes whatever order
// those passes produced and restores the block, keeping each group's relative
// order (so window chronology inside the cycling stops and inside the driving
// stops survives untouched).
//
// Returns a NEW array. No-op (same array content, in original order) when the
// route has no end marker or no cycling stops — a route without an end marker is
// a single-pool driving route by owner rule (Sep 8 2026).
export function enforceCyclingBlock(stops, adapters) {
  const {
    idOf = (s) => s?.id,
    notesOf = (s) => s?.deliveryNotes,
    isMarkerOf = (s) => s?.isCyclingMarker === true,
    transportModeOf = (s) => s?.transportMode,
    statusOf = (s) => s?.status,
  } = adapters || {};
  const ordered = [...(stops || [])];
  if (ordered.length < 2) return ordered;

  const notesOfLower = (s) => String(notesOf(s) || '').toLowerCase();
  const isMarker = (s) => isMarkerOf(s) === true;
  const isCycleStop = (s) => !isMarker(s) && String(transportModeOf(s) || '').toLowerCase() === 'cycling';
  const isFinished = (s) => ['completed', 'failed', 'cancelled'].includes(String(statusOf(s) || '').toLowerCase());

  const endMarker = ordered.find((s) => isMarker(s) && notesOfLower(s).includes('end') && !isFinished(s)) || null;
  const cyclingStops = ordered.filter((s) => isCycleStop(s) && !isFinished(s));
  if (!endMarker || cyclingStops.length === 0) return ordered;

  const startMarker = ordered.find((s) => isMarker(s) && notesOfLower(s).includes('start') && !isFinished(s)) || null;
  // End marker that carried "start" in its notes (defensive): never treat it as both.
  const startIsEnd = startMarker && idOf(startMarker) === idOf(endMarker);

  const blockIds = new Set(
    [startIsEnd ? null : startMarker, ...cyclingStops, endMarker]
      .filter(Boolean)
      .map((s) => String(idOf(s)))
  );
  const blockMembers = ordered.filter((s) => blockIds.has(String(idOf(s))));
  if (blockMembers.length <= 1) return ordered;

  const firstBlockIdx = ordered.findIndex((s) => blockIds.has(String(idOf(s))));
  if (firstBlockIdx < 0) return ordered;

  // Everything the loop has to travel through already ordered, EXCLUDING the
  // markers themselves (they are positional anchors, placed by this rule).
  const cyclingOrdered = ordered.filter((s) => isCycleStop(s) && !isFinished(s) && blockIds.has(String(idOf(s))));

  const leading = ordered.slice(0, firstBlockIdx);
  const trailing = ordered.filter((s) => !blockIds.has(String(idOf(s))) && !leading.includes(s));

  const next = [
    ...leading,
    ...(startIsEnd ? [] : startMarker ? [startMarker] : []),
    ...cyclingOrdered,
    endMarker,
    ...trailing,
  ];

  // Preserve length and identity — a rule bug must never drop or duplicate a stop.
  if (next.length !== ordered.length) return ordered;
  const sameOrder = next.every((s, i) => idOf(s) === idOf(ordered[i]));
  return sameOrder ? ordered : next;
}

// ── RULE: a pending stop's place relative to the cycling loop ────────────────
// OWNER REPORT (Dec 24 2026): "why is the route optimizer optimizing a
// non-cycling stop inside the cycling loop. Also when I do a manual rope
// optimization and the optimizing panel with the before and after pops up I am
// seeing the pending stops as well showing up inside the cycling route they're
// supposed to be optimized inside the loop only if those pending stops are hard
// with cycling and the rest are supposed to optimized outside of the week.
// Supposed to be using an in-memory delivery start time for the pending stops
// that are cycling to use the start time within the loop and the non-cycling
// markers for the pending stop that's supposed to have recycling end marker plus
// 5 minutes."
//
// The sequencers order stops by their start time, and a PENDING stop has no real
// window of its own — it used to get its own pickup's start + 5. On a cycling
// route that pickup start is when the driver COLLECTED the bags (09:09 on
// Robert's Dec 24 route), which sits before the loop, so pending driving stops
// were sequenced up beside the bike loop and the pending cycling stop could be
// dragged out of it. The rule is structural instead:
//   • a pending stop that is part of the loop (transport_mode 'cycling', not a
//     marker) starts INSIDE the loop window — its pickup-derived time clamped
//     between the start marker and the end marker;
//   • every other pending stop starts AFTER the loop — the cycling END marker's
//     time + 5 minutes, never earlier than a real window it already carries.
// Both values are for SEQUENCING only; nothing here touches the record.
export const PENDING_AFTER_LOOP_MINUTES = 5;

const _idOfSafe = (s) => s?.id;

/**
 * The loop's own clock, read from the markers that define it.
 * Returns null when the route has no cycling shape (no end marker).
 */
export function cyclingLoopBounds(stops, adapters) {
  const {
    notesOf = (s) => s?.deliveryNotes ?? s?.delivery_notes,
    isMarkerOf = (s) => s?.isCyclingMarker === true || s?.is_cycling_marker === true,
    statusOf = (s) => s?.status,
    startOf = (s) => s?.windowStart ?? s?.deliveryTimeStart ?? s?.delivery_time_start,
    etaOf = (s) => s?.deliveryTimeEta ?? s?.delivery_time_eta,
  } = adapters || {};
  const list = Array.isArray(stops) ? stops : [];
  const isFinished = (s) => ['completed', 'failed', 'cancelled'].includes(String(statusOf(s) || '').toLowerCase());
  const noteOf = (s) => String(notesOf(s) || '').toLowerCase();
  const markerMin = (s) => {
    const a = parseTimeToMinutes(startOf(s));
    if (Number.isFinite(a) && a > 0) return a;
    const b = parseTimeToMinutes(etaOf(s));
    return Number.isFinite(b) && b > 0 ? b : null;
  };
  const endMarker = list.find((s) => isMarkerOf(s) && noteOf(s).includes('end')) || null;
  if (!endMarker) return null;
  const startMarker = list.find((s) => isMarkerOf(s) && noteOf(s).includes('start')
    && String(_idOfSafe(s)) !== String(_idOfSafe(endMarker))) || null;
  const endMinutes = markerMin(endMarker);
  // The start marker's own time is used even when it is FINISHED: on a loop being
  // ridden right now (Robert's Dec 24 route) the start marker is completed and its
  // 12:10 is exactly the time the loop opened, which is what a pending cycling
  // stop has to be pulled up to. Dropping it for finished markers left the clamp
  // with no lower bound and the pending cycling stop stayed at its stale 09:09.
  const startMinutes = startMarker ? markerMin(startMarker) : null;
  if (endMinutes == null && startMinutes == null) return null;
  return { startMinutes, endMinutes };
}

/**
 * The in-memory start a PENDING stop should sequence with on a cycling route.
 * Returns minutes-from-midnight, or null when the stop keeps its own window
 * (no loop on this route).
 */
export function resolvePendingLoopStart({ isCyclingStop, stopStartMinutes = null, loopStartMinutes = null, loopEndMinutes = null } = {}) {
  const own = Number.isFinite(Number(stopStartMinutes)) && Number(stopStartMinutes) > 0 ? Number(stopStartMinutes) : null;
  const loopStart = Number.isFinite(Number(loopStartMinutes)) && Number(loopStartMinutes) > 0 ? Number(loopStartMinutes) : null;
  const loopEnd = Number.isFinite(Number(loopEndMinutes)) && Number(loopEndMinutes) > 0 ? Number(loopEndMinutes) : null;
  if (loopEnd == null && loopStart == null) return null;
  if (isCyclingStop) {
    // Inside the loop: never before the loop opens, never after it closes.
    const base = own ?? loopStart ?? loopEnd;
    // No usable loop start (marker missing or untimed): the loop's close is the
    // earliest honest place for a pending cycling stop, never before the loop.
    const low = loopStart ?? loopEnd ?? base;
    const high = Math.max(low, loopEnd ?? base);
    return Math.min(Math.max(base, low), high);
  }
  // Outside the loop: the end marker + 5, and never earlier than a later window.
  const afterLoop = (loopEnd ?? loopStart) + PENDING_AFTER_LOOP_MINUTES;
  return own == null ? afterLoop : Math.max(own, afterLoop);
}

// ── RULE: polyline eligibility ───────────────────────────────────────────────
// ONLY en_route + in_transit stops (plus cycling markers and cycling-mode
// stops) receive polylines. A pending stop hasn't been picked up yet — no
// driving path renders into it; legs BRIDGE across pending stops.
export function isPolylineEligibleStop({ status, isCyclingMarker, transportMode }) {
  const st = String(status || '').toLowerCase();
  // OWNER RULE (Nov 24 2026): ONLY active stops carry a polyline. A PENDING stop
  // gets no leg and never anchors one — cycling markers and cycling-mode stops
  // included. Before this, `isCyclingMarker` and `transportMode === 'cycling'`
  // returned true regardless of status, so pending cycling markers (the second
  // marker of a loop, stale loop markers) drew legs and acted as origins.
  if (st === 'pending') return false;
  if (st === 'en_route' || st === 'in_transit') return true;
  if (isCyclingMarker === true) return true;
  if (String(transportMode || '').toLowerCase() === 'cycling') return true;
  return false;
}

// ── RULE: co-located stops share ONE inbound line (owner request Nov 18 2026) ─
// Two stops at the same address (multi-suite building, duplicate address) are
// ONE place on the map. Only the FIRST stop of that cluster may carry a
// polyline into the location; every later stop at the same point must have its
// leg CLEARED. Before this rule each co-located stop kept its own degenerate
// stub, so markers 23 and 24 both drew a line to the same door (owner report).
// Clustering now means IDENTICAL coordinates (owner rule Nov 27 2026).
export const CO_LOCATED_MAX_KM = 0.05; // legacy radius, no longer used for clustering
export const CO_LOCATED_EPSILON_DEG = 1e-6; // ~0.11 m — the same GPS point
export function isCoLocatedStop(prevStop, stop, _maxKm = CO_LOCATED_MAX_KM) {
  const a = { lat: Number(prevStop?.lat ?? prevStop?.latitude), lon: Number(prevStop?.lon ?? prevStop?.lng ?? prevStop?.longitude) };
  const b = { lat: Number(stop?.lat ?? stop?.latitude), lon: Number(stop?.lon ?? stop?.lng ?? stop?.longitude) };
  if (![a.lat, a.lon, b.lat, b.lon].every(Number.isFinite)) return false;
  // OWNER RULE (Nov 27 2026): a cluster means the SAME GPS point, not a nearby
  // one. 6442 and 6428 184 Street NW are separate addresses 40 m apart in one
  // townhouse cul-de-sac and each must draw its own legs. Visual overlap when
  // the map is zoomed out is handled by marker clustering, which is separate.
  return Math.abs(a.lat - b.lat) <= CO_LOCATED_EPSILON_DEG
    && Math.abs(a.lon - b.lon) <= CO_LOCATED_EPSILON_DEG;
}

// ── RULE: co-located stop ids for a whole ordered route (SHARED, both engines) ─
// OWNER REPORT (Nov 24 2026): after a cycling loop was created, one or two
// PENDING markers inside the loop still drew polylines, and the manual FAB could
// not clear them. The owner's diagnosis was exact: the second marker of a
// clustered set is not supposed to have a polyline at all, and because the
// generators simply SKIP it, a leg left over from an earlier pass was never
// cleared.
// This returns the ids of every stop that sits at (or within CO_LOCATED_MAX_KM
// of) the stop immediately BEFORE it in route order. Callers must NULL the stored
// leg for these ids even when they have no fresh geometry, and must never fall
// back to a stored leg for them.
export function coLocatedStopIds(orderedStops = [], maxKm = CO_LOCATED_MAX_KM) {
  const ids = new Set();
  for (let i = 1; i < orderedStops.length; i += 1) {
    const prev = orderedStops[i - 1];
    const cur = orderedStops[i];
    if (!cur || cur.id == null) continue;
    if (isCoLocatedStop(prev, cur, maxKm)) ids.add(String(cur.id));
  }
  return ids;
}

// ── RULE: dwell minutes per stop type ────────────────────────────────────────
// extra_time override, else pickups 15 / deliveries 5 (ETA ladder dwell).
export function dwellMinutesForStop({ extraTime, isPickup }) {
  const extra = Number(extraTime);
  if (Number.isFinite(extra) && extra > 0) return extra;
  return isPickup ? PICKUP_DWELL_MINUTES : DELIVERY_DWELL_MINUTES;
}

// ── RULE: same-address adjacency (2-minute travel cap) ────────────────────────
export function isSameAddressAnchor(a, b, km = SAME_ADDRESS_KM) {
  const d = crowFliesKm(a, b);
  return Number.isFinite(d) && d < km;
}

// ═══════════════════════════════════════════════════════════════════════════
// RULE: unit-number micro-sort for clustered stops (SHARED, both engines)
// ═══════════════════════════════════════════════════════════════════════════
// OWNER SPEC (Oct 26 2026, restated Nov 2 2026): "stops that share the same
// address or GPS coordinates should be getting subsorted via their unit
// numbers." A building with units 222 / 312 / 210 / 336 must be walked
// 210 -> 222 -> 312 -> 336, not in whatever order findsequence2 returned.
//
// Clustering: identical rounded GPS (4dp ≈ 11 m) OR identical normalized
// street address (unit/apt/suite/room/floor tokens stripped, because units in
// one building often carry slightly different coordinates).
// PUID-partitioned: units sort WITHIN each pickup chain only, so a delivery can
// never jump ahead of its own pickup; chains keep their first-appearance order.
//
// The client engine (clientRouteEngine.js) and the server engine (entry.ts)
// both call THIS function with their own adapters — one rule, two engines.
export const UNIT_GPS_PRECISION = 4;
// Strips the unit TOKEN *and its value* ('Unit 222', 'Apt #12B', '#222')
// so the same building collapses to one address key.
const UNIT_TOKEN_RX = /(?:\b(?:UNIT|APT|APARTMENT|SUITE|STE|RM|ROOM|FL|FLOOR|BLDG|BUILDING|BAY|SPC|SPACE)\b\.?\s*#?\s*[A-Z0-9-]+|#\s*[A-Z0-9-]+)/gi;

export function normalizeAddressKey(address) {
  const addr = String(address || '').trim();
  if (!addr) return '';
  return addr
    .toUpperCase()
    .replace(UNIT_TOKEN_RX, ' ')
    .replace(/[^A-Z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Numeric-aware: 210 < 222 < 312 < 336; unnumbered after numbered; letters A/B/C.
// ─────────────────────────────────────────────────────────────────────────────
// POLYLINE CHAIN RULES - SINGLE SOURCE OF TRUTH
// OWNER DIRECTIVE (Nov 16 2026): the client generator and rxServerRouteOptimizer
// must never drift apart. Every origin / deviation-via / live-GPS decision lives
// HERE and both engines import it. Change it once, both sides inherit it.
// ─────────────────────────────────────────────────────────────────────────────

// ── LAST-RESORT ORIGIN COORDS (owner bug, Nov 20 2026) ───────────────────────
// "the cycling route start marker ... pinned the origin for the polyline all the
// way back to the Callingwood pickup which was stop number eight and this cycling
// route start marker is stop 25, should have been pinned to stop 24."
//
// A finished stop's coords are normally resolved from the patient / store records.
// When those lookups miss (patients or stores not loaded in that run, a deleted
// patient, a store with no coordinates) the stop was silently DROPPED from the
// origin candidates, so the pick fell back to whatever older finished stop still
// resolved - here the Callingwood cycling pickup at stop 8 - and a 32.6 km leg
// was drawn where the real leg was 3 km.
//
// A finished stop ALWAYS knows where it ended: the last point of its own stored
// polyline. Decoding that gives the origin coordinates with no patient or store
// data at all, so a lookup miss can never push the origin backwards again.
const _decodeLastPoint = (encoded) => {
  if (typeof encoded !== 'string' || encoded.length < 4) return null;
  let i = 0, lat = 0, lng = 0;
  const readVal = () => {
    let res = 0, shift = 0, b;
    do {
      if (i >= encoded.length) return null;
      b = encoded.charCodeAt(i++) - 63;
      res |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    return (res & 1) ? ~(res >> 1) : (res >> 1);
  };
  while (i < encoded.length) {
    const dLat = readVal();
    if (dLat === null) break;
    const dLng = readVal();
    if (dLng === null) break;
    lat += dLat;
    lng += dLng;
  }
  if (!lat && !lng) return null;
  // 1e5 is the standard; breadcrumbs use 1e7. Pick the scale that lands in range.
  for (const scale of [1e5, 1e7]) {
    const la = lat / scale, ln = lng / scale;
    if (Math.abs(la) <= 90 && Math.abs(ln) <= 180) return { lat: la, lng: ln };
  }
  return null;
};

export const polylineEndPoint = (delivery) => {
  if (!delivery) return null;
  const enc = delivery.encoded_polyline || delivery.finished_leg_encoded_polyline || null;
  return _decodeLastPoint(enc);
};

// The chain origin: the finished stop with the HIGHEST stop_order (that is the
// order everything downstream is drawn in), then the driver's home when nothing
// has been finished. NEVER the live GPS and NEVER the first active stop - an
// origin equal to the destination draws a closed loop.
export const pickPolylineOrigin = ({ finishedWithCoords = [], home = null, resolveMissingCoords = null } = {}) => {
  const _ok = (p) => p && Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng ?? p.lon));
  // Fill coordinate gaps BEFORE sorting: a finished stop with no resolved coords
  // is repaired from its own stored polyline end (or the caller's resolver) so it
  // stays in the race to be the origin. Dropping it is what sent
  // the origin 16 stops backwards on Nov 20 2026.
  const _filled = (finishedWithCoords || []).map((p) => {
    if (!p) return p;
    if (_ok(p)) return p;
    const fb = (resolveMissingCoords ? resolveMissingCoords(p.record) : null) || polylineEndPoint(p.record);
    if (!_ok(fb)) return p;
    return { ...p, lat: Number(fb.lat), lng: Number(fb.lng ?? fb.lon), coordsFromPolyline: true };
  });
  // ── THE ORIGIN IS THE STOP FINISHED LAST IN TIME (owner rule, Dec 28 2026) ──
  // Owner: "that theory for the Callingwood pickup fits way better because this
  // was an issue we had a while ago that I thought was fixed."
  // It was only half fixed on Nov 20 2026: that fix stopped a finished stop from
  // being DROPPED when its coordinates did not resolve, but it kept the RANKING,
  // which is the actual bug. Ranking by stop_order assumes the finished prefix is
  // a faithful completion order. It is not. A store pickup finished in the
  // morning can sit ABOVE the stop the driver just finished once the route has
  // been renumbered mid-route, and then a stop created mid-route (a cycling
  // marker, a return, a retry, an in_transit pickup) has its inbound leg drawn
  // from that old pickup. That is exactly the Callingwood pickup -> Londonderry
  // cycling start marker leg: 28.52 km of road out of the store door, where the
  // real hop was 3.73 km from the Beverly delivery finished 13 minutes before the
  // marker existed. Completion time is the only honest chronology, and the
  // current-leg picker (polylineOriginRules.resolvePolylineOrigin) has always
  // sorted this way, so this also ends the drift between the two pickers.
  // stop_order survives only as a TIE-BREAK for stops finished in the same
  // minute, and as the fallback order for a finished stop with no timestamp.
  const _finishedAtMs = (p) => {
    const raw = p?.finishedAt
      ?? p?.record?.actual_delivery_time
      ?? p?.record?.updated_date
      ?? p?.record?.created_date
      ?? null;
    if (!raw) return null;
    const t = new Date(raw).getTime();
    return Number.isFinite(t) ? t : null;
  };
  const _sorted = _filled
    .filter(_ok)
    .sort((a, b) => {
      const ta = _finishedAtMs(a);
      const tb = _finishedAtMs(b);
      if (ta != null && tb != null && ta !== tb) return tb - ta;
      if (ta != null && tb == null) return -1;
      if (ta == null && tb != null) return 1;
      return (Number(b.stop_order) || 0) - (Number(a.stop_order) || 0);
    });
  if (_sorted.length) {
    const w = _sorted[0];
    const _timed = _finishedAtMs(w) != null;
    return {
      lat: Number(w.lat),
      lng: Number(w.lng ?? w.lon),
      source: `last_finished_stop#${Number(w.stop_order) || 0}`,
      // Which rule actually decided it: 'finished_at' (completion time) or
      // 'stop_order' (no timestamp on any candidate, or a same-minute tie).
      pickedBy: _timed ? 'finished_at' : 'stop_order',
      record: w.record || null,
    };
  }
  if (_ok(home)) return { lat: Number(home.lat), lng: Number(home.lng ?? home.lon), source: 'home', record: null };
  return null;
};

// The live GPS fix is skipped when the driver is standing on the target stop:
// passing through a point you are already at adds no shape and HERE collapses
// the section into a single point.
// OWNER RULE (Dec 2 2026): the driver's live location is only worth a via when
// it is genuinely BETWEEN the two ends of the leg. Sitting on the last finished
// stop (the origin) or on the next stop (the destination) makes the provider
// collapse origin -> GPS -> stop, which is how the current leg kept coming back
// as a stub. One constant for both ends.
export const LIVE_VIA_MIN_KM = 0.1;

// Only the leg the driver is driving NOW may bend through deviation points. The
// origin is a finished stop (its own points are never used) and no later stop
// contributes any.
export const legContributesVias = (groupIndex, localIndex) =>
  Number(groupIndex) === 0 && Number(localIndex) === 0;

export const deviationViasForLeg = ({ groupIndex = 0, localIndex = 0, deviations = null, suppress = false } = {}) => {
  if (suppress || !legContributesVias(groupIndex, localIndex)) return [];
  return Array.isArray(deviations) ? deviations : [];
};

export const shouldInsertLiveVia = (liveVia, stop, origin) => {
  if (!liveVia) return false;
  const lat = Number(liveVia.lat);
  const lng = Number(liveVia.lng ?? liveVia.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  const _near = (pt) => {
    if (!pt) return false;
    const pLat = Number(pt.lat), pLng = Number(pt.lng ?? pt.lon);
    if (!Number.isFinite(pLat) || !Number.isFinite(pLng)) return false;
    return kmBetween({ lat, lng }, { lat: pLat, lng: pLng }) <= LIVE_VIA_MIN_KM;
  };
  // OWNER RULE (Dec 2 2026): ignore the driver's location when he is too close
  // to EITHER end of the polyline. A via parked on the destination was already
  // dropped; a via parked on the ORIGIN (the last finished stop he has just
  // left, or is still sitting at) is just as useless and is the case that kept
  // collapsing the current leg into a stub.
  if (_near(stop)) return false;
  if (_near(origin)) return false;
  return true;
};

export function compareUnitNumbers(a, b) {
  const sa = String(a ?? '').trim();
  const sb = String(b ?? '').trim();
  const ma = sa.match(/^(\d+)\s*(.*)$/);
  const mb = sb.match(/^(\d+)\s*(.*)$/);
  if (ma && mb) {
    const diff = Number(ma[1]) - Number(mb[1]);
    if (diff !== 0) return diff;
    return (ma[2] || '').localeCompare(mb[2] || '');
  }
  if (ma) return -1;
  if (mb) return 1;
  return sa.localeCompare(sb);
}

export function unitNumberMicroSort(stops, adapters = {}) {
  const {
    idOf = (s) => s?.id,
    unitOf = (s) => s?.unitNumber,
    addressOf = (s) => s?.address,
    coordsOf = (s) => (Number.isFinite(Number(s?.lat)) && Number.isFinite(Number(s?.lng)) ? { lat: Number(s.lat), lng: Number(s.lng) } : null),
    puidOf = (s) => s?.puid,
    eligible = () => true,
  } = adapters;
  if (!Array.isArray(stops) || stops.length < 2) return stops;

  const roundGps = (v) => Number(Number(v).toFixed(UNIT_GPS_PRECISION));
  const processed = new Set();

  for (let i = 0; i < stops.length; i++) {
    if (processed.has(i) || !eligible(stops[i])) continue;
    const aCoords = coordsOf(stops[i]);
    const aLat = aCoords ? roundGps(aCoords.lat) : null;
    const aLng = aCoords ? roundGps(aCoords.lng) : null;
    const aAddr = normalizeAddressKey(addressOf(stops[i]));
    const groupIndices = [i];
    for (let j = i + 1; j < stops.length; j++) {
      if (processed.has(j) || !eligible(stops[j])) continue;
      const bCoords = coordsOf(stops[j]);
      const sameGps = aLat != null && !!bCoords && roundGps(bCoords.lat) === aLat && roundGps(bCoords.lng) === aLng;
      const sameAddr = !!aAddr && normalizeAddressKey(addressOf(stops[j])) === aAddr;
      if (sameGps || sameAddr) groupIndices.push(j);
    }
    if (groupIndices.length < 2) { processed.add(i); continue; }

    const byPuid = new Map();
    for (const idx of groupIndices) {
      const pk = String(puidOf(stops[idx]) || 'none');
      if (!byPuid.has(pk)) byPuid.set(pk, []);
      byPuid.get(pk).push(stops[idx]);
    }
    const partitions = [...byPuid.values()];
    partitions.forEach((part) => part.sort((x, y) => compareUnitNumbers(unitOf(x), unitOf(y))));

    const flat = [];
    const iters = partitions.map((part) => part[Symbol.iterator]());
    let more = true;
    while (more) {
      more = false;
      for (const it of iterators(iters)) {
        const next = it.next();
        if (!next.done) { flat.push(next.value); more = true; }
      }
    }
    groupIndices.forEach((idx, pos) => { stops[idx] = flat[pos]; processed.add(idx); });
  }
  return stops;
}

function* iterators(list) { for (const it of list) yield it; }

// ─────────────────────────────────────────────────────────────────────────────
// RULE 7 (OWNER SPEC Nov 3 2026): WHERE A TRANSFERRED STOP BELONGS
// ─────────────────────────────────────────────────────────────────────────────
// The pickups are the day's FIXED skeleton: home → P1 → P2 → … → Pn. They do not
// reorder before the driver goes on duty, so a stop moved to another date (or
// driver) has to be "fished into" that preset order. Only its START TIME is
// decided here; the 2-hour window band sort and the ETA ladder do the rest.
//
// The geometry: for every skeleton leg (A → B) measure how much a detour to the
// stop actually costs — costKm = (A→S) + (S→B) − (A→B). A leg only qualifies when
// the stop sits inside a corridor around it:
//   • near-end screen: the SMALLER of the angle A→S vs A→B and B→S vs B→A must be
//     within `halfAngleDeg` (30°). Taking the smaller angle is what makes a stop
//     sitting right next to one end of a long leg qualify; testing both ends at 30°
//     would reject it (owner case: a stop 0.8 km from home on an 11.8 km leg is 81°
//     off the home end but only 4° off the far end).
//   • lateral cap: perpendicular distance to the leg ≤ `maxPerpendicularKm`
//     (2.5 km). This, not the angle, is what keeps stops genuinely off-route out.
//   • projection: the stop must project onto the leg, allowing a small overshoot
//     (`minT` −0.1 … `maxT` 1.1), so a stop far past a pickup cannot join it.
//
// The cheapest qualifying leg wins:
//   • home leg (origin → P1) cheapest AND within the lead cap → START = '09:00',
//     i.e. deliver it on the way out before the first pickup (owner fallback:
//     "9am only if it works best on route to the first pickup without too much
//     deviation"). The cap is min(homeLeadMaxCostKm, 25% of the leg).
//   • a pickup leg (Pi → Pi+1) cheapest → START = Pi+1's window start + 5 min, so
//     it slots between those two pickups.
//   • nothing qualifies (or the home leg is over the cap and no pickup leg
//     qualifies) → START = the LAST pickup's window start + 5, i.e. the tail. Never
//     9am by default: an unrelated far stop would otherwise be dragged first.
export const TRANSFER_CORRIDOR = Object.freeze({
  halfAngleDeg: 30,
  maxPerpendicularKm: 2.5,
  minT: -0.1,
  maxT: 1.1,
  homeLeadMaxCostKm: 3,
  homeLeadMaxCostRatio: 0.25,
  leadTime: '09:00',
  pickupOffsetMinutes: 5,
});

const KM_PER_DEG = 111.32;

// Initial great-circle bearing A → B, degrees clockwise from north.
export function bearingBetween(a, b) {
  const la1 = Number(a?.lat) * Math.PI / 180;
  const la2 = Number(b?.lat) * Math.PI / 180;
  const dLon = (Number(b?.lng) - Number(a?.lng)) * Math.PI / 180;
  const y = Math.sin(dLon) * Math.cos(la2);
  const x = Math.cos(la1) * Math.sin(la2) - Math.sin(la1) * Math.cos(la2) * Math.cos(dLon);
  if (!Number.isFinite(y) || !Number.isFinite(x)) return NaN;
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}

// Smallest angle between two bearings, 0…180°.
export function angularGapDeg(a, b) {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return NaN;
  const v = Math.abs((a - b) % 360);
  return v > 180 ? 360 - v : v;
}

// Great-circle distance in km between two {lat,lng} points.
export function kmBetween(a, b) {
  const la1 = Number(a?.lat), lo1 = Number(a?.lng), la2 = Number(b?.lat), lo2 = Number(b?.lng);
  if (![la1, lo1, la2, lo2].every(Number.isFinite)) return NaN;
  const R = 6371.0088;
  const rla1 = la1 * Math.PI / 180, rla2 = la2 * Math.PI / 180;
  const dLat = rla2 - rla1, dLon = (lo2 - lo1) * Math.PI / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rla1) * Math.cos(rla2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

// Local flat projection (km) around `from` — accurate at city scale.
const localKm = (from, p) => {
  const lat0 = Number(from.lat) * Math.PI / 180;
  return {
    x: (Number(p.lng) - Number(from.lng)) * KM_PER_DEG * Math.cos(lat0),
    y: (Number(p.lat) - Number(from.lat)) * KM_PER_DEG,
  };
};

/**
 * Measures one corridor leg against the candidate stop.
 * Returns null when the leg is degenerate or any input lacks coordinates.
 */
export function corridorCandidate({ from, to, point, options }) {
  const o = { ...TRANSFER_CORRIDOR, ...(options || {}) };
  const legKm = kmBetween(from, to);
  const dFrom = kmBetween(from, point);
  const dTo = kmBetween(to, point);
  if (!Number.isFinite(legKm) || !Number.isFinite(dFrom) || !Number.isFinite(dTo) || legKm < 0.05) return null;

  const a = localKm(from, to);
  const s = localKm(from, point);
  const L = Math.hypot(a.x, a.y);
  const t = L > 0 ? ((s.x * a.x) + (s.y * a.y)) / (L * L) : NaN;
  const perpendicularKm = L > 0 ? Math.abs((s.x * a.y) - (s.y * a.x)) / L : NaN;

  const angleFromDeg = angularGapDeg(bearingBetween(from, to), bearingBetween(from, point));
  const angleToDeg = angularGapDeg(bearingBetween(to, from), bearingBetween(to, point));
  const nearAngleDeg = Number.isFinite(angleFromDeg) && Number.isFinite(angleToDeg)
    ? Math.min(angleFromDeg, angleToDeg)
    : (Number.isFinite(angleFromDeg) ? angleFromDeg : angleToDeg);

  const costKm = dFrom + dTo - legKm;
  const inCorridor = Number.isFinite(t)
    && t >= o.minT && t <= o.maxT
    && perpendicularKm <= o.maxPerpendicularKm
    && Number.isFinite(nearAngleDeg) && nearAngleDeg <= o.halfAngleDeg;

  return { legKm, costKm, perpendicularKm, t, angleFromDeg, angleToDeg, nearAngleDeg, inCorridor };
}

/**
 * Decides the START TIME a transferred stop gets on its new route.
 *
 * @param {object}   args
 * @param {object}   args.point     {lat,lng} of the transferred stop
 * @param {object}   args.origin    {lat,lng} route origin — driver home for an
 *                                  unstarted date, live/last position for a
 *                                  running one (null → the home leg is skipped)
 * @param {Array}    args.skeleton  ordered pickups [{ stopId, start, lat, lng }]
 * @param {object}   [args.options] overrides for TRANSFER_CORRIDOR
 * @returns {{kind:'lead'|'pickup'|'tail'|'none', startTime:string|null,
 *            pickupStopId:string|null, corridorIndex:number,
 *            costKm:number|null, detail:object|null}}
 */
export function resolveTransferStart({ point, origin, skeleton, options }) {
  const o = { ...TRANSFER_CORRIDOR, ...(options || {}) };
  const pickups = (skeleton || []).filter((p) => p && Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng)));
  const none = { kind: 'none', startTime: null, pickupStopId: null, corridorIndex: -1, costKm: null, detail: null };
  if (!pickups.length || !point || !Number.isFinite(Number(point.lat)) || !Number.isFinite(Number(point.lng))) return none;

  const legs = [];
  if (origin && Number.isFinite(Number(origin.lat)) && Number.isFinite(Number(origin.lng))) {
    legs.push({ index: 0, from: origin, to: pickups[0], pickup: pickups[0] });
  }
  for (let i = 1; i < pickups.length; i++) {
    legs.push({ index: i, from: pickups[i - 1], to: pickups[i], pickup: pickups[i] });
  }

  const scored = legs.map((leg) => {
    const c = corridorCandidate({ from: leg.from, to: leg.to, point, options: o });
    return c ? { ...leg, ...c } : null;
  }).filter(Boolean);

  const qualifies = scored.filter((s) => s.inCorridor).sort((a, b) => a.costKm - b.costKm);
  const lastStart = parseTimeToMinutes(pickups[pickups.length - 1].start);
  const tail = () => ({
    kind: 'tail',
    startTime: Number.isFinite(lastStart) && lastStart > 0 ? formatMinutesToTime(lastStart + o.pickupOffsetMinutes) : null,
    pickupStopId: pickups[pickups.length - 1].stopId || null,
    corridorIndex: -1,
    costKm: null,
    detail: null,
  });

  // The 09:00 lead only wins when the HOME leg is the CHEAPEST qualifying leg —
  // a stop sitting on or beside a later pickup always joins that pickup instead
  // (cost 0 there beats any detour out of home).
  const cheapest = qualifies[0] || null;
  const homeLeg = cheapest && cheapest.index === 0 ? cheapest : null;
  if (homeLeg) {
    const cap = Math.min(o.homeLeadMaxCostKm, Math.max(0.5, o.homeLeadMaxCostRatio * homeLeg.legKm));
    if (homeLeg.costKm <= cap) {
      return {
        kind: 'lead',
        startTime: o.leadTime,
        pickupStopId: homeLeg.pickup.stopId || null,
        corridorIndex: 0,
        costKm: homeLeg.costKm,
        detail: homeLeg,
      };
    }
  }

  const pickupLeg = qualifies.find((q) => q.index >= 1) || null;
  if (pickupLeg) {
    const base = parseTimeToMinutes(pickupLeg.pickup.start);
    return {
      kind: 'pickup',
      startTime: Number.isFinite(base) && base > 0 ? formatMinutesToTime(base + o.pickupOffsetMinutes) : null,
      pickupStopId: pickupLeg.pickup.stopId || null,
      corridorIndex: pickupLeg.index,
      costKm: pickupLeg.costKm,
      detail: pickupLeg,
    };
  }

  return tail();
}

// ═══════════════════════════════════════════════════════════════════════════
// RULE: ETA + travel-minute ladder (SHARED, both engines)
// ═══════════════════════════════════════════════════════════════════════════
// OWNER REPORT (Nov 16 2026): the owner re-optimized the same route from the
// same stop twice, once with the server engine and once with the client engine,
// and every single ETA came out different. Cause: the two engines each had
// their OWN ladder — different duration providers (server preferred Google
// Directions sections and discarded the driven pre-leg; the client preferred
// the generator's HERE section and counted it), different window fields, and
// different fallbacks (server crow-flies at 35 km/h min 2, client a flat 5).
//
// ONE RULE NOW. Order of preference for a leg's travel minutes:
//   1. the fresh provider section duration for that stop (ceil),
//   2. same-address predecessor (within SAME_ADDRESS_KM) -> 2 minutes,
//   3. the fresh sequenced leg duration (ceil), winter-padded only on the
//      CURRENT leg (see WINTER_CURRENT_LEG_BUFFER_MINUTES below),
//   4. crow-flies at the mode speed (ceil, minimum 2 minutes),
//   5. LEG_FALLBACK_MINUTES.
// A stored estimated_duration_minutes is NEVER used: it describes the stop's
// position on an OLD route and inflates ETAs (owner report Oct 15 2026, and
// again Nov 16 2026 where a 12 km stop still carried a 2-minute leg).
export const MODE_SPEED_KMH = Object.freeze({
  driving: 35, car: 35, truck: 35, van: 35,
  cycling: 15, bicycle: 15,
  walking: 5, foot: 5, pedestrian: 5,
});
export const LEG_FALLBACK_MINUTES = 5;

export function isCyclingTravelMode(mode) {
  return /cycl|bicycle|bike|walk|foot|pedestr/i.test(String(mode || ''));
}

export function legSpeedKmh(mode) {
  return MODE_SPEED_KMH[String(mode || 'driving').toLowerCase()] ?? MODE_SPEED_KMH.driving;
}

// ── WINTER MODE: the pad belongs to the CURRENT LEG ONLY ────────────────────
// OWNER RULE (Dec 1 2026): "the winter mode extra padding should only affect the
// current active next stop's ETA as this technically affects every stop after it
// as well by the same amount. by padding every stop it is inflating the entire
// route way too much ... so it would be the current leg's ETA + (5 min * winter
// buffer%) or (ETA minutes from driver's GPS to patient + 5 min) * winter
// buffer%. I am thinking the second may be better."
// The second formula is implemented. Every downstream stop already inherits the
// shift because the ladder chains from the previous stop's ETA, so padding them
// again multiplied the whole route by the factor instead of moving it once.
// Callers MUST pass winterPadFactor for the current (first) leg only.
export const WINTER_CURRENT_LEG_BUFFER_MINUTES = 5;

export function winterPaddedCurrentLegMinutes(minutes, winterPadFactor, mode = 'driving') {
  const m = Number(minutes);
  if (!Number.isFinite(m) || m <= 0) return minutes;
  const pad = Number(winterPadFactor);
  if (!Number.isFinite(pad) || pad <= 0) return m;
  if (isCyclingTravelMode(mode)) return m; // winter mode never alters cycling legs
  return Math.ceil((m + WINTER_CURRENT_LEG_BUFFER_MINUTES) * pad);
}

export function legTravelMinutesFrom({
  freshMinutes = null,
  freshLegSeconds = null,
  nearPreviousStop = false,
  mode = 'driving',
  winterPadFactor = null,
  crowFliesKmValue = null,
} = {}) {
  const fresh = Number(freshMinutes);
  if (Number.isFinite(fresh) && fresh > 0) {
    return winterPaddedCurrentLegMinutes(Math.ceil(fresh), winterPadFactor, mode);
  }
  if (nearPreviousStop) return SAME_ADDRESS_TRAVEL_MINUTES;
  const secs = Number(freshLegSeconds);
  if (Number.isFinite(secs) && secs > 0) {
    return winterPaddedCurrentLegMinutes(Math.ceil(secs / 60), winterPadFactor, mode);
  }
  const km = Number(crowFliesKmValue);
  if (Number.isFinite(km) && km >= 0) {
    const base = Math.max(2, Math.ceil((km / legSpeedKmh(mode)) * 60));
    return winterPaddedCurrentLegMinutes(base, winterPadFactor, mode);
  }
  return LEG_FALLBACK_MINUTES;
}

// ── SEQUENCER INPUT SEED (owner rule Dec 1 2026) ────────────────────────────
// The sequencer keeps the INPUT order of stops that share the same window floor
// (their cost is identical in its model), so a tied group is never repaired by
// sequencing alone — whatever order the waypoint list arrived in is the order
// that comes back. Proof (Dec 1 2026, Robert's route): three 18:00 stops arrived
// as 35,36,37 and HERE returned 35,36,37 even though 34->37->36->35 is 8 km
// shorter. The fix is NOT a post-sequencing tie-break (that would be
// "unsequencing the stops") and NOT distance-from-store (that is Accept-All
// grouping only): the waypoint list is seeded as a nearest-neighbour chain from
// the driver's current location, so a tied group already arrives in a sensible
// order and the sequencer's own answer stands untouched.
export function seedNearestNeighborOrder(stops = [], origin = null, coordsOf = null, destination = null) {
  const list = Array.isArray(stops) ? stops.slice() : [];
  if (list.length < 2) return list;
  const coordOf = (st) => {
    const c = coordsOf ? coordsOf(st) : null;
    const lat = Number(c?.lat);
    const lng = Number(c?.lng ?? c?.lon);
    return Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
  };
  const km = (a, b) => {
    if (!a || !b) return 0;
    const dLat = (b.lat - a.lat) * 111;
    const dLng = (b.lng - a.lng) * 111 * Math.cos(((a.lat + b.lat) / 2) * Math.PI / 180);
    return Math.hypot(dLat, dLng);
  };
  let startPt = null;
  const oLat = Number(origin?.lat);
  const oLng = Number(origin?.lng ?? origin?.lon);
  if (Number.isFinite(oLat) && Number.isFinite(oLng)) startPt = { lat: oLat, lng: oLng };
  if (!startPt) startPt = list.map(coordOf).find(Boolean) || null;
  if (!startPt) return list;

  // 1. Greedy nearest-neighbour chain from the start point.
  const remaining = list.slice();
  const chain = [];
  let cur = startPt;
  while (remaining.length > 0) {
    let best = -1;
    let bestKm = Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const c = coordOf(remaining[i]);
      if (!c) { if (best === -1) best = i; continue; }
      const d = km(cur, c);
      if (d < bestKm) { bestKm = d; best = i; }
    }
    if (best === -1) best = 0;
    const picked = remaining.splice(best, 1)[0];
    chain.push(picked);
    cur = coordOf(picked) || cur;
  }

  // 2. 2-opt improvement on the OPEN path (start fixed, destination fixed when
  //    given). Greedy NN alone can be a few km worse than the geometric best
  //    (real data Dec 1 2026: it hoisted a northeast stop to the end of its
  //    group), and the sequencer keeps a tied group's input order, so the seed
  //    itself has to be good.
  const endPt = destination ? { lat: Number(destination.lat), lng: Number(destination.lng ?? destination.lon) } : null;
  const fixedEnd = endPt && Number.isFinite(endPt.lat) && Number.isFinite(endPt.lng) ? endPt : null;
  const ptOf = (st) => coordOf(st) || { lat: startPt.lat, lng: startPt.lng };
  const legCost = (a, b) => km(a, b);
  const totalCost = (arr) => {
    let t = 0;
    let prev = startPt;
    for (const st of arr) { const c = ptOf(st); t += legCost(prev, c); prev = c; }
    if (fixedEnd) t += legCost(prev, fixedEnd);
    return t;
  };
  const n = chain.length;
  if (n >= 3) {
    let best = chain.slice();
    let bestCost = totalCost(best);
    let improved = true;
    let guard = 0;
    while (improved && guard < 40) {
      improved = false;
      guard++;
      for (let i = 0; i < n - 1; i++) {
        for (let k = i + 1; k < n; k++) {
          const cand = best.slice(0, i).concat(best.slice(i, k + 1).reverse(), best.slice(k + 1));
          const cost = totalCost(cand);
          if (cost < bestCost - 1e-9) { best = cand; bestCost = cost; improved = true; }
        }
      }
    }
    return best;
  }
  return chain;
}

// The single set of window fields a floor may come from, in priority order.
export function windowFloorMinutesOf({ windowStart = null, deliveryTimeStart = null, timeWindowStart = null } = {}) {
  for (const raw of [windowStart, deliveryTimeStart, timeWindowStart]) {
    const minutes = parseTimeToMinutes(raw);
    if (Number.isFinite(minutes) && minutes > 0) return minutes;
  }
  return null;
}

// ── ETA chain (both engines call this) ──────────────────────────────────────
// For each stop: add travel, floor to the stop's window (and the future-route
// pickup window when supplied), record the ETA, then add the stop's dwell.
// Callers build `stops` with: id, windowFloorMinutes, dwellMinutes and
// optional pickupFloorMinutes. `travelMinutesAt(i, stop)` returns the leg
// minutes for stop i.
export function buildEtaChain({
  stops = [],
  startMinutes = 0,
  travelMinutesAt = () => 0,
  formatMinutes = formatMinutesToTime,
} = {}) {
  let clock = Number(startMinutes) || 0;
  const rows = [];
  for (let i = 0; i < stops.length; i++) {
    const stop = stops[i] || {};
    const travel = Number(travelMinutesAt(i, stop));
    clock += Number.isFinite(travel) && travel > 0 ? travel : 0;
    const floor = Number(stop.windowFloorMinutes);
    if (Number.isFinite(floor) && floor > 0 && clock < floor) clock = floor;
    const pickupFloor = Number(stop.pickupFloorMinutes);
    if (Number.isFinite(pickupFloor) && pickupFloor > 0) {
      // OWNER RULE (Nov 27 2026): a pickup that has stops ahead of it may run
      // EARLY against its own start window — the real ETA stands while it is
      // within `pickupFloorGraceMinutes` (60) of the window, and only a bigger
      // early gap falls back to the window start. A pickup with nothing before
      // it passes no grace and is pinned to the window exactly.
      const grace = Number(stop.pickupFloorGraceMinutes);
      if (Number.isFinite(grace) && grace > 0) {
        if (clock < pickupFloor - grace) clock = pickupFloor;
      } else if (clock < pickupFloor) {
        clock = pickupFloor;
      }
    }
    rows.push({
      id: stop.id,
      minutes: Math.round(clock),
      eta: formatMinutes(clock),
      travelMinutes: Number.isFinite(travel) ? Math.max(0, travel) : 0,
    });
    const dwell = Number(stop.dwellMinutes);
    if (Number.isFinite(dwell) && dwell > 0) clock += dwell;
  }
  return rows;
}

// ── PICKUP WINDOW MODEL (owner directive Dec 14 2026) ──────────────────────
// "for pickups only the delivery end time is only a solid necessity when
// ordering the pickups in their correct order once there are active deliveries
// on the driver's route a pickups delivery end time is flexible it's the start
// time for a pickup that should be static with a little bit of leeway for early
// arrival. The delivery windows for pickups are only there to help keep pickups
// in a specific order not a specific times as long as the pickup happens
// sometime near or after the delivery start time window that's all that matters.
// Pickups can be maneuvered within reason earlier after their delivery start
// times just as long as each pickup is sorted in the correct pick up delivery
// start time ordered" + "if a driver starts at 10:00 and has only two deliveries
// but their next delivery start time isn't until noon we can maneuver that next
// pickup a little bit earlier instead of always pinning it to the exact 12:00
// start time as long as there are deliveries in between the two pickups".
//
// So a pickup's START is the anchor: it may run PICKUP_EARLY_LEEWAY_MIN early,
// and its close is derived from that anchor rather than from the store's
// appointment end, so the store window orders the pickups without pinning the
// drive. The 2-hour flex keeps the Dec 4 2026 regression closed (a 17:30-18:30
// collection reached HERE as "not before 17:30" with no deadline at all and got
// served at 20:05); 17:30 + 120 still refuses 20:05.
// Ordering itself is guaranteed by enforcePickupWindowOrder, which re-sorts the
// pickups ascending by start after HERE answers, so the windows no longer have
// to be tight to keep Beverly before Londonderry.
// A PICKUPS-ONLY route (no active patient delivery in the sequence) keeps the
// real end gating both sides: that is the case the owner calls "a solid
// necessity when ordering the pickups".
// OWNER DIRECTIVE (Dec 15 2026): "the delivery end time is technically not
// supposed to be taking into account in the sequencing only in the ordering of
// all pickups and since it was the only one it didn't really matter." A pickup
// window has exactly one job: keep the pickups in ascending start order. With a
// single active pickup there is nothing to order, so its window must not touch
// the sequence at all — no floor, no close, no rescue — and the stop is placed
// purely by geography like any delivery. Robert's Hamptons PM pickup (16:30-17:00
// as the only pickup) was pulled into the middle of his remaining stops and left
// him backtracking until he widened the window by hand.
export const pickupWindowOrdersPickups = (activePickupCount) => Number(activePickupCount) >= 2;

export const PICKUP_EARLY_LEEWAY_MIN = 30;
export const PICKUP_LATE_FLEX_MIN = 120;
export const PICKUP_REAL_WINDOW_OPEN_SWAY_MIN = 5;
export const PICKUP_REAL_WINDOW_CLOSE_SWAY_MIN = 10;

export function pickupGateWindow({
  startMin = null,
  endMin = null,
  nowMin = null,
  hasActiveDelivery = false,
  earlyLeeway = PICKUP_EARLY_LEEWAY_MIN,
  lateFlex = PICKUP_LATE_FLEX_MIN,
  dayEnd = 23 * 60 + 59,
} = {}) {
  const s = Number.isFinite(startMin) ? startMin : null;
  const e = Number.isFinite(endMin) ? endMin : null;
  const now = Number.isFinite(nowMin) ? nowMin : null;
  if (hasActiveDelivery) {
    // START IS THE ANCHOR. A start already in the past reads as now (a floor
    // already met), exactly like every other window on today's route.
    const startPassed = s !== null && now !== null && s < now;
    const anchor = s === null ? now : (startPassed ? now : s);
    if (anchor === null) return { openMin: null, closeMin: null };
    return {
      // The early leeway is for a pickup whose start is still AHEAD (a noon
      // collection done at 11:30). Once the start has PASSED the floor is now,
      // and subtracting the leeway there put the pickup's floor behind a
      // delivery clamped to now, which the floor-chronology guard reads as "an
      // earlier floor sitting behind a later one" and re-sorts the pickup
      // forward. Owner report Dec 14 2026: Beverly ahead of 2717 Maple Way.
      openMin: startPassed ? anchor : Math.max(0, anchor - earlyLeeway),
      closeMin: Math.min(dayEnd, anchor + lateFlex),
    };
  }
  if (e !== null && (now === null || e > now)) {
    return {
      openMin: s === null ? null : Math.max(0, Math.max(s, now === null ? s : now) - PICKUP_REAL_WINDOW_OPEN_SWAY_MIN),
      closeMin: Math.min(dayEnd, e + PICKUP_REAL_WINDOW_CLOSE_SWAY_MIN),
    };
  }
  return { openMin: null, closeMin: null };
}

// ── RULE: INSIDE ONE TIME BAND, THE NEAREST STOP GOES FIRST ─────────────────
// OWNER REPORT (Dec 24 2026, Robert's Collingwood/Hamptons route): "It's starting
// from the stop 18 that I selected then going to 19 which was added after the fact
// away from all the other stops ... then it's taking me back to Hamptons for that
// pickup then it's coming back towards Collingwood for a delivery then back to
// Hamptons for the interstore then back over to the Collingwood area for the rest
// of the stops ... when a more logical order should have been 18 24 23 25 19 20
// then Hamptons pick up ... then the interstore drop off ... then off to the two
// stops by Meadows and finally The Meadows pick up" and "all eight of these stops
// near Collingwood or near my location all have a delivery start time of 1:30 so
// why is it zigzagging back and forth across a five kilometer swath of driving".
//
// HE WAS RIGHT ON BOTH COUNTS. Every stop in that run carries the SAME start
// (13:30), so the start time cannot order them and the provider's answer stood:
// 18 (0.0 km from him) -> 19 (1.7) -> 20 (3.1) -> Hamptons pickup (3.4) ->
// interstore (3.4) -> BACK to 23/24/25 (0.9-1.2 km) -> out to the Meadows stops.
// A 2-opt cannot fix that: the only reversal that reorders it also reverses the
// pickup, which the pickup rules forbid, so the pair swap was refused and the
// zigzag survived.
//
// So each run of consecutive stops that share one start time is re-seeded
// nearest-first from the stop before it, then improved with or-opt, and the
// result is kept ONLY when it is strictly shorter. This is the seed the owner
// already approved ("the delivery-start-time sort with distance from store as the
// tie-break is the seed that assigns stops to zones"). It is deliberately narrow:
//   · only stops with NO window end are re-seeded, so nothing can go late and no
//     patient's real window is ever reordered;
//   · finished stops, cycling markers and the pinned next stop are anchors, never
//     moved;
//   · a run containing a pickup that still has its own pending deliveries inside
//     the run is left alone (those must stay behind their collection);
//   · the provider's order is kept whenever it is already the shorter one.
export function bandNearestFirst(stops, adapters = {}) {
  const {
    idOf = (s) => s?.id,
    statusOf = (s) => s?.status,
    isPickupOf = (s) => s?.isPickup === true,
    puidOf = (s) => s?.puid,
    // Both record shapes are read by default: a caller that forgets an adapter must
    // not silently lose the window END, which is the one field that protects a
    // patient's real appointment from being swept.
    startOf = (s) => s?.windowStart ?? s?.deliveryTimeStart ?? s?.delivery_time_start ?? null,
    endOf = (s) => s?.windowEnd ?? s?.deliveryTimeEnd ?? s?.delivery_time_end ?? null,
    // Falls back to the stop's own lat/lng so the pass still works when a caller
    // does not supply an adapter (a null default silently made it a no-op).
    coordsOf = (s) => (Number.isFinite(Number(s?.lat)) && Number.isFinite(Number(s?.lng))
      ? { lat: Number(s.lat), lng: Number(s.lng) } : null),
    nextOf = (s) => s?.isNextDelivery,
    isMarkerOf = (s) => s?.isCyclingMarker === true,
    deliveryIdOf = null,
    pickupKeyOf = (s) => s?.stopId,
    // True when the start time was stamped by the app for initial ordering
    // (Delivery.time_window_inferred). Read from both record shapes.
    inferredOf = (s) => s?.windowInferred === true || s?.time_window_inferred === true,
  } = adapters || {};

  const list = Array.isArray(stops) ? stops.slice() : [];
  if (list.length < 3) return list;

  const toMin = (v) => {
    const m = parseTimeToMinutes(v || '');
    return Number.isFinite(m) && m > 0 ? m : null;
  };
  const pt = (s) => {
    const c = coordsOf ? coordsOf(s) : null;
    return c && Number.isFinite(Number(c.lat)) && Number.isFinite(Number(c.lng))
      ? { lat: Number(c.lat), lng: Number(c.lng) } : null;
  };
  const km = (a, b) => {
    const pa = pt(a);
    const pb = pt(b);
    if (!pa || !pb) return null;
    return crowFliesKm(pa, pb);
  };
  const isFinished = (s) => ['completed', 'failed', 'cancelled']
    .includes(String(statusOf(s) || '').toLowerCase());
  const isPinned = (s) => !!nextOf(s);
  // A pending stop carries no real start (its stored value is a stale accept
  // stamp), so it must not cut a band in half: Robert's run of 13:30 stops had a
  // pending 12:16 stop sitting in the middle of it, and treating that as a band
  // boundary left the six deliveries in two half-runs that could never be
  // ordered against each other.
  // ── SOFT START TIMES BAND BY HALF HOUR (owner report Dec 30 2026) ─────────
  // "it's trying to utilize delivery start times as absolutes. Meaning it's
  // trying to optimize two stops that have a delivery start time for 13:30 that
  // are further away from me than at least eight other stops that have delivery
  // start times of 13:35."
  // A start time with NO end time is a "do not arrive before" hint, not an
  // appointment. Exact-minute banding cut the two 13:30 stops into a band of
  // their own, and a run of fewer than three is never reseeded, so a five-minute
  // stamp difference outranked real drive distance against the 13:35 run next to
  // it. Soft stops now share a half-hour band, which lets band-nearest-first
  // order them by distance; a stop carrying a real window END keeps its exact
  // band, so an appointment still protects itself.
  const bandOf = (s) => {
    const pending = String(statusOf(s) || '').toLowerCase() === 'pending';
    const m = pending ? null : toMin(startOf(s));
    if (m === null) return null;
    // AN APP-STAMPED START IS NOT A BAND AT ALL (owner rule Dec 30 2026): those
    // stops are initial ordering, so they form ONE group that nearest-first
    // orders by distance. Half-hour bands still cut them into runs of one or two,
    // which a run of fewer than three is never reseeded out of.
    if (inferredOf(s)) return 'soft';
    // ── A START WITH NO END NEVER GROUPS (owner rule Dec 30 2026) ────────────
    // "not grouping but just ordering stuff by time windows and then sequencing
    // the route using the delivery start times as of not to deliver before this
    // time not a must deliver by this time."
    // Half-hour bands were still groups: the pass re-ordered inside a band and
    // then jumped wherever the next band began, which is the zigzag across the
    // city and back. A start-only window cannot be a deadline by definition, so
    // every such stop is one group and nearest-first orders them by distance.
    // Only a real window END (a genuine appointment) still cuts its own band.
    const soft = toMin(endOf(s)) === null;
    const key = soft ? 'soft' : m;
    return String(key);
  };
  const carriesBand = (s) => bandOf(s) === null;
  // A stop may join a re-seeded run only if it is live, unpinned, not a marker,
  // has real coordinates and carries no window END to protect.
  // NOTE: a band-less (pending) stop is seedable too — it joins the run around it
  // rather than cutting it in half. Only the run's FIRST stop has to carry a real
  // band, so a pending stop can never open a run of its own.
  const seedable = (s) => !isFinished(s) && !isPinned(s) && !isMarkerOf(s)
    && !!pt(s) && toMin(endOf(s)) === null;

  const seedRun = (run, anchor) => {
    const remaining = run.slice();
    const out = [];
    let cur = anchor;
    while (remaining.length) {
      let bestIdx = 0;
      let bestKm = Infinity;
      for (let i = 0; i < remaining.length; i += 1) {
        const d = cur ? km(cur, remaining[i]) : 0;
        if (d === null) continue;
        // At the SAME address the collection comes first: Robert's Hamptons
        // pickup and its InterStore drop-off share one coordinate, and a plain
        // nearest-neighbour tie would have put the drop-off before the pickup.
        const tie = Math.abs(d - bestKm) <= 0.05;
        if (d < bestKm - 1e-9 || (tie && isPickupOf(remaining[i]) && !isPickupOf(remaining[bestIdx]))) {
          bestKm = Math.min(bestKm, d);
          bestIdx = i;
        }
      }
      cur = remaining[bestIdx];
      out.push(remaining.splice(bestIdx, 1)[0]);
    }
    return out;
  };

  let out = list;
  let i = 0;
  while (i < out.length) {
    if (!seedable(out[i]) || carriesBand(out[i])) { i += 1; continue; }
    const band = bandOf(out[i]);
    let j = i + 1;
    while (j < out.length && seedable(out[j]) && (bandOf(out[j]) === band || carriesBand(out[j]))) j += 1;
    const run = out.slice(i, j);
    if (run.length >= 3) {
      // The stop the driver is already on, or the first stop of the route, is not
      // a candidate: with no anchor the seed had no origin and picked whatever
      // came first, which threw stop 18 (the stop he selected) to 8th place.
      const anchor = i > 0 ? out[i - 1] : run[0];
      const rest = i > 0 ? run : run.slice(1);
      let seeded = i > 0 ? seedRun(run, anchor) : [run[0]].concat(seedRun(rest, anchor));
      // A collection must still come before its OWN pending deliveries.
      //
      // OWNER REPORT (Dec 24 2026): "The latest fix did resort a couple of stops
      // but it restarted three of these stops at the end of the group instead of
      // in the middle of the group nearest the driver." On his route the added
      // Hamptons pickup had one pending delivery of its own sitting inside the
      // same group, and the old guard refused to sweep the WHOLE run because of
      // it: the three 0.9 km stops stayed behind the 3.4 km pickup. A pickup's own
      // pending delivery constrains the PICKUP, not its neighbours, so the sweep
      // now runs and the pickup is simply lifted back in front of that delivery.
      for (const pk of seeded) {
        if (!isPickupOf(pk)) continue;
        const ownAt = seeded.findIndex((d) => !isPickupOf(d)
          && String(statusOf(d) || '').toLowerCase() === 'pending'
          && String(puidOf(d) || '') === String(puidOf(pk) || ''));
        const pkAt = seeded.indexOf(pk);
        if (ownAt === -1 || pkAt < ownAt) continue;
        const without = seeded.filter((st) => st !== pk);
        const insertAt = without.indexOf(seeded[ownAt]);
        without.splice(insertAt, 0, pk);
        seeded = without;
      }
      // Nearest-first is the RULE here, not a suggestion, and it is deliberately
      // not gated on total crow-flies distance: on Robert's Dec 24 run the
      // provider's zigzag (out to Hamptons and back to the 0.9 km stops) measured
      // 1.4 km SHORTER in crow-flies than the sweep, while on the real road it is
      // two extra 3.3 km crossings of the same ground. Crow-flies cannot price a
      // doubling-back, so distance is the wrong judge and the sweep wins.
      const changed = seeded.some((st, k) => st !== run[k]);
      if (changed) out = out.slice(0, i).concat(seeded, out.slice(j));
    }
    i = j;
  }
  // The sweep may not leave an interstore drop-off in front of its own pickup
  // (step 2 already guaranteed that; re-asserting costs nothing and keeps the
  // guarantee true no matter where this pass sits in the chain).
  if (deliveryIdOf) {
    try {
      out = enforceIspBeforeIsd(out, { idOf, deliveryIdOf, puidOf, stopIdOf: pickupKeyOf });
    } catch (_) { /* the pipeline's own re-assert still covers it */ }
  }
  return out;
}

// ── RULE: A PICKUP MAY NOT JUMP DELIVERIES IT CAN FOLLOW ───────────────────
// OWNER REPORT (Dec 24 2026, Sharuk's route): "all of his deliveries get done
// before he goes out to Sherwood Park ... it keeps wanting to put Sherwood Park
// stores for the am delivery pickups before all of his deliveries even though
// there's plenty of time to get the deliveries done and then get up to
// [Sherwood] Park to the a.m. pickups."
//
// Every existing pickup pass only moves a pickup FORWARD (rescueLatePickups,
// pickup window order, in-hand lift), because a missed collection is worse than
// a detour. Nothing ever moved a pickup BACK, so when the provider answered
// with the far store's collection first (its deliveries carry a 15:00 deadline
// and the nearby deliveries carry no window at all), the driver was sent 25 km
// out to Sherwood Park and back before doing the stops he was already next to.
//
// This is the mirror of the rescue: a pickup is placed as LATE as its own flexed
// close allows, behind the deliveries that can be finished before it. It is
// safe by construction:
//   · only a pickup with at least one sibling pickup moves (owner rule Dec 15:
//     a lone pickup's window orders nothing, so it stays on geography),
//   · slot 0 never moves, and no pickup ever crosses another pickup, so the
//     ascending pickup order that enforcePickupWindowOrder guarantees survives,
//   · it never jumps its own PENDING deliveries (they are collected at that
//     store, so they must stay behind it),
//   · every candidate position is re-simulated on a forward clock: the move is
//     only taken when the pickup still lands before its flexed close AND no
//     other stop becomes late,
//   · the flexed close (start + 120) still refuses a 20:05 collection against an
//     18:30 window, which is the Dec 4 2026 regression this cannot reopen.
export function deferEarlyPickups(stops, adapters = {}) {
  const {
    nowMinutes = null,
    idOf = (s) => s.id,
    isPickupOf = (s) => s.isPickup === true,
    puidOf = (s) => s.puid,
    statusOf = (s) => s.status,
    startOf = (s) => s.windowStart ?? s.delivery_time_start ?? null,
    endOf = (s) => s.windowEnd ?? s.delivery_time_end ?? null,
    coordsOf = null,
    dwellOf = (s) => (isPickupOf(s) ? 15 : 5),
    // The caller knows its own record shape (patient_id on the client, patientId
    // on the server), so it decides what counts as a live delivery. Reading
    // patient_id here silently read FALSE on the server and switched the flexed
    // pickup close off on that engine only.
    hasActiveDelivery: hasActiveDeliveryAdapter = null,
    averageSpeedKph = 40,
    detourFactor = 1.3,
    maxMoves = 8,
  } = adapters || {};
  const list = Array.isArray(stops) ? stops.slice() : [];
  if (list.length < 3 || !Number.isFinite(Number(nowMinutes))) return list;
  const pickupCount = list.filter((s) => isPickupOf(s)).length;
  if (pickupCount < 2) return list; // a lone pickup has no order to keep

  const toMin = (v) => {
    const m = parseTimeToMinutes(v || '');
    return Number.isFinite(m) && m > 0 ? m : null;
  };
  const hasActiveDelivery = hasActiveDeliveryAdapter === null
    ? list.some((s) => !isPickupOf(s) && !s?.is_cycling_marker && !!s?.patient_id)
    : !!hasActiveDeliveryAdapter(list);
  const closeOf = (st) => {
    const raw = toMin(endOf(st));
    if (!isPickupOf(st) || !hasActiveDelivery) return raw;
    const flexed = pickupFlexCloseMinutes({ startMin: toMin(startOf(st)), endMin: raw, hasActiveDelivery: true });
    return Number.isFinite(flexed) ? flexed : raw;
  };
  const travel = (a, b) => {
    try {
      const ca = coordsOf ? coordsOf(a) : null;
      const cb = coordsOf ? coordsOf(b) : null;
      if (ca && cb && Number.isFinite(Number(ca.lat)) && Number.isFinite(Number(cb.lat))) {
        // crowFliesKm takes two POINT objects, not four numbers.
        const km = crowFliesKm({ lat: Number(ca.lat), lng: Number(ca.lng) }, { lat: Number(cb.lat), lng: Number(cb.lng) });
        if (Number.isFinite(km)) return Math.ceil((km / Math.max(10, averageSpeedKph)) * 60 * detourFactor);
      }
    } catch (_) { /* fall through */ }
    return 0;
  };
  const arrivals = (order) => {
    const out = [];
    let t = Number(nowMinutes);
    for (let i = 0; i < order.length; i += 1) {
      if (i > 0) t += travel(order[i - 1], order[i]);
      const st = toMin(startOf(order[i]));
      if (Number.isFinite(st) && t < st) t = st; // a start is a floor, never a ceiling
      out[i] = t;
      t += Number(dwellOf(order[i])) || 0;
    }
    return out;
  };
  const routeKm = (list) => {
    let total = 0;
    for (let k = 1; k < list.length; k += 1) {
      const a = coordsOf ? coordsOf(list[k - 1]) : null;
      const b = coordsOf ? coordsOf(list[k]) : null;
      if (!a || !b || !Number.isFinite(Number(a.lat)) || !Number.isFinite(Number(b.lat))) return null;
      total += crowFliesKm({ lat: Number(a.lat), lng: Number(a.lng) }, { lat: Number(b.lat), lng: Number(b.lng) });
    }
    return total;
  };
  const lateCount = (order, arr) => order.reduce((n, st, i) => {
    const c = closeOf(st);
    return Number.isFinite(c) && arr[i] > c ? n + 1 : n;
  }, 0);

  let order = list;
  let moves = 0;
  let progress = true;
  while (progress && moves < maxMoves) {
    progress = false;
    const arr = arrivals(order);
    const baseLate = lateCount(order, arr);
    // ── A WHOLE BLOCK OF COLLECTIONS MOVES TOGETHER ─────────────────────────
    // pickups-ascending makes the collections contiguous, and then no SINGLE
    // pickup move improves anything: on Sharuk's route each one alone measured
    // worse while all three together save 12.8 km. So a contiguous block of two or
    // more collections is tried as one unit before the single-pickup scan.
    let blockMoved = false;
    {
      const startKm = routeKm(order);
      if (startKm !== null) {
        for (let bi = 1; bi < order.length && !blockMoved; bi += 1) {
          if (!isPickupOf(order[bi]) || isPickupOf(order[bi - 1])) continue;
          let bl = 1;
          while (bi + bl < order.length && isPickupOf(order[bi + bl])) bl += 1;
          if (bl < 2) continue;
          const base = order.slice();
          const block = base.slice(bi, bi + bl);
          const rest = base.slice(0, bi).concat(base.slice(bi + bl));
          let bestTrial = null;
          let bestKm = startKm;
          for (let j = bi + bl; j <= base.length; j += 1) {
            // every candidate is built from the SAME base, never from the previous
            // candidate (building from a mutated list duplicated stops).
            const trial = rest.slice(0, j).concat(block, rest.slice(j));
            const trialArr = arrivals(trial);
            const ok = block.every((pk) => {
              const close = closeOf(pk);
              const idx = trial.indexOf(pk);
              return !Number.isFinite(close) || (Number.isFinite(trialArr[idx]) && trialArr[idx] <= close - 2);
            });
            if (!ok) break;
            if (lateCount(trial, trialArr) > baseLate) break;
            const trialKm = routeKm(trial);
            if (Number.isFinite(trialKm) && trialKm <= bestKm + 1e-9) {
              bestKm = trialKm;
              bestTrial = trial;
            }
          }
          if (bestTrial) { order = bestTrial; blockMoved = true; }
          if (blockMoved) { moves += 1; progress = true; break; }
        }
      }
    }
    if (blockMoved) continue;
    for (let i = order.length - 1; i >= 1; i -= 1) {
      const pk = order[i];
      if (!isPickupOf(pk)) continue;
      const close = closeOf(pk);
      if (!Number.isFinite(close)) continue;
      // Never cross another pickup: that is the ascending order, not ours to touch.
      let bound = order.length;
      for (let j = i + 1; j < order.length; j += 1) { if (isPickupOf(order[j])) { bound = j; break; } }
      if (bound <= i + 1) continue;
      // The pickup's own pending deliveries must stay behind it.
      const ownPending = new Set(order
        .filter((s, k) => k > i && !isPickupOf(s) && String(statusOf(s) || '').toLowerCase() === 'pending' && String(puidOf(s) || '') === String(puidOf(pk) || ''))
        .map((s) => String(idOf(s))));
      // WHERE THE COLLECTION ACTUALLY BELONGS (owner report Dec 24 2026).
      // This used to take the LAST legal slot, i.e. "as late as the flexed close
      // allows". On Robert's Collingwood route that parked the Hamptons collection
      // behind a 12.8 km Meadows delivery: legal on the clock, absurd on the road,
      // and the driver crossed the same 3.4 km three times. The slot is now the one
      // that makes the route SHORTEST, with the same clock guards, so a collection
      // slides past the stops it can follow and stops exactly where going to it
      // costs least. On Sharuk's Sherwood Park route that is still the very end
      // (12.8 km saved); on Robert's it is right after the last 0.9 km stop and
      // before the 12.8 km leg out to the Meadows.
      const baseKm = routeKm(order);
      let best = i;
      let bestKm = Number.isFinite(baseKm) ? baseKm : null;
      for (let j = i + 1; j < bound; j += 1) {
        const crossing = order.slice(i + 1, j + 1);
        if (crossing.some((s) => ownPending.has(String(idOf(s))))) break;
        const trial = order.slice();
        trial.splice(i, 1);
        trial.splice(j, 0, pk);
        const trialArr = arrivals(trial);
        const atPickup = trialArr[j];
        if (!Number.isFinite(atPickup) || atPickup > close - 2) break; // its window would break
        if (lateCount(trial, trialArr) > baseLate) break; // someone else would go late
        const trialKm = routeKm(trial);
        if (bestKm === null) { best = j; break; } // no geometry: keep the old "as late as legal"
        // `<=` and not `<`: when two slots cost exactly the same (Robert's pickup and
        // its drop-off share one address) the LATER one wins, which is the w676 rule
        // and keeps deliveries in front of collections.
        if (Number.isFinite(trialKm) && trialKm <= bestKm + 1e-9) { bestKm = trialKm; best = j; }
      }
      if (best > i) {
        const moved = order.slice();
        moved.splice(i, 1);
        moved.splice(best, 0, pk);
        order = moved;
        moves += 1;
        progress = true;
        break;
      }
    }
  }
  return order;
}

// The close a late-pickup rescue must judge against. With active deliveries on
// the route the pickup's real appointment end is no longer a deadline, so the
// rescue uses the same flexed close the sequencer was given; otherwise it would
// immediately drag the pickup back ahead of the stops it was allowed to follow.
export function pickupFlexCloseMinutes({
  startMin = null,
  endMin = null,
  hasActiveDelivery = false,
  lateFlex = PICKUP_LATE_FLEX_MIN,
} = {}) {
  const s = Number.isFinite(startMin) ? startMin : null;
  const e = Number.isFinite(endMin) ? endMin : null;
  if (hasActiveDelivery) {
    if (s === null) return e;
    const flexed = s + lateFlex;
    return e === null ? flexed : Math.max(e, flexed);
  }
  return e;
}

// ═══════════════════════════════════════════════════════════════════════════
// ONE ORDERING PIPELINE, THREE ENGINES (owner directive Dec 24 2026)
// "Yes all three of the rope optimization engine should be using the same rules."
//
// Before this, the rules were shared but the LISTS were not: entry.ts ran its own
// chain (4a1 rescue, 4a2 floor chronology, 4a3 pickup re-assert, 4b pin, 4c
// cycling, 4d window ladder, 4e band 2-opt, 4e2 defer) and clientRouteEngine.js
// ran a different one (pending, ISP/ISD, unit sort, pickup order, in-hand, defer,
// cycling). The client also still carried a copy of rescueLatePickups that
// nothing ever called. On Sharuk's Dec 24 route that drift is exactly why the
// server answered "every delivery, then the collections" and the client answered
// "Sherwood Park first": the passes that would have fixed it only existed on the
// server. The list below is now the ONLY list. Both engines call it, and the AI
// path gets it too because its order becomes orderedStops in the same chain.
//
// Every step is idempotent, so a caller may run the pipeline again after its own
// extra work (the server does, after the polyline-drawing passes) without harm.
export function runSharedOrderingPasses(stops, options = {}) {
  const {
    nowMinutes = null,
    routeIsToday = false,
    pinnedId = null,
    log = () => {},
    // Optional observer: called as (name, listAfterTheStep) after every step that
    // changed the list. Debugging aid only — it never alters the run.
    onStep = null,
    band2opt = true,
    // ── adapters: the server's stops are camelCase, the client's are snake_case ──
    idOf = (s) => s?.id,
    patientOf = (s) => s?.patientId,
    puidOf = (s) => s?.puid,
    statusOf = (s) => s?.status,
    isPickupOf = (s) => s?.isPickup === true,
    pickupKeyOf = (s) => s?.stopId,
    deliveryIdOf = (s) => s?.deliveryId,
    startOf = (s) => s?.windowStart ?? s?.deliveryTimeStart ?? null,
    endOf = (s) => s?.windowEnd ?? null,
    coordsOf = (s) => (Number.isFinite(Number(s?.lat)) && Number.isFinite(Number(s?.lng))
      ? { lat: Number(s.lat), lng: Number(s.lng) } : null),
    isMarkerOf = (s) => s?.isCyclingMarker === true,
    notesOf = (s) => s?.deliveryNotes,
    transportModeOf = (s) => s?.transportMode,
    nextOf = (s) => s?.isNextDelivery,
    dwellOf = (s) => Number(s?.extraTime || (isPickupOf(s) ? 15 : 5)),
    unitOf = (s) => s?.unitNumber,
    addressOf = (s) => s?.address,
    // The unit micro-sort must never touch a pickup, a cycling marker or a
    // finished stop: the server's own 3d call restricts it the same way, and a
    // blanket `true` here let it reorder collections on the way through.
    unitEligible = (st) => !isPickupOf(st) && isMarkerOf(st) !== true
      && ['pending', 'en_route', 'in_transit'].includes(String(statusOf(st) || '').toLowerCase()),
  } = options || {};

  let out = Array.isArray(stops) ? stops.slice() : [];
  if (out.length < 2) return out;
  // one definition of "the route carries a live delivery", taken from the
  // caller's own record shape, so the flexed pickup close behaves identically
  // on the client (patient_id) and the server (patientId).
  const hasActiveDelivery = (list) => list.some((s) => !isPickupOf(s) && isMarkerOf(s) !== true && !!patientOf(s));
  const step = (name, fn) => {
    try {
      const before = out;
      out = fn(out) || out;
      if (before !== out) {
        log(name);
        if (typeof onStep === 'function') onStep(name, out);
      }
    } catch (err) {
      log(`${name} skipped: ${err?.message || err}`);
    }
  };

  // 1-5. the pickup constraints, in the order both engines already agreed on
  step('pending-follows-pickup', (list) => enforcePickupBeforePendingDeliveries(list, { idOf, patientOf, puidOf, statusOf, isPickupOf, pickupKeyOf }));
  step('isp-before-isd', (list) => enforceIspBeforeIsd(list, { idOf, deliveryIdOf, puidOf, stopIdOf: pickupKeyOf }));
  step('unit-micro-sort', (list) => unitNumberMicroSort(list, { idOf, unitOf, addressOf, coordsOf, puidOf, eligible: unitEligible }));
  step('pickups-ascending', (list) => enforcePickupWindowOrder(list, { isPickupOf, statusOf, startOf }));
  step('in-hand-before-pickup', (list) => enforceInHandBeforeItsPickup(list, {
    idOf, patientOf, puidOf, statusOf, isPickupOf, pickupKeyOf, startOf, nextOf, nowMinutes,
    latOf: (s) => coordsOf(s)?.lat, lngOf: (s) => coordsOf(s)?.lng,
  }));

  // 6. a collection that would be missed moves AHEAD (server 4a1)
  step('late-pickup-rescue', (list) => rescueLatePickupsShared(list, { nowMinutes, routeIsToday, idOf, isPickupOf, puidOf, statusOf, startOf, endOf, coordsOf, dwellOf, hasActiveDelivery }));

  // 7. an earlier start can never sit behind a later one (server 4a2)
  step('floor-chronology', (list) => enforceFloorChronology(list, { nowMinutes, routeIsToday, startOf, endOf }));

  // 8. the floor guard knows nothing about pickups, so re-assert them (4a3)
  step('pickups-reassert', (list) => {
    let next = enforcePickupBeforePendingDeliveries(list, { idOf, patientOf, puidOf, statusOf, isPickupOf, pickupKeyOf });
    next = enforceIspBeforeIsd(next, { idOf, deliveryIdOf, puidOf, stopIdOf: pickupKeyOf });
    return enforceInHandBeforeItsPickup(next, {
      idOf, patientOf, puidOf, statusOf, isPickupOf, pickupKeyOf, startOf, nextOf, nowMinutes,
      latOf: (s) => coordsOf(s)?.lat, lngOf: (s) => coordsOf(s)?.lng,
    });
  });

  // 9. the pinned next stop holds its slot (server 4b)
  step('pin-next-stop', (list) => pinPinnedStop(list, { pinnedId, idOf }));

  // 10. a cycling loop stays whole (server 4c)
  step('cycling-block', (list) => enforceCyclingBlock(list, { idOf, notesOf, isMarkerOf, transportModeOf, statusOf }));

  // 11. the driving tail cannot run later windows in front of earlier ones (4d)
  step('driving-tail-ladder', (list) => enforceDrivingTailLadder(list, {
    nowMinutes, routeIsToday, pinnedId, startOf, endOf, isMarkerOf, notesOf,
  }));

  // 12. inside one window band, distance decides (server 4e)
  if (band2opt) step('band-2opt', (list) => bandTwoOpt(list, { patientOf, puidOf, coordsOf, isMarkerOf, startOf, endOf }));

  // 13. a pickup may not jump the deliveries it can follow (4e2, Dec 24 2026)
  step('pickup-defer', (list) => deferEarlyPickups(list, {
    nowMinutes, idOf, isPickupOf, puidOf, statusOf, startOf, endOf, coordsOf, dwellOf, hasActiveDelivery,
  }));

  // 13b. INSIDE ONE START-TIME BAND, THE NEAREST STOP GOES FIRST (Dec 24 2026)
  //      Runs after the defer so the band's own geography has the last word: the
  //      defer decides WHERE a collection belongs, this decides the order of the
  //      deliveries around it, and it only ever accepts a strictly shorter order.
  step('band-nearest-first', (list) => bandNearestFirst(list, {
    idOf, statusOf, isPickupOf, puidOf, startOf, endOf, coordsOf, nextOf, isMarkerOf,
    deliveryIdOf, pickupKeyOf,
  }));

  // 14. THE LOOP IS WHOLE, WHATEVER THE PASSES ABOVE DID (owner report Dec 24
  //     2026: "why is the route optimizer optimizing a non-cycling stop inside
  //     the cycling loop"). Step 10 restored the block, then the driving-tail
  //     ladder, band 2-opt and pickup-defer ran and could drop a driving stop
  //     back between the markers with nothing left to evict it. Re-asserting the
  //     block last makes it a guarantee instead of an intention. It only restores
  //     the [start] -> [cycling] -> [end] shape (keeping each group's internal
  //     order), so it can never undo a legitimate reorder.
  step('cycling-block-reassert', (list) => enforceCyclingBlock(list, { idOf, notesOf, isMarkerOf, transportModeOf, statusOf }));

  return out;
}

// A collection whose flexed close the forward clock would miss is pulled ahead of
// the stops whose own floors are later than its start (server 4a1, client parity).
export function rescueLatePickupsShared(stops, adapters = {}) {
  const {
    nowMinutes = null, routeIsToday = false,
    idOf = (s) => s?.id,
    isPickupOf = (s) => s?.isPickup === true,
    puidOf = (s) => s?.puid,
    statusOf = (s) => s?.status,
    startOf = (s) => s?.windowStart ?? null,
    endOf = (s) => s?.windowEnd ?? null,
    coordsOf = () => null,
    dwellOf = (s) => (isPickupOf(s) ? 15 : 5),
    hasActiveDelivery: hasActiveDeliveryAdapter = null,
  } = adapters || {};
  const list = Array.isArray(stops) ? stops.slice() : [];
  if (list.length < 3 || !Number.isFinite(Number(nowMinutes))) return list;
  if (list.filter((s) => isPickupOf(s)).length < 2) return list; // a lone pickup keeps its slot
  const toMin = (v) => { const m = parseTimeToMinutes(v || ''); return Number.isFinite(m) && m > 0 ? m : null; };
  const hasActiveDelivery = hasActiveDeliveryAdapter === null
    ? list.some((s) => !isPickupOf(s) && !s?.is_cycling_marker && !!s?.patient_id)
    : !!hasActiveDeliveryAdapter(list);
  const startOfStop = (st) => {
    const m = toMin(startOf(st));
    if (!Number.isFinite(m)) return null;
    if (routeIsToday && Number.isFinite(Number(nowMinutes)) && m < Number(nowMinutes)) return Number(nowMinutes);
    return m;
  };
  const endOfStop = (st) => {
    const raw = toMin(endOf(st));
    if (isPickupOf(st) && hasActiveDelivery) {
      const flexed = pickupFlexCloseMinutes({ startMin: startOfStop(st), endMin: raw, hasActiveDelivery: true });
      return Number.isFinite(flexed) ? flexed : raw;
    }
    return raw;
  };
  const travel = (a, b) => {
    const ca = coordsOf(a); const cb = coordsOf(b);
    if (!ca || !cb) return 0;
    const km = crowFliesKm(ca, cb);
    return Number.isFinite(km) ? Math.ceil((km / 40) * 60 * 1.3) : 0;
  };
  const arrivals = (order) => {
    const out = []; let t = Number(nowMinutes);
    for (let i = 0; i < order.length; i += 1) {
      if (i > 0) t += travel(order[i - 1], order[i]);
      const st = startOfStop(order[i]);
      if (Number.isFinite(st) && t < st) t = st;
      out[i] = t;
      t += Number(dwellOf(order[i])) || 0;
    }
    return out;
  };
  let order = list;
  let moved = false;
  for (let guard = 0; guard < order.length; guard += 1) {
    const arr = arrivals(order);
    const idx = order.findIndex((st, i) => i > 1 && isPickupOf(st)
      && Number.isFinite(endOfStop(st)) && arr[i] > endOfStop(st) - 2);
    if (idx < 0) break;
    const pk = order[idx];
    const pkStart = startOfStop(pk);
    let target = idx;
    while (target - 1 >= 1) {
      const prev = order[target - 1];
      const ps = startOfStop(prev);
      if (Number.isFinite(pkStart) && Number.isFinite(ps) && ps <= pkStart) break;
      target -= 1;
      const trial = order.slice(); trial.splice(idx, 1); trial.splice(target, 0, pk);
      if (arrivals(trial)[target] <= endOfStop(pk) - 2) break;
    }
    if (target === idx) break;
    const trial = order.slice(); trial.splice(idx, 1); trial.splice(target, 0, pk);
    order = trial; moved = true;
  }
  return order;
}

// An earlier start may never sit behind a later one. Only stops that still carry
// a real floor trade places and slot 0 never moves, so a correct order is never
// touched (server 4a2).
export function enforceFloorChronology(stops, {
  nowMinutes = null, routeIsToday = false,
  startOf = (s) => s?.windowStart, endOf = (s) => s?.windowEnd,
} = {}) {
  const list = Array.isArray(stops) ? stops.slice() : [];
  if (list.length < 3) return list;
  const floorOf = (st) => {
    // ── A START WITH NO END IS A HINT, NOT AN APPOINTMENT ────────────────────
    // OWNER RULE (Dec 30 2026, restated): "these delivery start time windows for
    // deliveries where the patients don't actually have a delivery start time set
    // ... are just initial ordering not an absolute ordering". A start-only time
    // says "do not arrive before", so it must never pull a stop ahead of nearer
    // stops that carry a LATER start. Only a real window (start AND end) is an
    // appointment and may reorder the route.
    //
    // WHY: Robert's 17:32 route. Jean Bugnet (bcK) carries an 18:00 start and no
    // end, and sat #48 behind six 19:00 stops. This pass read the bare floor,
    // saw 18:00 behind 19:00, and lifted him to #42 — the only change the run
    // made — while his ETA stayed 20:15 from the old position. The before/after
    // panel sorts by ETA, so it showed him at #48 and promised a reorder the
    // commit never wrote, and every re-run repeated the same no-op.
    const e = parseTimeToMinutes(endOf(st) || '');
    if (!Number.isFinite(e) || e <= 0) return null;
    const m = parseTimeToMinutes(startOf(st) || '');
    if (!Number.isFinite(m) || m <= 0) return null;
    if (routeIsToday && Number.isFinite(Number(nowMinutes)) && m < Number(nowMinutes)) return null;
    return m;
  };
  const inverted = list.some((a, i) => {
    const fa = floorOf(a);
    if (!Number.isFinite(fa)) return false;
    return list.slice(i + 1).some((b) => {
      const fb = floorOf(b);
      return Number.isFinite(fb) && fb < fa - 15;
    });
  });
  if (!inverted) return list;
  const slots = list.map((st, i) => ({ st, i, f: floorOf(st) })).filter((x) => Number.isFinite(x.f) && x.i > 0);
  if (slots.length < 2) return list;
  const sorted = [...slots].sort((a, b) => a.f - b.f || a.i - b.i);
  const next = list.slice();
  slots.forEach((slot, k) => { next[slot.i] = sorted[k].st; });
  return next;
}

// The pinned next stop holds the slot it was given (server 4b).
export function pinPinnedStop(stops, { pinnedId = null, idOf = (s) => s?.id } = {}) {
  const list = Array.isArray(stops) ? stops.slice() : [];
  if (!pinnedId || list.length < 2) return list;
  const idx = list.findIndex((st) => String(idOf(st)) === String(pinnedId));
  if (idx <= 0) return list;
  const pinned = list[idx];
  const next = list.slice();
  next.splice(idx, 1);
  next.unshift(pinned);
  return next;
}

// On the driving tail (everything after a cycling end marker) a later window may
// not sit in front of an earlier one. Only stops with a real floor permute, the
// loop keeps its block and the pinned stop keeps its slot (server 4d).
export function enforceDrivingTailLadder(stops, {
  nowMinutes = null, routeIsToday = false, pinnedId = null,
  startOf = (s) => s?.windowStart, endOf = (s) => s?.windowEnd,
  isMarkerOf = (s) => s?.isCyclingMarker === true, notesOf = (s) => s?.deliveryNotes,
} = {}) {
  const list = Array.isArray(stops) ? stops.slice() : [];
  if (list.length < 3) return list;
  // Same rule as enforceFloorChronology: only a real window (start AND end) is an
  // appointment. A start-only time is a "do not arrive before" hint and never
  // permutes the tail.
  const floorOf = (st) => {
    const e = parseTimeToMinutes(endOf(st) || '');
    if (!Number.isFinite(e) || e <= 0) return null;
    const m = parseTimeToMinutes(startOf(st) || '');
    if (!Number.isFinite(m) || m <= 0) return null;
    if (routeIsToday && Number.isFinite(Number(nowMinutes)) && m < Number(nowMinutes)) return null;
    return m;
  };
  let split = 0;
  for (let i = 0; i < list.length; i += 1) {
    if (isMarkerOf(list[i]) === true && /end/i.test(String(notesOf(list[i]) || ''))) { split = i + 1; break; }
  }
  let lockIdx = split > 0 ? -1 : 0;
  if (pinnedId) {
    const idx = list.findIndex((st) => String(st?.id) === String(pinnedId));
    if (idx >= 0) lockIdx = idx;
  }
  const head = list.slice(0, split);
  const tail = list.slice(split);
  const localLock = lockIdx >= split ? lockIdx - split : lockIdx;
  const inverted = tail.some((a, i) => {
    if (i === localLock) return false;
    const fa = floorOf(a);
    if (!Number.isFinite(fa)) return false;
    return tail.slice(i + 1).some((b, k) => {
      if (i + 1 + k === localLock) return false;
      const fb = floorOf(b);
      return Number.isFinite(fb) && fb < fa - 15;
    });
  });
  if (!inverted) return list;
  const slots = tail.map((st, i) => ({ st, i, f: floorOf(st) })).filter((x) => Number.isFinite(x.f) && x.i !== localLock);
  if (slots.length < 2) return list;
  const sorted = [...slots].sort((a, b) => a.f - b.f || a.i - b.i);
  const nextTail = tail.slice();
  slots.forEach((slot, k) => { nextTail[slot.i] = sorted[k].st; });
  return [...head, ...nextTail];
}

// Inside one window band (same start and end) distance decides: reverse or
// relocate, never across a window, never across a cycling marker, and never an
// order that puts a pickup behind one of its own deliveries (server 4e).
export function bandTwoOpt(stops, {
  patientOf = (s) => s?.patientId,
  puidOf = (s) => s?.puid,
  coordsOf = () => null,
  isMarkerOf = (s) => s?.isCyclingMarker === true,
  startOf = (s) => s?.windowStart,
  endOf = (s) => s?.windowEnd,
} = {}) {
  const list = Array.isArray(stops) ? stops.slice() : [];
  if (list.length < 4) return list;
  const bandKey = (st) => {
    const s = parseTimeToMinutes(startOf(st) || '');
    const e = parseTimeToMinutes(endOf(st) || '');
    return `${Number.isFinite(s) ? s : ''}|${Number.isFinite(e) ? e : ''}`;
  };
  const movable = (st) => isMarkerOf(st) !== true;
  const orderLegal = (arr) => {
    const firstPickup = new Map();
    arr.forEach((st, i) => {
      const pu = String(puidOf(st) || '');
      if (!patientOf(st) && pu && !firstPickup.has(pu)) firstPickup.set(pu, i);
    });
    for (let i = 0; i < arr.length; i += 1) {
      const st = arr[i];
      if (!patientOf(st)) continue;
      const p = firstPickup.get(String(puidOf(st) || ''));
      if (p != null && p > i) return false;
    }
    return true;
  };
  const tourKm = (arr) => {
    let total = 0;
    let prev = null;
    for (const st of arr) {
      const c = coordsOf(st);
      if (!c || !Number.isFinite(c.lat) || !Number.isFinite(c.lng)) return Infinity;
      if (prev) {
        const km = crowFliesKm(prev, c); // two POINT objects, never four numbers
        if (!Number.isFinite(km)) return Infinity;
        total += km;
      }
      prev = c;
    }
    return total;
  };
  let best = tourKm(list);
  if (!Number.isFinite(best)) return list;
  let keys = list.map(bandKey);
  let order = list;
  let moves = 0;
  for (let pass = 0; pass < 12; pass += 1) {
    let cand = null;
    let candKm = best;
    for (let i = 1; i < order.length - 1; i += 1) {
      if (!movable(order[i])) continue;
      for (let j = i + 1; j < order.length; j += 1) {
        if (!movable(order[j])) continue;
        let same = true;
        for (let k = i; k <= j; k += 1) {
          if (keys[k] !== keys[i] || !movable(order[k])) { same = false; break; }
        }
        if (!same) continue;
        const span = order.slice(i, j + 1);
        const reversed = [...order.slice(0, i), ...span.slice().reverse(), ...order.slice(j + 1)];
        const revKm = tourKm(reversed);
        if (revKm < candKm - 0.05 && orderLegal(reversed)) { candKm = revKm; cand = reversed; }
        let relOk = true;
        for (let k = i; k < j; k += 1) {
          if (keys[k] !== keys[j] || !movable(order[k])) { relOk = false; break; }
        }
        if (relOk) {
          const cp = order.slice();
          const [moved] = cp.splice(j, 1);
          cp.splice(i, 0, moved);
          const cpKm = tourKm(cp);
          if (cpKm < candKm - 0.05 && orderLegal(cp)) { candKm = cpKm; cand = cp; }
        }
      }
    }
    if (!cand) break;
    order = cand;
    keys = order.map(bandKey);
    best = candKm;
    moves += 1;
  }
  return order;
}
