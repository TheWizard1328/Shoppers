// ─────────────────────────────────────────────────────────────────────────────
// rxServerRouteOptimizer — SERVER-SIDE duplicate of the client route optimizer
// + polyline generator (owner plan, Oct 16 2026).
//
// DATA-FRESHNESS SAFEGUARD (the reason the previous server-side attempt failed):
// this function uses ONLY the live data passed in the request body. It performs
// ZERO Patient/Store reads and takes no route geometry (coords, windows, dwell,
// order) from the database. The client sends fully-resolved waypoints + origin/
// home anchors computed from its own fresh IDB/local state. If anything is
// missing the function fails fast and the client falls back to its own engine —
// no stale-data optimization can happen.
//
// ONE DELIBERATE EXCEPTION (owner report Dec 4 2026): the cycling MARKER IDENTITY
// (is_cycling_marker + delivery_notes, and a cycling transport mode) is read from
// the route's own Delivery rows. That is not route geometry — it is a fixed fact
// about the stop — and the client's local copy has now twice arrived without it,
// which silently turned a cycling loop into a single driving pool.
//
// Auth: requester must be authenticated AND be an app user (AppUser record). The
// engine choice itself is the owner's, enforced on the client (the toggle only
// arms server mode for the app owner; everyone else follows that setting since
// Dec 11 2026, falling back to the client engine on an extremely weak signal).
// The only entity read here is the requester's own AppUser record
// (authorization, not route data).
//
// Scope (phase 1): standard driving routes. Cycling segments and unsupported
// shapes return { supported: false } and the client engine handles them.
// ─────────────────────────────────────────────────────────────────────────────

import { createClientFromRequest } from 'npm:@base44/sdk@0.8.31';
import { resolveFeatureSecretName, resolveFeatureApiKey, resolveFeatureProvider } from '../../shared/apiKeyResolver.ts';
import { encodeGooglePolyline as codecEncodeGooglePolyline, decodeGooglePolyline as codecDecodeGooglePolyline, calculateCrowFliesDistance as codecCrowFliesKm } from '../../shared/polylineCodec.ts';

// ─── Time helpers (ported from clientRouteEngine.js) ────────────────────────
// SINGLE RULE BASE (owner directive Oct 21 2026: 'one set of rules, two
// engines') — ALL sequencing/window/polyline-eligibility/dwell rules live in
// routeRules.js, shared verbatim with the client engine. Never re-implement
// a rule here.
import {
  inheritPickupWindows as sharedInheritPickupWindows,
  hasTimeWindows as sharedHasTimeWindows,
  enforceIspBeforeIsd as sharedEnforceIspBeforeIsd,
  enforcePickupBeforePendingDeliveries as sharedEnforcePickupBeforePending,
  enforceInHandBeforeItsPickup as sharedEnforceInHandBeforePickup,
  enforcePickupWindowOrder as sharedEnforcePickupWindowOrder,
  enforceCyclingBlock as sharedEnforceCyclingBlock,
  isPolylineEligibleStop as sharedIsPolylineEligible,
  dwellMinutesForStop as sharedDwellMinutes,
  isSameAddressAnchor as sharedIsSameAddress,
  unitNumberMicroSort as sharedUnitNumberMicroSort,
  SAME_ADDRESS_TRAVEL_MINUTES as SHARED_SAME_ADDRESS_MINUTES,
  resolveSequenceSearch,
  hasPendingCyclingLoop,
  deviationViasForLeg as sharedDeviationViasForLeg,
  shouldInsertLiveVia as sharedShouldInsertLiveVia,
  buildEtaChain as sharedBuildEtaChain,
  legTravelMinutesFrom as sharedLegTravelMinutesFrom,
  windowFloorMinutesOf as sharedWindowFloorMinutesOf,
  splitDegenerateLegs as sharedSplitDegenerateLegs,
  expandDegenerateSections as sharedExpandDegenerateSections,
  coLocatedStopIds,
  floorMinutesAtNow as sharedFloorMinutesAtNow,
  pickupGateWindow,
  deferEarlyPickups,
  pickupWindowOrdersPickups,
  pickupFlexCloseMinutes,
} from './routeRules.js';
import { sequenceStops as aiSequenceStops, sequenceBanded as aiSequenceBanded } from './aiSequencer.js';

const TIME_ZONE = 'America/Edmonton';

const edmontonTodayStr = () => {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit'
    }).format(new Date());
  } catch (_) { return ''; }
};
// HERE access constraints require the TWO-LETTER WEEKDAY IN LOWERCASE
// ("mo,tu,we,th,fr,sa,su"). This table was uppercase, so every windowed
// findsequence2 request came back
//   400 Bad format for constraint: "MO15:05:00-06:00"
// the function burned its whole sway retry ladder (sway 0, 30, 60) on 400s and
// then "recovered" by re-sequencing with windows=false, i.e. the SERVER ENGINE
// NEVER APPLIED A TIME WINDOW. Owner report Dec 14 2026 (stops 24-27, Beverly
// sequenced ahead of 2717 Maple Way) is exactly that: no windows reached HERE,
// and the local floor-chronology guard then decided the order. The client engine
// and getHereDirections already used lowercase, which is why a client run and a
// server run could disagree about the same stops.
const WEEKDAY_CODES = ['su', 'mo', 'tu', 'we', 'th', 'fr', 'sa'];

const parseTimeToMinutes = (timeStr) => {
  if (!timeStr || typeof timeStr !== 'string') return Infinity;
  const parts = timeStr.split(':');
  if (parts.length < 2) return Infinity;
  const h = parseInt(parts[0], 10);
  const m = parseInt(parts[1], 10);
  if (isNaN(h) || isNaN(m)) return Infinity;
  return h * 60 + m;
};

const formatMinutesToTime = (minutes) => {
  const h = Math.floor(minutes / 60) % 24;
  const m = minutes % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
};

const normalizeTimeString = (timeStr, fallback = '00:00:00') => {
  if (!timeStr || typeof timeStr !== 'string') return fallback;
  const parts = timeStr.split(':');
  if (parts.length < 2) return fallback;
  return `${String(Number(parts[0]) || 0).padStart(2, '0')}:${String(Number(parts[1]) || 0).padStart(2, '0')}:${String(Number(parts[2]) || 0).padStart(2, '0')}`;
};

const getWeekdayCode = (dateStr) => {
  const [year, month, day] = String(dateStr).split('-').map(Number);
  const utcDate = new Date(Date.UTC(year, (month || 1) - 1, day || 1, 12, 0, 0));
  return WEEKDAY_CODES[utcDate.getUTCDay()];
};

const getTimeZoneOffset = (dateStr) => {
  const [year, month, day] = String(dateStr).split('-').map(Number);
  const sampleDate = new Date(Date.UTC(year, (month || 1) - 1, day || 1, 12, 0, 0));
  const tzName = new Intl.DateTimeFormat('en-US', {
    timeZone: TIME_ZONE, timeZoneName: 'shortOffset', hour: '2-digit'
  }).formatToParts(sampleDate).find((part) => part.type === 'timeZoneName')?.value || 'GMT-07:00';
  const match = tzName.match(/GMT([+-])(\d{1,2})(?::?(\d{2}))?/);
  if (!match) return '-07:00';
  return `${match[1]}${String(match[2]).padStart(2, '0')}:${String(match[3] || '00').padStart(2, '0')}`;
};

const buildLocalIso = (dateStr, timeStr) =>
  `${dateStr}T${normalizeTimeString(timeStr)}${getTimeZoneOffset(dateStr)}`;

const buildAccessConstraint = (dateStr, startTime, endTime) => {
  if (!startTime && !endTime) return null;
  const startMinutes = parseTimeToMinutes(startTime);
  const endMinutes = parseTimeToMinutes(endTime);
  if (Number.isFinite(startMinutes) && Number.isFinite(endMinutes) && endMinutes <= startMinutes) return null;
  const weekday = getWeekdayCode(dateStr);
  const offset = getTimeZoneOffset(dateStr);
  const start = normalizeTimeString(startTime, '00:00:00');
  const end = normalizeTimeString(endTime, '23:59:59');
  return `acc:${weekday}${start}${offset}|${weekday}${end}${offset}`;
};

// ─── Geometry helpers ────────────────────────────────────────────────────────
const EARTH_RADIUS_KM = 6371;
const crowFliesKm = (lat1, lng1, lat2, lng2) => {
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
    Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return EARTH_RADIUS_KM * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
};

// Google polyline encode/decode (1e5) — pure arithmetic, no bitwise ops
// (32-bit overflow corrupts Edmonton longitudes — repo rule, commit 2959509ef).
const encodeGooglePolyline = (coords) => {
  let output = '';
  let prevLat = 0;
  let prevLng = 0;
  for (const [lat, lng] of coords) {
    const iLat = Math.round(lat * 1e5);
    const iLng = Math.round(lng * 1e5);
    let dLat = iLat - prevLat;
    let dLng = iLng - prevLng;
    prevLat = iLat;
    prevLng = iLng;
    for (const delta of [dLat, dLng]) {
      let v = delta < 0 ? ~(delta << 1) : (delta << 1);
      // NOTE: << here is safe — deltas are small (< 0.5deg legs ≈ 50000)
      while (v >= 0x20) {
        output += String.fromCharCode((0x20 | (v & 0x1f)) + 63);
        v >>= 5;
      }
      output += String.fromCharCode(v + 63);
    }
  }
  return output;
};

const decodeGooglePolyline = (encoded) => {
  if (!encoded || typeof encoded !== 'string') return [];
  let index = 0, lat = 0, lng = 0;
  const coordinates = [];
  while (index < encoded.length) {
    let result = 0, multiplier = 1, byte;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result += (byte % 32) * multiplier;
      multiplier *= 32;
    } while (byte >= 0x20);
    lat += (result % 2 !== 0) ? -((result + 1) / 2) : (result / 2);
    result = 0; multiplier = 1;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result += (byte % 32) * multiplier;
      multiplier *= 32;
    } while (byte >= 0x20);
    lng += (result % 2 !== 0) ? -((result + 1) / 2) : (result / 2);
    coordinates.push([lat / 1e5, lng / 1e5]);
  }
  return coordinates;
};

// HERE flexible polyline decode (used by Router v8 `polyline` responses).
const decodeHereFlexiblePolyline = (encoded) => {
  // Reference implementation (HERE flexible polyline spec, 3rd-dimension off).
  const coords = [];
  if (!encoded || typeof encoded !== 'string') return coords;
  let index = 0;
  const decodeVarint = () => {
    let result = 0, shift = 0, byte;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    return result & 1 ? ~(result >>> 1) : (result >>> 1);
  };
  let lat = 0, lng = 0;
  while (index < encoded.length) {
    lat += decodeVarint();
    lng += decodeVarint();
    coords.push([lat / 100000, lng / 100000]);
  }
  return coords;
};

// ─── HERE findsequence2 (ported from callHereSequence) ───────────────────────

// ── WINDOW BAND GUARD (owner report Nov 4 2026, CLIENT PARITY) ──────────────
// "Regardless of route type (fastest / shortest / best) time windows must still
// be accounted for — a stop with a 5:00 start window was optimizing before the
// Beverly 2:00-3:30 pickup and even before Londonderry 4:00-5:00."
// HERE may ignore/degrade acc windows depending on search mode, so the FINAL
// order of every route type is verified: gated stops bucket into 90-minute
// bands from now and the list is stably re-sorted by band. In-band geography is
// untouched, so a properly windowed HERE result comes back unchanged.
// CLIENT PARITY (owner report Nov 9 2026): only correct a REAL ladder violation
// (earlier stop's window later by more than the 30-minute window sway). The old
// unconditional re-band flipped HERE's road-optimal order over a band boundary.
const WINDOW_BAND_GRACE_MIN = 30;
const enforceWindowBands = (stops: any[], nowMin: number, clampPastToNow = false) => {
  if (!Array.isArray(stops) || stops.length < 2) return stops;
  const windowOf = (st: any) => {
    const m = parseTimeToMinutes(st?.windowStartRaw ?? st?.windowStart);
    // OWNER RULE (Dec 9 2026): on today's route a start that already passed is
    // a floor already met, so it reads as NOW — a stale 15:00 stamp can no
    // longer band its stop ahead of a 16:15 one at 4 pm.
    return clampPastToNow ? sharedFloorMinutesAtNow(m, nowMin) : (Number.isFinite(m) ? (m as number) : null);
  };
  const bandOf = (st: any) => {
    const m = windowOf(st);
    if (!Number.isFinite(m)) return 0;
    const base = Number.isFinite(nowMin) ? nowMin : (m as number);
    return Math.max(0, Math.floor(((m as number) - base) / 90));
  };
  const keyed = stops.map((st, i) => ({ st, i, b: bandOf(st), w: windowOf(st) }));
  const inverted = keyed.some((a, idx) => keyed.slice(idx + 1).some((b) =>
    b.b < a.b
    && Number.isFinite(a.w) && Number.isFinite(b.w)
    && ((a.w as number) - (b.w as number)) > WINDOW_BAND_GRACE_MIN
  ));
  if (!inverted) return stops;
  return keyed.sort((a, b) => a.b - b.b || a.i - b.i).map((x) => x.st);
};

// MODULE-LEVEL pickup test (Dec 4 2026, w67). w63 defined this INSIDE
// rescueLatePickupsServer, but the in-memory pickup-start floor in the main
// handler also calls it, so the server optimizer threw "_isPickupStopOf is not
// defined" and every run fell back to the client engine. One definition here is
// visible to both. An ISP/ISD has no patientId but is a transport with its own
// window, never a pickup container.
const _isInterStoreStop = (st: any) =>
  st?.isInterStore === true || /^IS[PD]-/i.test(String(st?.deliveryId || ''));
const _isPickupStopOf = (st: any) => !_isInterStoreStop(st) && (st?.isPickup === true || !st?.patientId);

// ── IDLE-WAIT FILL (owner report Nov 30 2026, CLIENT PARITY) ────────────────
// "Two stops within walking distance of the Hamptons store are optimized to after
// 2:00pm when they should be stops two and three, and my Callingwood pickup
// (12:00-13:00) has an ETA of 3:26." The client engine has fillUnopenedWindowWait;
// the server had only the band guard, so HERE's order stood whenever no band was
// inverted. A single stop with a 13:30 floor parked at position 3 then made the
// ladder idle ~2h15 and every later stop inherited it: the two 0.55km stops fell
// to 14:56/15:03 and the 12:00-13:00 pickup to 15:26, missing its window.
// Same rule as the client: a start time is a FLOOR, so rotate stops that are
// serviceable before the not-yet-open stop in front of it, only as far as the
// idle it removes and only while the windowed stop still lands inside its window.
// ── PICKUP WINDOW RESCUE (owner report Nov 30 2026) ─────────────────────────
// "Now the client side looks pretty good so what's wrong with the server side":
// the server order put every Hamptons stop (floors 13:00, 13:30, 13:30...) ahead
// of the Callingwood pickup (12:00-13:00), so Callingwood landed at 14:50 and its
// pending stops at 15:00+. A start time is a FLOOR, so a stop whose floor is LATER
// than a pickup's own window start has no business sitting in front of that pickup
// when the pickup would otherwise miss its window end. Walk the ladder; when a
// pickup would land past its window end, pull it (and nothing else) forward past
// each stop in front of it whose floor is later than the pickup's start, stopping
// as soon as the pickup fits. Pending stops stay behind THEIR OWN pickup because
// only the pickup moves; the pinned first stop (slot 0) never moves.
const rescueLatePickupsServer = (stops: any[], nowMin: number, clampPastToNow = false) => {
  if (!Array.isArray(stops) || stops.length < 3 || !Number.isFinite(nowMin)) return stops;
  // OWNER DIRECTIVE (Dec 15 2026): a lone pickup has no order to keep, so the
  // rescue must not drag it forward out of its geographic slot (client parity).
  if (stops.filter((st: any) => _isPickupStopOf(st)).length < 2) return stops;
  // OWNER RULE (Dec 9 2026): a start already in the past reads as NOW on today's
  // route, so the rescue compares real floors instead of stale stamps.
  const startOf = (st: any) => { const m = parseTimeToMinutes(st?.windowStartRaw ?? st?.windowStart); return clampPastToNow ? sharedFloorMinutesAtNow(m, nowMin) : (Number.isFinite(m) ? (m as number) : null); };
  // OWNER DIRECTIVE (Dec 14 2026): a pickup's appointment end is no longer a
  // deadline once the route carries active deliveries, so the rescue must judge
  // against the same flexed close the sequencer was given.
  const _rescueHasActiveDelivery = () => stops.some((st: any) => st?.isPickup !== true && !st?.isCyclingMarker && !!st?.patientId);
  const endOf = (st: any) => {
    const m = parseTimeToMinutes(st?.windowEnd ?? st?.windowEndRaw);
    if (_rescueHasActiveDelivery() && _isPickupStopOf(st)) {
      const flexed = pickupFlexCloseMinutes({ startMin: startOf(st), endMin: Number.isFinite(m) ? (m as number) : null, hasActiveDelivery: true });
      return Number.isFinite(flexed) ? (flexed as number) : null;
    }
    return Number.isFinite(m) ? (m as number) : null;
  };
  // OWNER REPORT (Dec 4 2026, client parity): an ISP/ISD has no patientId, so
  // `!patientId` made the server read an inter-store leg as a pickup too. A
  // pickup with no window END is deliberately never gated, so the ISD's own 18:00
  // start was dropped and HERE sequenced it by geography alone — right after the
  // next-flagged stop. An inter-store leg is a transport with its own window.
  const svc = (st: any) => Math.round(Number(st?.extraTime || (_isPickupStopOf(st) ? 15 : 5)));
  const travel = (a: any, b: any) => (a && b && Number.isFinite(Number(a.lat)) && Number.isFinite(Number(b.lat)))
    ? Math.ceil((crowFliesKm(Number(a.lat), Number(a.lng), Number(b.lat), Number(b.lng)) / 40) * 60 * 1.3) : 0;
  const arrivals = (o: any[]) => {
    const out: number[] = []; let t = nowMin;
    for (let i = 0; i < o.length; i += 1) { t += i === 0 ? 0 : travel(o[i - 1], o[i]); out[i] = t; t += svc(o[i]); }
    return out;
  };
  let order = stops.slice();
  let moved = false;
  for (let guard = 0; guard < order.length; guard += 1) {
    const arr = arrivals(order);
    const idx = order.findIndex((st, i) => i > 1 && _isPickupStopOf(st)
      && Number.isFinite(endOf(st)) && arr[i] > (endOf(st) as number) - 2);
    if (idx < 0) break;
    const pk = order[idx];
    const pkStart = startOf(pk);
    let target = idx;
    // never above slot 1 (slot 0 is the pinned/started stop) and never past a stop
    // whose floor is at or before the pickup's own window start.
    while (target - 1 >= 1) {
      const prev = order[target - 1];
      const ps = startOf(prev);
      if (Number.isFinite(pkStart) && Number.isFinite(ps) && (ps as number) <= (pkStart as number)) break;
      target -= 1;
      const trial = order.slice(); trial.splice(idx, 1); trial.splice(target, 0, pk);
      if (arrivals(trial)[target] <= (endOf(pk) as number) - 2) break;
    }
    if (target === idx) break;
    const trial = order.slice(); trial.splice(idx, 1); trial.splice(target, 0, pk);
    order = trial; moved = true;
  }
  if (moved) console.log('[rxServerRouteOptimizer] [PickupRescue] pulled a pickup ahead of later-floor stops so it lands inside its window');
  return order;
};

