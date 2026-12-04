// ── Turn Auto-Zoom for map cycle Phase 2 (owner request Oct 28 2026) ──────────
// While the map cycle FAB sits in PHASE 2 (follow the driver dot), the view is
// intentionally zoomed out enough to see the dot AND the next stop. That wide
// view is useless at the moment the driver actually has to turn: a left/right
// onto a crossing street, or a sharp bend in the road, is only a few pixels.
//
// This module watches the CURRENT LEG's stored polyline (the same
// `encoded_polyline` the map already draws), walks it ahead of the driver's GPS
// position, and finds the next place where the heading changes significantly.
// When that turn gets close AND the map is currently zoomed out past a
// threshold, the caller swaps the Phase 2 fit for a tight driver+turn view so
// the driver sees the maneuver coming. Once the driver is ~30 m past the turn
// the preview releases and the normal Phase 2 pan/zoom resumes on the very next
// GPS tick (ordinary Phase 2 fitting is unaffected — the caller only substitutes
// the bounds while the preview is active).
//
// CHAINED TURNS (owner report Dec 2 2026): a zigzag or double left/right puts
// two corners a few dozen metres apart. Releasing the first corner handed the
// view back to Phase 2, which zoomed out, and the second corner then zoomed in
// again — the driver watched a zoom-out followed by a zoom-in through the whole
// manoeuvre. The preview now also measures how far the NEXT corner is: inside
// chainTurnMeters it stays on at the same zoom and only the framed corner (and
// so the rotation) moves forward, so the map holds the tight view and rotates.
// Beyond that distance it releases normally, because there is a long straight
// where the wide Phase 2 view is the right one.
//
// Everything here is pure math on decoded [lat, lng] points, so it is fully
// unit-testable with synthetic legs (see /tmp/taz tests).

import { getCachedWinterModeSync } from './winterModeSettings';

export const TURN_PREVIEW_DEFAULTS = {
  // Only START a preview when the map is zoomed out past this level. At or
  // beyond it the driver already has plenty of detail, so nothing is gained.
  // OWNER REQUEST (Oct 29 2026): the turn zoom now tops out at 16, so the gate
  // moves with it — a preview only starts when the view is further out than the
  // zoom the preview would settle at, otherwise it would be a no-op.
  // OWNER REPORT (Dec 1 2026): a corner still needs framing when the Phase 2
  // view happens to sit between 15 and 16 (a nearby next stop pins the fit
  // tight), which the old 15 gate silently refused. The gate now matches the
  // preview zoom itself, so the preview starts whenever it would not zoom OUT.
  entryZoomBelow: 16,

  // The tight view used while a preview is active (bound via maxZoom).
  // OWNER REQUEST (Oct 29 2026): the auto zoom-in on a direction change was far
  // too deep (18, then 17.5). 16 is the maximum now — close enough to read the
  // street the driver is turning onto without losing the surrounding blocks.
  previewMaxZoom: 16,

  // Distance ahead of the turn where the zoom-in begins (plus the driver dot is
  // always included, so both stay on screen).
  // OWNER REQUEST (Nov 17 2026): zoom in "just slightly earlier" — the AutoZone
  // opens at 220 m instead of 150 m, so the corner is already framed while the
  // driver is still a city block away. Entry zoom (15) and preview max zoom (16)
  // are unchanged; only the trigger distance moved.
  approachMeters: 220,

  // How far ahead the leg is scanned for the next significant heading change.
  lookAheadMeters: 400,

  // Smallest heading change (degrees) treated as a real turn or bend.
  minTurnDegrees: 35,

  // Ignore a "turn" this close to the driver — it is already being executed.
  minAheadMeters: 20,

  // Keep the view until the driver is this far BEYOND the turn point.
  releasePastMeters: 30,

  // ── CHAINED TURNS (owner report Dec 2 2026) ────────────────────────────────
  // A zigzag or a double left/right puts two corners a few dozen metres apart.
  // Releasing the first corner let Phase 2 zoom back out, then the second
  // corner zoomed in again, so the driver watched an animated zoom-out followed
  // by an animated zoom-in through the manoeuvre. When the NEXT corner is
  // within this distance of the driver the preview now STAYS ON at the same
  // zoom and only the framed corner (and therefore the rotation target) moves
  // forward, so the tight view holds and the map just rotates.
  chainTurnMeters: 150,
  // Switch the framed corner from the one being executed to the chained one
  // this many metres BEFORE it, so the rotation starts while the driver is
  // still straightening out of the first corner.
  chainSwitchBeforeMeters: 10,

  // Bearing windows either side of a vertex used to measure the heading change
  // (smooths out HERE polyline noise and gentle lane curvature).
  bearingWindowMeters: 25,

  // A vertex within this distance of the leg's end is arrival, not a turn.
  endBufferMeters: 20,

  // ── ARRIVAL ROTATION (owner request Nov 27 2026) ───────────────────────────
  // Inside this distance ALONG THE LEG (route distance, never crow-flies) the
  // map turns to face the final approach into the stop, so the driver can read
  // which side of the street the address is on.
  arrivalRotateMeters: 90,
  // The approach vector is measured over the LAST this-many metres of the leg,
  // not from the driver to the pin. A left/right turn earlier in the approach
  // therefore never skews the bearing — only the direction actually driven into
  // the address counts.
  arrivalBearingBackMeters: 35,
  // Closer than this the driver is at the address; stop rotating.
  arrivalMinMeters: 8,
  // Off-leg further than this: the arrival heading means nothing.
  arrivalMaxOffLegMeters: 60,
  // The bearing is bucketed this coarsely so the map latches a few times on the
  // approach instead of re-orienting every metre.
  arrivalBearingBucketDeg: 15,

  // While a preview is open, drifting this far off the leg means the driver
  // did NOT take the corner (a city street is ~20 m wide). Release at once so
  // the view snaps back to normal Phase 2 instead of staring at the corner the
  // driver just missed. Smaller than the deviation threshold on purpose.
  holdOffLegMeters: 60,

  // ── Deviation guard (owner report Oct 28 2026) ────────────────────────────
  // If the driver's GPS is this far from the leg polyline they are OFF the
  // planned route, and turn guidance is meaningless (and used to LOCK the view
  // on the missed corner). Matches the deviation detector's default 200 m.
  deviationMeters: 200,

  // ── Post-completion gate (owner request Oct 29 2026) ─────────────────────
  // Do NOT re-zoom for the next turn while the driver is still near the stop
  // they just finished, so the corner is not blown up in their face as they pull
  // away from the address. The caller passes that stop's real address as
  // lastStopLat/lastStopLng; the leg's first point is only the fallback, because
  // the current leg is chained from the driver's LIVE GPS and points[0] then sits
  // on the driver himself (owner report Dec 1 2026: that made the gate trip for
  // the first 250 m of every leg and eat the first corner after a stop).
  // Radius 120 m: enough to cover pulling out of a lot, short enough to leave the
  // next corner alone.
  postCompletionSuppressMeters: 120,

  // How long the feature stays OFF after a deviation before it may re-arm.
  // OWNER DIRECTION (Dec 1 2026): "we don't need that 3 minute after a deviation
  // gate ... that would potentially stop it from zooming and rotating on several
  // turns after a deviation update". Three minutes swallowed every corner until
  // the next regen. The distance gate re-trips on every tick while the driver is
  // genuinely off route, and a redrawn leg now clears the window outright (see
  // the legKey change below), so this is only a short anti-flap backstop.
  deviationSuppressMs: 20000,
};

const R_EARTH_M = 6371000;

export const haversineMeters = (aLat, aLon, bLat, bLon) => {
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(bLat - aLat);
  const dLon = toRad(bLon - aLon);
  const lat1 = toRad(aLat);
  const lat2 = toRad(bLat);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * R_EARTH_M * Math.asin(Math.min(1, Math.sqrt(h)));
};

export const bearingDeg = (aLat, aLon, bLat, bLon) => {
  const toRad = (d) => (d * Math.PI) / 180;
  const lat1 = toRad(aLat);
  const lat2 = toRad(bLat);
  const dLon = toRad(bLon - aLon);
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x =
    Math.cos(lat1) * Math.sin(lat2) -
    Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  const deg = (Math.atan2(y, x) * 180) / Math.PI;
  return (deg + 360) % 360;
};

/** Smallest absolute difference between two bearings, 0..180. */
export const bearingDeltaDeg = (b1, b2) => {
  const d = Math.abs(((b1 - b2 + 540) % 360) - 180);
  return d;
};

/**
 * Decoded points -> running distance table.
 * `points` are [lat, lng] pairs (Google 1e5 decode order, as used map-wide).
 */
export const buildLegProfile = (points) => {
  const pts = (points || []).filter(
    (p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1])
  );
  const cum = new Array(pts.length);
  let total = 0;
  for (let i = 0; i < pts.length; i++) {
    if (i === 0) {
      cum[0] = 0;
      continue;
    }
    total += haversineMeters(pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]);
    cum[i] = total;
  }
  return { points: pts, cum, total };
};