const OPEN_WAIT_MIN_SRV = 8;
const fillUnopenedWindowWaitServer = (stops: any[], nowMin: number) => {
  if (!Array.isArray(stops) || stops.length < 2 || !Number.isFinite(nowMin)) return stops;
  const now = nowMin;
  const startOf = (st: any) => { const m = parseTimeToMinutes(st?.windowStartRaw ?? st?.windowStart); return Number.isFinite(m) ? (m as number) : null; };
  const endOf = (st: any) => { const m = parseTimeToMinutes(st?.windowEnd ?? st?.windowEndRaw); return Number.isFinite(m) ? (m as number) : null; };
  const idOf = (st: any) => String(st?.stopId || st?.id || '');
  const svc = (st: any) => Math.round(Number(st?.extraTime || (st?.isPickup ? 15 : 5)));
  const travel = (a: any, b: any) => (a && b && Number.isFinite(Number(a.lat)) && Number.isFinite(Number(b.lat)))
    ? Math.ceil((crowFliesKm(Number(a.lat), Number(a.lng), Number(b.lat), Number(b.lng)) / 40) * 60 * 1.3) : 0;
  const isPickupStop = (st: any) => _isPickupStopOf(st);
  const pickupIdxOf = (st: any, order: any[]) => {
    const pid = String(st?.puid || st?.stopId || '');
    if (!pid) return -1;
    for (let k = 0; k < order.length; k += 1) {
      const c = order[k];
      if (c && isPickupStop(c) && String(c.stopId || c.puid || '') === pid) return k;
    }
    return -1;
  };
  // OWNER RULE (Dec 1 2026): strictly-earlier floors only. Equal floors are a
  // tie the SEQUENCER owns, so the idle-wait fill must never rotate stops that
  // share the unopened stop's own floor — that is what turned 34-37-36-35 into
  // 34-36-35-37 on Robert's Tuesday route (client parity, same rule).
  const servableBefore = (st: any, limitMin: number | null) => {
    const s = startOf(st);
    if (!Number.isFinite(s)) return true;
    if (!Number.isFinite(limitMin)) return (s as number) <= now + 1;
    return (s as number) <= (limitMin as number) - 1;
  };
  let order = stops.slice();
  const arrivals = (o: any[]) => {
    const out: number[] = [];
    let t = now;
    for (let i = 0; i < o.length; i += 1) {
      t += i === 0 ? 0 : travel(o[i - 1], o[i]);
      out[i] = t;
      t += svc(o[i]);
    }
    return out;
  };
  let arr = arrivals(order);
  let changed = false;
  for (let i = 0; i < order.length - 1; i += 1) {
    const ws = startOf(order[i]);
    if (!Number.isFinite(ws) || (ws as number) <= now + 1) continue;
    if (!((ws as number) - arr[i] >= OPEN_WAIT_MIN_SRV)) continue;
    const we = endOf(order[i]);
    let pos = i;
    let moved = 0;
    while (pos + 1 < order.length) {
      const nxt = order[pos + 1];
      if (!servableBefore(nxt, ws)) break;
      if (!isPickupStop(nxt)) {
        const st = String(nxt?.status || '').toLowerCase();
        const inHand = ['en_route', 'in_transit'].includes(st);
        if (!inHand) {
          if (st !== 'pending') break;
          const pIdx = pickupIdxOf(nxt, order);
          if (!(pIdx >= 0 && pIdx < pos)) break;
        }
      }
      const trial = order.slice();
      const [self] = trial.splice(pos, 1);
      trial.splice(pos + 1, 0, self);
      const trialArr = arrivals(trial);
      const landed = trialArr[pos + 1];
      if (Number.isFinite(we) && landed > (we as number) - 2) break;
      order = trial;
      arr = trialArr;
      pos += 1;
      moved += 1;
      changed = true;
      if (landed >= (ws as number) - 5) break;
    }
    if (moved > 0) i = pos;
  }
  if (changed) {
    console.log(`[rxServerRouteOptimizer] [StartFloor] idle-wait fill moved ${order.length ? 'stops' : ''} ahead of not-yet-open stops (owner rule Nov 26)`);
  }
  return order;
};

async function callHereSequence({ origin, stops, home, destination, mode = 'car', apiKey, deliveryDate, currentMinutes, includeTimeWindows, routePrefs = null, routeIsToday = false, windowSway = 0 }) {
  const params = new URLSearchParams();
  params.set('apiKey', apiKey);
  params.set('departure', buildLocalIso(deliveryDate, formatMinutesToTime(currentMinutes)));
  // FULL PARITY with the client engine (owner directive Oct 30 2026: "any
  // changes that I make to the route optimizer should be mirrored both client
  // and server side"). The Fastest / Shortest / Best preference now decides the
  // SEQUENCE SEARCH here too, through the same shared resolver — previously the
  // server hardcoded fastest + improveFor=time, so server runs produced a
  // different stop ORDER than the client for the same route.
  const _search = resolveSequenceSearch({
    routePreference: routePrefs?.routePreference,
    trafficAware: routePrefs?.trafficAware,
    transportMode: mode,
  });
  params.set('mode', _search.mode);
  params.set('improveFor', _search.improveFor);
  params.set('start', `driverStart;${origin.lat},${origin.lng}`);
  if (destination && Number.isFinite(destination.lat) && Number.isFinite(destination.lng)) {
    // Explicit destination anchor (mixed-mode: the cycling END marker is the
    // exit of the bicycle leg, mirroring the client engine's runHereSequence).
    params.set('end', `routeEnd;${destination.lat},${destination.lng}`);
  } else if (home && Number.isFinite(home.lat) && Number.isFinite(home.lng)) {
    params.set('end', `driverHome;${home.lat},${home.lng}`);
  }
  // ── EXPIRED WINDOW LADDER (owner report Nov 4 2026) ────────────────────
  // "It seems to be failing in such a way that it is not optimizing with time
  // windows, for example Robert's route: Beverly and Londonderry are in the
  // wrong order." Cause: retrying yesterday's failed stops runs them on today's
  // route with windows that are already over, so every start collapsed to "now"
  // and every end was dropped — the pharmacy's intended order (Beverly before
  // Londonderry) evaporated and HERE sequenced by pure road distance.
  // Fix: shift the whole expired group forward by ONE offset so the RELATIVE
  // ladder survives. The earliest expired window opens now; later ones keep
  // their original spacing. Real constraints (windows still open) are untouched.
  // SUPERSEDED (owner report Nov 30 2026): "any stops that have time window start
  // times that are in the past are being pushed till after all the stops that have
  // time windows that are later in the day." The old ONE-offset shift moved the whole
  // expired group FORWARD by (now - earliest expired start), so a stop whose start
  // was 10:28 got handed to HERE as 13:09 whenever another expired stop opened at
  // 08:00 — past-window stops therefore sorted AFTER genuinely later windows. A
  // past start is a floor that is already MET: clamp it to now and let the window
  // band guard keep the intended ladder.

  // OWNER DIRECTIVE (Dec 14 2026): a pickup window only orders the pickups; it
  // stops being an appointment the moment the driver has real deliveries on the
  // route. Resolve that switch once for the whole sequence.
  const _hasActiveDelivery = stops.some((st: any) => st?.isPickup !== true && !st?.isCyclingMarker && !!st?.patientId);

  // OWNER DIRECTIVE (Dec 15 2026), CLIENT PARITY: a pickup window only orders
  // the pickups among themselves; with one active pickup it constrains nothing.
  const _activePickupCount = stops.filter((st: any) => st?.isPickup === true).length;
  const _pickupOrdersPickups = pickupWindowOrdersPickups(_activePickupCount);

  stops.forEach((stop, index) => {
    const segments = [`${stop.stopId || stop.id};${stop.lat},${stop.lng}`];
    if (includeTimeWindows) {
      // ── OWNER SPEC (Nov 3 2026), FULL PARITY with the client engine ──────
      // Windows are gates + deadlines handed to HERE: open = start, close =
      // end, BOTH sides, past starts clamped to the current time, each side
      // widened by WINDOW_SWAY_MINUTES ("most delivery and time windows can
      // sway about 30 minutes if need be to optimize better").
      // PICKUPS ARE NEVER GATED: a pickup window is written as "5 minutes
      // after the accept time", i.e. already open, and sending it made HERE
      // park the whole trip at the end of the route regardless of geography.
      const WINDOW_SWAY_MINUTES = windowSway;
      // OWNER REPORT (Nov 4 2026): the two engines ordered Beverly and
      // Londonderry pickups oppositely because NO pickup was gated — pickups
      // with genuine windows floated on a distance tie-break. A pickup with a
      // real window END is a scheduled collection and gates like a delivery.
      const _pickupHasRealWindow = stop.isPickup === true && parseTimeToMinutes(stop.windowEnd) > 0;
      // A LONE pickup is never gated, real window or not (client parity).
      if (stop.isPickup !== true || (_pickupHasRealWindow && _pickupOrdersPickups)) {
        let openMin = parseTimeToMinutes(stop.windowStartRaw ?? stop.windowStart);
        let closeMin = parseTimeToMinutes(stop.windowEnd);
        // EXPIRED WINDOWS ARE NOT CONSTRAINTS (client parity). On TODAY's route
        // the client collapses a past start to 'now' and DROPS an end that has
        // already passed; an expired end sent to HERE makes the whole request
        // infeasible, which is how a server run and a client run ended up
        // producing two different orders. Future dates keep their real windows.
        if (routeIsToday) {
          if (Number.isFinite(openMin) && openMin < currentMinutes) {
            // PAST START IS NOT A FLOOR AT ALL (owner directive Dec 14 2026):
            // "if the current time is beyond the delivery start time of any stop
            // that delivery start time should not be enforced 100%". Clamping it
            // to now still handed HERE a floor; dropping it lets the stop be
            // placed by geography. A future end still ships as the deadline.
            openMin = null;
          }
          if (Number.isFinite(closeMin) && closeMin <= currentMinutes) closeMin = null;
        }
        if (Number.isFinite(openMin)) openMin = Math.max(0, openMin - WINDOW_SWAY_MINUTES);
        if (Number.isFinite(closeMin)) closeMin = Math.min(23 * 60 + 59, closeMin + WINDOW_SWAY_MINUTES);
        // PARITY: pickups gate on their START only (see clientRouteEngine) — a
        // close side on a pickup made Beverly/Londonderry overlap and let HERE
        // pick Londonderry first.
        // OWNER REPORT (Dec 4 2026, client parity): a pickup with a REAL window
        // gates on BOTH sides. Dropping the close side turned a 17:30-18:30
        // collection into a "not before 17:30" with no deadline, so HERE looped
        // the far side of the city first and served the pickup at 20:05. Small
        // 5-minute outward sway keeps consecutive pickup windows strictly
        // ascending; a start-only stamp still gates on the start alone.
        if (stop.isPickup === true) {
          // OWNER DIRECTIVE (Dec 14 2026), CLIENT PARITY: the pickup's START is
          // the anchor (it may run a little early) and its END is flexible once
          // there are active deliveries on the route, because the store window
          // only exists to keep the pickups in ascending start order and
          // enforcePickupWindowOrder guarantees that separately. A pickups-only
          // route keeps the real end gating both sides.
          const _pkStartRaw = parseTimeToMinutes(stop.windowStartRaw ?? stop.windowStart);
          const _pkEndRaw = parseTimeToMinutes(stop.windowEnd);
          const _pkNow = Number.isFinite(currentMinutes) ? (currentMinutes as number) : null;
          const _pkGate = pickupGateWindow({
            startMin: _pkStartRaw as number,
            endMin: _pkEndRaw as number,
            nowMin: _pkNow,
            hasActiveDelivery: _hasActiveDelivery,
          });
          openMin = _pkGate.openMin as any;
          closeMin = _pkGate.closeMin as any;
        }
        const acc = buildAccessConstraint(
          deliveryDate,
          Number.isFinite(openMin) ? formatMinutesToTime(openMin) : null,
          Number.isFinite(closeMin) ? formatMinutesToTime(closeMin) : null,
        );
        if (acc) segments.push(acc);
      }
    }
    segments.push(`st:${Math.round((stop.extraTime || (stop.isPickup ? 15 : 5)) * 60)}`);
    params.set(`destination${index + 1}`, segments.join(';'));
  });

  // OWNER REPORT (Oct 23 2026): deferred edit-form optimization hangs forever.
  // Deno fetch has NO default timeout — a stalled HERE connection left the whole
  // function hanging, so the client's functions.invoke never resolved (KITT bar
  // forever, no audit entry, no client fallback). Client engine parity: 25s cap.
  // PARITY DIAGNOSTIC (owner report Nov 3 2026: server and client produced two
  // different orders for the same stops). The client logs its full HERE payload;
  // the server logged nothing, so a divergence could not be diagnosed from the
  // function logs. Compact one-liner: departure + every waypoint as id|acc|st.
  try {
    const _dest = [];
    for (let _i = 1; params.has(`destination${_i}`); _i++) _dest.push(params.get(`destination${_i}`));
    console.log(`[rxServerRouteOptimizer] HERE payload: depart=${params.get('departure')} mode=${params.get('mode')} improveFor=${params.get('improveFor')} start=${params.get('start')} end=${params.get('end')} stops=[${_dest.join(' , ')}]`);
  } catch (_) { /* diagnostics must never break sequencing */ }

  const response = await fetch(`https://wps.hereapi.com/v8/findsequence2?${params.toString()}`, {
    signal: AbortSignal.timeout(25000)
  });
  if (!response.ok) {
    // HERE explains a 400 in the body ("Cannot parse time: th25:40:00 …",
    // "Waypoint id X is not unique", …). Throwing the bare status made every
    // one of these look identical and unfixable from the app (owner report
    // Nov 12 2026: "still pinging Google twice and no HERE hits").
    let body = '';
    try { body = await response.text(); } catch (_) { body = ''; }
    const err = new Error(`HERE findsequence2 ${response.status}${body ? ` — ${body.replace(/\s+/g, ' ').slice(0, 240)}` : ''}`);
    (err as any).status = response.status;
    (err as any).hereBody = body;
    throw err;
  }
  const data = await response.json().catch(() => null);
  const route = data?.results?.[0];
  if (!route?.waypoints?.length) throw new Error('HERE findsequence2 returned no waypoints');
  return route;
}

// ─── Google Directions multi-stop polyline (CLIENT PARITY, Oct 21 2026) ──────
// The CLIENT's polyline generation (routePolylineGenerator.js → clientRouteGoogle.js
// → backend getGoogleDirectionsPolyline) draws polylines from Google Directions.
// The server previously called HERE Router v8 directly — a DIFFERENT provider
// with a custom decoder, and in production every section fell back to straight
// lines (owner report Oct 21: 'all I am getting are fallback straight lines').
// PARITY RULE (owner directive: 'one set of rules, two engines'): the server now
// uses the SAME Google Directions pipeline, section-for-section identical to
// getGoogleDirectionsPolyline (25-point chunking, legs→steps decode→encode,
// crow-flies fallback). HERE Router remains only as an emergency fallback when
// no Google key resolves.
async function getMultiStopRouteSectionsGoogle(points, transportMode, googleKey, prefs = null) {
  const validPoints = (points || []).filter((p) => Number.isFinite(p?.lat) && Number.isFinite(p?.lon));
  if (validPoints.length < 2) return { sections: [], usedFallbackPolyline: false };

  // SHARED RULE: Google also collapses duplicate consecutive waypoints (it drops
  // the zero-length leg), so the same collapse-then-expand guard the HERE builder
  // uses is applied here. Index math downstream stays one section per real leg.
  const { requestPoints: _reqPoints, degenerate: _degenerateLegs } = sharedSplitDegenerateLegs(validPoints);
  const _googlePoints = _reqPoints.length >= 2 ? _reqPoints : validPoints;

  const travelMode = transportMode === 'bicycle' || transportMode === 'cycling' ? 'bicycling'
    : transportMode === 'pedestrian' ? 'walking' : 'driving';

  const MAX_POINTS = 25;
  const chunks = [];
  if (_googlePoints.length <= MAX_POINTS) {
    chunks.push(_googlePoints);
  } else {
    let idx = 0;
    while (idx < _googlePoints.length - 1) {
      const end = Math.min(idx + MAX_POINTS, _googlePoints.length);
      chunks.push(_googlePoints.slice(idx, end));
      if (end >= _googlePoints.length) break;
      idx = end - 1; // overlap last point as next chunk origin
    }
  }

  const allSections = [];
  let anyFallback = false;
  for (const chunk of chunks) {
    if (chunk.length < 2) continue;
    const params = new URLSearchParams();
    params.set('origin', `${chunk[0].lat},${chunk[0].lon}`);
    params.set('destination', `${chunk[chunk.length - 1].lat},${chunk[chunk.length - 1].lon}`);
    params.set('key', googleKey);
    params.set('mode', travelMode);
    // ROUTE PREFERENCE PARITY (owner directive Dec 14 2026): this geometry call is
    // now the ONLY polyline pass on a server run, so it must honour the saved Route
    // Optimization settings exactly like the client's polyline call does
    // (getGoogleDirectionsPolyline): trafficAware sends departure_time=now so Google
    // returns traffic-adjusted durations (and therefore realistic ETAs), and a
    // non-fastest preference asks for alternatives.
    if (prefs?.trafficAware === true && travelMode === 'driving') {
      params.set('departure_time', 'now');
    }
    if (prefs?.routePreference && prefs.routePreference !== 'fastest') {
      params.set('alternatives', 'true');
    }
    const wps = chunk.slice(1, -1).map((p) => `${p.lat},${p.lon}`);
    if (wps.length) params.set('waypoints', wps.join('|'));

    let routeData = null;
    let httpOk = false;
    try {
      const resp = await fetch(`https://maps.googleapis.com/maps/api/directions/json?${params.toString()}`, {
        signal: AbortSignal.timeout(20000),
        headers: { accept: 'application/json' },
      });
      httpOk = resp.ok;
      routeData = await resp.json().catch(() => null);
    } catch (err) {
      console.warn('[rxServerRouteOptimizer] Google Directions fetch threw', err?.message || err);
    }

    // 'shortest' picks the alternative with the fewest total metres; every other
    // preference keeps Google's own recommendation (routes[0]), same as the client.
    const _routes = Array.isArray(routeData?.routes) ? routeData.routes : [];
    let _pickedRoute = _routes[0];
    if (prefs?.routePreference === 'shortest' && _routes.length > 1) {
      const _totalM = (r) => (r?.legs || []).reduce((sum, l) => sum + (Number(l?.distance?.value) || 0), 0);
      _pickedRoute = _routes.reduce((best, r) => (_totalM(r) < _totalM(best) ? r : best), _routes[0]);
    }
    const legs = Array.isArray(_pickedRoute?.legs) ? _pickedRoute.legs : [];
    if (!httpOk || legs.length === 0) {
      for (let i = 0; i < chunk.length - 1; i++) {
        const from = chunk[i], to = chunk[i + 1];
        const d = codecCrowFliesKm(from.lat, from.lon, to.lat, to.lon);
        allSections.push({
          encoded_polyline: codecEncodeGooglePolyline([[from.lat, from.lon], [to.lat, to.lon]]),
          estimated_distance_km: Number(d.toFixed(3)),
          estimated_duration_minutes: Math.ceil((d / 40) * 60),
          transport_mode: transportMode || 'car',
        });
        anyFallback = true;
      }
      continue;
    }

    for (const leg of legs) {
      const coords = [];
      for (const step of (leg.steps || [])) {
        const st = codecDecodeGooglePolyline(step?.polyline?.points);
        if (!st.length) continue;
        if (coords.length && coords[coords.length - 1][0] === st[0][0] && coords[coords.length - 1][1] === st[0][1]) {
          coords.push(...st.slice(1));
        } else {
          coords.push(...st);
        }
      }
      allSections.push({
        encoded_polyline: coords.length > 1 ? codecEncodeGooglePolyline(coords) : null,
        estimated_distance_km: Number(leg?.distance?.value) ? Number((Number(leg.distance.value) / 1000).toFixed(3)) : null,
        estimated_duration_minutes: Number(leg?.duration?.value) ? Math.ceil(Number(leg.duration.value) / 60) : null,
        transport_mode: transportMode || 'car',
      });
    }
  }
  return {
    sections: _degenerateLegs.some(Boolean)
      ? sharedExpandDegenerateSections({
          points: validPoints,
          degenerate: _degenerateLegs,
          sections: allSections,
          transportMode: transportMode || 'driving',
        })
      : allSections,
    usedFallbackPolyline: anyFallback,
  };
}