/** Index of the leg vertex nearest the driver (coarse scan, then refine). */
export const nearestVertexIndex = (profile, lat, lon) => {
  const { points } = profile;
  if (!points.length) return -1;
  let bestI = 0;
  let bestD = Infinity;
  for (let i = 0; i < points.length; i++) {
    const d = haversineMeters(lat, lon, points[i][0], points[i][1]);
    if (d < bestD) {
      bestD = d;
      bestI = i;
    }
  }
  return bestI;
};

/**
 * Nearest point on the LEG (projected onto each segment, not just the
 * vertices). Vertex-only snapping has two problems: on a sparse polyline (a
 * straight leg with few points) it reports distance to the last vertex as if
 * the driver were off route, and it quantises progress to whole vertices, so
 * the 30 m release check could fire up to a segment early. Projection fixes
 * both — the deviation guard needs a true perpendicular distance.
 *
 * Distances are computed in local metres (equirectangular around the driver's
 * latitude), which is accurate to well under a metre over these scales.
 */
export const nearestOnLeg = (profile, lat, lon) => {
  const { points, cum } = profile;
  if (!points.length) return { index: 0, cumM: 0, distM: Infinity };
  const mPerDegLat = 111132;
  const mPerDegLon = 111320 * Math.cos((lat * Math.PI) / 180);
  const px = 0;
  const py = 0; // driver at the local origin

  let best = { index: 0, cumM: 0, distM: haversineMeters(lat, lon, points[0][0], points[0][1]) };
  for (let i = 0; i < points.length; i++) {
    const ay = (points[i][0] - lat) * mPerDegLat;
    const ax = (points[i][1] - lon) * mPerDegLon;
    const da = Math.hypot(ax, ay);
    if (da < best.distM) best = { index: i, cumM: cum[i], distM: da };
    if (i === points.length - 1) break;
    const by = (points[i + 1][0] - lat) * mPerDegLat;
    const bx = (points[i + 1][1] - lon) * mPerDegLon;
    const vx = bx - ax;
    const vy = by - ay;
    const segLen2 = vx * vx + vy * vy;
    if (segLen2 <= 1e-9) continue;
    // Projection of the driver (origin) onto this segment, clamped to it.
    let t = -((ax * vx) + (ay * vy)) / segLen2;
    t = Math.max(0, Math.min(1, t));
    const cx = ax + t * vx;
    const cy = ay + t * vy;
    const d = Math.hypot(cx, cy);
    if (d < best.distM) {
      best = { index: i, cumM: cum[i] + t * (cum[i + 1] - cum[i]), distM: d };
    }
  }
  return best;
};

/** First index at/after `index` whose running distance reaches targetM. */
const indexAtDistance = (profile, index, targetM) => {
  const { cum } = profile;
  let i = index;
  while (i < cum.length - 1 && cum[i] < targetM) i++;
  return i;
};

/** Walking backwards, first index at/before `index` at or under targetM. */
const indexBackAtDistance = (profile, index, targetM) => {
  const { cum } = profile;
  let i = index;
  while (i > 0 && cum[i] > targetM) i--;
  return i;
};

/**
 * Heading change (degrees) at vertex `i`, measured with a bearing window on
 * each side so single noisy vertices don't register as turns.
 */
export const turnAngleAt = (profile, i, windowMeters = TURN_PREVIEW_DEFAULTS.bearingWindowMeters) => {
  const { points, cum } = profile;
  if (!points.length || i <= 0 || i >= points.length - 1) return 0;
  const backI = indexBackAtDistance(profile, i, cum[i] - windowMeters);
  const fwdI = indexAtDistance(profile, i, cum[i] + windowMeters);
  if (backI === i || fwdI === i) return 0;
  const inBearing = bearingDeg(points[backI][0], points[backI][1], points[i][0], points[i][1]);
  const outBearing = bearingDeg(points[i][0], points[i][1], points[fwdI][0], points[fwdI][1]);
  return bearingDeltaDeg(inBearing, outBearing);
};

/**
 * Analyse the leg relative to the driver.
 *
 * Returns:
 *   { progressM, totalM, upcoming, passed }
 * where `upcoming` is the next significant turn ahead of the driver (within
 * lookAheadMeters) and `passed` is a significant turn just behind (within
 * releasePastMeters) — the latter lets the preview stay open while the driver
 * is physically making the turn.
 *
 * A turn is { index, cumM, aheadM, lat, lon, angleDeg }.
 */