// Google key resolution (mirrors getGoogleDirectionsPolyline): the
// 'polylines' feature slot resolver first, direct env fallback second.
async function resolveGoogleKey(base44) {
  try {
    const secretName = await resolveFeatureSecretName(base44, 'polylines');
    if (secretName === 'GOOGLE_MAPS_API_KEY') return Deno.env.get('GOOGLE_MAPS_API_KEY') || null;
  } catch (_) { /* config resolve failed — fall back below */ }
  return Deno.env.get('GOOGLE_MAPS_API_KEY') || null;
}

// ─── HERE Router v8 multi-stop polyline (ported from getMultiStopRouteHere) ──
async function getMultiStopRouteSections(points, apiKey, transportMode = 'car') {
  const validPoints = (points || []).filter((p) => Number.isFinite(p?.lat) && Number.isFinite(p?.lon));
  if (validPoints.length < 2) return { sections: [], usedFallbackPolyline: false };

  // SHARED RULE (routeRules splitDegenerateLegs / expandDegenerateSections — same
  // fix as the client): a duplicate waypoint pair (interstore drop-off followed by
  // a store pickup at the same location) is collapsed by HERE, shifting every
  // later section index and turning one leg into a crow-flies straight line.
  const { requestPoints: _reqPoints, degenerate: _degenerateLegs } = sharedSplitDegenerateLegs(validPoints);
  if (_reqPoints.length < 2) {
    return {
      sections: sharedExpandDegenerateSections({ points: validPoints, degenerate: _degenerateLegs, sections: [], transportMode }),
      usedFallbackPolyline: false,
    };
  }
  const _routePoints = _reqPoints;

  const params = new URLSearchParams();
  params.set('apiKey', apiKey);
  params.set('transportMode', transportMode === 'bicycle' ? 'bicycle' : 'car');
  params.set('origin', `${_routePoints[0].lat},${_routePoints[0].lon}`);
  params.set('destination', `${_routePoints[_routePoints.length - 1].lat},${_routePoints[_routePoints.length - 1].lon}`);
  params.set('return', 'polyline,summary');
  _routePoints.slice(1, -1).forEach((p) => params.append('via', `${p.lat},${p.lon}`));

  const routeResp = await fetch(`https://router.hereapi.com/v8/routes?${params.toString()}`, {
    signal: AbortSignal.timeout(25000)
  });
  const rawBody = await routeResp.text().catch(() => '');
  let routeData = null;
  try { routeData = rawBody ? JSON.parse(rawBody) : null; } catch (_) { routeData = null; }
  const routeSections = Array.isArray(routeData?.routes?.[0]?.sections) ? routeData.routes[0].sections : [];
  // OWNER REPORT (Nov 19 2026): "the server side polyline generator totally failed, all I got
  // was straight lines for every active stop". This call never checked the HTTP status, so a
  // rejected HERE request (401/400/429) produced zero sections, every leg fell back to
  // crow-flies, and because the helper still RETURNED a result the caller never tried Google.
  // A refusal is now an error so the caller can fall back to the provider the client uses.
  if (!routeResp.ok || routeSections.length === 0) {
    throw new Error(`HERE router v8 ${routeResp.status}${rawBody ? ` — ${rawBody.replace(/\s+/g, ' ').slice(0, 240)}` : ''}`);
  }

  let anySegmentFellBack = false;
  const builtSections = _routePoints.slice(0, -1).map((fromPoint, index) => {
    const section = routeSections[index] || {};
    let polyline = null;
    if (typeof section?.polyline === 'string' && section.polyline) {
      const coords = decodeHereFlexiblePolyline(section.polyline);
      if (coords.length > 1) polyline = encodeGooglePolyline(coords);
    }
    if (!polyline) {
      const toPoint = _routePoints[index + 1];
      polyline = encodeGooglePolyline([[fromPoint.lat, fromPoint.lon], [toPoint.lat, toPoint.lon]]);
      anySegmentFellBack = true;
    }
    const summary = section?.summary || {};
    return {
      encoded_polyline: polyline,
      estimated_distance_km: summary.length ? Number((Number(summary.length) / 1000).toFixed(3)) : null,
      estimated_duration_minutes: summary.duration ? Math.ceil(Number(summary.duration) / 60) : null,
    };
  });
  // HERE answered but drew nothing: treat it as a failure so the caller can use Google.
  if (builtSections.length > 0 && builtSections.every((sec) => !sec.encoded_polyline)) {
    throw new Error('HERE router v8 returned sections with no polylines');
  }
  return {
    sections: sharedExpandDegenerateSections({
      points: validPoints,
      degenerate: _degenerateLegs,
      sections: builtSections,
      transportMode,
    }),
    usedFallbackPolyline: anySegmentFellBack,
  };
}