export const analyzeLegTurns = ({ points, driverLat, driverLng, options } = {}) => {
  const opt = { ...TURN_PREVIEW_DEFAULTS, ...(options || {}) };
  const profile = buildLegProfile(points);
  const empty = { progressM: 0, totalM: profile.total, upcoming: null, passed: null, nearestDistM: Infinity, profile };
  if (profile.points.length < 3 || !Number.isFinite(driverLat) || !Number.isFinite(driverLng)) return empty;

  const near = nearestOnLeg(profile, driverLat, driverLng);
  if (near.index < 0) return { ...empty, profile };
  const nearI = near.index;
  const progressM = near.cumM;
  const nearestDistM = near.distM;

  const legTurnLimit = Math.max(0, profile.total - opt.endBufferMeters);

  const scan = (fromIdx, toIdx) => {
    let best = null;
    for (let i = fromIdx; i <= toIdx; i++) {
      if (i <= 0 || i >= profile.points.length - 1) continue;
      if (profile.cum[i] > legTurnLimit) continue; // arrival, not a turn
      const angle = turnAngleAt(profile, i, opt.bearingWindowMeters);
      if (angle < opt.minTurnDegrees) continue;
      if (!best || angle > best.angleDeg) {
        best = {
          index: i,
          cumM: profile.cum[i],
          aheadM: profile.cum[i] - progressM,
          lat: profile.points[i][0],
          lon: profile.points[i][1],
          angleDeg: angle,
        };
      }
    }
    return best;
  };

  // Ahead: from the driver's vertex to lookAheadMeters down the leg.
  //
  // A corner spans several vertices (the vertex just before a 90° turn already
  // measures ~45° because its forward window crosses the corner, and the vertex
  // just after does the same), so vertices are clustered: consecutive candidates
  // within 2 bearing windows belong to the same manoeuvre, and the cluster's
  // HIGHEST-angle vertex is the real corner. That keeps the reported distance
  // accurate and stops a soft pre-corner vertex from masking the true turn.
  const aheadEnd = indexAtDistance(profile, nearI, progressM + opt.lookAheadMeters);
  let upcoming = null;
  // DIAGNOSTIC (owner report Dec 1 2026): the sharpest heading change seen in
  // the look-ahead window, whether or not it qualifies as a turn. It rides back
  // with the result so a declined preview can report "the leg really does bend
  // 92 deg at 140 m" instead of a bare no_turn_in_range.
  let sharpestAhead = null;
  const clusterGapM = opt.bearingWindowMeters * 2;
  for (let i = nearI + 1; i <= aheadEnd; i++) {
    if (i <= 0 || i >= profile.points.length - 1) continue;
    if (profile.cum[i] > legTurnLimit) continue;
    const aheadM = profile.cum[i] - progressM;
    if (aheadM < opt.minAheadMeters) continue;
    const angle = turnAngleAt(profile, i, opt.bearingWindowMeters);
    if (!sharpestAhead || angle > sharpestAhead.angleDeg) {
      sharpestAhead = { angleDeg: angle, aheadM };
    }
    if (angle < opt.minTurnDegrees) continue;
    if (!upcoming) {
      upcoming = { index: i, cumM: profile.cum[i], aheadM, lat: profile.points[i][0], lon: profile.points[i][1], angleDeg: angle };
      continue;
    }
    // Same manoeuvre cluster -> keep the sharpest vertex.
    if (profile.cum[i] - upcoming.cumM <= clusterGapM) {
      if (angle > upcoming.angleDeg) {
        upcoming = { index: i, cumM: profile.cum[i], aheadM, lat: profile.points[i][0], lon: profile.points[i][1], angleDeg: angle };
      }
      continue;
    }
    break; // first cluster is the next manoeuvre — later ones are further turns
  }

  // Behind: only look back releasePastMeters, so a just-completed turn keeps
  // the tight view while the driver is still inside the intersection.
  const backStart = indexBackAtDistance(profile, nearI, progressM - opt.releasePastMeters);
  const passed = scan(backStart, nearI - 1);

  if (upcoming && upcoming.aheadM > opt.lookAheadMeters) upcoming = null;
  return { progressM, totalM: profile.total, upcoming, passed, nearestDistM, profile, sharpestAhead };
};

/**
 * Preview decision for one GPS/fit tick. Pure: give it the current leg points,
 * the driver position and the live map zoom, and it says whether the caller
 * should draw the tight turn view instead of the normal Phase 2 view.
 *
 * The "already zoomed in" gate applies ONLY at entry — once the preview is
 * running the map is deliberately at previewMaxZoom, so re-testing the gate
 * would immediately cancel it (and oscillate every tick).
 */
/**
 * ARRIVAL APPROACH (owner request Nov 27 2026): "when the driver is within range
 * of their next stop polyline range in distance not crow flies distance it auto
 * rotates the map as well to help figure out what side of the street their next
 * stop is on."
 *
 * Pure math on the leg: progress is the driver's projection ALONG the polyline,
 * so a stop 80 m away around a corner counts as 80 m of ROUTE, not 80 m of air.
 * The bearing is the leg's own final segment (last `arrivalBearingBackMeters`),
 * i.e. the direction the driver actually drives into the address. Turns taken
 * before that final stretch are irrelevant to it, which is exactly what keeps a
 * left/right approach from pointing the map at the wrong side of the street.
 *
 * @returns {{ remainingM: number, bearing: number, key: string }|null}
 */
export const arrivalApproach = ({ points, driverLat, driverLng, options } = {}) => {
  const opt = { ...TURN_PREVIEW_DEFAULTS, ...(options || {}) };
  if (!Array.isArray(points) || points.length < 2) return null;
  const lat = Number(driverLat);
  const lon = Number(driverLng);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;

  const profile = buildLegProfile(points);
  if (profile.points.length < 2) return null;
  const near = nearestOnLeg(profile, lat, lon);
  if (!Number.isFinite(near?.cumM)) return null;
  if (Number.isFinite(near.distM) && near.distM > opt.arrivalMaxOffLegMeters) return null;

  const remainingM = profile.total - near.cumM;
  if (!Number.isFinite(remainingM)) return null;
  if (remainingM > opt.arrivalRotateMeters || remainingM < opt.arrivalMinMeters) return null;

  // Final approach vector: from the leg point `arrivalBearingBackMeters` back
  // along the route, to the leg's end (the stop's own road position).
  const end = profile.points[profile.points.length - 1];
  const fromI = indexBackAtDistance(profile, profile.points.length - 1, profile.total - opt.arrivalBearingBackMeters);
  const from = profile.points[Math.max(0, Math.min(fromI, profile.points.length - 2))];
  if (!from) return null;
  const bearing = bearingDeg(from[0], from[1], end[0], end[1]);
  if (!Number.isFinite(bearing)) return null;

  const bucket = Math.max(1, Number(opt.arrivalBearingBucketDeg) || 15);
  const bucketed = Math.round(bearing / bucket) * bucket;
  return {
    remainingM,
    bearing,
    key: `${Number(end[0]).toFixed(5)}:${Number(end[1]).toFixed(5)}:${bucketed}`,
  };
};