// ─── Main handler ─────────────────────────────────────────────────────────────
Deno.serve(async (req) => {
  const startedAt = Date.now();
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();
    if (!user?.id) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // Authorization (not route data). OWNER DIRECTIVE (Dec 11 2026): "whatever
    // path I have set for the route optimization be it server side or client side
    // that is the path everybody will be using. But if the device detects an
    // extremely weak signal then it should fall back to the client side."
    //
    // Server mode is no longer an owner-only rollout, so this backstop no longer
    // demands the owner or admin role: a driver, dispatcher, store owner or admin
    // all run the engine the owner armed. What it still refuses is an account that
    // is not an app user at all (no AppUser record), which is what stops a patient
    // portal session from spending HERE calls. The engine CHOICE stays the owner's,
    // enforced on the client (toggleActiveOptimizationEngine is owner-only), and the
    // weak-signal fallback is decided on the device, per run.
    try {
      const requesterAppUsers = await base44.asServiceRole.entities.AppUser.filter({ user_id: user.id }, '-updated_date', 1);
      const requesterAppUser = requesterAppUsers?.[0] || null;
      if (!requesterAppUser?.id) {
        return Response.json({ success: true, supported: false, reason: 'not_an_app_user' });
      }
    } catch (authErr) {
      return Response.json({ success: true, supported: false, reason: 'authorization_check_failed' });
    }

    // KEY RESOLUTION (Oct 20 2026): git-deployed functions get the app's
    // HERE_API_KEY env var, but tool-deployed ones do NOT (verified with an
    // env probe — the platform only attaches app secrets to git deploys).
    // The client already resolves the route-optimization key before invoking
    // (routingKeyStore) and passes it in the request body; prefer the env var
    // when present, otherwise use the request-provided key. Any authenticated
    // owner/admin can already obtain this key via getActiveHereApiKey, so
    // passing it adds no new exposure; the function never logs or returns it.
    const payload = await req.json().catch(() => ({}));
    // ── KEY PRECEDENCE (owner report Nov 12 2026) ──────────────────────────
    // "when I optimize a route everything is going through the Google API …
    // it hit twice on Google instead of once on HERE for sequencing."
    // This block used to PREFER the function's own HERE_API_KEY env secret and
    // only fall back to the key the client sends. The admin settings page lets
    // each feature choose a specific secret (route optimization was set to
    // Here_API_Key_2), but a stale/invalid HERE_API_KEY env secret won anyway:
    // findsequence2 threw, the catch below quietly switched to nearest-neighbour
    // crow-flies ordering, hereCalls stayed 0, and the ONLY usage that reached
    // GoogleAPILog was the Google polyline pass — so the route looked like it
    // had been optimized entirely on Google. Precedence is now: the key the
    // client resolved from the route_optimization slot first, then the
    // feature-resolved secret, then the env var as a last resort.
    // ── ENGINE SEAM: AI MODEL (owner request Dec 22 2026) ──────────────────
    // "give me the option to have a third phase of the tap and hold ... to switch
    // between client side server side and AI model. But until it's fully tested I
    // would need the AI model to only be app owner accessible while I test."
    // The client stamps the engine it resolved. 'ai' arrives ONLY from the App
    // Owner's device (resolveOptimizationEngine downgrades it to 'server' for
    // everyone else), so this flag is a test-path marker, never a security
    // boundary on its own.
    //
    // This is the seam the AI sequencing drops into: when aiEngine is true the
    // learned ordering (self-hosted router + duration model) replaces the HERE
    // findsequence2 pass below. Until that model exists the run deliberately
    // continues on the existing pipeline so the switch is testable end to end,
    // and the log line says so.
    const aiEngine = String(payload?.optimizationEngine || '').toLowerCase() === 'ai';

    // ── THE AI MODEL (owner design Dec 22 2026) ─────────────────────────────
    // "I just want the new AI model to help optimize and organize the route. We
    // still need to polyline it using the Google or here apis which then gives
    // us our current etas and distance between stops."
    //
    // So the model's ONLY job is the ORDER. Everything the driver sees as
    // geometry, kilometres, durations and ETAs still comes from the provider
    // pass further down, which runs exactly as it does in server mode. The model
    // is fitted by rxRouteLearner from this app's own history; it is read once
    // here and reused by the sequencing branch and the ETA calibration.
    let aiModel: any = null;
    if (aiEngine) {
      try {
        const _modelRows = await base44.asServiceRole.entities.AppSettings.filter({ setting_key: 'ai_route_model' });
        const _modelRow = (_modelRows || []).slice().sort((a: any, b: any) => {
          const ta = Date.parse(a?.updated_date || a?.created_date || 0) || 0;
          const tb = Date.parse(b?.updated_date || b?.created_date || 0) || 0;
          return tb - ta;
        })[0];
        aiModel = _modelRow?.setting_value || null;
        if (aiModel) {
          console.log(`[AiOptimizer] model loaded (fitted ${aiModel?.fittedAt || 'unknown'}, ${aiModel?.samples?.legs || 0} legs): speed ${aiModel?.speedKmhGlobal} km/h, detour x${aiModel?.detourFactorGlobal}, service ${aiModel?.serviceMinutesGlobal} min`);
        } else {
          console.warn('[AiOptimizer] no fitted model row yet — run rxRouteLearner. Falling back to built-in defaults for ordering.');
        }
      } catch (err: any) {
        console.warn('[AiOptimizer] model read failed, using built-in defaults:', err?.message || err);
      }
    }

    let apiKey = (typeof payload?.hereApiKey === 'string' && payload.hereApiKey.length > 10) ? payload.hereApiKey : '';
    if (!apiKey) {
      try { apiKey = (await resolveFeatureApiKey(base44, 'route_optimization')) || ''; } catch (_) { apiKey = ''; }
    }
    if (!apiKey) {
      apiKey = Deno.env.get('HERE_API_KEY') || '';
    }
    if (!apiKey) {
      return Response.json({ success: true, supported: false, reason: 'here_api_key_missing' });
    }
    // Set when findsequence2 fails, so the failure is logged with its real
    // message instead of only showing up as "no HERE calls".
    let seqFailure = null;

    const {
      driverId, driverName = null, deliveryDate, currentMinutes,
      winterPadFactor = null, // winter-mode ETA multiplier, sent by the client
      // WINTER MODE (owner rule Dec 1 2026): while winter mode is on the client
      // sends winterMode:true and every cycling leg is sequenced and drawn as
      // PEDESTRIAN (walking) - a bicycle route is not rideable in ice and snow.
      winterMode = false,
      origin, home = null, startOrder = 0,
      liveArrivalOrigin = null,
      stops = [],
      options = {},
    } = payload || {};

    // Declared ONCE here (TDZ guard: the cycling sequence pass uses it far above
    // the polyline section that first needed it).
    const _winterMode = winterMode === true;

    if (!driverId || !deliveryDate || !Number.isFinite(Number(currentMinutes))) {
      return Response.json({ success: true, supported: false, reason: 'missing_driver_date_or_time' });
    }
    if (!origin || !Number.isFinite(Number(origin.lat)) || !Number.isFinite(Number(origin.lng))) {
      return Response.json({ success: true, supported: false, reason: 'missing_origin' });
    }
    const routeStops = (Array.isArray(stops) ? stops : []).filter((s) =>
      s && s.id && Number.isFinite(Number(s.lat)) && Number.isFinite(Number(s.lng)));
    if (routeStops.length === 0) {
      return Response.json({ success: true, supported: false, reason: 'no_mappable_stops' });
    }
    // ── MARKER IDENTITY FROM THE DATABASE (owner report Dec 4 2026) ──────────
    // "it's ignoring cycling marker loop... Several non-cycling markers into the
    // loop." The loop split, the cycling/driving pools and enforceCyclingBlock all
    // hinge on knowing WHICH stops are the cycling start/end markers, and that was
    // taken from the caller's payload. A lighter local delivery record can arrive
    // without is_cycling_marker, and a page running an older bundle can arrive
    // without the note as well; either way the route then reads as "cycling
    // transport modes but no markers", the stale-flag branch treats it as a plain
    // driving route, and the driving stops get sequenced inside the bike loop.
    // Marker identity is a database fact, so it is read here. Only identity and a
    // cycling mode are taken: every coordinate, window, dwell and order still
    // comes from the payload alone.
    try {
      // DEMO MODE (Dec 22 2026): the demo dashboard's stops live in DemoRoute, so a
      // Delivery read returns nothing there and marker identity would be lost. Same
      // rule as bulkUpdateDeliveries: follow the caller's own demo flag.
      let _deliveryEntity: any = base44.asServiceRole.entities.Delivery;
      try {
        const _demoRows = await base44.asServiceRole.entities.DemoSettings.filter({ user_id: user.id });
        if (_demoRows?.[0]?.is_demo_mode_active === true && base44.asServiceRole.entities.DemoRoute) {
          _deliveryEntity = base44.asServiceRole.entities.DemoRoute;
        }
      } catch (_) { /* keep the real entity */ }
      const _markerRows = await _deliveryEntity.filter(
        { driver_id: driverId, delivery_date: deliveryDate }, null, 500,
      );
      const _markerById = new Map((Array.isArray(_markerRows) ? _markerRows : []).map((r: any) => [String(r.id), r]));
      let _markerStamped = 0;
      for (const st of routeStops as any[]) {
        const row: any = _markerById.get(String(st.id));
        if (!row) continue;
        const dbIsMarker = row.is_cycling_marker === true
          || /cycling\s+route\s+(start|end)/i.test(String(row.delivery_notes || ''));
        if (dbIsMarker) {
          if (st.isCyclingMarker !== true) { st.isCyclingMarker = true; _markerStamped++; }
          if (!st.deliveryNotes && row.delivery_notes) { st.deliveryNotes = row.delivery_notes; _markerStamped++; }
        }
        if (String(row.transport_mode || '').toLowerCase() === 'cycling'
          && String(st.transportMode || '').toLowerCase() !== 'cycling') {
          st.transportMode = 'cycling';
        }
      }
      if (_markerStamped > 0) {
        console.warn(`[rxServerRouteOptimizer] marker identity restored from the database for ${_markerStamped} field(s) — the payload had lost it`);
      }
    } catch (markerErr: any) {
      console.warn(`[rxServerRouteOptimizer] marker identity read skipped: ${markerErr?.message || markerErr}`);
    }
    // OWNER RULE (Nov 30 2026, server side so an older client gets it too): a
    // delivery with NO start of its own is floored IN MEMORY at its own
    // pickup's delivery start + 5 min (never persisted). A windowless pending
    // stop used to be handed to HERE with no window at all, so HERE parked the
    // whole windowless tail behind the one pending stop that did carry a
    // window (Melissa Goberdhan 11:30).
    {
      const _pickupStartByStopId = new Map<string, string | null>();
      for (const s of routeStops as any[]) {
        if (!s || !_isPickupStopOf(s)) continue;
        const key = String(s.stopId || s.puid || '');
        if (key) _pickupStartByStopId.set(key, s.deliveryTimeStart || s.windowStart || null);
      }
      for (const s of routeStops as any[]) {
        if (!s || s.isPickup || !s.patientId) continue;
        const own = String(s.deliveryTimeStart || s.windowStart || '').trim();
        if (own) continue;
        const pickupMin = parseTimeToMinutes(_pickupStartByStopId.get(String(s.puid || '')));
        if (Number.isFinite(pickupMin) && pickupMin > 0) {
          s.windowStart = formatMinutesToTime(pickupMin + 5);
          s.windowEnd = null;
        }
      }
    }
    // STOP CAP REMOVED (owner directive Nov 2 2026: "cap is not need"). The
    // old 40-stop refusal was my own safety margin, not a HERE limit, and real
    // routes peak at 8-16 live stops at once (measured Oct 22 / 26 / 28), so it
    // only ever risked a silent fallback. The bound that remains is HERE's own:
    // findsequence2 rejects an oversized waypoint list, that surfaces as a
    // normal server error, and the coordinator falls back to the client engine.
    // ── Mixed-mode detection (owner directive Oct 16 2026): cycling routes now
    // follow the SAME client/server switch as driving routes. Mirrors the
    // client engine's split (clientRouteEngine.js): a route WITH an END cycling
    // marker runs two-leg sequencing — bicycle leg (origin → cycling stops →
    // END marker) + car leg (END marker → driving stops, home anchor) — then
    // stitches [start marker] → [cycling ordered] → [end marker] → [driving
    // ordered]. Cycling shape WITHOUT an END marker falls back to the client
    // engine (Robert's rule, Sep 8 2026).
    // OWNER REPORT (Dec 4 2026): "it's ignoring cycling marker loop. I have an
    // active cycling loop going on with Callingwood pickup to deliveries and back
    // to a cycling end marker with a cycling start marker finished. Several
    // non-cycling markers into the loop." The mixed-mode split was skipped
    // because the END marker arrived WITHOUT isCyclingMarker (a lighter local
    // record had dropped the flag), so this route read as `_staleCyclingFlag`:
    // "cycling flags but no markers" → ONE driving pool → the driving stops got
    // sequenced inside the bike loop. The marker's own note is the durable
    // signal, so a stop is a marker when EITHER the flag or the note says so.
    const _isMarkerStop = (s: any) => s?.isCyclingMarker === true
      || /cycling\s+route\s+(start|end)/i.test(String(s?.deliveryNotes || s?.delivery_notes || ''));
    const _cyclingMarkers = routeStops.filter(_isMarkerStop);
    const _startMarker = _cyclingMarkers.find((s) => String(s.deliveryNotes || '').toLowerCase().includes('start')) || null;
    const _endMarker = _cyclingMarkers.find((s) => String(s.deliveryNotes || '').toLowerCase().includes('end')) || null;
    const _hasCyclingStops = routeStops.some((s) => !_isMarkerStop(s) &&
      String(s.transportMode || '').toLowerCase() === 'cycling');
    // OWNER REPORT (Nov 4 2026): "server optimizer has failed a few times today
    // and they were always when retrying failed deliveries from yesterday."
    // Retried stops can still carry transport_mode 'cycling' from the day they
    // were created while today's route is a plain driving route with no cycling
    // markers at all. That is stale flag data, not a cycling shape, so it must
    // NOT trip the Sep 8 rule — only a route that actually has cycling markers
    // but is missing its END marker is unsupported.
    const _staleCyclingFlag = _cyclingMarkers.length === 0 && _hasCyclingStops;
    if ((_cyclingMarkers.length > 0 || _hasCyclingStops) && !_endMarker && !_staleCyclingFlag) {
      return Response.json({ success: true, supported: false, reason: 'cycling_route_without_end_marker' });
    }
    // OWNER DIRECTIVE (Nov 12 2026): an END marker with NO cycling stops left to
    // ride is not a cycling shape — it is the point where driving resumes. The
    // route then sequences and draws as ONE driving run, which is also why this
    // used to cost a second (bicycle) Directions call for a single marker.
    // OWNER REPORT (Dec 9 2026): "I am at Londonderry. Cycling Start marker is
    // finished, Londonderry pickup is accepted, with no other cycling markers other
    // then Londonderry and the Cycling End marker, yet 7 or 8 other non cycling stops
    // are sequenced between londonderry and the Cycling End marker."
    // The client keeps the LOCKED next stop out of the waypoint payload on cycling
    // routes (serverOptimizationMode: "CYCLING routes keep the old exclusion"), so when
    // that pinned stop was itself the only cycling stop left on the loop this pool held
    // no cycling stop at all: hasPendingCyclingLoop() returned false, the route read as
    // "an end marker with nothing left to ride", ONE driving pool ran, and the end
    // marker was sequenced by its own window (16:30) — behind the 16:15 driving stops,
    // inside the loop. The pinned stop is stitched first by the caller and never
    // resequenced here, so its transport mode alone is enough to keep the split alive.
    const _lockedNextMode = String(options?.explicitNextTransportMode || '').toLowerCase();
    const _lockedNextIsCycling = !!options?.explicitNextDeliveryId
      && options?.clearNextDeliveryLock !== true
      && _lockedNextMode === 'cycling';
    const _cyclingLoopPending = hasPendingCyclingLoop(routeStops.filter((s) => !_isMarkerStop(s)))
      || _lockedNextIsCycling;
    const mixedMode = !!_endMarker && _cyclingLoopPending;

    const {
      preserveExistingOrder = false, explicitNextDeliveryId = null, clearNextDeliveryLock = false,
      routeInProgress = false, forceRegenerate = false,
      viaPoint: _optViaPoint = null, polylineOrigin: _optPolyOrigin = null,
    } = options;
    // ── POLYLINE ORIGIN ARRIVES AT THE TOP LEVEL (owner report Nov 19 2026) ───
    // "It did not generate a polyline from my last completed stop to the cycling
    // road — only the loop drew." The client builder sends polylineOrigin as a
    // TOP-LEVEL request field (serverOptimizationMode.js → request.polylineOrigin)
    // while this function destructured it out of `options`. It was therefore
    // ALWAYS null on the server, so the polyline chain had NO anchor for its
    // first mode run and the first eligible stop got no inbound leg at all. On a
    // cycling route the first eligible stop IS the cycling START marker, which is
    // exactly the leg that went missing (every later leg — start → loop stops →
    // end marker → driving stops — is anchored to its predecessor and still drew).
    // Read BOTH locations, top level first, so any client build anchors the leg.
    const polylineOrigin = (payload?.polylineOrigin && Number.isFinite(Number(payload.polylineOrigin.lat)))
      ? payload.polylineOrigin
      : _optPolyOrigin;
    const viaPoint = (payload?.viaPoint && Number.isFinite(Number(payload.viaPoint.lat)))
      ? payload.viaPoint
      : _optViaPoint;

    // ── Route preference (Fastest / Shortest / Best + traffic) ────────────────
    // OWNER DIRECTIVE (Oct 30 2026): "any changes that I make to the route
    // optimizer should be mirrored both client and server side." The client
    // passes the values it already resolved (polylineRoutePrefs) so a server run
    // sequences EXACTLY like the client would. When they are absent (an older
    // client, or the eventual client-less future the owner is aiming for) the
    // shared AppSettings 'route_optimization' record is read here, so the search
    // still honours the owner's setting instead of silently defaulting to
    // fastest/time. Any read failure leaves it null → shared default (fastest).
    let routePrefs = (payload?.routePrefs && typeof payload.routePrefs === 'object')
      ? {
          routePreference: payload.routePrefs.routePreference,
          trafficAware: payload.routePrefs.trafficAware === true,
        }
      : null;
    if (!routePrefs) {
      try {
        const sRows = await base44.entities.AppSettings.filter({ setting_key: 'route_optimization' });
        // ONE SETTINGS ROW WINS (owner report Dec 1 2026): two rows existed (one
        // 'best', one stale 'fastest' with serverSideOptimization true) and this
        // read took whichever came back first, so a server run could search with
        // fastest/time while the client used best/quality — two different orders
        // for the same stops. Take the row the settings panel saved last.
        const _sPick = (Array.isArray(sRows) ? sRows.slice() : []).sort((a: any, b: any) => {
          const ta = Date.parse(a?.updated_date || a?.created_date || 0) || 0;
          const tb = Date.parse(b?.updated_date || b?.created_date || 0) || 0;
          return tb - ta;
        })[0];
        const sVal = _sPick?.setting_value;
        if (sVal && typeof sVal === 'object') {
          routePrefs = {
            routePreference: sVal.polylineRoutePreference,
            trafficAware: sVal.polylineTrafficAware === true,
          };
        }
      } catch (_) { /* keep null → shared defaults */ }
    }
    // CLIENT PARITY (owner reports Oct 26 2026): the SEQUENCING anchor
    // (origin — locked next stop, Oct 21 calibration) and the POLYLINE
    // anchor are DIFFERENT points on the client: polylineOrigin =
    // last completed stop -> home -> first active (clientRouteEngine
    // polylineOrigin), with the driver's live GPS inserted as a via and
    // per-stop deviation_waypoints as vias on each stop's inbound chain.
    // The current leg renders origin -> GPS -> next stop (client
    // renderStart=0) with ETA/distance metrics from the GPS->stop section
    // only (client metricsStart).
    // OWNER SPEC (Oct 26 2026, quick-reorder report): manual reorders /
    // force-regenerate runs repolyline ALL active stops in the caller's
    // order, chained from the last completed stop through the driver's LIVE
    // GPS (passed by the client builder as viaPoint, gated onDuty/inFlight/
    // >0.1km — same gates as the client's viaPointAfterOrigin) into the new
    // order. The rendered first leg includes the origin→GPS pre-leg (client
    // renderStart=0 parity); its ETA/distance metrics use ONLY the GPS→stop
    // section (client metricsStart parity).

    // ── FUTURE-ROUTE PARITY (owner report Oct 20 2026) ─────────────────────
    // The CLIENT engine has a dedicated future-route fast path (_handleFutureRoute
    // in clientRouteEngine.js): chronological delivery_time_start sort, pickup-window
    // inheritance for windowless deliveries, PUID grouping, planned home-origin
    // polylines — NO HERE sequencing. It also covers pre-9am TODAY routes that
    // haven't started (owner rule Oct 1 2026: before 9am a today-route plans like
    // a future route). This server pipeline (findsequence2 + 2h window bands +
    // ETA ladder) is NOT that algorithm: on future routes the request's 08:00
    // future anchor put windowless stops in the "now" band (band 4), sorting
    // pending windowless stops BEFORE morning-window pickups — owner-rejected
    // ordering ("totally failing to optimize... pending stop before all
    // pickups"). Mirroring the client's own fast-path gate conditions, future
    // routes (not yet started, no order-preservation, no cycling markers) fall
    // back to the client engine, which owns the future-route planner. Active
    // and historical routes keep the server pipeline.
    const _edmontonToday = (() => {
      try {
        return new Intl.DateTimeFormat('en-CA', {
          timeZone: 'America/Edmonton', year: 'numeric', month: '2-digit', day: '2-digit'
        }).format(new Date());
      } catch (_) { return ''; }
    })();
    const _routeIsToday = deliveryDate === _edmontonToday;
    const _isFutureRoute = _routeIsToday
      ? currentMinutes < 9 * 60
      : String(deliveryDate) > _edmontonToday;
    const _hasCyclingMarkers = routeStops.some(_isMarkerStop);
    // Mirrors the client gate: a stop already en_route/in_transit means the route
    // has started, so it is NOT a future route and the fast path must not own it
    // (owner report Dec 23 2026 — accepting stops before 09:00 made the client
    // planner order them ahead of the pickup that feeds them).
    const _hasInFlightStop = routeStops.some((s: any) =>
      ['en_route', 'in_transit'].includes(String(s?.status || '').toLowerCase()));
    if (_isFutureRoute && !routeInProgress && !_hasInFlightStop && !preserveExistingOrder && !_hasCyclingMarkers) {
      console.log(`[rxServerRouteOptimizer] future-route parity: ${deliveryDate} (today=${_routeIsToday}) → falling back to client future fast-path`);
      return Response.json({ success: true, supported: false, reason: 'future_route_client_fastpath' });
    }

    // ── 1. HERE sequencing (ONE call for the whole pool; TWO in mixed mode) ─
    const includeTimeWindows = routeStops.some((s) => s.windowStart && parseTimeToMinutes(s.windowStart) > 0);
    let orderedStops = routeStops;
    let usedFallbackOrdering = false;
    let googleCalls = 0;
    let googleKey = null;
    try { googleKey = await resolveGoogleKey(base44); } catch (_) { googleKey = null; }
    // OWNER RULE (Nov 19 2026): the engines must FOLLOW THE SELECTED APIS IN SETTINGS —
    // 'route_optimization' (HERE) drives sequencing, 'polylines' drives the polyline drawing.
    // The server used to hardcode the polyline provider (HERE first, then Google), which is
    // why a HERE refusal silently drew crow-flies. The polylines slot is now read the same way
    // the client reads it, and only that provider runs first; the other is the emergency
    // fallback so a provider outage can never produce straight lines again.
    let polylineProvider = null;
    try { polylineProvider = await resolveFeatureProvider(base44, 'polylines'); } catch (_) { polylineProvider = null; }
    let polylineHereKey = '';
    if (polylineProvider === 'here') {
      try { polylineHereKey = (await resolveFeatureApiKey(base44, 'polylines')) || ''; } catch (_) { polylineHereKey = ''; }
      if (!polylineHereKey) polylineHereKey = apiKey;
    }
    console.log(`[rxServerRouteOptimizer] polyline provider from settings: ${polylineProvider || 'unset'}`);
    let hereCalls = 0;

    // Resolve findsequence2 waypoints back to request stops (shared by the
    // driving and bicycle legs).
    const resolveSequence = (seqResult, pool) => {
      const seqWaypoints = (seqResult.waypoints || []).filter((w) => w.id !== 'driverStart' && w.id !== 'driverHome' && w.id !== 'routeEnd');
      const byId = new Map(pool.map((s) => [String(s.stopId || s.id), s]));
      const byFallbackId = new Map(pool.map((s) => [String(s.id), s]));
      const resolved = seqWaypoints.map((w) => byId.get(String(w.id)) || byFallbackId.get(String(w.id))).filter(Boolean);
      if (resolved.length !== pool.length) {
        throw new Error(`sequence resolution incomplete (${resolved.length}/${pool.length})`);
      }
      // Window ladder guard: never let a 5:00 PM stop sit ahead of a 2:00 PM one.
      const _bandedSrv = enforceWindowBands(resolved, currentMinutes, _routeIsToday);
      // IDLE-WAIT FILL (Nov 30 2026): never idle at a not-yet-open stop while
      // stops in front of it could be served — the two Hamptons stops 0.55km from
      // the store and the 12:00-13:00 Callingwood pickup.
      return rescueLatePickupsServer(fillUnopenedWindowWaitServer(_bandedSrv, currentMinutes), currentMinutes, _routeIsToday);
    };

    // Nearest-neighbor crow-flies fallback ordering (shared by both legs).
    const nearestNeighborOrder = (pool, from) => {
      const remaining = [...pool];
      const nn = [];
      let cursor = { lat: from.lat, lng: from.lng };
      while (remaining.length > 0) {
        let bestIdx = 0, bestDist = Infinity;
        remaining.forEach((s, i) => {
          const d = crowFliesKm(cursor.lat, cursor.lng, s.lat, s.lng);
          if (d < bestDist) { bestDist = d; bestIdx = i; }
        });
        const [picked] = remaining.splice(bestIdx, 1);
        nn.push(picked);
        cursor = { lat: picked.lat, lng: picked.lng };
      }
      return nn;
    };

    // ── WINDOW-REJECTION RETRY LADDER (client engine parity, Nov 12 2026) ───
    // The client engine retries a rejected windowed search with a wider sway
    // (±30, then ±60 min) and then once with NO windows at all. The server
    // called findsequence2 exactly once: any 4xx became a silent crow-flies
    // route, which is why a server optimize produced neither time-window
    // ordering nor a home-anchored ending. Same ladder here now.
    const sequenceWithRetry = async (args: any) => {
      const _tries = [
        { windowSway: args.windowSway ?? 0, includeTimeWindows: args.includeTimeWindows },
        { windowSway: 30, includeTimeWindows: args.includeTimeWindows },
        { windowSway: 60, includeTimeWindows: args.includeTimeWindows },
        { windowSway: 0, includeTimeWindows: false },
      ];
      let lastErr: any = null;
      for (const attempt of _tries) {
        try {
          const seq = await callHereSequence({ ...args, windowSway: attempt.windowSway, includeTimeWindows: attempt.includeTimeWindows });
          if (attempt !== _tries[0]) {
            console.warn(`[rxServerRouteOptimizer] findsequence2 recovered on retry (sway=${attempt.windowSway}, windows=${attempt.includeTimeWindows})`);
          }
          return seq;
        } catch (e: any) {
          lastErr = e;
          // Only a rejected REQUEST is worth retrying with a softer window set.
          // Timeouts and 5xx are not window-shape problems.
          if (e?.status !== 400) throw e;
          console.warn(`[rxServerRouteOptimizer] findsequence2 400 (sway=${attempt.windowSway}, windows=${attempt.includeTimeWindows}) — ${e?.message}`);
        }
      }
      throw lastErr;
    };

    // ── AI ENGINE: THE MODEL ORDERS, THE PROVIDER STILL DRAWS ──────────────
    // OWNER REPORT (Dec 23 2026): "it is not respecting the cycling loops being
    // separate from the driving loop. It optimized the two loops together once I
    // created the cycling markers."
    // The old guard here only LOGGED that a cycling route keeps the existing
    // path — nothing actually skipped, so `else if (aiEngine)` below caught the
    // mixed route too and the model ordered the bike loop and the driving leg as
    // ONE pool. A mixed cycling route has two pools with their own anchors (bike:
    // origin -> end marker; car: end marker -> home), so the model must not see
    // them together. aiSkipForCycling now really routes those runs to the
    // two-pool branch, and keeps the AI ETA calibration off them as well so a
    // cycling route behaves exactly like server mode.
    let aiSequenceInfo: any = null;
    const aiSkipForCycling = aiEngine && !preserveExistingOrder && mixedMode;
    if (aiSkipForCycling) {
      console.log('[AiOptimizer] cycling route: the model does not order a mixed cycling/driving route (one pool would merge the bike loop and the driving leg) — using the existing two-pool sequencing path');
    }

    if (preserveExistingOrder) {
      // MANUAL REORDER (owner spec Oct 26 2026): keep the CALLER's order.
      // Chain = currentStopOrder sort; NO HERE sequencing, NO window-band
      // resort (client engine parity: preserveExistingOrder builds
      // routeStops straight from the caller's stop_order). The shared
      // pickup-before-pending + ISP-before-ISD constraints still apply as
      // safety, exactly like the client's activeStops pipeline.
      orderedStops = routeStops.slice().sort((a, b) =>
        (Number(a.currentStopOrder) || 99999) - (Number(b.currentStopOrder) || 99999));
      orderedStops = sharedEnforcePickupBeforePending(orderedStops, {});
      orderedStops = sharedEnforceIspBeforeIsd(orderedStops, {});
      console.log(`[rxServerRouteOptimizer] manual reorder: preserving caller order for ${orderedStops.length} stop(s)`);
    } else if (aiEngine && !aiSkipForCycling) {
      // The model decides the order; nothing else about the run changes. The
      // provider pass below still produces every polyline, kilometre and leg
      // duration, and section 5 still builds the ETA ladder from those.
      const _aiTime = (value: any) => {
        const parsed = parseTimeToMinutes(value);
        return Number.isFinite(parsed) ? (parsed as number) : null;
      };
      const _aiStops = (routeStops as any[]).map((st) => {
        const isPickup = _isPickupStopOf(st);
        const openMin = _aiTime(st.deliveryTimeStart || st.windowStart);
        return {
          id: String(st.id),
          lat: Number(st.lat),
          lon: Number((st as any).lon ?? (st as any).lng),
          isPickup,
          storeId: st.storeId || (st as any).store_id || null,
          windowStartMinutes: openMin,
          windowEndMinutes: _aiTime((st as any).windowEnd ?? (st as any).windowEndRaw),
          pickupStartMinutes: isPickup ? openMin : null,
          transportMode: String(st.transportMode || 'driving'),
        };
      });
      // ── BEST / FASTEST / SHORTEST (owner, Dec 22 2026) ──────────────────
      // "it needs to follow the same rules from the app settings for best,
      // fastest and shortest route options too." The SAME resolved routePrefs the
      // provider pass uses below are handed to the model, so the order is weighed
      // the way the owner set it. The preference and trafficAware are NOT
      // consumed here: the polyline pass further down still applies both exactly
      // as before, which is why traffic awareness is unaffected.
      const _aiObjective = String(routePrefs?.routePreference || 'fastest').toLowerCase();
      const _aiStart = origin && Number.isFinite(Number((origin as any).lat))
        ? { lat: Number((origin as any).lat), lon: Number((origin as any).lon ?? (origin as any).lng) }
        : { lat: _aiStops[0].lat, lon: _aiStops[0].lon };
      try {
        // ── BANDED EXACT SEARCH (owner, Dec 23 2026) ────────────────────────
        // Owner: "the time and distance sort order is just a starting point for
        // the algorithm" ... "each of these zones between stores would be less
        // than if not equal to 12 to 15 stops at most". The day is cut into bands
        // between store pickups by each stop's DELIVERY START TIME, every band is
        // solved exactly (Held-Karp with windows), bands are walked in order with
        // the clock carried forward, and the banded order then competes as a seed
        // against the nearest-neighbour seed with the winner taken by the app's
        // own best/fastest/shortest objective.
        //
        // The provider pass below is UNTOUCHED: polylines, real distances,
        // durations and ETAs still come from Google/HERE, and traffic awareness
        // stays provider-side. Only the ORDER changed.
        //
        // REVERT WITHOUT A CLIENT RELEASE: send bandedSequencer:false on the
        // request (or flip the one identifier below back to aiSequenceStops).
        const _aiBanded = payload?.bandedSequencer !== false;
        const aiSeq: any = _aiBanded
          ? aiSequenceBanded({
            stops: _aiStops,
            model: aiModel,
            startPoint: _aiStart,
            startMinutes: currentMinutes,
            objective: _aiObjective,
          })
          : aiSequenceStops({
            stops: _aiStops,
            model: aiModel,
            startPoint: _aiStart,
            startMinutes: currentMinutes,
            objective: _aiObjective,
          });
        const _aiRank = new Map<string, number>();
        (aiSeq.order || []).forEach((id: string, i: number) => _aiRank.set(String(id), i));
        orderedStops = routeStops.slice().sort((a: any, b: any) =>
          (_aiRank.get(String(a.id)) ?? 9999) - (_aiRank.get(String(b.id)) ?? 9999));
        orderedStops = sharedEnforcePickupBeforePending(orderedStops, {});
        orderedStops = sharedEnforceIspBeforeIsd(orderedStops, {});
        aiSequenceInfo = {
          stops: orderedStops.length,
          objective: aiSeq.objective || _aiObjective,
          sequencer: aiSeq.seedUsed || null,
          bands: Array.isArray(aiSeq.bands) ? aiSeq.bands : null,
          // Recorded, never applied: traffic-aware durations are the provider's
          // to return on the polyline pass, so the model only notes the setting.
          trafficAwareProviderSide: routePrefs?.trafficAware === true,
          seed: aiSeq.seedUsed || null,
          unplaceable: (aiSeq.unplaceable || []).length,
          before: aiSeq.before ? {
            km: Number(aiSeq.before.km.toFixed(1)),
            finishMinutes: Math.round(aiSeq.before.clock),
            lateStops: aiSeq.before.lateStops.length,
            lateMinutes: Math.round(aiSeq.before.lateMinutes),
          } : null,
          after: aiSeq.after ? {
            km: Number(aiSeq.after.km.toFixed(1)),
            finishMinutes: Math.round(aiSeq.after.clock),
            lateStops: aiSeq.after.lateStops.length,
            lateMinutes: Math.round(aiSeq.after.lateMinutes),
          } : null,
        };
        const _b = aiSequenceInfo.before;
        const _a = aiSequenceInfo.after;
        const _aiBandText = Array.isArray(aiSeq.bands) && aiSeq.bands.length
          ? aiSeq.bands.map((b: any) => `${b.stops}${b.mode === 'exact' ? '*' : ''}@${b.exit}`).join(' + ')
          : 'n/a';
        console.log(`[AiOptimizer][banded] ${_aiBanded ? 'bands' : 'whole-route'} ${_aiBandText} (${aiSequenceInfo.sequencer || 'seed'}), ${aiSeq.bands?.filter((b: any) => b.mode === 'exact').length || 0} exact band(s)`);
        console.log(`[AiOptimizer] sequenced ${orderedStops.length} stops with the learned model (objective ${_aiObjective}, seed ${aiSequenceInfo.seed}): ` +
          `est ${_b ? _b.km : '?'} -> ${_a ? _a.km : '?'} km, finish ${_b ? formatMinutesToTime(_b.finishMinutes) : '?'} -> ${_a ? formatMinutesToTime(_a.finishMinutes) : '?'}, ` +
          `late stops ${_b ? _b.lateStops : '?'} -> ${_a ? _a.lateStops : '?'} — polylines, distances and ETAs still come from the provider pass` +
          (routePrefs?.trafficAware === true
            ? '; traffic-aware durations stay provider-side on that pass'
            : ''));
      } catch (err: any) {
        // Never let the model break a route: fall back to the provider sequencer.
        console.warn(`[AiOptimizer] sequencing failed, falling back to the provider sequencer: ${err?.message || err}`);
        const _seq = await sequenceWithRetry({
          stops: routeStops,
          origin,
          currentMinutes,
          deliveryDate,
          includeTimeWindows: true,
          windowSway: 0,
        });
        orderedStops = _seq?.orderedStops || routeStops.slice();
      }
    } else if (mixedMode) {
      // ── Mixed-mode two-leg sequencing (client engine parity) ─────────────
      // Leg 1 (bicycle): origin → cycling stops → END marker anchor.
      // Leg 2 (car): END marker → driving stops → home anchor.
      // Stitch: [start marker] → [cycling ordered] → [end marker] → [driving ordered].
      // The start marker is NOT a HERE waypoint — fixed positional anchor.
      const pool = routeStops.filter((s) => !_isMarkerStop(s));
      const drivingPool = pool.filter((s) => String(s.transportMode || '').toLowerCase() !== 'cycling');
      const cyclingPool = pool.filter((s) => String(s.transportMode || '').toLowerCase() === 'cycling');

      let orderedCycling = cyclingPool;
      let orderedDriving = drivingPool;

      if (cyclingPool.length > 0) {
        try {
          const seqResult = await sequenceWithRetry({
            origin, stops: cyclingPool, destination: { lat: _endMarker.lat, lng: _endMarker.lng },
            mode: _winterMode ? 'pedestrian' : 'bicycle', apiKey, deliveryDate, currentMinutes, includeTimeWindows, routePrefs,
          });
          orderedCycling = resolveSequence(seqResult, cyclingPool);
          hereCalls++;
        } catch (seqErr) {
          usedFallbackOrdering = true;
          seqFailure = `bicycle leg: ${seqErr?.message || seqErr}`;
        console.warn(`[rxServerRouteOptimizer] bicycle findsequence2 failed (${seqErr?.message || seqErr}) — nearest-neighbor fallback`);
          orderedCycling = nearestNeighborOrder(cyclingPool, origin);
        }
      }
      if (drivingPool.length > 0) {
        try {
          const seqResult = await sequenceWithRetry({
            origin: { lat: _endMarker.lat, lng: _endMarker.lng }, stops: drivingPool, home,
            mode: 'car', apiKey, deliveryDate, currentMinutes, includeTimeWindows, routePrefs,
          });
          orderedDriving = resolveSequence(seqResult, drivingPool);
          hereCalls++;
        } catch (seqErr) {
          usedFallbackOrdering = true;
          seqFailure = `car leg: ${seqErr?.message || seqErr}`;
          console.warn(`[rxServerRouteOptimizer] car findsequence2 failed (${seqErr?.message || seqErr}) — nearest-neighbor fallback`);
          orderedDriving = nearestNeighborOrder(drivingPool, { lat: _endMarker.lat, lng: _endMarker.lng });
        }
      }

      // ISP-before-ISD ordering constraint (driving pool only — keeps the
      // cycling structure intact). SHARED RULE: routeRules.js.
      orderedDriving = sharedEnforceIspBeforeIsd(orderedDriving, {});

      orderedStops = [
        ...(_startMarker ? [_startMarker] : []),
        ...orderedCycling,
        _endMarker,
        ...orderedDriving,
      ];
      // The LOCKED NEXT stop must stay first here too (the single-pool branch
      // pins it; this branch did not). Without it a locked cycling stop could
      // come back anywhere inside the loop.
      const _mmLocked = explicitNextDeliveryId && !clearNextDeliveryLock
        ? orderedStops.find((st) => String(st.id) === String(explicitNextDeliveryId)) || null
        : null;
      if (_mmLocked && orderedStops[0] !== _mmLocked) {
        orderedStops = [_mmLocked, ...orderedStops.filter((st) => st !== _mmLocked)];
      }
      console.log(`[rxServerRouteOptimizer] mixed mode: ${cyclingPool.length} cycling + ${drivingPool.length} driving + ${_cyclingMarkers.length} marker(s)`);
    } else {
      // PIN THE LOCKED NEXT STOP (client engine parity: routeOriginStop is
      // excluded from stopsToSequence and stitched FIRST). The builder now
      // ships ALL active stops (locked stop included) so the polyline chain
      // can generate the leg INTO it; sequencing must never reorder it.
      const _lockedStop = explicitNextDeliveryId && !clearNextDeliveryLock
        ? routeStops.find((st) => String(st.id) === String(explicitNextDeliveryId)) || null
        : null;
      const _seqPool = _lockedStop ? routeStops.filter((st) => st.id !== _lockedStop.id) : routeStops;
      try {
        if (_seqPool.length === 0) {
          orderedStops = _lockedStop ? [_lockedStop] : [];
        } else {
          const seqResult = await sequenceWithRetry({
            origin, stops: _seqPool, home, apiKey, deliveryDate, currentMinutes, includeTimeWindows, routePrefs, routeIsToday: _routeIsToday,
          });
          orderedStops = _lockedStop ? [_lockedStop, ...resolveSequence(seqResult, _seqPool)] : resolveSequence(seqResult, _seqPool);
        }
        hereCalls++;
      } catch (seqErr) {
        // Degraded: nearest-neighbor crow-flies ordering (client would retry on
        // its own engine anyway if we report unsupported; instead we still
        // produce a deterministic order + polylines so the route stays usable).
        usedFallbackOrdering = true;
        seqFailure = String(seqErr?.message || seqErr);
        console.warn(`[rxServerRouteOptimizer] findsequence2 failed (${seqErr?.message || seqErr}) — nearest-neighbor fallback`);
        const _nnPool = _lockedStop ? routeStops.filter((st) => st.id !== _lockedStop.id) : routeStops;
        const _nnOrdered = nearestNeighborOrder(_nnPool, origin);
        orderedStops = _lockedStop ? [_lockedStop, ..._nnOrdered] : _nnOrdered;
      }

      // ── 2. Window-band chronology (Sep 10 2026 semantics, 2-hour bands) ────
      // ── ORDER (owner spec Nov 3 2026): HERE owns it ─────────────────────
      // The windows now travel WITH the waypoints (both sides, ±30 min sway,
      // past starts clamped to now, pickups never gated), so HERE sequences by
      // road while honouring them. The 2h band sort and the closes-first /
      // deadline hoists are gone from this engine too — parity with the client.
      // ── 2b. SHARED RULE: pending deliveries follow their pickup (Oct 21) ──
      orderedStops = sharedEnforcePickupBeforePending(orderedStops, {});
      // ── 3. ISP-before-ISD ordering constraint (SHARED RULE: routeRules.js) ─
      orderedStops = sharedEnforceIspBeforeIsd(orderedStops, {});

      // (No post-HERE window sorting: windows are enforced by HERE itself now.)
    }

    // ── 3d. UNIT-NUMBER MICRO-SORT (SHARED RULE: routeRules.js) ─────────────
    // OWNER SPEC (Nov 2 2026): stops that share the same address or GPS
    // coordinates are subsorted by unit number (210 -> 222 -> 312 -> 336) so
    // the driver walks one building in unit order. Runs LAST, after every
    // window/pickup/ISP pass, matching the client engine's position — and only
    // reorders stops inside a cluster, so route chronology is untouched.
    try {
      sharedUnitNumberMicroSort(orderedStops, {
        idOf: (st) => st?.id,
        unitOf: (st) => st?.unitNumber || null,
        addressOf: (st) => st?.address || null,
        coordsOf: (st) => (Number.isFinite(Number(st?.lat)) && Number.isFinite(Number(st?.lng))
          ? { lat: Number(st.lat), lng: Number(st.lng) } : null),
        puidOf: (st) => st?.puid || null,
        eligible: (st) => !!st && !st.isPickup && !st.isInterStore && !_isMarkerStop(st) &&
          ['pending', 'en_route', 'in_transit'].includes(String(st?.status || '').toLowerCase()) &&
          String(st?.deliveryId || '').toUpperCase().startsWith('DID'),
      });
    } catch (unitErr) {
      console.warn(`[rxServerRouteOptimizer] unit micro-sort skipped: ${unitErr?.message || unitErr}`);
    }

    // ── 3d2. SHARED RULE: unfilled pickups in ascending window START order ──
    // OWNER DIRECTIVE Nov 4 2026: pickup windows only sequence pickups, start
    // side only, and that ordering must hold through every live re-sequence.
    try {
      orderedStops = sharedEnforcePickupWindowOrder(orderedStops, {
        isPickupOf: (st) => !!st?.isPickup,
        statusOf: (st) => st?.status,
        startOf: (st) => st?.deliveryTimeStart,
      });
    } catch (pickupSeqErr) {
      console.warn(`[rxServerRouteOptimizer] pickup window order skipped: ${pickupSeqErr?.message || pickupSeqErr}`);
    }

    // ── 3e. SHARED RULE: an IN-HAND stop is never dragged behind its pickup ──
    // OWNER DIRECTIVE Nov 3 2026: "it is the delivery must be after pickup rule
    // I think. even though this stop is already in transit. That status should
    // negate the pickup before delivery rule." Runs LAST (after bands, pickup
    // swaps, ISP-ISD and the unit micro-sort) so nothing can re-bury it.
    try {
      orderedStops = sharedEnforceInHandBeforePickup(orderedStops, {
        idOf: (st) => st?.id,
        patientOf: (st) => st?.patientId,
        puidOf: (st) => st?.puid,
        statusOf: (st) => st?.status,
        isPickupOf: (st) => !!st?.isPickup,
        pickupKeyOf: (st) => st?.stopId,
        nextOf: (st) => !!st?.isNextDelivery,
        nowMinutes: currentMinutes,
        // FIELD PARITY (owner report Nov 3 2026): the client passes the
        // delivery's OWN start (delivery_time_start), this passed the resolved
        // windowStart — which for a windowless stop is the INHERITED pickup
        // start + 5 min. The rule then read "this stop starts AFTER its
        // pickup" and refused to move it, while the client moved it: one rule,
        // two answers, different route. Same field on both engines now.
        startOf: (st) => st?.deliveryTimeStart,
      });
    } catch (inHandErr) {
      console.warn(`[rxServerRouteOptimizer] in-hand pickup bypass skipped: ${inHandErr?.message || inHandErr}`);
    }

    // ── 3e2. IN-HAND STOP NEVER BEHIND ITS OWN PENDING STOPS (Dec 4 2026) ────
    // Client parity. The Nov 30 pass stripped EVERY in-hand stop out of the route
    // and re-inserted it directly behind its pickup, so a pickup block always came
    // back as pickup, in-hand, pending and every in-transit stop was dragged next
    // to its pickup wherever HERE had sequenced it. Owner rule (Dec 4 2026): the
    // only gate is that a PENDING stop cannot precede its pickup; an in-hand stop
    // is free, and everything else is window then distance. The one case worth
    // keeping is a fresh Return/Retry that HERE parked BEHIND pending stops of its
    // own pickup: it is moved to just ahead of the FIRST of those pending stops
    // and nothing else changes position.
    try {
      const _INHAND = new Set(['en_route', 'in_transit']);
      const _isInHand = (st: any) => !!st?.patientId && _INHAND.has(String(st?.status || '').toLowerCase());
      const _isPendingOf = (st: any) => !!st?.patientId && String(st?.status || '').toLowerCase() === 'pending';
      const _out: any[] = orderedStops.slice();
      let _shifted = 0;
      for (let i = 0; i < _out.length; i += 1) {
        const st: any = _out[i];
        if (!_isInHand(st) || !st?.puid) continue;
        const firstPendingIdx = _out.findIndex((x: any) => _isPendingOf(x) && String(x?.puid || '') === String(st.puid));
        if (firstPendingIdx < 0 || firstPendingIdx > i) continue; // nothing of its block sits ahead of it
        // Only a stop that is genuinely behind the pending ones AND whose own start
        // is at/before theirs is repaired; a later start is a deliberate position.
        const own = parseTimeToMinutes(st?.deliveryTimeStart ?? st?.windowStart);
        const theirs = parseTimeToMinutes(_out[firstPendingIdx]?.deliveryTimeStart ?? _out[firstPendingIdx]?.windowStart);
        const leads = !Number.isFinite(own) || !Number.isFinite(theirs) || own <= theirs;
        if (!leads) continue;
        const [m] = _out.splice(i, 1);
        _out.splice(firstPendingIdx, 0, m);
        _shifted += 1;
      }
      if (_shifted > 0 && _out.length === orderedStops.length) orderedStops = _out;
    } catch (inHandSlotErr: any) {
      console.warn(`[rxServerRouteOptimizer] in-hand pickup slot pass skipped: ${inHandSlotErr?.message || inHandSlotErr}`);
    }

    // ── 3f. CYCLING BLOCK STRUCTURE (owner report Nov 3 2026) ────────────────
    // The loop is ONE block: [start marker] → [cycling stops] → [end marker],
    // and every driving stop comes AFTER the end marker. Each pass above (bands,
    // pickup follow, ISP/ISD, unit micro-sort, in-hand) moves individual stops
    // and can drop a driving stop into the loop or leave a cycling stop outside
    // it — the owner's route came back with the end marker at 9 and its cycling
    // stops at 11-13. Runs LAST so no earlier pass can undo it. SHARED RULE:
    // routeRules.js enforceCyclingBlock (identical on the client engine).
    try {
      const _cycBefore = orderedStops.map((st) => String(st?.id)).join(',');
      orderedStops = sharedEnforceCyclingBlock(orderedStops, {
        idOf: (st) => st?.id,
        notesOf: (st) => st?.deliveryNotes,
        isMarkerOf: (st) => _isMarkerStop(st),
        transportModeOf: (st) => st?.transportMode,
        statusOf: (st) => st?.status,
      });
      if (_cycBefore !== orderedStops.map((st) => String(st?.id)).join(',')) {
        console.log('[rxServerRouteOptimizer] cycling block restored: [start] cycling stops [end] then driving stops');
      }
    } catch (cycErr) {
      console.warn(`[rxServerRouteOptimizer] cycling block enforcement skipped: ${cycErr?.message || cycErr}`);
    }

    // ── 3b. CLIENT-PARITY backstop (Oct 21 2026): windowless patient stops
    // inherit their pickup's window START + 5 min (clientRouteEngine.js ~466).
    // buildServerWaypoints applies this client-side already; re-apply here so
    // the rule holds regardless of caller. Idempotent (skips stops with a
    // window). Fixes 'pending stops optimized ahead of their pickups'.
    // SHARED RULE (routeRules.js inheritPickupWindows): windowless patient
    // stops inherit pickup window START + 5. buildServerWaypoints applies it
    // client-side; re-applied here idempotently so the rule holds regardless
    // of caller. Fixes 'pending stops optimized ahead of their pickups'.
    sharedInheritPickupWindows(orderedStops, {
      pickupWindowOf: (st) => st.deliveryTimeStart || st.windowStart || null,
    });

    // ── 4. Polylines: mode-grouped multi-stop router calls ──────────────────
    // The leg INTO each stop uses that stop's transport mode (cycling engine
    // rule: leg INTO the START marker is driving; legs into cycling stops and
    // the END marker are bicycle; legs into driving stops are car). Consecutive
    // legs sharing a mode go through ONE Router call — a mixed route costs two
    // calls total, a pure driving route stays ONE (unchanged phase-1 behavior).
    // Winter mode substitutes walking for every bicycle leg (see _winterMode above).
    const legModeFor = (stop) => {
      const raw = stop.isCyclingMarker
        ? (String(stop.deliveryNotes || '').toLowerCase().includes('start') || !_cyclingLoopPending ? 'car' : 'bicycle')
        : (String(stop.transportMode || '').toLowerCase() === 'cycling' && _cyclingLoopPending ? 'bicycle' : 'car');
      return _winterMode && raw === 'bicycle' ? 'pedestrian' : raw;
    };
    // CLIENT PARITY (routePolylineGenerator.js ~line 285): ONLY en_route /
    // in_transit stops (+ cycling markers + cycling-mode stops) receive
    // polylines. Pending stops are NOT part of the chain — legs bridge
    // ACROSS them (previous eligible stop → next eligible stop), never
    // THROUGH them. The old chain drew legs through pending stops,
    // corrupting downstream leg geometry (owner report Oct 21 2026).
    const isPolylineEligible = (st) => sharedIsPolylineEligible(st);
    const sectionByStopId = new Map();
    let usedFallbackPolyline = false;
    // ── ONE FULL CHAIN, DRAWN ONCE, AFTER THE ORDER IS FINAL ────────────────
    // OWNER DIRECTIVE (Dec 23 2026): "the polyline redraw should just be a 'full'
    // redraw of the current stops new order. there should be no rules needed, just
    // redraw all the polylines for all active stops even if their order did not
    // change compared to the stop before it."
    // This chain used to run right here, BEFORE the passes below (4a1 pickup
    // rescue, 4a2 floor chronology, 4a3 pickup re-assert, 4b pin, 4c cycling,
    // 4d window ladder, 4e band 2-opt) and every one of those is allowed to
    // reorder the route. So the legs were bought for an order this function had
    // not finished deciding. Robert's live case: an 11:30 window start tripped
    // 4d's 15-minute inversion test, the ladder moved Shirley from #3 to #2 AFTER
    // the chain was drawn, the two legs around her old slot were anchored at a
    // stop that was no longer her predecessor, and the client had to buy the whole
    // chain a second time — two Google calls for one window edit. At 11:45 the
    // same edit did not trip the ladder, so it cost one.
    // The chain is now a closure invoked once, at the end of the ordering passes,
    // so every optimization draws every active leg exactly once in the final order.
    const drawFullActiveChain = async () => {
      const eligibleStops = orderedStops.filter(isPolylineEligible);
      // POLYLINE CHAIN (client-parity rewrite, Oct 26 2026): anchor the FIRST
      // mode run at polylineOrigin (last completed stop -> home -> first
      // active — NOT the sequencing origin), insert per-stop deviation vias
      // and the driver's live GPS on the current leg, then split each stop's
      // inbound sections into RENDER (whole chain merged, client renderStart)
      // and METRICS (GPS->stop only on the live-GPS leg — client metricsStart;
      // whole chain otherwise).
      // OWNER DIRECTIVE (Oct 27 2026): the current leg runs
      // lastFinished/home → [vias] → live GPS → first stop — NEVER
      // firstStop → GPS → firstStop. polylineOrigin comes from the client
      // (lastFinished → home → null); the old `origin` fallback was the
      // LOCKED NEXT STOP (the leg's own destination) → doubling. Anchoring
      // ladder now: polylineOrigin → live-GPS via (via insertion suppressed)
      // → first-stop degenerate anchor (same-address handler synthesizes a
      // 2-point, 0 km leg — never a loop).
      let _polyOrigin = (polylineOrigin && Number.isFinite(Number(polylineOrigin.lat)) && Number.isFinite(Number(polylineOrigin.lng)))
        ? { lat: Number(polylineOrigin.lat), lon: Number(polylineOrigin.lng) }
        : null;
      let _suppressLiveVia = false;
      const _liveViaValid = viaPoint && Number.isFinite(Number(viaPoint.lat)) && Number.isFinite(Number(viaPoint.lng));
      // REMOVED (owner directive Nov 16 2026): the old "origin ≈ first stop →
      // re-anchor the leg at the live GPS via" guard. When the finished pickup
      // and the next stop sit within 150m (a store pickup next to its first
      // delivery), that guard silently replaced the real origin (the last
      // finished stop) with the driver's live position, so the leg started
      // wherever the driver happened to be instead of the stop just finished.
      // Origin is strictly the last finished stop now; the client sends it.
      // OWNER DIRECTIVE (Oct 27 2026): the driver's LIVE GPS is NEVER a
      // polyline origin — anchoring there drew a parking-lot->stop stub and
      // deleted the home->stop leg when the home failed to resolve. A missing
      // anchor now falls to the degenerate first-stop anchor (no inbound leg
      // is drawn at all) while the client builder's DB fallback ensures home
      // resolves in the first place.
      // OWNER REPORT (Nov 16 2026): the current leg looped from the isNext stop
      // through the deviation points and the live GPS back to the SAME stop. Both
      // of the old safety anchors below could do that - the degenerate "anchor at
      // the first stop" and the "fall back to the sequencing origin" (which is the
      // locked next stop). Both are gone: with no valid finished stop and no home
      // the current leg simply has no inbound geometry, which is correct, because
      // an origin equal to the destination can only draw a closed loop.
      if (!_polyOrigin) {
        console.warn('[rxServerRouteOptimizer] no polyline origin (no finished stop, no home) — the current leg gets no inbound geometry (owner rule Nov 16)');
        _suppressLiveVia = true;
      }
      const _liveVia = viaPoint && Number.isFinite(Number(viaPoint.lat)) && Number.isFinite(Number(viaPoint.lng))
        ? { lat: Number(viaPoint.lat), lon: Number(viaPoint.lng) } : null;
      const _decodeChain = (encList) => {
        let all = [];
        for (const e of encList) {
          const c = decodeGooglePolyline(e);
          if (!c.length) continue;
          all = all.length ? [...all, ...c.slice(1)] : c;
        }
        return all;
      };
      let gi = 0;
      while (gi < eligibleStops.length) {
        const mode = legModeFor(eligibleStops[gi]);
        let gj = gi;
        while (gj < eligibleStops.length && legModeFor(eligibleStops[gj]) === mode) gj++;
        // OWNER RULE (Nov 24 2026, client parity): a PENDING stop is never a polyline
        // ORIGIN. It gets no leg of its own, so it must not anchor the next stop's
        // leg either. Walk back to the last non-pending eligible stop.
        let _anchorIdx = gi - 1;
        while (_anchorIdx >= 0 && String((eligibleStops[_anchorIdx] as any)?.status || '').toLowerCase() === 'pending') _anchorIdx -= 1;
        const anchor = gi === 0
          ? _polyOrigin
          : (_anchorIdx >= 0 ? { lat: eligibleStops[_anchorIdx].lat, lon: eligibleStops[_anchorIdx].lng } : null);
        // No anchor on the first group = no inbound leg. Start the point list at
        // the stop itself and do not bend it through vias (a via with no origin
        // to leave from is exactly the doubling the owner reported).
        const pts = anchor ? [{ lat: anchor.lat, lon: anchor.lon }] : [];
        const stopIdxs = [];
        const viaCounts = [];
        let liveOnFirst = false;
        eligibleStops.slice(gi, gj).forEach((st, li) => {
          // CLIENT PARITY (owner directive Nov 16 2026): which leg may bend is
          // decided by the SHARED rule, not here. Only the leg being driven now
          // (group 0, stop 0) contributes deviation points; the origin is a
          // finished stop whose points are never used, and no later stop adds
          // any. The old 3x / +5km detour budget is gone - the driven path is
          // drawn exactly as recorded.
          let dev = sharedDeviationViasForLeg({
            groupIndex: gi,
            localIndex: li,
            deviations: st.deviationWaypoints,
            suppress: gi === 0 && !anchor,
          });
          dev.forEach((v) => pts.push({ lat: Number(v.lat), lon: Number(v.lng) }));
          viaCounts.push(dev.length);
          // Shared 50m rule: no GPS via when the driver is already on the stop.
          if (li === 0 && gi === 0 && !_suppressLiveVia && sharedShouldInsertLiveVia(_liveVia, st, anchor)) {
            pts.push({ lat: _liveVia.lat, lon: _liveVia.lon });
            liveOnFirst = true;
          }
          stopIdxs.push(pts.length);
          pts.push({ lat: st.lat, lon: st.lng });
        });
        if (pts.length >= 2) {
          // PROVIDER PARITY (owner report Nov 19 2026: "the server side polyline generator
          // totally failed... but when I change back to the client side all works fine").
          // The client draws and times every leg with GOOGLE DIRECTIONS
          // (routePolylineGenerator -> clientRouteGoogle -> getGoogleDirectionsPolyline).
          // The server had been preferring HERE Router v8, a different provider with a
          // different decoder, so whenever HERE refused the request the server silently drew
          // crow-flies while the client was fine. Google Directions is now FIRST, exactly like
          // the client; HERE Router is only the emergency fallback when Google is unavailable.
          const tryGoogle = async () => {
            if (!googleKey) return null;
            try {
              const res = await getMultiStopRouteSectionsGoogle(pts, mode, googleKey, routePrefs);
              googleCalls++;
              return res;
            } catch (gErr) {
              console.warn('[rxServerRouteOptimizer] Google polyline path failed:', gErr?.message || gErr);
              return null;
            }
          };
          const tryHereRouter = async () => {
            try {
              const res = await getMultiStopRouteSections(pts, polylineHereKey || apiKey, mode);
              hereCalls++;
              return res;
            } catch (hErr) {
              console.warn('[rxServerRouteOptimizer] HERE Router polyline path failed:', hErr?.message || hErr);
              return null;
            }
          };
          // Settings decide the provider; the other one is only a rescue.
          const preferGoogle = polylineProvider ? polylineProvider === 'google' : true;
          let r = preferGoogle ? await tryGoogle() : await tryHereRouter();
          if (!r || (r.usedFallbackPolyline && (r.sections || []).every((sec) => !sec.encoded_polyline))) {
            r = preferGoogle ? await tryHereRouter() : await tryGoogle();
          }
          if (r) usedFallbackPolyline = usedFallbackPolyline || !!r.usedFallbackPolyline;
          // Both providers refused: leave the legs empty rather than crash the whole run.
          const secs = (r?.sections || []);
          eligibleStops.slice(gi, gj).forEach((st, li) => {
            const stopIdx = stopIdxs[li];
            const viaCount = viaCounts[li] || 0;
            const liveOnLeg = liveOnFirst && li === 0;
            // renderStart=0 with the live GPS on the leg (include the driven
            // origin->GPS pre-leg, client renderStart=0); else the chain from
            // its first via section.
            const renderStart = liveOnLeg ? 0 : Math.max(0, stopIdx - 1 - viaCount);
            const metricsStart = liveOnLeg ? Math.max(1, stopIdx - 1) : Math.max(0, stopIdx - 1 - viaCount);
            const renderSecs = secs.slice(renderStart, stopIdx).filter(Boolean);
            const metricSecs = secs.slice(metricsStart, stopIdx).filter(Boolean);
            let merged = _decodeChain(renderSecs.map((x) => x.encoded_polyline).filter(Boolean));
            let stubbed = false;
            let metricDuration = metricSecs.reduce((sum, x) => sum + (Number(x.estimated_duration_minutes) || 0), 0);
            let metricDistance = metricSecs.reduce((sum, x) => sum + (Number(x.estimated_distance_km) || 0), 0);
            let encoded = merged.length > 1 ? encodeGooglePolyline(merged) : (renderSecs[renderSecs.length - 1]?.encoded_polyline || null);

            // DUPLICATE-COORDINATE LEG (owner report Oct 26 2026: two stops at
            // the same location reordered in the adjust panel — the now-SECOND
            // stop kept the long polyline from when it was the FIRST stop at
            // that address). Client parity (routePolylineGenerator sameAnchorLeg,
            // Oct 15 2026): a stop whose inbound anchor sits at (nearly) the
            // same point gets a synthesized degenerate leg — 2-point polyline,
            // 2-minute travel, ~0 km — so the write NEVER omits the field and
            // the stale previous-route leg can't survive the re-optimization.
            const _anchorPt = pts[stopIdx - 1] || null;
            const _stopPt = { lat: Number(st.lat), lon: Number(st.lng) };
            // OWNER REPORT (Nov 24 2026, client parity): a provider ZERO-LENGTH
            // section (fewer than 2 distinct points) is not a leg. It is nulled HERE,
            // before the straight-line recovery below, so the leg is rebuilt from the
            // real anchor instead of being stored as a stub or left as a stale leg.
            if (typeof encoded === 'string' && encoded.length > 0) {
              try {
                const _chkPts = decodeGooglePolyline(encoded);
                const _distinct = new Set((_chkPts || []).map((pt: any) => `${Number(pt?.[0]).toFixed(5)},${Number(pt?.[1]).toFixed(5)}`)).size;
                if (_distinct < 2) encoded = null;
              } catch { /* keep as-is */ }
            }
            // OWNER FIX (Oct 27 2026): never collapse the CURRENT LEG (live-GPS
            // leg) to a 2-point stub when the driver has arrived — the full
            // lastFinished/home -> driven path -> GPS -> stop chain must stay.
            if (_anchorPt && !liveOnLeg) {
              const _km = codecCrowFliesKm(_anchorPt.lat, _anchorPt.lon, _stopPt.lat, _stopPt.lon);
              // OWNER RULE (Nov 20 2026): at a CLUSTERED location the FIRST stop in
              // the order owns the arriving polyline, every other stop there draws
              // NOTHING, and the last one there is the origin of the next leg. The
              // old 2-point stub is gone: the field is written as null (present and
              // empty, so a stale leg still cannot survive) and the generators skip
              // their straight-line recovery for it.
              if (Number.isFinite(_km) && _km < 0.05) {
                encoded = null;
                metricDuration = 0;
                metricDistance = Number(_km.toFixed(3));
                stubbed = true;
              } else if (encoded == null) {
                // MISSING-SECTION FALLBACK (client Oct 23 2026 parity): a
                // partial provider response must leave every stop with a
                // painted leg — straight line from the inbound anchor. The
                // next healthy optimization replaces it with the road shape.
                encoded = encodeGooglePolyline([[Number(_anchorPt.lat), Number(_anchorPt.lon)], [_stopPt.lat, _stopPt.lon]]);
                if (metricDuration <= 0) metricDuration = Math.max(1, Math.ceil((_km / 40) * 60));
                if (metricDistance <= 0 && Number.isFinite(_km)) metricDistance = Number(_km.toFixed(3));
              }
            }

            // ETA leg minutes: the render chain (origin -> driven path -> live
            // GPS -> stop, or origin -> vias -> stop) is what the client's
            // generator writes into the stop's segment, so it is also what the
            // client ETA ladder reads. Same number here = same ETA ladder.
            const _renderSum = renderSecs.reduce((sum, x) => sum + (Number(x?.estimated_duration_minutes) || 0), 0);
            const _stubbed = stubbed || false;
            const etaLegMinutes = _stubbed
              ? metricDuration
              : (_renderSum > 0 ? _renderSum : metricDuration);

            // PARITY GUARD (owner rule Nov 17 2026: client and server must run
            // the identical process). A leg whose decode does not end at its own
            // stop is unusable however it was produced, so store the straight
            // two-point leg instead of a payload the map cannot place. The client
            // renderer carries the same check as a backstop.
            let _safeEncoded = encoded;
            try {
              const _chk = _safeEncoded ? decodeGooglePolyline(_safeEncoded) : [];
              const _end = _chk[_chk.length - 1];
              const _nearStop = _end && Math.abs(_end[0] - Number(st.lat)) < 0.02 && Math.abs(_end[1] - Number(st.lng)) < 0.02;
              if (!_nearStop) {
                const _prevPt = pts[stopIdx - 1] || _anchorPt;
                _safeEncoded = _prevPt && Number.isFinite(Number(_prevPt.lat))
                  ? encodeGooglePolyline([[Number(_prevPt.lat), Number(_prevPt.lon)], [Number(st.lat), Number(st.lng)]])
                  : null;
              } else if (_end) {
                // OWNER REPORT (Dec 2 2026, w29): the 60 m rule used to apply only to a
                // live-GPS leg, so the resume re-optimize after Robert's break stored stop
                // 12's leg as an 8 m stub parked on the cycling end marker - 1.1 km short of
                // the patient at 18524 77 Ave - because the 0.02 deg (~2 km) check above
                // passed it. The blue current leg then vanished from every device. The 60 m
                // completeness rule now applies to EVERY leg, live-GPS or not.
                // OWNER REPORT (Dec 2 2026, client parity): re-optimizing with the driver part
                // way along the leg drew the line only up to the driver, then the rest lagged
                // in or never came. The 2 km check above passes a leg that ends at the
                // driver, so the chain origin -> GPS -> stop was stored with the GPS -> stop
                // half missing. On the live-GPS leg the geometry must end within 60 m of the
                // stop; if it ends short, close it with the last provider section (GPS ->
                // stop) and, failing that, a straight tail, so it always reaches the stop.
                const _endKm = codecCrowFliesKm(Number(_end[0]), Number(_end[1]), Number(st.lat), Number(st.lng));
                if (Number.isFinite(_endKm) && _endKm > 0.06) {
                  const _lastSec = secs[stopIdx - 1] || null;
                  let _tailPts: any[] = [];
                  try { _tailPts = _lastSec?.encoded_polyline ? decodeGooglePolyline(_lastSec.encoded_polyline) : []; } catch { _tailPts = []; }
                  const _tailEnd = _tailPts[_tailPts.length - 1];
                  const _tailReaches = _tailEnd
                    && codecCrowFliesKm(Number(_tailEnd[0]), Number(_tailEnd[1]), Number(st.lat), Number(st.lng)) <= 0.06;
                  const _base = _chk.slice();
                  const _joined = _tailReaches
                    ? [..._base, ..._tailPts.slice(1)]
                    : [..._base, [Number(st.lat), Number(st.lng)]];
                  _safeEncoded = encodeGooglePolyline(_joined);
                  console.warn(`[rxServerRouteOptimizer] live-GPS current leg for stop ${st.stop_order ?? ''} ended ${_endKm.toFixed(3)}km short of the stop - closed with ${_tailReaches ? 'the GPS->stop section' : 'a straight tail'}`);
                }
              }
            } catch { /* keep the computed leg */ }

            sectionByStopId.set(st.id, {
              encoded_polyline: _safeEncoded,
              eta_leg_minutes: etaLegMinutes > 0 ? Math.ceil(etaLegMinutes) : null,
              estimated_duration_minutes: metricDuration > 0 ? Math.ceil(metricDuration) : null,
              estimated_distance_km: metricDistance > 0 ? Number(metricDistance.toFixed(3)) : null,
              transport_mode: mode,
            });
          });
        }
        gi = gj;
      }
    };

    // ── 4a1. PICKUP WINDOW RESCUE, LAST WORD ─────────────────────────────────
    // Runs again after every ordering pass (not only inside resolveSequence), so
    // no later pass can bury a pickup behind stops whose floors are later than
    // its window start. Slot 0 stays pinned.
    try {
      orderedStops = rescueLatePickupsServer(orderedStops, currentMinutes, _routeIsToday);
    } catch (rescueErr: any) {
      console.warn(`[rxServerRouteOptimizer] final pickup rescue skipped: ${rescueErr?.message || rescueErr}`);
    }

    // ── 4a2. FLOOR CHRONOLOGY GUARD (owner report Nov 30 2026) ───────────────
    // "Stops with time windows later in the day are forcing stops with start times
    // before now after them: a stop picked up at 10:30 lands behind a stop with a
    // 1:30 start." A start time is a FLOOR, so an earlier floor can never sit
    // behind a later one. Runs after every ordering pass, keeps slot 0 pinned, and
    // only fires when an inversion of more than 15 minutes actually exists, so a
    // correct order is never touched.
    try {
      const _floorOf = (st: any) => {
        const m = parseTimeToMinutes(st?.windowStartRaw ?? st?.windowStart);
        if (!Number.isFinite(m)) return null;
        // OWNER DIRECTIVE (Dec 14 2026): a start that has ALREADY PASSED is not a
        // floor at all, so it can neither rank its stop nor be moved by this pass.
        // Collapsing it to NOW (the Dec 9 2026 rule) still ranked it, and a tie at
        // now preserved whatever order the windowless HERE answer happened to
        // return, which is how Beverly landed ahead of 2717 Maple Way.
        if (_routeIsToday && Number.isFinite(currentMinutes) && (m as number) < (currentMinutes as number)) return null;
        return m as number;
      };
      const _inverted = orderedStops.some((a: any, i: number) => {
        const fa = _floorOf(a);
        if (!Number.isFinite(fa)) return false;
        return orderedStops.slice(i + 1).some((b: any) => {
          const fb = _floorOf(b);
          return Number.isFinite(fb) && (fb as number) < (fa as number) - 15;
        });
      });
      if (_inverted) {
        // Only the stops that still carry a real floor trade places, and slot 0
        // (the pinned/started stop) never moves. A stop whose start already passed
        // has no floor and keeps its slot, so the pass can no longer drag it to the
        // front or push it to the back.
        const _slots = orderedStops
          .map((st: any, i: number) => ({ st, i, f: _floorOf(st) }))
          .filter((x: any) => Number.isFinite(x.f) && x.i > 0);
        if (_slots.length >= 2) {
          const _sorted = [..._slots].sort((a: any, b: any) => (a.f as number) - (b.f as number) || a.i - b.i);
          const _next = orderedStops.slice();
          _slots.forEach((slot: any, k: number) => { _next[slot.i] = _sorted[k].st; });
          orderedStops = _next;
          console.warn('[rxServerRouteOptimizer] floor chronology guard: re-sorted the floored stops in place (an earlier floor was sitting behind a later one)');
        }
      }
    } catch (chronErr: any) {
      console.warn(`[rxServerRouteOptimizer] floor chronology guard skipped: ${chronErr?.message || chronErr}`);
    }

    // ── 4a3. RE-ASSERT THE PICKUP RULES AFTER THE FLOOR GUARD (owner report
    // Dec 1 2026): "there's a few pending stops for the Hamptons pickup that are
    // before the pickup". The 4a2 floor guard sorts the whole route by window
    // start floor and knows nothing about pickups, so a pending Hamptons stop
    // floored at 12:00 (s5B) and one at 13:30 (Xaw) jumped AHEAD of the Hamptons
    // pickup floored at 13:45 - positions 2 and 6 with the pickup at 8. That is
    // the backtracking order the owner sees on the server engine. The two shared
    // pickup constraints run again here, after every reordering pass, so nothing
    // can leave a pending stop in front of the pickup that hands it the meds.
    try {
      orderedStops = sharedEnforcePickupBeforePending(orderedStops, {});
      orderedStops = sharedEnforceIspBeforeIsd(orderedStops, {});
      orderedStops = sharedEnforceInHandBeforePickup(orderedStops, {
        idOf: (st: any) => st?.id,
        patientOf: (st: any) => st?.patientId,
        puidOf: (st: any) => st?.puid,
        statusOf: (st: any) => st?.status,
        isPickupOf: (st: any) => !!st?.isPickup,
        pickupKeyOf: (st: any) => st?.stopId,
        startOf: (st: any) => st?.deliveryTimeStart,
        nextOf: (st: any) => !!st?.isNextDelivery,
        nowMinutes: currentMinutes,
      });
      console.warn('[rxServerRouteOptimizer] pickup constraints re-asserted after the floor chronology guard');
    } catch (reAssertErr: any) {
      console.warn(`[rxServerRouteOptimizer] pickup re-assert skipped: ${reAssertErr?.message || reAssertErr}`);
    }

    // ── 4b. HARD RE-ASSERT THE PINNED NEXT STOP ──────────────────────────────
    // OWNER REPORT (Nov 30 2026): "the optimizer is trying to put the pending
    // stops all ahead of the rest, totally ignoring the isNextDelivery stop I am
    // currently at" — Claudette came back as #11 at 16:34 with the Callingwood
    // pending stops holding slots 2-8. The pinned stop is stitched first at step
    // 1, but the post-passes (pickup-before-pending, pickup-window order,
    // in-hand-before-pickup, ISP/ISD) can shuffle it back out of slot 0. Re-assert
    // it last, together with its own pickup when that pickup is on the route, so
    // the stop the driver has started is always first.
    if (explicitNextDeliveryId && !clearNextDeliveryLock) {
      const _pinIdx = orderedStops.findIndex((st: any) => String(st?.id) === String(explicitNextDeliveryId));
      if (_pinIdx > 0) {
        const _pinned = orderedStops[_pinIdx];
        const _pinPuid = String((_pinned as any)?.puid || '');
        const _pinPickupIdx = _pinPuid
          ? orderedStops.findIndex((st: any, i: number) => i !== _pinIdx && (st?.isPickup === true || !st?.patientId) && String(st?.puid || '') === _pinPuid)
          : -1;
        const _pinPickup = _pinPickupIdx >= 0 ? orderedStops[_pinPickupIdx] : null;
        orderedStops = orderedStops.filter((st: any, i: number) => i !== _pinIdx && i !== _pinPickupIdx);
        orderedStops = _pinPickup ? [_pinPickup, _pinned, ...orderedStops] : [_pinned, ...orderedStops];
        console.warn(`[rxServerRouteOptimizer] pinned next stop re-asserted at slot ${_pinPickup ? 2 : 1} (a post-pass had moved it to #${_pinIdx + 1})`);
      }
    }

    // ── 4c. CYCLING BLOCK, FINAL WORD (owner report Nov 30 2026) ─────────────
    // "One pickup and two stops are marked cycling and optimized in the right
    // order, but then the cycling END marker is placed at the end of the remaining
    // pending stops." The rescue and floor-chronology passes added today run AFTER
    // the cycling block pass and can pull non-cycling pending stops (floored at
    // their pickup +5) ahead of the end marker. Re-assert the loop LAST so it is
    // always [start marker] cycling stops [end marker], with every driving stop
    // after the end marker.
    try {
      const _cycIds = orderedStops.map((st: any) => String(st?.id)).join(',');
      orderedStops = sharedEnforceCyclingBlock(orderedStops, {
        idOf: (st: any) => st?.id,
        notesOf: (st: any) => st?.deliveryNotes,
        isMarkerOf: (st: any) => st?.isCyclingMarker === true,
        transportModeOf: (st: any) => st?.transportMode,
        statusOf: (st: any) => st?.status,
      });
      if (_cycIds !== orderedStops.map((st: any) => String(st?.id)).join(',')) {
        console.warn('[rxServerRouteOptimizer] cycling block re-asserted after the rescue/chronology passes');
      }
    } catch (cycErr: any) {
      console.warn(`[rxServerRouteOptimizer] final cycling block restore skipped: ${cycErr?.message || cycErr}`);
    }

    // ── 4d. WINDOW LADDER, FINAL WORD ON THE DRIVING TAIL ───────────────────
    // OWNER REPORT (Dec 18 2026): "it's doing an extreme amount of backtracking by
    // making me go all the way to Londonderry then Beverly then to a delivery near
    // me ... it's ordering Londonderry before Beverly based on the time windows, it
    // should be the other way around with the stop that's between them before them.
    // It's actually Londonderry that's being squeezed in way too early."
    // His 11:17 re-optimization came back with the Londonderry pickup (window
    // 16:00-18:00) at position 10 and the Beverly pickup (14:00-15:30) at position
    // 12, i.e. a stop whose window opens two hours later sitting in front of one
    // that closes at 15:30 — the exact inversion the 4a2 floor guard exists to
    // prevent. The later passes (4a3 pickup re-assert, 4b pin, 4c cycling block)
    // run after it and can put the ladder back out, and the whole-route guard
    // cannot simply be re-run because it also lifts stops across the cycling
    // boundary.
    // This pass is deliberately narrow: it only re-orders the DRIVING TAIL (every
    // stop after the cycling end marker) and only permutes stops that carry a real
    // window floor, so the loop, slot 0 and every windowless pending stop keep
    // their exact slots.
    try {
      const _ladderIsToday = _routeIsToday;
      const _ladderFloorOf = (st: any) => {
        const m = parseTimeToMinutes(st?.windowStartRaw ?? st?.windowStart);
        if (!Number.isFinite(m)) return null;
        if (_ladderIsToday && Number.isFinite(currentMinutes) && (m as number) < (currentMinutes as number)) return null;
        return m as number;
      };
      let _ladderSplit = 0;
      for (let i = 0; i < orderedStops.length; i++) {
        const st: any = orderedStops[i];
        if (st?.isCyclingMarker === true && /end/i.test(String(st?.deliveryNotes || ''))) { _ladderSplit = i + 1; break; }
      }
      // THE ROUTE HEAD IS NEVER PERMUTED BY THIS LADDER (owner report Dec 23 2026).
      // The comment above already promised "the loop, slot 0 ... keep their exact
      // slots", but with NO cycling end marker _ladderSplit is 0, so the "driving
      // tail" was the WHOLE route and slot 0 was fair game. On Robert's Accept All
      // the seven stops he had just accepted carry the accept stamp (02:12) while
      // the pinned Hamptons pickup carries its store window (10:00), so this pass
      // read 600 sitting in front of 132 as an inversion and sorted the pickup into
      // slot 7 — "still sequencing the Hamptons pickup to stop #7". The pin
      // re-assert at 4b runs BEFORE this pass, so the ladder silently undid it and
      // the route came back with the flag on a stop in 7th place.
      const _ladderLockIdx = (() => {
        if (explicitNextDeliveryId && !clearNextDeliveryLock) {
          const idx = orderedStops.findIndex((st: any) => String(st?.id) === String(explicitNextDeliveryId));
          if (idx >= 0) return idx;
        }
        return _ladderSplit > 0 ? -1 : 0;
      })();
      const _ladderHead = orderedStops.slice(0, _ladderSplit);
      const _ladderTail = orderedStops.slice(_ladderSplit);
      const _ladderInverted = _ladderTail.some((a: any, i: number) => {
        if (i === _ladderLockIdx) return false;
        const fa = _ladderFloorOf(a);
        if (!Number.isFinite(fa)) return false;
        return _ladderTail.slice(i + 1).some((b: any, k: number) => {
          if (i + 1 + k === _ladderLockIdx) return false;
          const fb = _ladderFloorOf(b);
          return Number.isFinite(fb) && (fb as number) < (fa as number) - 15;
        });
      });
      if (_ladderInverted) {
        const _ladderSlots = _ladderTail
          .map((st: any, i: number) => ({ st, i, f: _ladderFloorOf(st) }))
          .filter((x: any) => Number.isFinite(x.f) && x.i !== _ladderLockIdx);
        if (_ladderSlots.length >= 2) {
          const _ladderSorted = [..._ladderSlots].sort((a: any, b: any) => (a.f as number) - (b.f as number) || a.i - b.i);
          const _ladderNext = _ladderTail.slice();
          _ladderSlots.forEach((slot: any, k: number) => { _ladderNext[slot.i] = _ladderSorted[k].st; });
          orderedStops = [..._ladderHead, ..._ladderNext];
          console.warn('[rxServerRouteOptimizer] driving-tail window ladder repaired: a later window was sitting in front of an earlier one');
        }
      }
    } catch (_ladderErr: any) {
      console.warn(`[rxServerRouteOptimizer] driving-tail ladder skipped: ${_ladderErr?.message || _ladderErr}`);
    }

    // ── 4e. BAND 2-OPT (owner report Dec 21 2026) ───────────────────────────
    // "Nothing changed it's still creating the exact same loop with stops number
    // 29 30 and 31 being in the wrong order." The client repair pass shipped in
    // w512 cannot reach this route: when server mode is armed the coordinator runs
    // runServerSideOptimization and NEVER calls the client engine, so the client's
    // repairClosingLoops never executes. Every log line for this route reads
    // [ApiBudget] here=0 google=0, i.e. the client made no sequencing call at all
    // and simply wrote the order this function returned. So the rule has to live
    // on the engine that actually produces the order.
    // Same rule as the client pass: the WINDOWS decide the bands and distance
    // decides inside a band. A stop may only be reversed or relocated among stops
    // carrying the SAME window (start and end), so no move can carry a stop across
    // a window it has to respect. Slot 0 (the pinned next stop) and every cycling
    // marker keep their slots, and a candidate order is rejected outright if any
    // pickup would end up behind one of its own deliveries.
    try {
      const _bandKey = (st: any) => {
        const s = parseTimeToMinutes(st?.windowStartRaw ?? st?.windowStart);
        const e = parseTimeToMinutes(st?.windowEnd ?? st?.windowEndRaw);
        return `${Number.isFinite(s) ? s : ''}|${Number.isFinite(e) ? e : ''}`;
      };
      const _bandMovable = (st: any) => st?.isCyclingMarker !== true;
      const _orderLegal = (arr: any[]) => {
        const firstPickup = new Map<string, number>();
        arr.forEach((st: any, i: number) => {
          const pu = String(st?.puid || '');
          if (!st?.patientId && pu && !firstPickup.has(pu)) firstPickup.set(pu, i);
        });
        for (let i = 0; i < arr.length; i += 1) {
          const st: any = arr[i];
          if (!st?.patientId) continue;
          const p = firstPickup.get(String(st?.puid || ''));
          if (p != null && p > i) return false;
        }
        return true;
      };
      const _tourKm = (arr: any[]) => {
        let total = 0;
        let prev: any = null;
        for (const st of arr) {
          const la = Number(st?.lat), ln = Number(st?.lng);
          if (!Number.isFinite(la) || !Number.isFinite(ln)) return Infinity;
          if (prev) total += crowFliesKm(prev.lat, prev.lng, la, ln);
          prev = { lat: la, lng: ln };
        }
        return total;
      };
      const _bandKeys = orderedStops.map(_bandKey);
      let _bandBest = _tourKm(orderedStops);
      if (Number.isFinite(_bandBest)) {
        const _bandKmBefore = _bandBest;
        let _bandMoves = 0;
        for (let pass = 0; pass < 12; pass += 1) {
          let _cand: any[] | null = null;
          let _candKm = _bandBest;
          for (let i = 1; i < orderedStops.length - 1; i += 1) {
            if (!_bandMovable(orderedStops[i])) continue;
            for (let j = i + 1; j < orderedStops.length; j += 1) {
              if (!_bandMovable(orderedStops[j])) continue;
              let _same = true;
              for (let k = i; k <= j; k += 1) {
                if (_bandKeys[k] !== _bandKeys[i] || !_bandMovable(orderedStops[k])) { _same = false; break; }
              }
              if (_same) {
                const _span = orderedStops.slice(i, j + 1);
                const _rev = [...orderedStops.slice(0, i), ..._span.slice().reverse(), ...orderedStops.slice(j + 1)];
                const _revKm = _tourKm(_rev);
                if (_revKm < _candKm - 0.05 && _orderLegal(_rev)) { _candKm = _revKm; _cand = _rev; }
              }
              let _relOk = true;
              for (let k = i; k < j; k += 1) {
                if (_bandKeys[k] !== _bandKeys[j] || !_bandMovable(orderedStops[k])) { _relOk = false; break; }
              }
              if (_relOk) {
                const _cp = orderedStops.slice();
                const [_moved] = _cp.splice(j, 1);
                _cp.splice(i, 0, _moved);
                const _cpKm = _tourKm(_cp);
                if (_cpKm < _candKm - 0.05 && _orderLegal(_cp)) { _candKm = _cpKm; _cand = _cp; }
              }
            }
          }
          if (!_cand) break;
          orderedStops = _cand;
          for (let i = 0; i < orderedStops.length; i += 1) _bandKeys[i] = _bandKey(orderedStops[i]);
          _bandBest = _candKm;
          _bandMoves += 1;
        }
        if (_bandMoves > 0) {
          console.warn(`[rxServerRouteOptimizer] band 2-opt: ${_bandMoves} pass(es), ${_bandKmBefore.toFixed(2)}km -> ${_bandBest.toFixed(2)}km (saved ${(_bandKmBefore - _bandBest).toFixed(2)}km) order=${orderedStops.map((st: any) => String(st?.puid || st?.id || '').slice(-3)).join(',')}`);
        }
      }
    } catch (_bandErr: any) {
      console.warn(`[rxServerRouteOptimizer] band 2-opt skipped: ${_bandErr?.message || _bandErr}`);
    }

    // ── 4e2. A PICKUP MAY NOT JUMP THE DELIVERIES IT CAN FOLLOW ─────────────
    // OWNER REPORT (Dec 24 2026, Sharuk's route): "all of his deliveries get done
    // before he goes out to Sherwood Park ... it keeps wanting to put Sherwood
    // Park stores for the am delivery pickups before all of his deliveries even
    // though there's plenty of time". Every pickup pass above only moves a pickup
    // FORWARD; nothing pushed one back, so a far store's collection with a wide
    // window could sit in front of the deliveries the driver was already beside.
    // Runs last, before the draw, so the polylines are bought for this order.
    try {
      const _deferBefore = orderedStops.map((st: any) => String(st?.puid || st?.id || '')).join(',');
      orderedStops = deferEarlyPickups(orderedStops, {
        nowMinutes: currentMinutes,
        idOf: (st: any) => st?.id,
        isPickupOf: (st: any) => _isPickupStopOf(st),
        puidOf: (st: any) => st?.puid,
        statusOf: (st: any) => st?.status,
        startOf: (st: any) => st?.windowStartRaw ?? st?.windowStart ?? null,
        endOf: (st: any) => st?.windowEnd ?? st?.windowEndRaw ?? null,
        coordsOf: (st: any) => (Number.isFinite(Number(st?.lat)) && Number.isFinite(Number(st?.lng))
          ? { lat: Number(st.lat), lng: Number(st.lng) } : null),
        dwellOf: (st: any) => Number(st?.extraTime || (_isPickupStopOf(st) ? 15 : 5)),
      });
      const _deferAfter = orderedStops.map((st: any) => String(st?.puid || st?.id || '')).join(',');
      if (_deferBefore !== _deferAfter) {
        console.warn(`[rxServerRouteOptimizer] [PickupDefer] moved a pickup behind the deliveries it can follow: ${_deferAfter.split(',').map((x: string) => x.slice(-3)).join(',')}`);
      }
    } catch (_deferErr: any) {
      console.warn(`[rxServerRouteOptimizer] pickup defer skipped: ${_deferErr?.message || _deferErr}`);
    }

    // ── 4f. THE FULL REDRAW (owner directive Dec 23 2026) ────────────────────
    // Every ordering pass above has had its say, so this is the one and only
    // polyline draw: all active stops, in the order the route is actually written
    // with, whether or not any stop changed position. No stamp audit, no orphan
    // check, no partial-chain repair — those rules existed to patch a chain that
    // was drawn too early, and the chain is no longer drawn too early.
    await drawFullActiveChain();

    // ── 5. ETA chain — SHARED LADDER (routeRules.buildEtaChain) ─────────────
    // OWNER REPORT (Nov 16 2026): back-to-back re-optimizations of the same
    // route from the same stop produced completely different ETAs for every
    // stop when the engine changed. Cause: this file had its own ladder
    // (sections -> same-address -> stored estimate -> crow-flies at 35 km/h)
    // while the client had another (segment -> fresh leg + winter pad ->
    // stored -> flat 5). Both now call ONE implementation, so the two engines
    // cannot drift: travel (fresh section -> same-address 2 -> fresh leg with
    // winter pad -> crow-flies at the mode speed -> 5), the same window floor
    // fields, the same pickup floor before the route starts, and the same
    // dwell. A stored estimated_duration_minutes is never used again.
    const _etaStops = orderedStops.map((stop, _idx) => ({
      id: String(stop.id),
      // OWNER RULE (Nov 24 2026, client parity): a PENDING stop is floored by its
      // pickup's ETA, never by its own window start. Its pickup precedes it in this
      // same chain, so the ladder arrives there naturally; its own window floor
      // would pull the ETA back before the pickup.
      windowFloorMinutes: String((stop as any).status || '').toLowerCase() === 'pending'
        ? null
        : sharedWindowFloorMinutesOf({
          windowStart: stop.windowStart,
          deliveryTimeStart: stop.deliveryTimeStart,
          timeWindowStart: stop.timeWindowStart,
        }),
      // PICKUP ETA RULE (owner rule Nov 27 2026): a pickup with NOTHING before it
      // is pinned to its delivery start window; a pickup WITH stops ahead keeps
      // the optimizer's real ETA within one hour before the window and only
      // falls back to the window start beyond that.
      pickupFloorMinutes: (!routeInProgress && stop.isPickup) ? parseTimeToMinutes(stop.deliveryTimeStart) : null,
      pickupFloorGraceMinutes: (!routeInProgress && stop.isPickup && _idx > 0) ? 60 : 0,
      dwellMinutes: sharedDwellMinutes({ extraTime: stop.extraTime, isPickup: !!stop.isPickup }),
    }));

    const stageEtaMap = new Map();
    const _etaRows = sharedBuildEtaChain({
      stops: _etaStops,
      startMinutes: currentMinutes,
      travelMinutesAt: (i, stopCfg) => {
        const stop = orderedStops[i];
        const prev = i > 0 ? orderedStops[i - 1] : null;
        const seg = sectionByStopId.get(stop.id) || null;
        // OWNER REPORT (Dec 2 2026, w31): stop 12 read ETA 13:23 and 0.005 km
        // while Robert was parked on the cycling END marker 1.1 km away. The
        // sequencing origin is pinned to the flagged next stop's own address
        // (serverOptimizationMode: `!origin && !quickReorder && explicitNext`),
        // so for i===0 `from` WAS the stop itself: crow-flies 0 km, the
        // nearPreviousStop branch returned 1 minute, and every later ETA
        // inherited the shortfall. The origin may sequence, never time its own
        // stop: drop it as a travel origin when it sits on the stop.
        const _originOffStop = origin && stop
          && codecCrowFliesKm(Number(origin.lat), Number((origin as any).lon ?? (origin as any).lng), Number(stop.lat), Number(stop.lng)) > 0.05;
        const from = prev || (_originOffStop ? origin : null) || null;
        // LIVE ARRIVAL ANCHOR (owner report Nov 30 2026): with nothing finished, the
        // first stop's drawn section runs HOME -> stop, which made a pickup the
        // driver is parked beside read 10:49. Its ETA travel is live GPS -> stop.
        // Geometry is untouched; only the first stop's TRAVEL MINUTES change.
        if (i === 0 && liveArrivalOrigin && Number.isFinite(Number(liveArrivalOrigin.lat)) && Number.isFinite(Number(liveArrivalOrigin.lng))) {
          const _kmLive = codecCrowFliesKm(Number(liveArrivalOrigin.lat), Number(liveArrivalOrigin.lng), Number(stop.lat), Number(stop.lng));
          if (Number.isFinite(_kmLive)) {
            return sharedLegTravelMinutesFrom({
              freshMinutes: null,
              freshLegSeconds: null,
              nearPreviousStop: _kmLive < 0.05,
              mode: String(stop.transportMode || 'driving'),
              winterPadFactor: winterPadFactor,
              crowFliesKmValue: _kmLive,
            });
          }
        }
        const km = from && stop
          ? codecCrowFliesKm(Number(from.lat), Number(from.lon ?? from.lng), Number(stop.lat), Number(stop.lng))
          : null;
        return sharedLegTravelMinutesFrom({
          freshMinutes: seg?.eta_leg_minutes ?? seg?.estimated_duration_minutes ?? null,
          freshLegSeconds: stop.estimatedDurationSeconds ?? null,
          nearPreviousStop: !!prev && !!sharedIsSameAddress(
            { lat: Number(prev.lat), lng: Number(prev.lon ?? prev.lng) },
            { lat: Number(stop.lat), lng: Number(stop.lng) },
          ),
          mode: String(stop.transportMode || 'driving'),
          // OWNER RULE (Dec 1 2026): winter padding belongs to the CURRENT leg
          // only — every later stop inherits the shift through the ladder.
          winterPadFactor: null,
          crowFliesKmValue: Number.isFinite(km) ? km : null,
        });
      },
    });
    // ── 5b. AI MODEL: CALIBRATED ETA LADDER (owner request Dec 22 2026) ────
    // Only in AI mode. The model comes from rxRouteLearner, fitted from this
    // app's own history — no provider call, ever.
    //
    // WHY THIS IS THE FIRST AI BEHAVIOUR: measured over 5,587 real stops, the
    // promised ETA was a median 4.0 min LATER than the driver actually arrived,
    // 31% of stops arrived more than 10 min early, and the first stop was a
    // median 18.9 min early. The provider estimate is not the problem (median
    // 2.0 min error); the ladder built on top of it is, because it assumes the
    // route starts the moment it is planned and pads every stop by a dwell the
    // drivers do not take. So AI mode shifts each stop's ETA by the learned
    // median offset for that stop position, clamped so it can never promise a
    // time before the stop's own window opens or before the current clock.
    let aiLadderApplied = null;
    // Cycling routes keep the plain ladder: the learned offsets were fitted on
    // single-pool driving days, and this run was sequenced by the two-pool path.
    if (aiEngine && !aiSkipForCycling) {
      try {
        const _modelRows = await base44.asServiceRole.entities.AppSettings.filter({ setting_key: 'ai_route_model' });
        const _modelRow = (_modelRows || []).slice().sort((a, b) => {
          const ta = Date.parse(a?.updated_date || a?.created_date || 0) || 0;
          const tb = Date.parse(b?.updated_date || b?.created_date || 0) || 0;
          return tb - ta;
        })[0];
        const _model = _modelRow?.setting_value || null;
        const _byIndex = _model?.ladderOffsetMinutesByStopIndex || {};
        const _globalOffset = Number(_model?.ladderOffsetMinutesGlobal);
        if (_model && (Number.isFinite(_globalOffset) || Object.keys(_byIndex).length)) {
          const shifted = [];
          _etaRows.forEach((row, i) => {
            if (!row?.id) return;
            const raw = _byIndex[String(Math.min(i + 1, 20))];
            const offset = Number.isFinite(Number(raw)) ? Number(raw) : (Number.isFinite(_globalOffset) ? _globalOffset : 0);
            const cfg = _etaStops[i] || {};
            const floor = Number(cfg.windowFloorMinutes);
            let minutes = Number(row.minutes) + offset;
            if (Number.isFinite(floor) && floor > 0 && minutes < floor) minutes = floor;
            if (Number.isFinite(currentMinutes) && minutes < currentMinutes) minutes = currentMinutes;
            const clamped = Math.round(minutes);
            const eta = formatMinutesToTime(clamped);
            stageEtaMap.set(row.id, eta);
            shifted.push({ order: i + 1, offset: Math.round(offset), from: row.eta, to: eta });
          });
          aiLadderApplied = {
            stops: shifted.length,
            totalShiftMinutes: shifted.reduce((sum, r) => sum + r.offset, 0),
            sample: shifted.slice(0, 6),
            fittedAt: _model?.fittedAt || null,
          };
          console.log(`[AiOptimizer] ladder calibrated from own history (fitted ${_model?.fittedAt || 'unknown'}, ${_model?.samples?.stops || 0} stops): ` +
            shifted.slice(0, 6).map((r) => `#${r.order} ${r.from}->${r.to} (${r.offset > 0 ? '+' : ''}${r.offset}m)`).join(' , '));
        } else {
          console.log('[AiOptimizer] AI mode is on but no fitted model row yet — run rxRouteLearner to fit one. Ladder left as-is.');
        }
      } catch (err) {
        console.warn('[AiOptimizer] ladder calibration skipped:', err?.message || err);
      }
    }
    _etaRows.forEach((row) => { if (row?.id && !aiLadderApplied) stageEtaMap.set(row.id, row.eta); });

    // ── 6. stop_order + isNextDelivery + writeBatch ─────────────────────────
    // OWNER RULE (Nov 30 2026): a pickup and a return/retry sitting at the SAME
    // location always order the PICKUP first. HERE sometimes puts the co-located
    // new stop ahead of its own pickup, which also moved isNextDelivery onto it.
    {
      const _isPickupRow = (st: any) => Boolean(st?.isPickup) && !st?.isInterStore;
      for (let i = 0; i < orderedStops.length; i++) {
        const st: any = orderedStops[i];
        if (_isPickupRow(st)) continue;
        const lat = Number(st?.lat); const lng = Number(st?.lng);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
        let pIdx = -1;
        for (let j = i + 1; j < orderedStops.length; j++) {
          const c: any = orderedStops[j];
          if (!_isPickupRow(c)) continue;
          if (Math.abs(Number(c.lat) - lat) < 1e-5 && Math.abs(Number(c.lng) - lng) < 1e-5) { pIdx = j; break; }
        }
        if (pIdx > i) {
          const [p] = orderedStops.splice(pIdx, 1);
          orderedStops.splice(i, 0, p);
        }
      }
    }

    const originalOrderIds = routeStops
      .slice().sort((a, b) => (Number(a.currentStopOrder) || 99999) - (Number(b.currentStopOrder) || 99999))
      .map((s) => String(s.id));
    const optimizedOrderIds = orderedStops.map((s) => String(s.id));
    const routeOrderChanged = preserveExistingOrder
      ? false
      : originalOrderIds.length !== optimizedOrderIds.length ||
        originalOrderIds.some((id, index) => id !== optimizedOrderIds[index]);

    // OWNER RULE (Dec 9 2026, CLIENT PARITY): an interstore stop is only kept out of
    // the next slot while a flag ALREADY EXISTS (that flag is honoured untouched). With
    // nothing flagged the optimizer decides, so whatever it sequenced first takes the
    // flag — interstore or not.
    const firstActiveInOrder = orderedStops[0] || null;
    // OWNER REPORT (Oct 30 2026, CLIENT PARITY): "many times today I've had to set
    // a stop as the next delivery again ... my isNextDelivery flag is gone." A
    // mid-route run with NO flag present resolved nextStopId to null, and the
    // writeBatch then stamped isNextDelivery:false on EVERY stop — the route ended
    // up with no next stop at all, and every later run reinforced it. Rule 3 is now
    // the same real fallback the client engine uses: promote the first ACCEPTED
    // active stop in the optimized order (interstore stops are candidates too) so a
    // route always keeps exactly one next stop. An existing flag still wins untouched.
    const _midRouteFallback = (() => {
      const pool = orderedStops;
      const accepted = pool.find((st) => String(st.status || '').toLowerCase() !== 'pending');
      return accepted?.id || pool[0]?.id || null;
    })();
    // OWNER RULE (Nov 30 2026): creating a Retry/Return must NOT reset the
    // driver's current next stop. When no explicit lock is supplied, keep the
    // stop that already carries isNextDelivery.
    const _existingNext = (orderedStops as any[]).find((st) =>
      st?.isNextDelivery === true || st?.currentIsNextDelivery === true) || null;
    const nextStopId = (explicitNextDeliveryId && !clearNextDeliveryLock ? explicitNextDeliveryId : null)
      || (!clearNextDeliveryLock && _existingNext ? _existingNext.id : null)
      || (clearNextDeliveryLock
        ? (firstActiveInOrder?.id || null)
        : (!routeInProgress ? (firstActiveInOrder?.id || null) : _midRouteFallback));

    // SHARED RULE (Nov 24 2026): co-located ids come from routeRules.coLocatedStopIds
    // so the server and the client generator can never disagree about which stop
    // of a cluster owns the arriving line.
    const sameCoordsAdjacentIds = coLocatedStopIds(orderedStops.map((st: any) => ({ id: st.id, lat: st.lat, lon: st.lng, address: st.address || st.patient_address || null })));

    const writeBatch = [];
    for (let i = 0; i < orderedStops.length; i++) {
      const stop = orderedStops[i];
      const newOrder = preserveExistingOrder ? (Number(stop.currentStopOrder) || (startOrder + i + 1)) : (startOrder + i + 1);
      const seg = sectionByStopId.get(stop.id) || null;
      const isNextStop = stop.id === nextStopId;
      // Cycling markers stay polyline-eligible even while pending (client
      // engine rule — markers are full route stops, never 'unaccepted').
      const isPending = stop.status === 'pending' && !stop.isCyclingMarker;
      const isPickupStop = stop.isPickup && !stop.isInterStore;
      // Co-located with the stop immediately before it in the route (multi-suite
      // building / duplicate address): shares that stop's line, draws none of its own.
      const isCoLocated = sameCoordsAdjacentIds.has(stop.id);
      const correctedStatus = isPickupStop && stop.status === 'in_transit' ? 'en_route' : undefined;
      const statusToWrite = correctedStatus || (stop.status === 'in_transit' ? 'in_transit' : undefined);
      const logicalDurationMinutes = typeof seg?.estimated_duration_minutes === 'number' ? seg.estimated_duration_minutes : null;
      const logicalDistanceKm = typeof seg?.estimated_distance_km === 'number' ? seg.estimated_distance_km : null;

      const updateData = {
        stop_order: newOrder,
        delivery_time_eta: stageEtaMap.get(stop.id) || null,
        ...(isNextStop ? { isNextDelivery: true } : { isNextDelivery: false }),
        // OWNER REPORT (Dec 2 2026): stops the owner set to cycling came back as driving (or
        // pedestrian under winter mode) after every optimize. legModeFor() is the ROUTING mode —
        // it substitutes pedestrian for bicycle in winter and car when the cycling loop is no
        // longer pending — so persisting it destroyed the driver's stored choice. The stored
        // mode is written instead, with the markers pinned exactly like the client engine
        // (start marker driven to, end marker cycled to).
        transport_mode: (() => {
          const _raw = String(stop.transportMode || '').toLowerCase();
          const _stored = ['driving', 'cycling', 'pedestrian'].includes(_raw) ? _raw : 'driving';
          if (stop.isCyclingMarker) {
            const _note = String(stop.deliveryNotes || '').toLowerCase();
            if (_note.includes('start')) return 'driving';
            if (_note.includes('end')) return 'cycling';
          }
          return _stored;
        })(),
        ...(statusToWrite ? { status: statusToWrite } : {}),
        travel_dist: isPending ? null : (logicalDistanceKm != null ? logicalDistanceKm : null),
        ...(!isPending && logicalDurationMinutes != null ? { estimated_duration_minutes: logicalDurationMinutes } : {}),
        ...(!isPending && logicalDurationMinutes == null && sameCoordsAdjacentIds.has(stop.id)
          ? { estimated_duration_minutes: SHARED_SAME_ADDRESS_MINUTES, estimated_distance_km: 0 } : {}),
        ...(!isPending && logicalDistanceKm != null ? { estimated_distance_km: logicalDistanceKm } : {}),
        // OWNER REQUEST (Nov 18 2026): co-located stops share ONE line into the
        // location (SHARED RULE routeRules.isCoLocatedStop / sameCoordsAdjacentIds
        // here). Only the FIRST stop of a cluster carries a polyline; a later stop
        // at the same point is CLEARED instead of keeping a degenerate stub, so two
        // markers at one door no longer draw two lines. The CURRENT leg keeps its
        // geometry (client parity: the first stop of a chain is never cleared).
        ...(!isPending && !isCoLocated && seg?.encoded_polyline ? { encoded_polyline: seg.encoded_polyline, polyline_from_order: newOrder } : {}),
        ...(isPending ? { encoded_polyline: null, polyline_from_order: null, estimated_distance_km: null, estimated_duration_minutes: null } : {}),
        ...(isCoLocated && !isNextStop ? { encoded_polyline: null, polyline_from_order: null, estimated_distance_km: null, estimated_duration_minutes: null } : {}),
        // OWNER REPORT (Nov 24 2026, client parity): a leg STAMPED with a different
        // stop_order was generated from a predecessor that is no longer this stop's
        // predecessor (the cycling end marker held an order-11 leg while sitting at
        // order 6, anchored at a pending stop). With no fresh usable segment the
        // stored geometry is cleared rather than drawn from the wrong origin. The
        // current leg is never cleared.
        ...(!isNextStop && (stop as any).polyline_from_order != null
          && Number((stop as any).polyline_from_order) !== Number(newOrder)
          && !seg?.encoded_polyline
          ? { encoded_polyline: null, polyline_from_order: null, estimated_distance_km: null, estimated_duration_minutes: null } : {}),
      };
      // OWNER DIRECTIVE (Oct 27 2026 evening): clear deviation_waypoints on
      // every ACTIVE non-next stop at polyline generation/commit time —
      // parity with the client engine's pre-generation clear. The next
      // stop keeps its waypoints (live driven path of the current leg).
      // PARITY + ADDRESS-EDIT PROTECTION (owner report Nov 19 2026):
      //  • an in_transit / en_route stop IS the current target by definition, so
      //    it keeps its vias exactly like the client engine's Nov 16 rule — the
      //    old `!isNextStop` test alone wiped the stop the driver was driving to
      //    whenever its next flag was momentarily unset;
      //  • a caller can also name stops that must keep their vias outright
      //    (correcting a patient's address on the active stop), passed as
      //    options.preserveDeviationStopIds.
      const _preserveVias: string[] = Array.isArray((options as any)?.preserveDeviationStopIds)
        ? ((options as any).preserveDeviationStopIds as any[]).map(String)
        : [];
      const _inHandStop = ['in_transit', 'en_route'].includes(String(stop.status || ''));
      if (!isNextStop && !_inHandStop && !_preserveVias.includes(String(stop.id)) && !stop.isCyclingMarker
        && ['pending', 'in_transit', 'en_route'].includes(String(stop.status || ''))
        && Array.isArray(stop.deviationWaypoints) && stop.deviationWaypoints.length > 0) {
        updateData.deviation_waypoints = [];
      }
      writeBatch.push({ id: stop.id, data: updateData });
    }

    // ── API-usage badge parity (owner report Oct 24 2026) ──────────────────
    // With serverSideOptimization armed, drag-reorders and manual reopts run
    // HERE/Google ON THE SERVER — the admin Google API usage badge showed ZERO
    // hits while polylines were in fact regenerating, making a working flow
    // look dead. Log the server-side calls to GoogleAPILog (same shape the
    // client generator logs) so the badge reflects server work. Best-effort:
    // never blocks the response.
    try {
      if (googleCalls > 0) {
        await base44.entities.GoogleAPILog.create({
          timestamp: new Date().toISOString(),
          api_type: 'Directions',
          purpose: `Server-side route optimization (Google Directions) — ${orderedStops.length} stop(s)`,
          function_name: 'rxServerRouteOptimizer',
          user_id: driverId || null,
          user_name: driverName || null,
          metadata: { provider: 'GOOGLE', source: 'server_optimizer', call_count: googleCalls },
        });
      }
      if (hereCalls > 0) {
        await base44.entities.GoogleAPILog.create({
          timestamp: new Date().toISOString(),
          api_type: 'Route Optimization (HERE)',
          purpose: `Server-side route optimization — findsequence2/router — ${orderedStops.length} stop(s)`,
          function_name: 'rxServerRouteOptimizer',
          user_id: driverId || null,
          user_name: driverName || null,
          metadata: { provider: 'HERE', source: 'server_optimizer', call_count: hereCalls },
        });
      }
      // Sequencing failure is never silent again: without this the only symptom
      // was "HERE shows zero calls" while Google showed the whole route (owner
      // report Nov 12 2026).
      if (seqFailure) {
        await base44.entities.GoogleAPILog.create({
          timestamp: new Date().toISOString(),
          api_type: 'Route Optimization (HERE)',
          purpose: `findsequence2 FAILED — ${String(seqFailure).slice(0, 300)}`,
          function_name: 'rxServerRouteOptimizer',
          user_id: driverId || null,
          user_name: driverName || null,
          metadata: { provider: 'HERE', source: 'server_optimizer', failed: true, call_count: 0, key_source: apiKey === Deno.env.get('HERE_API_KEY') ? 'env' : 'feature_slot' },
        });
      }
    } catch (_) { /* badge logging must never break the optimization */ }

    return Response.json({
      success: true,
      supported: true,
      driver_id: driverId,
      driver_name: driverName,
      delivery_date: deliveryDate,
      orderedDeliveryIds: optimizedOrderIds,
      optimizedCount: orderedStops.length,
      routeChanged: routeOrderChanged,
      usedFallbackOrdering,
      usedFallbackPolyline,
      // AI MODE ONLY (Dec 22 2026): what the own-history ladder calibration did
      // to this route's ETAs, so the client log shows the shift instead of the
      // owner having to trust it.
      aiLadder: aiLadderApplied,
      // AI MODE ONLY: what the model did to the ORDER (objective, estimated
      // before/after km and finish, seed used). Polylines, real distances and
      // durations in this same response still come from the provider pass.
      aiSequencing: aiSequenceInfo,
      // SINGLE POLYLINE PASS (owner directive Dec 14 2026): this run already
      // fetched every leg's geometry AND its per-leg durations (which feed the
      // ETA ladder below), so the client must NOT run its own full repolyline on
      // top of it. The client reads this flag and skips that second pass.
      polylines_drawn: sectionByStopId.size > 0,
      writeBatch,
      here_calls: hereCalls,
      google_calls: googleCalls,
      mixed_mode: mixedMode,
      elapsed_ms: Date.now() - startedAt,
    });
  } catch (error) {
    console.error('[rxServerRouteOptimizer] fatal:', error?.message || String(error));
    return Response.json({ success: true, supported: false, reason: `server_error: ${error?.message || 'unknown'}` });
  }
});