export const evaluateTurnPreview = ({
  points,
  driverLat,
  driverLng,
  currentZoom,
  activeTurn = null,
  options,
} = {}) => {
  const opt = { ...TURN_PREVIEW_DEFAULTS, ...(options || {}) };
  const zoom = Number(currentZoom);
  const a = analyzeLegTurns({ points, driverLat, driverLng, options: opt });
  // Every active tick re-issues the tight driver+turn view: Phase 2 re-fits on
  // each GPS tick anyway, so the dot keeps tracking while the corner stays big.
  const boundsFor = (t) =>
    t ? [[driverLat, driverLng], [t.lat, t.lon]] : null;

  const turnOk = (t) =>
    !!t && t.aheadM >= opt.minAheadMeters && t.aheadM <= opt.approachMeters;

  // 0. Off-route guard. Once the driver is away from the leg the preview is
  //    meaningless — and holding the last corner is exactly the "locked to the
  //    turn point" bug the owner hit after missing a turn. Bail out FIRST,
  //    ahead of every hold branch, so this always wins.
  //      > holdOffLegMeters  -> the corner was missed, release (normal Phase 2)
  //      > deviationMeters   -> genuinely off route, feature OFF for the
  //                             suppression window (also fired explicitly by
  //                             the deviation monitor's routeDeviationDetected)
  if (Number.isFinite(a.nearestDistM) && a.nearestDistM > opt.holdOffLegMeters) {
    const reason = a.nearestDistM > opt.deviationMeters ? 'deviation' : 'off_leg';
    return { active: false, turn: null, bounds: null, reason, nearestDistM: a.nearestDistM };
  }

  // The next corner that sits within chaining distance ahead of the driver, if
  // any. Computed before the hold branch so an active preview can hand over to
  // it without ever releasing.
  const chainedTurn = (() => {
    const next = a.upcoming;
    if (!next) return null;
    if (!Number.isFinite(next.aheadM)) return null;
    if (next.aheadM <= 0 || next.aheadM > opt.chainTurnMeters) return null;
    return next;
  })();

  // 1. Already previewing this turn? Keep it until the driver is past it.
  //    Matching is by PROGRESS along the leg, not by "is this vertex in the
  //    upcoming/passed list": while the driver sits ON the turn vertex it is
  //    neither ahead (the scan starts one vertex later) nor behind (the
  //    backward scan stops one vertex earlier), and a vertex-index match would
  //    drop the preview exactly at the moment it matters most.
  if (activeTurn && activeTurn.cumM != null) {
    const delta = a.progressM - activeTurn.cumM; // negative = still before the turn
    const insideWindow = delta <= opt.releasePastMeters && delta >= -(opt.approachMeters + 50);
    const heldLat = Number.isFinite(activeTurn.lat) ? activeTurn.lat : (a.upcoming?.lat ?? a.passed?.lat);
    const heldLon = Number.isFinite(activeTurn.lon) ? activeTurn.lon : (a.upcoming?.lon ?? a.passed?.lon);
    if (insideWindow && Number.isFinite(heldLat) && Number.isFinite(heldLon)) {
      // Chained turn: once the driver is essentially AT the corner being
      // executed, hand the frame to the next corner instead of releasing and
      // re-entering (which is what produced the zoom out / zoom in).
      if (chainedTurn && delta >= -opt.chainSwitchBeforeMeters) {
        return {
          active: true,
          turn: chainedTurn,
          aheadM: chainedTurn.aheadM,
          nextTurnAheadM: chainedTurn.aheadM,
          progressM: a.progressM,
          bounds: boundsFor(chainedTurn),
          reason: 'chaining',
        };
      }
      const heldTurn = { ...activeTurn, lat: heldLat, lon: heldLon, aheadM: -delta };
      return {
        active: true,
        turn: heldTurn,
        aheadM: -delta,
        nextTurnAheadM: chainedTurn ? chainedTurn.aheadM : null,
        progressM: a.progressM,
        bounds: boundsFor(heldTurn),
        reason: 'holding',
      };
    }
    // Fall through with activeTurn cleared below (released).
  }

  // 1.5 Post-completion gate (owner request Oct 29 2026): the map used to snap
  //     back into a tight turn view the moment a stop was completed — the driver
  //     was still pulling away from the address and the next corner got blown up
  //     in their face. The gate measures the driver against the address of the
  //     stop just finished (options.lastStopLat/lastStopLng, supplied by the
  //     caller), falling back to the leg's first point; while inside
  //     postCompletionSuppressMeters of it no NEW preview starts, and ordinary
  //     Phase 2 framing stays quiet until they clear the address. An already
  //     running preview is unaffected (hold branch above).
  if (Array.isArray(points) && points.length > 0) {
    const _o = points[0];
    const _lsLat = Number(opt.lastStopLat);
    const _lsLon = Number(opt.lastStopLng);
    const _oLat = Number.isFinite(_lsLat) ? _lsLat : (Array.isArray(_o) ? Number(_o[0]) : NaN);
    const _oLon = Number.isFinite(_lsLon) ? _lsLon : (Array.isArray(_o) ? Number(_o[1]) : NaN);
    if (Number.isFinite(_oLat) && Number.isFinite(_oLon) && Number.isFinite(Number(driverLat)) && Number.isFinite(Number(driverLng))) {
      const _nearStopM = haversineMeters(Number(driverLat), Number(driverLng), _oLat, _oLon);
      if (_nearStopM < opt.postCompletionSuppressMeters) {
        return { active: false, turn: null, bounds: null, reason: 'near_completed_stop', nearStopM: _nearStopM };
      }
    }
  }

  // 1.8 Chained turn after the first corner was passed: the preview is still at
  //     the tight zoom, so keep it and simply re-aim at the second corner. This
  //     must run BEFORE the zoom gate, which would otherwise refuse to restart
  //     at previewMaxZoom and let Phase 2 zoom back out.
  //     It only applies when a preview was ALREADY running (activeTurn set):
  //     with nothing on screen the normal entry gate below still decides, so a
  //     far-away second corner can never start a preview on its own.
  if (activeTurn && chainedTurn) {
    return {
      active: true,
      turn: chainedTurn,
      aheadM: chainedTurn.aheadM,
      nextTurnAheadM: chainedTurn.aheadM,
      progressM: a.progressM,
      bounds: boundsFor(chainedTurn),
      reason: 'chaining',
    };
  }

  // 2. Start a new preview — only from a zoomed-out map.
  if (!Number.isFinite(zoom) || zoom >= opt.entryZoomBelow) {
    return { active: false, turn: null, bounds: null, reason: 'zoom_too_close' };
  }
  if (!turnOk(a.upcoming)) {
    // A turn just passed and no new one is close yet: stay tight for the
    // release window so the exit from the corner is visible too.
    if (a.passed && Math.abs(a.passed.aheadM) <= opt.releasePastMeters) {
      return { active: true, turn: a.passed, aheadM: a.passed.aheadM, progressM: a.progressM, bounds: boundsFor(a.passed), reason: 'holding_past' };
    }
    return { active: false, turn: null, bounds: null, reason: 'no_turn_in_range', sharpest: a.sharpestAhead || null };
  }

  const t = a.upcoming;
  return {
    active: true,
    turn: t,
    aheadM: t.aheadM,
    progressM: a.progressM,
    bounds: boundsFor(t),
    reason: 'starting',
  };
};

/**
 * Stateful wrapper used by the dashboard fit path. Remembers the active turn
 * and the decoded polyline (decoding a long leg on every GPS tick would be
 * wasteful), and returns the bounds to draw — or null for normal Phase 2.
 */
/**
 * ── WINTER MODE OPENS THE PREVIEW EARLIER (owner request, Dec 2 2026) ────────
 * "This extra winter distance padding should be implemented on the arriving to
 * next turn zooming rotate feature so that when winter mode is active the map
 * will zoom pan and rotate in sooner by the winter mode adjustment."
 *
 * The winter buffer stretches every leg's TIME (eta_factor, e.g. 1.25 = +25%),
 * so a fixed 220 m approach is reached in LESS warning time on ice than it is
 * in summer. The distance windows therefore scale by the same factor while
 * winter mode is on: 220 m -> 275 m at 1.25, and the arrival rotation window
 * (90 m) grows with it. Nothing else changes - the tight zoom, the corner
 * detection and the release point stay exactly as they are; the preview just
 * starts sooner.
 *
 * Read per tick from the cached settings (never from a frozen copy), so turning
 * winter mode on or off takes effect on the very next GPS tick without a reload.
 * The stored travel modes and ETA padding are untouched: this is display timing
 * only, the same way the walking-man display is.
 */
export const WINTER_APPROACH_FACTOR_MIN = 1;
export const WINTER_APPROACH_FACTOR_MAX = 3;

// ── WHICH LEGS GET THE WIDER WINDOW (owner correction, Dec 2 2026) ──────────
// "That should happen sooner for cycling and driving, that amount later for
// walking mode."
//
// The window exists to give the driver enough TIME between the zoom-in and the
// corner. At a fixed 220 m a car covers the distance in seconds, while a walker
// takes minutes and is already framed far too early. So the winter widening is
// applied to the FAST legs only - driving and cycling - and walking keeps the
// plain 220 m window (it therefore opens later, which is what was asked for).
//
// The mode is the stop's STORED transport_mode, never the winter substitution:
// a cycling stop is routed as walking in winter but must still widen like
// cycling, because that is the leg the driver planned.
//
// Walking goes the other way (owner clarification, Dec 2 2026): the default is
// REDUCED by the same winter percentage, so 220 m becomes 154 m at 30% and the
// preview opens later, close to the corner.
export const WINTER_WIDENED_MODES = ['driving', 'cycling'];

/**
 * OWNER CLARIFICATION (Dec 2 2026, second correction):
 * "I wanted to take the default and DECREASE the distance by the winter mode
 * percentage so we subtract the set 30%."
 *
 * So the winter percentage moves the two directions opposite ways, symmetrically:
 *   driving / cycling : 220 m + 30%  -> 286 m  (opens sooner)
 *   walking           : 220 m - 30%  -> 154 m  (opens later)
 * The subtraction is the same percentage, not a fixed number: a 25% buffer gives
 * 165 m for walking and a 40% buffer gives 132 m. The walker shrink is clamped so
 * a large buffer can never collapse the window to nothing (floor 50%, i.e. 110 m
 * at 220 m).
 */
export const WINTER_WALK_FACTOR_MIN = 0.5;

export const winterApproachFactor = (winter = getCachedWinterModeSync(), travelMode = 'driving') => {
  if (!winter || winter.enabled !== true) return 1;
  const mode = String(travelMode || 'driving').toLowerCase();
  const f = Number(winter.eta_factor);
  if (!Number.isFinite(f)) return 1;
  const widen = Math.min(WINTER_APPROACH_FACTOR_MAX, Math.max(WINTER_APPROACH_FACTOR_MIN, f));
  if (WINTER_WIDENED_MODES.includes(mode)) return widen;
  // Walking (and any other slow mode): SUBTRACT the same percentage instead of
  // adding it, so the preview opens closer to the corner and later in the leg.
  return Math.max(WINTER_WALK_FACTOR_MIN, 2 - widen);
};

export const winterAdjustedTurnOptions = (base, winter = getCachedWinterModeSync(), travelMode = 'driving') => {
  const opt = { ...(base || TURN_PREVIEW_DEFAULTS) };
  const f = winterApproachFactor(winter, travelMode);
  if (f === 1) return { ...opt, winterFactor: 1, winterTravelMode: String(travelMode || 'driving').toLowerCase() };
  return {
    ...opt,
    approachMeters: Math.round(Number(opt.approachMeters) * f),
    arrivalRotateMeters: Math.round(Number(opt.arrivalRotateMeters) * f),
    winterFactor: f,
    winterTravelMode: String(travelMode || 'driving').toLowerCase(),
  };
};

export const createTurnPreviewController = (options) => {
  const opt = { ...TURN_PREVIEW_DEFAULTS, ...(options || {}) };
  let cacheKey = null;
  let cachePoints = null;
  let activeTurn = null;
  // Set on a deviation — no previews at all until it expires every tick after.
  let suppressUntil = 0;

  return {
    get activeTurn() {
      return activeTurn;
    },
    get suppressed() {
      return Date.now() < suppressUntil;
    },
    /** Kill any preview and keep the feature off for `ms` (default 3 min). */
    disable(_reason = 'manual', ms = opt.deviationSuppressMs) {
      activeTurn = null;
      suppressUntil = Date.now() + Math.max(0, Number(ms) || 0);
    },
    reset() {
      activeTurn = null;
      suppressUntil = 0;
    },
    /**
     * @returns {{ bounds: number[][]|null, reason: string, turn: object|null }}
     */
    evaluate({ legKey, encodedPoints, driverLat, driverLng, currentZoom, phase, locked = true, userControlling, travelMode }) {
      if (phase !== 2) {
        activeTurn = null;
        return { bounds: null, reason: 'not_phase_2', turn: null };
      }
      // OWNER RULE (Dec 4 2026): the turn preview (zoom AND the heads-up rotation
      // it drives) only runs while the map cycle FAB is LOCKED in Phase 2. An
      // unlocked Phase 2 means the driver panned or zoomed and owns the view.
      if (locked !== true) {
        activeTurn = null;
        return { bounds: null, reason: 'phase_2_unlocked', turn: null };
      }
      if (!Array.isArray(encodedPoints) || encodedPoints.length < 3) {
        activeTurn = null;
        return { bounds: null, reason: 'no_leg', turn: null };
      }
      if (userControlling) {
        // Never fight the driver's own pan/pinch; drop the preview so the map
        // is not re-zoomed the moment they let go mid-turn.
        activeTurn = null;
        return { bounds: null, reason: 'user_controlling', turn: null };
      }
      // Any leg identity change (different stop, different polyline geometry —
      // e.g. the deviation regen redrawing the same stop) restarts the state so
      // a stale corner can never be measured against new geometry.
      if (cacheKey !== legKey) {
        cacheKey = legKey;
        cachePoints = encodedPoints;
        activeTurn = null;
        // A NEW leg means the route was redrawn - the deviation regen just
        // rebuilt the geometry around where the driver actually is, so the old
        // "off route" window is stale. Re-arm immediately instead of waiting it
        // out (owner direction Dec 1 2026): otherwise a single deviation killed
        // the turn preview for several corners.
        suppressUntil = 0;
      }

      // Deviation suppression: stay in normal Phase 2 until it expires.
      if (Date.now() < suppressUntil) {
        activeTurn = null;
        return { bounds: null, reason: 'deviation_suppressed', turn: null };
      }

      // Winter mode widens the approach + arrival windows for THIS tick only, and
      // only on driving/cycling legs (walking keeps the plain window).
      const tickOpt = winterAdjustedTurnOptions(opt, undefined, travelMode || opt.travelMode || 'driving');
      const res = evaluateTurnPreview({
        points: cachePoints,
        driverLat,
        driverLng,
        currentZoom,
        activeTurn,
        options: tickOpt,
      });

      if (res.reason === 'deviation') {
        // Driver is off the planned leg: pin the map back to regular Phase 2
        // and keep the feature off for the suppression window.
        activeTurn = null;
        suppressUntil = Date.now() + opt.deviationSuppressMs;
        return { bounds: null, reason: 'deviation_suppressed', turn: null, nearestDistM: res.nearestDistM };
      }

      if (res.active) {
        activeTurn = { cumM: res.turn?.cumM ?? null, lat: res.turn?.lat, lon: res.turn?.lon };
      } else {
        activeTurn = null;
      }

      // ARRIVAL ROTATION (owner request Nov 27 2026): computed on every tick,
      // independent of the turn preview. The caller uses it for the map bearing
      // only when no turn is being framed, so a corner never loses to it.
      let arrival = null;
      try {
        arrival = arrivalApproach({
          points: cachePoints,
          driverLat,
          driverLng,
          options: tickOpt,
        });
      } catch (_) { arrival = null; }

      // Bounds come back on every active tick (entry and hold) so the caller
      // simply substitutes them for the Phase 2 bounds; null means "normal".
      return { bounds: res.bounds, reason: res.reason, turn: res.turn, arrival, sharpest: res.sharpest || null };
    },
  };
};
