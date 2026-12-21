// SINGLE RULE BASE (owner directive Oct 21 2026: 'one set of rules, two
// engines') — sequencing/window/polyline/dwell rules live in
// routeRules.js, shared verbatim with the SERVER engine
// (rxServerRouteOptimizer/entry.ts). Never re-implement a rule here.
import {
  parseTimeToMinutes,
  formatMinutesToTime,
  inheritedPickupWindowStart as sharedInheritedPickupWindowStart,
  enforceIspBeforeIsd as sharedEnforceIspBeforeIsd,
  enforcePickupBeforePendingDeliveries as sharedEnforcePickupBeforePending,
  enforceInHandBeforeItsPickup as sharedEnforceInHandBeforePickup,
  enforcePickupWindowOrder as sharedEnforcePickupWindowOrder,
  enforceCyclingBlock as sharedEnforceCyclingBlock,
  dwellMinutesForStop as sharedDwellMinutes,
  resolveSequenceSearch,
  hasPendingCyclingLoop,
  unitNumberMicroSort as sharedUnitNumberMicroSort,
  pickPolylineOrigin,
  polylineEndPoint,
  buildEtaChain as sharedBuildEtaChain,
  windowFloorMinutesOf as sharedWindowFloorMinutesOf,
  parseTimeToMinutes as sharedParseTimeToMinutes,
  coLocatedStopIds,
  seedNearestNeighborOrder as sharedSeedNearestNeighborOrder,
  floorMinutesAtNow as sharedFloorMinutesAtNow,
  pickupGateWindow,
  pickupWindowOrdersPickups,
  pickupFlexCloseMinutes,
} from '../../../base44/functions/rxServerRouteOptimizer/routeRules.js';
import { edmontonNowMinutes, edmontonNowHHmm, edmontonTodayKey, edmontonOffsetStringForWallDate } from './albertaTime';
import { getLegTravelMinutes, SAME_ADDRESS_TRAVEL_MINUTES } from './legTravelMinutes';
import { base44 } from '@/api/base44Client';
import { getInterStoreLocationSync, isInterStoreDelivery } from '@/components/utils/interStoreDisplayName';
import { generateRoutePolylines, decodeGooglePolyline } from '@/components/utils/routePolylineGenerator';
import { filterDeleted } from './deletedDeliveryRegistry';
import { getWinterModeSettings, winterAdjustedTravelMode } from '@/components/utils/winterModeSettings';
import { getPolylineRoutePrefs } from '@/components/utils/polylineRoutePrefs';
/**
 * clientRouteEngine.js
 *
 * Client-side route optimization + polyline generation engine.
 * Ports the core logic from backend functions `optimizeRemainingStops`,
 * `regenerateType1Polyline`, and `getHereDirections` into a single
 * framework-free module that runs in the browser.
 *
 * This eliminates the race condition where the backend optimizer reads
 * stale data before client-side writes have settled: the engine operates
 * on the fresh in-memory data that the device just wrote, then the caller
 * pushes the results to the backend DB for other viewers.
 *
 * Usage:
 *   const result = await optimizeRouteClientSide({
 *     deliveries, patients, stores, appUsers,
 *     driverId, deliveryDate, hereApiKey,
 *     currentLocation: { lat, lon },
 *     source: 'reoptimize_fab',
 *   });
 *   // result.orderedDeliveryIds, result.optimizedRoute, result.writeBatch
 */

// ─── Constants ───────────────────────────────────────────────────────────────

const FINISHED_STATUSES = ['completed', 'failed', 'cancelled'];
const ACTIVE_STATUSES = ['in_transit', 'en_route'];
const LAST_FINISHED_STOP_PROXIMITY_KM = 0.25;
const WEEKDAY_CODES = ['su', 'mo', 'tu', 'we', 'th', 'fr', 'sa'];

// ─── HERE API Usage Logger ───────────────────────────────────────────────────
// Best-effort: logs each HERE API hit to GoogleAPILog so the admin badge stays accurate.
// Never throws — logging failure must never block routing.

async function logHereApiCall({ apiType, purpose, source, driverId, userName, callCount = 1 }) {
  try {
    await base44.entities.GoogleAPILog.create({
      timestamp: new Date().toISOString(),
      api_type: apiType,
      purpose: purpose || apiType,
      function_name: source || 'clientRouteEngine',
      user_id: driverId || null,
      user_name: userName || null,
      metadata: {
        provider: 'HERE',
        source: source || 'client',
        call_count: callCount,
      },
    });
  } catch { /* best-effort */ }
}

// ─── Polyline codecs + multi-stop router ─────────────────────────────────────
// The HERE/Google polyline codecs, getMultiStopRouteHere, crowFliesSections,
// and the shared generateRoutePolylines helper now live in
// src/components/utils/routePolylineGenerator.js (imported at top of file).
// logHereApiCall stays here for the findsequence2 optimizer (callHereSequence).

// ─── Utility functions ───────────────────────────────────────────────────────

// Consolidated into geoUtils — identical math, single source of truth.
import { haversineKm } from './geoUtils';

// ── AN INTER-STORE LEG IS NEVER A PICKUP (owner report Dec 4 2026) ───────────
// "the route optimizer keeps optimizing an ISP from Beverly to Cromdale before
// all other stops even though I have another stop set as is next delivery then it
// places it just after the is next delivery stop even though it has a delivery
// start time of 1800 for the ISP then it places all the rest of my stops eta'd
// after the ISP."
// An ISP/ISD carries no patient_id, so every `!patient_id` pickup adapter in this
// engine read it as a PICKUP CONTAINER. The worst consequence was in the HERE
// constraint builder: a pickup with no window END is deliberately never gated
// ("pickups are never gated"), so the ISD's own 18:00 start was thrown away and
// HERE sequenced it purely by geography — landing it right after the next-flagged
// stop with the whole rest of the route ETA'd behind it. It also took a pickup's
// 15-minute service time and was registered as the pickup window for its stop_id.
// An inter-store leg is a real stop with its own window, so it is never a pickup.
const isInterStoreLegRecord = (d) => {
  if (!d) return false;
  if (isInterStoreDelivery(d.delivery_id)) return true;
  const notes = String(d.delivery_notes || '').toLowerCase();
  return notes.includes('interstore');
};
const isPickupRecord = (d) => !!d && !String(d.patient_id || '').trim() && !isInterStoreLegRecord(d);
const calculateCrowFliesDistance = (lat1, lng1, lat2, lng2) => haversineKm(lat1, lng1, lat2, lng2);

// parseTimeToMinutes / formatMinutesToTime now come from the shared rule base.

const normalizeTimeString = (timeStr, fallback = '00:00:00') => {
  if (!timeStr || typeof timeStr !== 'string') return fallback;
  const parts = timeStr.split(':');
  if (parts.length < 2) return fallback;
  return `${String(Number(parts[0]) || 0).padStart(2, '0')}:${String(Number(parts[1]) || 0).padStart(2, '0')}:${String(Number(parts[2]) || 0).padStart(2, '0')}`;
};

// THE DELIVERY'S OWN WINDOW IS AUTHORITATIVE (fixed Sep 30 2026, owner report).
// Previously the patient's stored time_window_start/end (a general standing
// preference on the Patient profile, e.g. "usually after 3pm") ALWAYS won over
// the delivery's own delivery_time_start/time_window_start — even when a
// dispatcher had explicitly edited THIS delivery's window for today (e.g. to
// 18:00). getEffectiveWindowStart kept reverting to the patient's stale 15:00
// default on every optimization pass, banding the stop into the SAME 2-hour
// window as much-earlier stops and permanently mis-sequencing it near the
// front of the route — no Start/manual-optimize/Accept-All action could fix
// it because each pass re-derived the same wrong window from the patient
// record. The delivery's own window (when set) now wins; the patient's
// default is only a FALLBACK for deliveries with no window of their own.
// OWNER RULE (Nov 25 2026): a stop TRANSFERRED to another date carries NO window
// of its own and must not inherit the patient's standing window either — the
// inherited 18:00 became the route's anchor, so the stop ETAd at 18:00 and every
// later stop was sequenced after it. Such a stop is sequenced purely by
// geography from the origin.
const _isTransferredOtherDate = (delivery) => {
  const ownBlank = !String(delivery?.delivery_time_start || '').trim();
  if (!ownBlank) return false;
  // OWNER RULE (Nov 26 2026): the guard follows the BLANK START, not the date.
  if (String(delivery?.delivery_notes || '').includes('Delivery Transferred')) return true;
  // OWNER RULE (Nov 26 2026, move-to-today): an IN-HAND stop (already on the
  // vehicle) with a blank start has no appointment promise left to honour, so it
  // must not take the patient window either. Without this, the first pass sorted
  // it on the patient's 18:00 and the later re-ETA to ~10:00 kept that position.
  return ['in_transit', 'en_route'].includes(String(delivery?.status || '').toLowerCase());
};

const getEffectiveWindowStart = (delivery, patient = null) => {
  if (_isTransferredOtherDate(delivery)) return null;
  const ownStart = delivery?.delivery_time_start || delivery?.time_window_start || null;
  if (ownStart) return ownStart;
  return patient?.time_window_start || null;
};

const getEffectiveWindowEnd = (delivery, patient = null) => {
  if (_isTransferredOtherDate(delivery)) return null;
  const ownEnd = delivery?.delivery_time_end || delivery?.time_window_end || null;
  if (ownEnd) return ownEnd;
  return patient?.time_window_end || null;
};

const isLateWindowStop = (windowStart, currentMinutes) => {
  const startMinutes = parseTimeToMinutes(windowStart);
  return Number.isFinite(startMinutes) && startMinutes > currentMinutes;
};

const getWeekdayCode = (dateStr) => {
  const [year, month, day] = String(dateStr).split('-').map(Number);
  const utcDate = new Date(Date.UTC(year, (month || 1) - 1, day || 1, 12, 0, 0));
  return WEEKDAY_CODES[utcDate.getUTCDay()];
};

const getTimeZoneOffset = (dateStr) => {
  // SHARED Alberta rule (albertaTime): permanent UTC-6 from Nov 1 2026. Intl
  // America/Denver still answers -7 there, which put every HERE departure and
  // access constraint an hour off after the fall-back.
  const [year, month, day] = String(dateStr).split('-').map(Number);
  return edmontonOffsetStringForWallDate(year || 2026, month || 1, day || 1);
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

const getEdmontonTodayDateString = () => edmontonTodayKey();

const isHistoricalRouteDate = (dateStr) => {
  if (!dateStr) return false;
  return String(dateStr) < getEdmontonTodayDateString();
};

export const getLatestFinishedDelivery = (deliveries) =>
  [...(deliveries || [])]
    .filter((d) => FINISHED_STATUSES.includes(d?.status))
    .sort((a, b) => {
      const aTime = new Date(a?.actual_delivery_time || a?.updated_date || a?.created_date || 0).getTime();
      const bTime = new Date(b?.actual_delivery_time || b?.updated_date || b?.created_date || 0).getTime();
      return bTime - aTime;
    })[0] || null;

// ─── Coordinate resolution ───────────────────────────────────────────────────

export const getDeliveryCoords = (delivery, patientMap, storeMap) => {
  if (!delivery) return null;
  if (delivery.is_cycling_marker) {
    const lat = Number(delivery.cycling_latitude);
    const lng = Number(delivery.cycling_longitude);
    if (Number.isFinite(lat) && Number.isFinite(lng) && lat !== 0 && lng !== 0) return { lat, lng };
    return null;
  }
  // InterStore stops (ISP/ISD) — resolve coords directly from the delivery_id.
  // The delivery_id encodes the phone number that identifies the InterStoreLocation.
  // ISP-{ts}-{fromPhone}-{toPhone} → getInterStoreLocationSync looks up fromPhone (source)
  // ISD-{ts}-{fromPhone}-{toPhone} → getInterStoreLocationSync looks up toPhone (destination)
  if (!delivery.patient_id && isInterStoreDelivery(delivery.delivery_id)) {
    const loc = getInterStoreLocationSync(delivery.delivery_id);
    const lat = Number(loc?.store_latitude);
    const lng = Number(loc?.store_longitude);
    if (Number.isFinite(lat) && Number.isFinite(lng) && lat !== 0 && lng !== 0) return { lat, lng };
  }
  if (delivery.patient_id) {
    const patient = patientMap.get(delivery.patient_id);
    if (patient?.latitude != null && patient?.longitude != null) return { lat: Number(patient.latitude), lng: Number(patient.longitude) };
    // OWNER REPORT (Dec 2 2026, w30): a PATIENT stop whose patient record is
    // missing from the local cache used to fall through to the STORE's
    // coordinates. Stop 12 (18524 77 Ave NW) then routed to the Callingwood
    // store - which is where Robert was parked at the cycling marker - so the
    // current leg came out 4 m long, the ETA read +1 minute, and the blue line
    // vanished. A patient stop with an unknown patient is UNMAPPABLE: return
    // null so every caller skips it or keeps its stored geometry, instead of
    // quietly re-addressing the stop to the store.
    return null;
  }
  const store = storeMap.get(delivery.store_id);
  if (store?.latitude != null && store?.longitude != null) return { lat: Number(store.latitude), lng: Number(store.longitude) };
  return null;
};

// ─── Polyline generation is handled by the shared generateRoutePolylines helper ──
// (src/components/utils/routePolylineGenerator.js). The main route path and
// _handleFutureRoute both call it so current/future polyline generation is
// identical — only ordering + leg origin differ between the paths.

// Delivery stops may be served up to this many minutes BEFORE their window
// opens (owner spec Nov 3 2026: windows "can sway about 30 minutes if need be to
// optimize better"). The CLOSE side is never widened by this.
const DELIVERY_EARLY_ARRIVAL_SWAY_MIN = 30;

// ─── HERE API: findsequence2 (waypoint sequencing) ────────────────────────────


// ── WINDOW BAND GUARD (owner report Nov 4 2026) ─────────────────────────────
// "Regardless of route type (fastest / shortest / best) time windows must still
// be accounted for. I tested all three and a stop with a 5:00 start window was
// optimizing BEFORE the Beverly 2:00-3:30 pickup and even before Londonderry
// 4:00-5:00."
// HERE is free to ignore/degrade the acc windows depending on the search mode it
// is given, and the client silently re-ran WITHOUT windows whenever a windowed
// attempt failed. Either way a late-window stop could jump ahead of an earlier
// gated one. This guard runs on the FINAL order of every route type and after
// every fallback: gated stops are bucketed into 90-minute bands from now, and
// the list is stably re-sorted by band. Geography is untouched inside a band, so
// a fully windowed HERE result (already ascending) comes back unchanged.
// WINDOW BAND GRACE (owner report Nov 9 2026): the guard was re-bucketing the
// whole route on a coarse 90-minute ladder, so two stops a few minutes apart
// across a band boundary (e.g. 13:55 and 14:00) counted as "inverted" and HERE's
// road-optimal order was overwritten for the sake of a few minutes. The owner
// reported the Start button "always optimizing the wrong order" for this reason.
// A genuine ladder violation is now only acted on when the earlier stop's window
// really is later by more than the 30-minute window sway the planner is allowed
// to trade — the Nov 4 case (a 5:00 PM stop ahead of a 2:00 PM one) is still
// corrected, a boundary artifact never is.
// ── WINDOW TIE SNAPPING (owner report Nov 9 2026) ──────────────────────────
// "Accepted four Londonderry stops and the far one got placed mid-route, then we
// drove back." Cause: each accepted stop inherits its pickup's start + 5 min, so
// siblings landed at 17:00 / 17:02 / 17:02 / 17:02 minutes and HERE treated the
// 2-minute ladder as a real constraint, breaking geography for a difference no
// patient asked for. Windows are now snapped DOWN to a 15-minute grid before they
// reach the engine, so stops minutes apart tie and road geometry decides. A real
// appointment (e.g. 09:39 promise) still keeps its order, and the 30-minute
// band guard above still corrects a genuine ladder violation.
const WINDOW_SNAP_MIN = 15;
const snapWindow = (value) => {
  if (value === null || value === undefined || value === '') return value;
  const m = parseTimeToMinutes(value);
  if (!Number.isFinite(m)) return value;
  return formatMinutesToTime(Math.floor(m / WINDOW_SNAP_MIN) * WINDOW_SNAP_MIN);
};
const WINDOW_BAND_GRACE_MIN = 30;
// A pickup may run up to this many minutes ahead of its own start window and
// keep the optimizer's ETA; beyond it the window start is used (owner rule
// Nov 27 2026).
const PICKUP_ETA_EARLY_GRACE_MIN = 60;
// ── PICKUP WINDOW RESCUE (client parity with the server, owner report Nov 30 2026) ──
// "Callingwood has a pickup window of 12 to 1 pm, yet four Hamptons stops with
// 1:30+ start times are sequenced first, forcing Callingwood to 14:35." A pickup
// whose window CLOSES before the ladder reaches it must move ahead of the stops
// whose floors are later than the pickup's own window start. Only the pickup
// moves, so its own pending stops stay behind it, and slot 0 (the pinned/started
// stop) never moves.
const rescueLatePickups = (stops, nowMin) => {
  if (!Array.isArray(stops) || stops.length < 3 || !Number.isFinite(nowMin)) return stops;
  const startOf = (st) => { const m = parseTimeToMinutes(st?.delivery?.delivery_time_start ?? st?.windowStartRaw ?? st?.windowStart ?? st?.delivery_time_start); return Number.isFinite(m) ? m : null; };
  // OWNER DIRECTIVE (Dec 14 2026): with active deliveries on the route a
  // pickup's appointment end is no longer a deadline, so the rescue must judge
  // against the same flexed close the sequencer was given; otherwise it drags
  // the pickup straight back ahead of the stops it is now allowed to follow.
  // Lazy on purpose: isPickupOf is declared below this line, so computing this
  // eagerly would hit the TDZ before the first call.
  const _rescueHasActiveDelivery = () => stops.some((st) => {
    const d = st?.delivery || st || {};
    if (isPickupOf(st) || d.is_cycling_marker) return false;
    return !!d.patient_id;
  });
  const endOf = (st) => {
    const m = parseTimeToMinutes(st?.delivery?.delivery_time_end ?? st?.windowEnd ?? st?.windowEndRaw ?? st?.delivery_time_end);
    if (_rescueHasActiveDelivery() && isPickupOf(st)) {
      const flexed = pickupFlexCloseMinutes({ startMin: startOf(st), endMin: Number.isFinite(m) ? m : null, hasActiveDelivery: true });
      return Number.isFinite(flexed) ? flexed : null;
    }
    return Number.isFinite(m) ? m : null;
  };
  const isPickupOf = (st) => st?.isPickup === true || st?.__isPickup === true || isPickupRecord(st?.delivery || st);
  // OWNER DIRECTIVE (Dec 15 2026): the rescue exists to keep several pickups
  // inside their windows in order. A lone pickup has no order to keep, so it is
  // never pulled forward out of its geographic slot either. Placed after
  // isPickupOf on purpose: it is a function-scope const, so reading it above
  // this line would throw before initialization.
  if (stops.filter((st) => isPickupOf(st)).length < 2) return stops;
  const svc = (st) => Math.round(Number(st?.delivery?.extra_time ?? st?.extraTime ?? (isPickupOf(st) ? 15 : 5)));
  const coordsOf = (st) => {
    const lat = Number(st?.delivery?.latitude ?? st?.lat); const lng = Number(st?.delivery?.longitude ?? st?.lng);
    return Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
  };
  const travel = (a, b) => {
    const ca = coordsOf(a); const cb = coordsOf(b);
    if (!ca || !cb) return 0;
    return Math.ceil((calculateCrowFliesDistance(ca.lat, ca.lng, cb.lat, cb.lng) / 40) * 60 * 1.3);
  };
  const arrivals = (o) => {
    const out = []; let t = nowMin;
    for (let i = 0; i < o.length; i += 1) { t += i === 0 ? 0 : travel(o[i - 1], o[i]); out[i] = t; t += svc(o[i]); }
    return out;
  };
  let order = stops.slice();
  let moved = false;
  for (let guard = 0; guard < order.length; guard += 1) {
    const arr = arrivals(order);
    const idx = order.findIndex((st, i) => i > 1 && isPickupOf(st) && Number.isFinite(endOf(st)) && arr[i] > endOf(st) - 2);
    if (idx < 0) break;
    const pk = order[idx];
    const pkStart = startOf(pk);
    let target = idx;
    while (target - 1 >= 1) {
      const prev = order[target - 1];
      const ps = startOf(prev);
      if (Number.isFinite(pkStart) && Number.isFinite(ps) && ps <= pkStart) break;
      target -= 1;
      const trial = order.slice(); trial.splice(idx, 1); trial.splice(target, 0, pk);
      if (arrivals(trial)[target] <= endOf(pk) - 2) break;
    }
    if (target === idx) break;
    const trial = order.slice(); trial.splice(idx, 1); trial.splice(target, 0, pk);
    order = trial; moved = true;
  }
  if (moved) console.warn('[clientRouteEngine] [PickupRescue] pulled a pickup ahead of later-floor stops so it lands inside its window');
  return order;
};

const enforceWindowBands = (stops, nowMin, clampPastToNow = false) => {
  if (!Array.isArray(stops) || stops.length < 2) return stops;
  const windowOf = (st) => {
    const m = parseTimeToMinutes(st?.windowStart);
    if (!Number.isFinite(m)) return null;
    // OWNER DIRECTIVE (Dec 14 2026): a start that has ALREADY PASSED is not a
    // floor, so it can neither band its stop ahead of a later one nor be moved by
    // the band pass. It used to collapse to NOW, which still ranked it.
    if (clampPastToNow && Number.isFinite(nowMin) && m < nowMin) return null;
    return m;
  };
  const bandOf = (st) => {
    const m = windowOf(st);
    if (!Number.isFinite(m)) return null; // no floor = never moves
    const base = Number.isFinite(nowMin) ? nowMin : m;
    return Math.max(0, Math.floor((m - base) / 90));
  };
  const keyed = stops.map((st, i) => ({ st, i, b: bandOf(st), w: windowOf(st) }));
  const inverted = keyed.some((a, idx) => Number.isFinite(a.b) && keyed.slice(idx + 1).some((b) =>
    Number.isFinite(b.b)
    && b.b < a.b
    && (a.w - b.w) > WINDOW_BAND_GRACE_MIN
  ));
  if (!inverted) return stops;
  // Only the floored stops trade places; a stop with no floor keeps its slot.
  const floored = keyed.filter((x) => Number.isFinite(x.b));
  const sorted = [...floored].sort((a, b) => a.b - b.b || a.i - b.i);
  const out = stops.slice();
  floored.forEach((slot, k) => { out[slot.i] = sorted[k].st; });
  console.warn(`🍞 [WindowBands] real window-ladder violation (>${WINDOW_BAND_GRACE_MIN} min) — re-banding ${floored.length} floored stop(s) in place`);
  return out;
};

// ─── START IS A FLOOR, NOT AN APPOINTMENT (owner rule Nov 26 2026) ──────────
// "The route optimizer is using the delivery start times as an absolute time,
// not 'can be done after that time'." A stop whose window has not opened yet
// (Londonderry pickup, 16:00-18:00) is parked at the front of the route as soon
// as the other stops carry no constraint, so the driver idles at the store until
// the window opens while stops he could serve on the way wait behind it.
// This pass rotates such a stop DOWN past the stops that are servable now, only
// as far as the idle time it removes and only while it still lands inside its
// own window (start = earliest, end = deadline). Legs for any new pair fall back
// to a crow-flies estimate; the polyline pass rebuilds real geometry and ETAs.
const OPEN_WAIT_MIN = 8;

export function fillUnopenedWindowWait(stops, legs, nowMin) {
  if (!Array.isArray(stops) || stops.length < 2) return { stops, legs };
  const now = Number.isFinite(nowMin) ? nowMin : null;
  if (now == null) return { stops, legs };
  const idOf = (st) => String(st?.delivery?.stop_id || st?.delivery?.delivery_id || st?.delivery?.id || '');
  const svc = (st) => Math.round(Number(st?.delivery?.extra_time || (st?.isPickup ? 15 : 5)));
  const travelMin = (a, b) => (a && b && Number.isFinite(a.lat) && Number.isFinite(b.lat))
    ? Math.ceil((calculateCrowFliesDistance(a.lat, a.lng, b.lat, b.lng) / 40) * 60 * 1.3) : 0;
  const startOf = (st) => parseTimeToMinutes(st?.windowStart);
  const endOf = (st) => parseTimeToMinutes(st?.windowEnd);
  const servableNow = (st) => {
    const s = startOf(st);
    return !Number.isFinite(s) || s <= now + 1;
  };
  // OWNER FIX (Nov 30 2026): a start is a FLOOR, so "can this stop be served
  // before the unopened stop we are moving it past" is the real question — not
  // "can it be served right now". A pickup-derived floor (09:20) is NOT
  // servable at 00:36 yet, which blocked every fill and left one 11:30 stop
  // holding the whole tail behind it.
  // OWNER RULE (Dec 1 2026): a stop may only fill a wait if its floor is
  // STRICTLY EARLIER than the not-yet-open stop it moves past. Equal floors are
  // a tie the SEQUENCER owns ("deliver on or after" floors are not
  // appointments), so rotating equals is a post-sequencing re-sort that
  // unsequences the route. Proof: three 18:00 stops sequenced as 34-37-36-35
  // came back as 34-36-35-37 (about 6 km of backtracking) purely because 37 was
  // "unopened" and the other two were "servable before" it.
  const servableBefore = (st, limitMin) => {
    const s = startOf(st);
    if (!Number.isFinite(s)) return true;
    if (!Number.isFinite(limitMin)) return s <= now + 1;
    return s <= limitMin - 1;
  };
  // Only stops that owe nothing to a pickup can be pulled forward: a pickup or
  // an in-hand stop. A pending delivery stays behind its own store pickup.
  // OWNER RULE (Nov 30 2026): a PENDING delivery may also fill the wait — it
  // just has to stay behind its own pickup. Before this, every pending stop
  // piled up behind a single pending stop that happened to carry a later
  // window start (Melissa Goberdhan 11:30), because pending stops could never
  // move and the unopened stop's floor dragged the whole tail with it.
  const pickupIdOf = (st) => String(st?.delivery?.puid || st?.delivery?.stop_id || '');
  const pickupIdxOf = (st) => {
    const pid = pickupIdOf(st);
    if (!pid) return -1;
    for (let k = 0; k < order.length; k += 1) {
      const cand = order[k];
      if (!cand) continue;
      const cd = cand.delivery || {};
      if ((cand.isPickup === true || isPickupRecord(cd)) && String(cd.stop_id || cd.puid || '') === pid) return k;
    }
    return -1;
  };
  const freeToMove = (st, windowedPos) => {
    if (!st) return false;
    const d = st.delivery || {};
    if (st.isPickup === true || isPickupRecord(d)) return true;
    const status = String(d.status || '').toLowerCase();
    if (['en_route', 'in_transit'].includes(status)) return true;
    if (status === 'pending') {
      const pIdx = pickupIdxOf(st);
      // Its pickup must already be ahead of the unopened stop we are moving past.
      return pIdx >= 0 && pIdx < windowedPos;
    }
    return false;
  };

  // HERE's own duration is reused whenever a pair survives the reorder; a new
  // pair gets a crow-flies estimate. The polyline pass rebuilds real geometry
  // and ETAs from the road, so this only has to be sane, not exact.
  const pairSec = new Map();
  for (let i = 0; i < stops.length; i += 1) {
    pairSec.set(`${i === 0 ? 'origin' : idOf(stops[i - 1])}|${idOf(stops[i])}`, Math.max(0, Number(legs?.[i]?.duration || 0)));
  }
  const buildLegs = (order) => order.map((st, i) => {
    const from = i === 0 ? null : order[i - 1];
    const key = `${from ? idOf(from) : 'origin'}|${idOf(st)}`;
    if (pairSec.has(key)) return { duration: pairSec.get(key), distance: Number(legs?.[i]?.distance || 0) };
    if (!from) {
      // No origin coords here — the original first leg is the best proxy for
      // "get to the route from where the driver is".
      const first = Math.max(0, Number(legs?.[0]?.duration || 0));
      return { duration: first, distance: Number(legs?.[0]?.distance || 0) };
    }
    return {
      duration: travelMin(from, st) * 60,
      distance: calculateCrowFliesDistance(from.lat, from.lng, st.lat, st.lng) * 1000,
    };
  });
  const arrivalsOf = (order, legsArr) => {
    const out = [];
    let t = now;
    for (let i = 0; i < order.length; i += 1) {
      t += Math.round(Math.max(0, Number(legsArr?.[i]?.duration || 0)) / 60);
      out[i] = t;
      t += svc(order[i]);
    }
    return out;
  };

  let order = stops.slice();
  let curLegs = buildLegs(order);
  let arr = arrivalsOf(order, curLegs);
  let changed = false;

  for (let i = 0; i < order.length - 1; i += 1) {
    const ws = startOf(order[i]);
    if (!Number.isFinite(ws) || ws <= now + 1) continue; // already open — nothing to fill
    if (!(ws - arr[i] >= OPEN_WAIT_MIN)) continue; // no meaningful idle
    const we = endOf(order[i]);
    const label = idOf(order[i]);
    let pos = i;
    let moved = 0;
    // Pull each following stop that can be served right now in front of it, as
    // long as the windowed stop still lands inside its own window.
    while (pos + 1 < order.length) {
      const nxt = order[pos + 1];
      if (!servableBefore(nxt, ws) || !freeToMove(nxt, pos)) break;
      const trial = order.slice();
      const [self] = trial.splice(pos, 1);
      trial.splice(pos + 1, 0, self);
      const trialLegs = buildLegs(trial);
      const trialArr = arrivalsOf(trial, trialLegs);
      const landed = trialArr[pos + 1];
      if (Number.isFinite(we) && landed > we - 2) break; // would miss the deadline
      order = trial;
      curLegs = trialLegs;
      arr = trialArr;
      pos += 1;
      moved += 1;
      changed = true;
      if (landed >= ws - 5) break; // the wait is filled — stop pulling stops forward
    }
    if (moved > 0) {
      console.warn(`🍞 [StartFloor] ${label} opens ${Math.floor(ws / 60)}:${String(ws % 60).padStart(2, '0')} — ${moved} stop(s) that are servable now moved ahead of it instead of idling`);
      i = pos;
    }
  }
  if (!changed) return { stops, legs };
  return { stops: order, legs: curLegs };
}

async function callHereSequence({ sequenceStart, stopsToSequence, resolvedHomePosition, hereApiKey, hereTransportMode, deliveryDate, currentLocalTime, currentMinutes, includeTimeWindows, windowSway = 0, driverId = null, userName = null }) {
  const params = new URLSearchParams();
  params.set('apiKey', hereApiKey);
  params.set('departure', buildLocalIso(deliveryDate, currentLocalTime || formatMinutesToTime(currentMinutes)));
  // OWNER REQUEST (Oct 30 2026): the Fastest / Shortest / Best preference used
  // to change ONLY the polyline geometry — the sequencing was hardcoded to
  // fastest + improveFor=time, so the stop ORDER was identical whichever
  // preference was active. A different road between the same two stops barely
  // moves the total, which is why the setting felt cosmetic. The preference now
  // drives the SEQUENCE SEARCH itself:
  //   fastest  → mode=fastest, improveFor=time     (quickest total drive)
  //   shortest → mode=shortest, improveFor=distance (fewest total km)
  //   best     → mode=fastest, improveFor=quality  (HERE's own recommendation,
  //                                                 the balanced default)
  // Traffic awareness still only adds the traffic flag to the FASTEST modes —
  // HERE's shortest mode does not support traffic weighting, so it is omitted
  // there rather than silently degrading the request.
  // The mapping itself lives in the SHARED rule base so the server engine can
  // never drift from it (owner directive Oct 30 2026).
  const _prefs = getPolylineRoutePrefs();
  const _search = resolveSequenceSearch({
    routePreference: _prefs?.routePreference,
    trafficAware: _prefs?.trafficAware,
    transportMode: hereTransportMode,
  });
  const _pref = _search.preference;
  const _traffic = _search.traffic;
  params.set('mode', _search.mode);
  params.set('improveFor', _search.improveFor);
  params.set('start', `driverStart;${sequenceStart.lat},${sequenceStart.lng}`);
  if (resolvedHomePosition) {
    params.set('end', `driverHome;${resolvedHomePosition.lat},${resolvedHomePosition.lng}`);
  }

  // SUPERSEDED (owner report Nov 30 2026, server parity): the old single shift
  // offset moved every expired window FORWARD by (now - earliest expired start), so
  // a 10:28 start became 13:09 and past-window stops sorted after later windows.
  // A past start is a floor already met: clamp to now (see below).

  // OWNER DIRECTIVE (Dec 14 2026): pickup windows only order the pickups; they
  // stop being appointment times the moment the driver has real deliveries on
  // the route. That switch is per-route, so resolve it once here.
  const _hasActiveDelivery = stopsToSequence.some((s) => {
    const d = s?.delivery || {};
    if (s?.isPickup === true || d.is_cycling_marker) return false;
    return !!d.patient_id;
  });

  // OWNER DIRECTIVE (Dec 15 2026): a pickup window only orders the pickups
  // among themselves, so with a single active pickup it must not constrain the
  // sequence at all. Robert added one Hamptons PM pickup (16:30-17:00) and the
  // optimizer parked it in the middle of his remaining stops with backtracking
  // around it; once he widened the window by hand it sequenced correctly, which
  // is the proof the window (not geography) was driving it.
  const _activePickupCount = stopsToSequence.filter((s) => s?.isPickup === true || s?.delivery?.is_pickup === true).length;
  const _pickupOrdersPickups = pickupWindowOrdersPickups(_activePickupCount);

  const _gatedSummary = [];
  stopsToSequence.forEach((stop, index) => {
    const segments = [`${stop.delivery.stop_id || stop.delivery.delivery_id || stop.delivery.id};${stop.lat},${stop.lng}`];
    if (includeTimeWindows) {
      // ── OWNER SPEC (Nov 3 2026): give HERE the REAL windows ─────────────
      // "we are basically supposed to use the time windows as gates for
      // ordering meaning deliveries must be done after the delivery start
      // time anytime after the delivery start time and if there is a delivery
      // end time the optimizer should be able to place that stop anywhere
      // prior to that end time" + "most delivery and time windows can sway
      // about 30 minutes if need be to optimize better" + "delivery start
      // time windows in the past can be adjusted to be current time for the
      // optimizer in order to help potentially optimize those stops".
      //
      // So: BOTH sides go out as one acc window, starts that already passed are
      // clamped to now (an old stop stays optimizable instead of frozen at the
      // back), and each side is widened by WINDOW_SWAY_MINUTES.
      //
      // PICKUPS ARE NEVER GATED. A pickup's window is written as "5 minutes
      // after the accept time", i.e. it is open the moment it exists — sending
      // it made HERE treat the whole trip as an appointment and park it at the
      // end of the route regardless of geography (owner report Nov 3 2026).
      // The store's own delivery_time_start is not a customer promise.
      const WINDOW_SWAY_MINUTES = windowSway;
      const isPickupStop = stop.isPickup === true || stop.delivery?.is_pickup === true;
      // OWNER REPORT (Nov 4 2026): "neither optimizer puts Juanita before the
      // Beverly and Londonderry pickups; the server does Londonderry before
      // Beverly, the client the reverse." Cause: NO pickup was ever gated, so
      // store pickups with genuine windows (Beverly 14:00-15:30, Londonderry
      // 16:00-17:00) floated and fell to a pure distance tie-break, which the
      // two engines break differently. A pickup that carries a real window END
      // is a scheduled collection and now gates exactly like a delivery; the
      // auto "5 min after accept" stamps (start only, no end) still never gate.
      const _pickupHasRealWindow = isPickupStop &&
        parseTimeToMinutes(stop.windowEnd) > 0;
      // A LONE pickup is never gated, real window or not: its window has nothing
      // to order, so gating it only pins it against geography.
      if (!isPickupStop || (_pickupHasRealWindow && _pickupOrdersPickups)) {
        const nowMin = Number.isFinite(currentMinutes) ? currentMinutes : parseTimeToMinutes(currentLocalTime || '');
        let openMin = parseTimeToMinutes(stop.windowStart);
        // PAST START IS NOT A FLOOR AT ALL (owner directive Dec 14 2026): "if the
        // current time is beyond the delivery start time of any stop that delivery
        // start time should not be enforced 100%". It used to clamp to now, which
        // still handed HERE a floor and let the floor guard pin the stop to the
        // front of the route; now the start is simply dropped and the stop is
        // placed by geography. A future end still ships as the deadline.
        if (Number.isFinite(openMin) && Number.isFinite(nowMin) && openMin < nowMin) {
          openMin = null;
        }
        // OWNER SPEC (Nov 3 2026): "most delivery and time windows can sway about
        // 30 minutes if need be to optimize better". The sway ladder only ever ran
        // AFTER HERE rejected a request, so an accepted first attempt always sent
        // EXACT start gates and a nearby "not before 13:30" stop could only be
        // served by WAITING. HERE then deferred it and the driver backtracked.
        // Measured on Robert's own route Dec 21 2026: Rajan Talwar (opens 13:30,
        // 2 km from where he already was) was sequenced after Care Pro's (9.8 km
        // east) and Beverly (11.6 km north-east), so he drove 17.7 km back south
        // and then 18.4 km north again: 96 km of straight-line driving where the
        // same stops and windows fit in 59.5 km. The OPEN side now always carries
        // at least 30 minutes of early leeway; the CLOSE side keeps the ladder's
        // sway so a real deadline stays exact.
        const _earlySway = Math.max(WINDOW_SWAY_MINUTES, DELIVERY_EARLY_ARRIVAL_SWAY_MIN);
        if (Number.isFinite(openMin)) openMin = Math.max(0, openMin - _earlySway);
        let closeMin = parseTimeToMinutes(stop.windowEnd);
        if (Number.isFinite(closeMin)) closeMin = Math.min(23 * 60 + 59, closeMin + WINDOW_SWAY_MINUTES);
        // OWNER REPORT (Nov 4 2026): a store pickup is a "not before" collection
        // appointment, never a deadline. Handing HERE a close side for a pickup
        // makes Beverly (14:00-15:30) and Londonderry (16:00-17:00) overlap once
        // sway is applied, and HERE then picks freely — Londonderry first. Gate
        // the START only: Beverly must open at 14:00, Londonderry at 16:00, and
        // the ascending order is forced while geography stays free.
        // ── A REAL COLLECTION WINDOW GATES BOTH SIDES (owner report Dec 4 2026)
        // "it's having issues trying to decide whether or not to put deliveries
        // with 6:00 p.m. start times ahead of a pickup that has a Time window that
        // ends at 5:30 ... it wants me to go all the way to the West End and South
        // Side before coming all the way back to the north side to do
        // londonderry."
        // The Nov 4 rule (pickups gate on their START only) fixed a pickup with an
        // auto "5 min after accept" stamp being parked at the end of the day, but
        // it also threw away the END of a REAL window: a 17:30-18:30 collection
        // reached HERE as "not before 17:30" with no deadline at all, so nothing
        // pushed it ahead of 18:00 starts across town. HERE was free to loop the
        // West End and South Side first and come back north afterwards (one
        // pickup was sequenced at 20:05 against an 18:30 close), and every run
        // flipped the tie between "pickup that closes at 17:30" and "delivery that
        // opens at 18:00". A real window is a scheduled collection: gate BOTH
        // sides, with a small 5-minute outward sway so two consecutive pickup
        // windows can never overlap (Beverly 14:00-15:30, Londonderry 16:00-17:00
        // stays strictly ascending). A start-only stamp and a window that has
        // already closed still gate on the start alone, exactly as before.
        if (isPickupStop) {
          const _pkStartRaw = parseTimeToMinutes(stop.windowStart);
          const _pkEndRaw = parseTimeToMinutes(stop.windowEnd);
          // Fixed small sway, not the ladder's: a collection window is a real
          // promise, and a generous close keeps one late arrival from making the
          // whole request infeasible (each rejection costs a HERE call). +10 on
          // the close and -5 on the open cannot overlap the next store's window
          // (Beverly closes 15:40, Londonderry opens 15:55) and still lands the
          // pickup strictly before any 18:00 start.
          // OWNER DIRECTIVE (Dec 14 2026): "it's the start time for a pickup
          // that should be static with a little bit of leeway for early
          // arrival ... a pickups delivery end time is flexible". With active
          // deliveries on the route the store window only ORDERS the pickups
          // (enforcePickupWindowOrder guarantees the ascending order), so the
          // close is derived from the pickup's own start instead of the store's
          // appointment end. That is what frees the sequencer to run the short
          // loop instead of backtracking to protect a 15:30 close. On a
          // pickups-only route the real end still gates both sides.
          const _pkGate = pickupGateWindow({
            startMin: _pkStartRaw,
            endMin: _pkEndRaw,
            nowMin,
            hasActiveDelivery: _hasActiveDelivery,
          });
          openMin = _pkGate.openMin;
          closeMin = _pkGate.closeMin;
        }
        // An open side that is at/after the close side is an impossible window;
        // sending it to HERE parks the stop at the end of the route (owner report
        // Nov 25 2026). Keep the deadline, drop the bogus start.
        if (Number.isFinite(openMin) && Number.isFinite(closeMin) && openMin >= closeMin) {
          openMin = null;
        }
        const accessConstraint = buildAccessConstraint(
          deliveryDate,
          Number.isFinite(openMin) ? formatMinutesToTime(openMin) : null,
          Number.isFinite(closeMin) ? formatMinutesToTime(closeMin) : null,
        );
        _gatedSummary.push(`${String(stop.delivery.stop_id || stop.delivery.id).slice(-3)}:${Number.isFinite(openMin) ? formatMinutesToTime(openMin) : '-'}/${Number.isFinite(closeMin) ? formatMinutesToTime(closeMin) : '-'}`);
        if (accessConstraint) segments.push(accessConstraint);
      }
    }
    segments.push(`st:${Math.round((stop.delivery.extra_time || (stop.isPickup ? 15 : 5)) * 60)}`);
    params.set(`destination${index + 1}`, segments.join(';'));
  });

  if (includeTimeWindows) {
    // console.log is stripped from release builds, so the gates that actually
    // reached HERE were invisible when a route came back badly ordered.
    console.warn(`[HereGate] sway=±${windowSway} ${_gatedSummary.join(' ')}`);
  }
  const response = await fetch(`https://wps.hereapi.com/v8/findsequence2?${params.toString()}`, {
    signal: AbortSignal.timeout(25000)
  });
  console.log(`🌐 [HERE findsequence2] URL params:`, Object.fromEntries(params.entries()));
  logHereApiCall({ apiType: 'Route Optimization (HERE)', purpose: `findsequence2 — ${stopsToSequence.length} stop(s), mode=${_pref}${_pref !== 'shortest' ? `, traffic=${_traffic ? 'on' : 'off'}` : ''}`, source: 'callHereSequence', driverId, userName }).catch(() => {});
  const data = await response.json().catch(() => null);
  return { response, data, includeTimeWindows };
}

// ─── ETA calculation ─────────────────────────────────────────────────────────


// ─── CLOSING-LOOP REPAIR (owner report Dec 21 2026, shipped w500) ────────────
// "what about these stops near where I am it's like back around in circles"
//
// HERE sequences the whole day toward its home anchor, so a tight cluster can
// come back as a CLOSED loop that ends next door to where it started. Measured
// on Robert's live 12:49 route: #16 Tracy Romanchuk sat 480 m from #12 Stacy
// Rowe but came four stops later, so the six stops around him drove 17.2 km
// against 16.1 km for the same stops in the order 11,12,16,13,14,15 - the loop
// closed on itself and he passed the stop he had just finished.
//
// A stop may only move when it has NO live deadline (a deadline still owns its
// place), a move is accepted only when it STRICTLY shortens the straight-line
// path, and the pass is bounded to three rounds so it can never oscillate.
const repairClosingLoops = (stops, origin, currentMinutes) => {
  const list = Array.isArray(stops) ? [...stops] : [];
  if (list.length < 4 || !origin) return { stops: list, moved: 0 };
  // A route that is already rolling keeps its order: the driver is mid-loop and
  // the stops ahead of him are in transit, so reshaping them would send him back
  // over ground he has covered. This pass is for sequencing, not for a live route.
  const _rolling = list.some((st) => ['in_transit', 'en_route'].includes(String(st?.delivery?.status || '').toLowerCase()));
  if (_rolling) return { stops: list, moved: 0 };
  const nowMin = Number.isFinite(currentMinutes) ? currentMinutes : 0;
  // Only a stop whose window is open right now may move. A future start is a
  // floor and a future close is a deadline, and this pass has no ETAs, so a
  // gated stop is never a candidate in either direction.
  const isFree = (st) => {
    const startMin = parseTimeToMinutes(st?.windowStart);
    const endMin = parseTimeToMinutes(st?.windowEnd);
    const startOpen = !Number.isFinite(startMin) || startMin <= nowMin;
    const noFutureDeadline = !Number.isFinite(endMin) || endMin <= nowMin + 20;
    return startOpen && noFutureDeadline;
  };
  const totalKm = (arr) => {
    let total = 0;
    let prev = origin;
    for (const st of arr) {
      const lat = Number(st?.lat);
      const lng = Number(st?.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) return Infinity;
      total += calculateCrowFliesDistance(prev.lat, prev.lng, lat, lng);
      prev = { lat, lng };
    }
    return total;
  };
  let best = totalKm(list);
  if (!Number.isFinite(best)) return { stops: list, moved: 0 };
  let moved = 0;
  // BOTH moves, best-improvement, repeated to a local optimum: reversing a run
  // of free stops (true 2-opt) and relocating one stop. Relocation alone got
  // stuck at 99.5 km on Robert's cluster where reversing to 13,14,15,16,12,11
  // reaches 95.8 km, so a single-move pass leaves real distance behind.
  for (let pass = 0; pass < 12; pass += 1) {
    let bestCand = null;
    let bestKm = best;
    for (let i = 0; i < list.length - 1; i += 1) {
      if (!isFree(list[i])) continue;
      for (let j = i + 1; j < list.length; j += 1) {
        if (!isFree(list[j])) continue;
        // Reverse i..j (only legal when every stop inside it is free too).
        let spanFree = true;
        for (let k = i; k <= j; k += 1) { if (!isFree(list[k])) { spanFree = false; break; } }
        if (spanFree) {
          const rev = [...list.slice(0, i), ...list.slice(i, j + 1).reverse(), ...list.slice(j + 1)];
          const revKm = totalKm(rev);
          if (revKm < bestKm - 0.05) { bestKm = revKm; bestCand = rev; }
        }
        // Relocate j to i.
        const cand = [...list];
        const [item] = cand.splice(j, 1);
        cand.splice(i, 0, item);
        const km = totalKm(cand);
        if (km < bestKm - 0.05) { bestKm = km; bestCand = cand; }
      }
    }
    if (!bestCand) break;
    list.length = 0;
    list.push(...bestCand);
    best = bestKm;
    moved += 1;
  }
  return { stops: list, moved };
};

// ─── Main engine: optimizeRouteClientSide ────────────────────────────────────

/**
 * Client-side route optimization + polyline generation.
 *
 * @param {Object} params
 * @param {Array}  params.deliveries - All deliveries for driver+date (from local state)
 * @param {Array}  params.patients - Patient records (from local state)
 * @param {Array}  params.stores - Store records (from local state)
 * @param {Array}  params.appUsers - AppUser records (for driver GPS/home/travel mode)
 * @param {string} params.driverId
 * @param {string} params.deliveryDate - YYYY-MM-DD
 * @param {string} params.hereApiKey
 * @param {Object} [params.currentLocation] - DEPRECATED/IGNORED. Polyline origin is
 *   always the most recent completed stop (or the driver's home when none completed),
 *   never the driver's live GPS. Kept in the signature for backward compatibility only.
 * @param {string} [params.source] - Label for logging
 * @param {boolean} [params.preserveExistingOrder=false]
 * @param {boolean} [params.cyclingSegmentOnly=false]
 * @param {Object} [params.cyclingOrigin]
 * @param {Object} [params.cyclingDestination]
 * @param {string[]} [params.cyclingStopIds]
 * @param {boolean} [params.drivingSegmentOnly=false]
 * @param {Object} [params.drivingOrigin]
 * @param {string[]} [params.excludeStopIds]
 * @param {number} [params.startingStopOrder]
 * @returns {Promise<Object>} { success, orderedDeliveryIds, optimizedRoute, writeBatch, usedFallbackOrdering, usedTimeWindows, locationSource }
 */
export async function optimizeRouteClientSide({
  deliveries,
  patients = [],
  stores = [],
  appUsers = [],
  driverId,
  deliveryDate,
  hereApiKey,
  currentLocation = null,
  source = 'client_engine',
  preserveExistingOrder = false,
  forceRegenerate = false,    // OWNER REQUEST (Oct 15 2026): Quick Route Adjustments
                              // Regenerate — ALL remaining stops must get fresh polylines
                              // even when no stop changed order. Bypasses every
                              // order-unchanged / leg-reuse skip downstream.
  cyclingSegmentOnly = false,
  cyclingOrigin = null,
  cyclingDestination = null,
  cyclingStopIds = [],
  drivingSegmentOnly = false,
  drivingOrigin = null,
  excludeStopIds = [],
  startingStopOrder = null,
  polylineProvider = 'here',
  polylineApiKey = null,
  clearNextDeliveryLock = false,
  includePendingPolylines = false,
  sequenceActiveOnly = false,
  // OWNER RULE (Nov 30 2026): ONLY the Accept All path may write delivery start
  // times onto pending stops. Every other run floors a blank start IN MEMORY.
  allowPendingStartWrite = false,
  // Stop ids whose deviation_waypoints must survive this run untouched (owner
  // report Nov 19 2026: correcting a patient's address on the in-transit stop
  // wiped the driven path). Callers pass the stops the driver is already
  // travelling to; the pre-generation clear skips them.
  preserveDeviationStopIds = [],
  // While the driver is on break / off duty the next flag is deliberately empty
  // (owner rule Nov 27 2026) — this run must not promote a fallback next stop.
  suppressNextFlagPromotion = false,
  // ── ONE DRAW PASS PER OPTIMIZATION (owner report Dec 17 2026 16:52) ────────
  // "After accepting 5 new stops at Londonderry it went from 272 & 64 to 276 &
  // 66. Here did only 2 calls and google did 4. That's 2 google calls too many."
  // The engine's own geometry passes and the coordinator's full repolyline repair
  // were BOTH drawing the same route: the engine drew the legs it could see
  // (a partial chain that still had the freshly accepted stops pending), then the
  // repair drew the complete set, so every optimization cost 4 Google calls
  // instead of 2 (1 drive + 1 loop). The coordinator now owns the drawing and
  // passes deferPolylinePasses, so the repair's single recorded-first pass is the
  // only one that reaches the provider. Sequencing, stop_order, ETAs and
  // travel_dist are unaffected — they never came from these passes.
  deferPolylinePasses = false,
}) {
  if (!driverId || !deliveryDate) {
    return { success: false, error: 'Missing driverId or deliveryDate' };
  }
  if (!hereApiKey) {
    return { success: false, error: 'Missing HERE API key' };
  }

  // When the caller draws the geometry itself (see deferPolylinePasses), every
  // polyline pass below becomes a no-op returning an empty Map — the same shape
  // the real generator returns, so no call site needs to change.
  const _polylinePass = deferPolylinePasses
    ? (async () => new Map())
    : generateRoutePolylines;

  // NOTE: The setTimeout(0) yield that was here has been REMOVED.
  // It was causing a 500ms-5s delay because setTimeout(0) is a MACROTASK — it waits
  // behind ALL pending React useEffect hooks (map recalculation, polyline rebuilds,
  // stats refresh) that were scheduled by the setDeliveries call in the blocking path.
  // Without this yield, the engine's synchronous work (100-300ms: building Maps,
  // filtering, resolving coords) runs in the microtask, then 'await fetch()' for
  // the HERE API yields the main thread. useEffect hooks run WHILE the HERE API
  // call is in flight (1-5s network round-trip), saving the full useEffect delay.
  // The 'Page Unresponsive' dialog threshold is 5-10s — well above the 300ms sync work.
  // The browser paints the optimistic UI when the microtask queue drains (after sync
  // work, before the HERE API response arrives).

  // Owner report Oct 30 2026 (Sharuk, deleted stop still in the current leg):
  // a deleted delivery could survive in a stale array and be sequenced, painted
  // or used as an anchor. The deleted-delivery registry is authoritative.
  const allDeliveries = filterDeleted(deliveries || []);
  if (allDeliveries.length === 0) {
    return { success: true, routeChanged: false, optimizedCount: 0, orderedDeliveryIds: [], optimizedRoute: [], writeBatch: [] };
  }

  // Build lookup maps
  const patientMap = new Map((patients || []).map(p => [p.id, p]));
  const storeMap = new Map((stores || []).map(s => [s.id, s]));

  // Resolve driver AppUser — first from local array, then DB fallback
  let _appUserSrc = 'local_array';
  let driverAppUser = (appUsers || []).find((au) => au?.user_id === driverId || au?.id === driverId) || null;
  // IDENTITY GUARD (Oct 22 2026): reject a locally-found record that does not
  // actually belong to this driver (stale IDB index / cross-account cache —
  // owner report: Robert's route origin resolved to Erin's home coords).
  // The find above matched on record id too; verify the user_id. A rejected
  // match falls through to the DB fallback below.
  if (driverAppUser && driverAppUser.user_id && String(driverAppUser.user_id) !== String(driverId)) {
    console.warn(`[clientRouteEngine] ${source} — local AppUser match REJECTED (user_id=${driverAppUser.user_id} != driverId=${driverId}) — suspected stale/foreign data, using DB fallback`);
    driverAppUser = null;
  }
  if (!driverAppUser) {
    console.warn(`[clientRouteEngine] ${source} — driver AppUser NOT FOUND in appUsers (array size=${(appUsers || []).length}, driverId=${driverId}). Fetching from DB...`);
    // Owner report Oct 15: Accept All kept hitting the 90s optimizer timeout.
    // Trigger chain: an IDB getAll(app_users) stall hands the engine an EMPTY
    // appUsers array, this DB fallback runs mid-optimization with NO cap, and
    // on a hot/rate-limited account pool the request can burn the whole 90s
    // budget before HERE/polyline work even starts. Cap the fallback at 8s —
    // on failure the existing soft-fallback ({}) proceeds with stop-coord
    // origins; optimization completes instead of timing out.
    try {
      const dbResults = await Promise.race([
        base44.entities.AppUser.filter({ user_id: driverId }).catch(() => []),
        new Promise((res) => setTimeout(() => {
          console.warn(`[clientRouteEngine] ${source} — DB fallback for AppUser capped at 8s (pool hot?) — proceeding with defaults`);
          res([]);
        }, 8000)),
      ]);
      if (Array.isArray(dbResults) && dbResults.length > 0) {
        driverAppUser = dbResults[0];
        _appUserSrc = 'db_fallback';
        console.log(`[clientRouteEngine] ${source} — driver AppUser found via DB fallback: user_id=${driverAppUser.user_id}, gps=${driverAppUser.current_latitude ?? 'null'},${driverAppUser.current_longitude ?? 'null'}, home=${driverAppUser.home_latitude ?? 'null'},${driverAppUser.home_longitude ?? 'null'}`);
      } else {
        console.warn(`[clientRouteEngine] ${source} — driver AppUser NOT in DB either. Proceeding with defaults — will use stop coords as origin fallback.`);
      }
    } catch (err) {
      console.warn(`[clientRouteEngine] ${source} — DB fallback for AppUser failed:`, err?.message || err);
    }
  } else {
    console.log(`[clientRouteEngine] ${source} — driver AppUser found locally: user_id=${driverAppUser.user_id}, gps=${driverAppUser.current_latitude ?? 'null'},${driverAppUser.current_longitude ?? 'null'}, home=${driverAppUser.home_latitude ?? 'null'},${driverAppUser.home_longitude ?? 'null'}, travelMode=${driverAppUser.preferred_travel_mode || 'default'}`);
  }
  // Soft-fallback: use empty object so downstream null-checks still work
  const _driverAppUser = driverAppUser || {};
  // Denormalized driver display name for API usage log attribution
  const _driverUserName = _driverAppUser?.user_name || null;

  const preferredTravelMode = String(_driverAppUser?.preferred_travel_mode || 'driving').toLowerCase();
  const effectiveTravelMode = preferredTravelMode === 'cycling' ? 'driving' : preferredTravelMode;
  const hereTransportMode = effectiveTravelMode === 'pedestrian' ? 'pedestrian' : 'car';
  // When optimizing a cycling-only segment, use bicycle mode for HERE sequencing
  // WINTER MODE (owner rule Dec 1 2026): cycling legs sequence as WALKING.
  const cyclingHereMode = winterAdjustedTravelMode(cyclingSegmentOnly ? 'cycling' : effectiveTravelMode) === 'pedestrian'
    ? 'pedestrian'
    : (cyclingSegmentOnly ? 'bicycle' : hereTransportMode);

  // Current time in Edmonton
  // SHARED Alberta rule (albertaTime): 'now' must be the province wall clock,
  // not Intl America/Denver (which is an hour behind after the Nov 1 fall-back
  // Alberta did not take). An hour behind promotes imminent windows wrongly.
  let currentMinutes = edmontonNowMinutes();
  let currentLocalTime = edmontonNowHHmm();

  // CRITICAL: Filter to only this driver's deliveries for this date.
  // allDeliveries may contain other drivers' stops (admin/dispatcher view), which would
  // cause cross-driver polyline contamination and wrong sequencing.
  const driverDeliveries = allDeliveries.filter(d =>
    d && String(d.driver_id) === String(driverId) && d.delivery_date === deliveryDate
  );
  console.log(`[clientRouteEngine] ${source} — allDeliveries=${allDeliveries.length}, after driver/date filter=${driverDeliveries.length} (driverId=${driverId}, date=${deliveryDate})`);

  // ── FUTURE-ROUTE TIME ANCHOR ────────────────────────────────────────────────
  // OWNER REPORT (Dec 3 2026): "I just did a manual route optimization for my route
  // for tomorrow and it totally disregarded the fact it is a future route and
  // optimized it using the current time and my location." The manual optimize FAB
  // deliberately runs the FULL HERE optimizer on a future date (owner rule Nov 30
  // 2026), so the departure anchor decides every ETA, every window decision and the
  // start-floor rescue. Anchoring a tomorrow route at tonight's wall clock planned
  // the whole day from 22:00: windows read as long past, ETAs landed in the night,
  // and stops were pulled around to fill a schedule nobody drives.
  // A route dated AFTER today now plans from its OWN first scheduled start — the
  // earliest recorded delivery_time_start / time_window_start on that route
  // (pickups included; blank starts are floored in memory below). Only when the
  // route carries no start at all does it fall back to the 9:00 route start, never
  // to the clock. Today's route keeps the live wall clock exactly as before.
  const _routeTodayKey = getEdmontonTodayDateString();
  if (String(deliveryDate || '') > String(_routeTodayKey || '')) {
    const _recordedStarts = [];
    for (const d of driverDeliveries) {
      const raw = String(d?.delivery_time_start || d?.time_window_start || '').trim();
      if (!raw) continue;
      const m = parseTimeToMinutes(raw);
      // A 00:00 start is a placeholder, not a 12am delivery — ignore it while any
      // real start exists so it cannot drag the whole plan to midnight.
      if (Number.isFinite(m) && m > 0) _recordedStarts.push(m);
    }
    const _plannedStart = _recordedStarts.length ? Math.min(..._recordedStarts) : 9 * 60;
    const _clockNow = edmontonNowHHmm();
    currentMinutes = _plannedStart;
    currentLocalTime = formatMinutesToTime(_plannedStart);
    console.warn(`[clientRouteEngine] ${source} — FUTURE ROUTE ANCHOR: ${deliveryDate} plans from its own first start ${currentLocalTime} (${_recordedStarts.length} recorded start(s); clock reads ${_clockNow}), origin=${_driverAppUser?.home_latitude != null ? 'home' : 'stop'} — no live GPS, no wall clock`);
  }

  // Separate deliveries by status
  const completedDeliveries = driverDeliveries.filter(d => FINISHED_STATUSES.includes(d.status));
  const incompleteDeliveries = driverDeliveries.filter(d => !FINISHED_STATUSES.includes(d.status));
  const activeRouteDeliveries = incompleteDeliveries.filter(d => ACTIVE_STATUSES.includes(d.status));
  const pendingRouteDeliveries = incompleteDeliveries.filter(d => d.status === 'pending');
  const filteredPendingRouteDeliveries = pendingRouteDeliveries; // cycling markers CAN be pending — include them

  // Cycling markers are FULL STOPS in the route (they have GPS coords used for sequencing/polylines).
  // The only "fixed" constraint is positional:
  //   - Start marker: must precede all cycling-mode stops (origin anchor when in_transit)
  //   - End marker: must follow all cycling-mode stops, before remaining driving-mode stops
  // They participate in isNextDelivery, can be started/completed, and receive polylines.
  const cyclingMarkers = incompleteDeliveries.filter(d => d.is_cycling_marker);

  let optimizableDeliveries = [...activeRouteDeliveries, ...filteredPendingRouteDeliveries];

  if (cyclingSegmentOnly && cyclingStopIds.length > 0) {
    // Cycling segment: the explicitly provided cycling stop IDs (may include markers)
    optimizableDeliveries = optimizableDeliveries.filter(d => cyclingStopIds.includes(d.id));
  } else if (drivingSegmentOnly && excludeStopIds.length > 0) {
    // Driving segment: exclude cycling stops + markers
    optimizableDeliveries = optimizableDeliveries.filter(d => !excludeStopIds.includes(d.id) && !d.is_cycling_marker);
  }
  // Full optimization (default): ALL stops including cycling markers go into the pool.
  // Positional constraints (start before cycling stops, end after) are enforced AFTER HERE.

  if (optimizableDeliveries.length === 0) {
    console.warn(`[clientRouteEngine] ${source} — no optimizable deliveries (completed=${completedDeliveries.length}, active=${activeRouteDeliveries.length}, pending=${pendingRouteDeliveries.length})`);
    return { success: true, routeChanged: false, optimizedCount: 0, orderedDeliveryIds: [], optimizedRoute: [], writeBatch: [] };
  }

  console.log(`[clientRouteEngine] ${source} — INPUT: ${allDeliveries.length} total deliveries → completed=${completedDeliveries.length}, active=${activeRouteDeliveries.length}, pending=${pendingRouteDeliveries.length}, optimizable=${optimizableDeliveries.length}`);


  // Build pickup window lookup
  const pickupWindowByStopId = new Map(
    optimizableDeliveries
      .filter(d => isPickupRecord(d) && d.stop_id)
      .map(d => [d.stop_id, { start: d.delivery_time_start || null, end: d.delivery_time_end || null }])
  );

  // Build optimization stops
  // Past-window clamping only applies to TODAY's route (see PAST-WINDOW CLAMP
  // inside the map below): future dates have legitimately-ahead windows and
  // historical routes keep their original anchors.
  const routeIsToday = deliveryDate === getEdmontonTodayDateString();
  let _clampedWindowCount = 0;
let _inheritedWindowCount = 0;
  let _deadlineOnlyCount = 0;
  const stops = optimizableDeliveries.map(delivery => {
    const coords = getDeliveryCoords(delivery, patientMap, storeMap);
    const patient = delivery.patient_id ? patientMap.get(delivery.patient_id) : null;
    let windowStart = snapWindow(getEffectiveWindowStart(delivery, patient));
    let windowEnd = snapWindow(getEffectiveWindowEnd(delivery, patient));
    // OWNER RULE (Nov 30 2026): a delivery with NO start of its own is floored
    // IN MEMORY at its own pickup's window start + 5 (never persisted). The
    // patient's standing window fallback gave windowless pending stops a later
    // start (11:30) and the sequencer pushed every other pending stop behind
    // that single stop.
    if (delivery.patient_id && delivery.puid && pickupWindowByStopId.has(delivery.puid)) {
      const _ownStartRaw = String(delivery.delivery_time_start || delivery.time_window_start || '').trim();
      if (!_ownStartRaw) {
        const _pMin = parseTimeToMinutes(pickupWindowByStopId.get(delivery.puid)?.start);
        if (Number.isFinite(_pMin) && _pMin > 0) {
          windowStart = snapWindow(formatMinutesToTime(_pMin + 5));
          windowEnd = null;
        }
      }
    }

    // ── PICKUP-WINDOW INHERITANCE (today/shared path) ─────────────────────
    // Applies ONLY to deliveries with NO window of their own (no patient window,
    // no delivery_time_start). Deliveries WITH a window keep it untouched:
    //   - Patient windows are authoritative (they express when the patient
    //     can actually receive).
    //   - Accept All stamps now+5 on windowless deliveries (confirmed Sep 4
    //     2026) — the engine must NOT override that with pickup-slot times.
    // The old behavior pushed every delivery whose window was before the
    // pickup slot END to slotEnd+5 (e.g. 21:05), which nuked valid patient
    // windows and forced whole newly-accepted batches to the tail of the
    // route (end-of-route polyline bug, Sep 8 2026). Fallback anchor for
    // truly windowless deliveries = pickup slot START + 5, matching the
    // future-route normalizer below; the past-window clamp after this block
    // handles stale anchors.
    if (delivery.patient_id && delivery.puid && pickupWindowByStopId.has(delivery.puid)) {
      const _ownStartMin = parseTimeToMinutes(windowStart);
      // ── STALE ENTRY-TIME WINDOW (owner report Nov 4 2026) ────────────────
      // "Jeans delivery was put in on an earlier date for today and it somehow
      // inherited the time of the previous date when her delivery was entered
      // as its delivery start time instead of the pickup store's start time
      // plus 5 minutes."
      // A delivery booked days ahead keeps whatever "now" was at booking time
      // (Jean Bugnet: entered Oct 31, stamped 19:28, gated to the very end of
      // today's route). The ONLY authority for a delivery's start is the
      // patient's own time window; without one the start is the pickup's
      // window START + 5 min, whatever the record happens to hold.
      const _patientWindowMin = parseTimeToMinutes(patient?.time_window_start);
      const _hasPatientWindow = Number.isFinite(_patientWindowMin) && _patientWindowMin > 0;
      // IN-HAND EXEMPTION (owner report Nov 4 2026, Juanita Ferris): the meds are
      // already in the vehicle, so the pickup's slot has nothing left to say. An
      // en_route/in_transit stop keeps its OWN start (already open = leads) and
      // inherits nothing — otherwise a late store slot drags a carried delivery
      // behind the pickup, out past 4:00, when it should run on the way.
      const _inHand = ['en_route', 'in_transit'].includes(String(delivery?.status || '').toLowerCase());
      if (!_hasPatientWindow && !_inHand) {
        const pickupWindow = pickupWindowByStopId.get(delivery.puid);
        const _inherited = sharedInheritedPickupWindowStart(pickupWindow?.start || pickupWindow?.end);
        if (_inherited) {
          if (_inherited !== windowStart) _inheritedWindowCount++;
          windowStart = _inherited;
        }
      } else if (!Number.isFinite(_ownStartMin)) {
        // Patient has a window but the delivery carries none: use the pickup
        // slot's start + 5 as the anchor, same as before.
        const pickupWindow = pickupWindowByStopId.get(delivery.puid);
        const _inherited = sharedInheritedPickupWindowStart(pickupWindow?.start || pickupWindow?.end);
        if (_inherited) {
          windowStart = _inherited;
          _inheritedWindowCount++;
        }
      }
    }

    // ── PAST-WINDOW CLAMP (optimization-time only — NO data mutation) ──────
    // Time windows that have already passed are NOT sequencing constraints:
    // a stale creation-time anchor (e.g. 09:00 when it's 11:10) used to sort a
    // stop ahead of everything and seed artificial early time-buckets, fighting
    // geographic sequencing. For today's routes, clamp a past windowStart up
    // to "now" (in-memory) so all stale stops collapse to the same effective
    // time and HERE sequences them purely by geography. If the windowEnd has
    // also passed, the window is fully expired — drop the end (deliver ASAP).
    // Runs AFTER the pickup-window inheritance above, which can push a
    // windowStart back into the past from a stale pickup end. Skipped for
    // future-date routes (their windows are legitimately ahead of the clock)
    // and historical routes (keep original chronological anchors).
    // OWNER FIX (Nov 4 2026): this clamp used to OVERWRITE windowStart with
    // "now", which erased the ladder BEFORE the HERE constraint block could
    // shift it — every expired stop arrived at the same "now", so the client
    // ordered Beverly/Londonderry by distance while the server ordered them
    // the other way. The original start is preserved instead and marked
    // expired; the constraint block re-anchors the whole group with ONE shift.
    let windowStartExpired = false;
    // OWNER RULE (Nov 9 2026): on today's route a stop with NO delivery start
    // time is treated exactly like one whose start time already passed — it is
    // servable now, never a higher-priority anchor ahead of live work.
    if (routeIsToday && !windowStart) {
      windowStart = `${String(Math.floor(currentMinutes / 60)).padStart(2, '0')}:${String(currentMinutes % 60).padStart(2, '0')}`;
      windowStartExpired = true;
      _clampedWindowCount++;
    }
    if (routeIsToday && windowStart) {
      const _wsMin = parseTimeToMinutes(windowStart);
      if (Number.isFinite(_wsMin) && _wsMin < currentMinutes) {
        windowStartExpired = true;
        _clampedWindowCount++;
        if (windowEnd) {
          const _weMin = parseTimeToMinutes(windowEnd);
          if (!Number.isFinite(_weMin) || _weMin <= currentMinutes) windowEnd = null;
        }
      }
    }

    // ── DEADLINE-ONLY WINDOW (owner report Nov 25 2026) ────────────────────
    // "the optimizer all day kept putting a stop with a 3:30 end window at the
    // second-last position, when there was plenty of time to run it before
    // Beverly (2:00-3:30)." Cause: a delivery with NO patient start inherits
    // its pickup slot + 5 (Londonderry 16:00 -> 16:05) while its own END
    // window is still 15:30. The engine then hands HERE an impossible window
    // (open 16:05, close 15:30), and HERE resolves it by parking the stop at
    // the tail of the route. A start at/after the end is not a promise: the
    // stop is servable ANY time before its deadline, so the start is dropped
    // and only the end gates sequencing.
    let deadlineOnly = false;
    // ── NO PATIENT START = DEADLINE ONLY (owner report Nov 25 2026) ────────
    // Care Pro's Cal Tr: patient has NO time_window_start, only an END of
    // 15:30. Her delivery carried a 15:26 start stamp (pickup slot + 5), so
    // the engine gated her stop at 15:26 — a 4-minute band — and HERE parked
    // it at the second-last position all day even though the route ran her
    // area before Beverly (14:00-15:30). Owner spec (Nov 3 2026, restated
    // today): "if there is a delivery end time the optimizer should be able to
    // place that stop anywhere prior to that end time." When the patient has no
    // start window, their END is the only promise; the record's own start is an
    // auto stamp. Pickup-before-delivery order is still enforced separately.
    const _patientStartMin = parseTimeToMinutes(patient?.time_window_start);
    const _patientHasStart = Number.isFinite(_patientStartMin) && _patientStartMin > 0;
    if (delivery.patient_id && !_patientHasStart && windowEnd && windowStart) {
      windowStart = null;
      windowStartExpired = true;
      deadlineOnly = true;
      _deadlineOnlyCount++;
    }
    if (windowStart && windowEnd) {
      const _dStartMin = parseTimeToMinutes(windowStart);
      const _dEndMin = parseTimeToMinutes(windowEnd);
      if (Number.isFinite(_dStartMin) && Number.isFinite(_dEndMin) && _dStartMin >= _dEndMin) {
        windowStart = null;
        windowStartExpired = true;
        deadlineOnly = true;
        _deadlineOnlyCount++;
      }
    }

    return {
      delivery,
      windowStartExpired,
      deadlineOnly,
      lat: coords?.lat,
      lng: coords?.lng,
      isPickup: isPickupRecord(delivery),
      windowStart,
      windowEnd,
      hasLateWindow: isLateWindowStop(windowStart, currentMinutes),
      // A deadline-only stop must not carry a late anchor into the local sorts
      // either — it is servable now.
      timeMinutes: deadlineOnly
        ? (Number.isFinite(currentMinutes) ? currentMinutes : parseTimeToMinutes(windowStart || delivery.delivery_time_start))
        : parseTimeToMinutes(windowStart || delivery.delivery_time_start)
    };
  }).filter(s => Number.isFinite(s.lat) && Number.isFinite(s.lng));
  const _droppedStops = optimizableDeliveries.length - stops.length;
  if (_droppedStops > 0) {
    console.warn(`[clientRouteEngine] ${source} — ${_droppedStops} stops DROPPED (missing coords). storeMap size=${storeMap.size}, patientMap size=${patientMap.size}`);
    const dropped = optimizableDeliveries.filter(d => {
      const c = getDeliveryCoords(d, patientMap, storeMap);
      return !c || !Number.isFinite(c.lat) || !Number.isFinite(c.lng);
    });
    dropped.forEach(d => console.warn(`  └─ dropped delivery ${d.id} store_id=${d.store_id} patient_id=${d.patient_id || 'N/A'}`));
  } else {
    console.log(`[clientRouteEngine] ${source} — ${stops.length} stops resolved with valid coords`);
  }
  if (_clampedWindowCount > 0) {
    console.log(`[clientRouteEngine] ${source} — PAST-WINDOW CLAMP: ${_clampedWindowCount} stale window(s) (start <= now) clamped to now (${formatMinutesToTime(currentMinutes)}) for geographic sequencing`);
  }
  if (_deadlineOnlyCount > 0) {
    console.log(`[clientRouteEngine] ${source} — DEADLINE-ONLY: ${_deadlineOnlyCount} stop(s) had a start at/after their end window (impossible acc window) — start dropped, only the deadline gates`);
  }
  if (_inheritedWindowCount > 0) {
    console.log(`[clientRouteEngine] ${source} — PICKUP-WINDOW INHERITANCE: ${_inheritedWindowCount} windowless delivery(ies) inherited pickup start+5`);
  }

  // ── Route date classification ────────────────────────────────────────────
  // Owner rule (Oct 1 2026): TODAY is also treated as a FUTURE route before
  // 9:00 AM Edmonton — routes start at 9, so a pre-9am optimization must plan
  // like a future route (window sort, home-origin polylines, no live-GPS via
  // point, no HERE sequencing). Once any stop on the route is completed
  // (routeOfficiallyStarted), the main path handles it regardless.
  const historicalRoute = isHistoricalRouteDate(deliveryDate);
  const _todayStr = getEdmontonTodayDateString();
  const _isPreStartToday = deliveryDate === _todayStr && currentMinutes < 9 * 60;
  const isFutureRoute = !historicalRoute && (deliveryDate > _todayStr || _isPreStartToday);
  const routeOfficiallyStarted = completedDeliveries.length > 0;

  // ── Future route fast-path: sort stops by delivery_time_start (NO HERE call) ──
  // For future-date routes where the driver hasn't started, the optimizer should NOT
  // make HERE sequencing calls — just sort stops chronologically by their
  // delivery_time_start window. Patient time windows are synced onto deliveries first;
  // patients without a time window inherit their pickup's delivery_time_start + 5 min.
  // OWNER RULE (Nov 30 2026): the MANUAL optimize FAB runs the FULL optimizer
  // even for a future date — HERE sequencing included. The chronological
  // sort-only fast path is for every OTHER future-route optimization.
  const _isManualOptimizeRun = /manual/.test(String(source || '').toLowerCase());
  if (isFutureRoute && !routeOfficiallyStarted && !preserveExistingOrder && !_isManualOptimizeRun
       && !cyclingSegmentOnly && !drivingSegmentOnly && cyclingMarkers.length === 0) {
    // Origin for future-route planned polylines = the selected driver's HOME location.
    // The route begins at home; every stop (including the first pickup) receives an
    // inbound polyline leg FROM home. Falls back to first-pickup-as-origin (no inbound
    // leg) only if the driver has no home coordinates.
    const driverHomeLocation = (_driverAppUser?.home_latitude != null && _driverAppUser?.home_longitude != null)
      ? { lat: Number(_driverAppUser.home_latitude), lon: Number(_driverAppUser.home_longitude) }
      : null;
    console.log(`[clientRouteEngine] ${source} — FUTURE route: skipping HERE sequence optimizer, sorting by delivery_time_start, generating planned polylines (origin=${driverHomeLocation ? 'driver_home' : 'first_pickup_fallback'})`);
    return await _handleFutureRoute({
      optimizableDeliveries,
      storeMap,
      patientMap,
      deliveryDate,
      startingStopOrder,
      completedDeliveries,
      currentMinutes,
      source,
      hereApiKey,
      polylineProvider,
      polylineApiKey,
      driverHomeLocation,
      driverId,
      userName: _driverUserName,
      effectiveTravelMode,
      deferPolylinePasses,
    });
  }

  // ── Determine current position (origin) ───────────────────────────────────
  // A finished PICKUP does not mean the route has started for anchoring: the driver
  // who completed the Hamptons pickup is still in that lot, so it must not pre-empt
  // the live GPS fix (owner report Nov 30 2026).
  const _finishedForAnchor = (Array.isArray(completedDeliveries) ? completedDeliveries : [])
    .filter((d) => !!d?.patient_id);
  const latestFinishedDelivery = getLatestFinishedDelivery(_finishedForAnchor);
  const explicitNextDelivery = incompleteDeliveries.find(d => d?.isNextDelivery === true) || null;
  const latestFinishedCoords = latestFinishedDelivery ? getDeliveryCoords(latestFinishedDelivery, patientMap, storeMap) : null;
  console.log(`[clientRouteEngine] ${source} — home=${_driverAppUser.home_latitude != null ? `(${_driverAppUser.home_latitude},${_driverAppUser.home_longitude})` : 'null'}, travelMode=${preferredTravelMode}`);

  let currentPosition = null;
  let locationSource = null;

  // Polyline origin is NEVER the driver's live GPS. It must be either:
  //   1. The most recent completed/finished stop's coordinates, OR
  //   2. The driver's home location (when no stop has been completed yet).
  // Using GPS as the origin makes the planned polyline "jump" with every GPS
  // ping and diverge from the canonical snapped route.
  // ── CYCLING ANCHOR ORIGIN (owner report Nov 16 2026) ──────────────────────
  // "after manual write optimization and the accept-all path the origin point for my
  // Callingwood pickup should have been the cycling route start marker but it is
  // putting it two stops down the line."
  //
  // An in_transit/en_route cycling START marker is NOT a finished stop, so it never
  // reached completedDeliveries and the engine anchored the first leg on the newest
  // FINISHED stop instead - a stop the driver already drove past, two positions
  // earlier in the day. The driver is physically standing at that marker: it is the
  // route's live anchor. Take it as the origin whenever it is chronologically newer
  // than the latest finished stop.
  const _markerTime = (d) => new Date(d?.actual_delivery_time || d?.updated_date || d?.created_date || 0).getTime();
  const _liveAnchorMarker = [...driverDeliveries]
    .filter((d) => d?.is_cycling_marker
      && ACTIVE_STATUSES.includes(String(d.status || '').toLowerCase())
      && /start/i.test(String(d.delivery_notes || '')))
    .sort((a, b) => _markerTime(b) - _markerTime(a))[0] || null;
  const _liveAnchorCoords = _liveAnchorMarker ? getDeliveryCoords(_liveAnchorMarker, patientMap, storeMap) : null;
  const _anchorIsNewer = !!_liveAnchorCoords && (
    !latestFinishedDelivery || _markerTime(_liveAnchorMarker) >= _markerTime(latestFinishedDelivery)
  );

  if (_anchorIsNewer) {
    currentPosition = _liveAnchorCoords;
    locationSource = 'cycling_start_marker';
    console.log(`[clientRouteEngine] ${source} — ORIGIN=cycling start marker (${_liveAnchorCoords.lat},${_liveAnchorCoords.lng}) marker=${_liveAnchorMarker.id}`);
  } else if (latestFinishedCoords) {
    currentPosition = latestFinishedCoords;
    locationSource = 'last_finished_stop';
  } else if (_driverAppUser.home_latitude != null && _driverAppUser.home_longitude != null) {
    currentPosition = { lat: Number(_driverAppUser.home_latitude), lng: Number(_driverAppUser.home_longitude) };
    locationSource = 'home';
  }

  // ── LIVE ARRIVAL ANCHOR (owner report Nov 30 2026) ────────────────────────
  // "The route optimizer only takes the driver's HOME to the first stop on a route
  // that has not been started, instead of the driver's location to the current
  // stop. My Hamptons pickup says 10:49 but I am sitting in the parking lot."
  // On a route with NOTHING finished yet, the only origin was home, so the first
  // leg (and every ETA after it) was home -> first stop even though the driver is
  // already standing at the store. When the driver is ON DUTY with a FRESH GPS fix
  // (under 10 min) and no stop is finished, the SEQUENCING / ETA origin is the live
  // fix. The drawn polyline origin keeps its own rule (home), so planned geometry
  // does not jump with every ping.
  let _liveGpsOrigin = null;
  try {
    const _dutyOk = ['on_duty', 'online'].includes(String(_driverAppUser?.driver_status || '').toLowerCase());
    const _glat = Number(_driverAppUser?.current_latitude);
    const _glng = Number(_driverAppUser?.current_longitude);
    // FRESHNESS ON EDMONTON WALL CLOCK: location_updated_at has no zone, so
    // Date.parse reads it in the DEVICE's zone — a device set to UTC saw a 6-hour
    // old fix and the anchor failed, timing the route from home (Nov 30 2026).
    const _isFreshFix = (ts) => {
      const raw = String(ts || '').trim();
      if (!raw) return false;
      if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(raw)) {
        const t = Date.parse(raw);
        return Number.isFinite(t) && Math.abs(Date.now() - t) <= 10 * 60 * 1000;
      }
      const toMin = (str) => {
        const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/.exec(str);
        return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) / 60000 : null;
      };
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Edmonton', year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', hour12: false,
      }).formatToParts(new Date());
      const g = (t) => parts.find((x) => x.type === t)?.value;
      const nowMin = toMin(`${g('year')}-${g('month')}-${g('day')}T${g('hour')}:${g('minute')}`);
      const fixMin = toMin(raw);
      if (!Number.isFinite(nowMin) || !Number.isFinite(fixMin)) return false;
      return Math.abs(nowMin - fixMin) <= 10;
    };
    const _fresh = _isFreshFix(_driverAppUser?.location_updated_at);
    if (!latestFinishedCoords && !_anchorIsNewer && _dutyOk && _fresh
      && Number.isFinite(_glat) && Number.isFinite(_glng) && Math.abs(_glat) > 0.0001 && Math.abs(_glng) > 0.0001
      && deliveryDate === _todayStr) {
      _liveGpsOrigin = { lat: _glat, lng: _glng };
      console.warn(`[clientRouteEngine] ${source} — LIVE ARRIVAL ANCHOR: sequencing/ETA origin = live GPS (${_glat.toFixed(5)},${_glng.toFixed(5)}) instead of ${locationSource || 'none'}`);
    }
  } catch (_) { /* best-effort */ }

  // Explicit segment-only overrides (cycling/driving regeneration) pass a
  // hand-picked origin that is a stop location, not a live GPS fix.
  if (cyclingSegmentOnly && cyclingOrigin?.lat != null && (cyclingOrigin?.lon ?? cyclingOrigin?.lng) != null) {
    currentPosition = { lat: Number(cyclingOrigin.lat), lng: Number(cyclingOrigin.lon ?? cyclingOrigin.lng) };
    locationSource = 'cycling_origin_override';
  }
  if (drivingSegmentOnly && drivingOrigin?.lat != null && (drivingOrigin?.lon ?? drivingOrigin?.lng) != null) {
    currentPosition = { lat: Number(drivingOrigin.lat), lng: Number(drivingOrigin.lon ?? drivingOrigin.lng) };
    locationSource = 'driving_origin_override';
  }

  if (!currentPosition) {
    console.error(`[clientRouteEngine] ${source} — ABORT: no polyline origin available (no completed stop, no home location set)`);
    return { success: false, error: 'No polyline origin available — set a home location or complete a stop first' };
  }
  console.log(`[clientRouteEngine] ${source} — currentPosition=(${currentPosition.lat.toFixed(4)}, ${currentPosition.lng.toFixed(4)}) source=${locationSource}`);
  // ORIGIN DIAGNOSTIC (Oct 22 2026): ship remotely whenever the route/polyline
  // origin is the driver HOME — owner report showed legs anchored at a stale
  // home (Erin's coords). This warn + appUsersSource pinpoints the bad value
  // and its source on the very next optimization that uses it.
  if (locationSource === 'home') {
    console.warn(`[clientRouteEngine] ${source} — ORIGIN=HOME (${currentPosition.lat},${currentPosition.lng}) appUsersSource=${_appUserSrc}`);
  }

  const resolvedHomePosition = _driverAppUser.home_latitude != null && _driverAppUser.home_longitude != null
    ? { lat: Number(_driverAppUser.home_latitude), lng: Number(_driverAppUser.home_longitude) }
    : null;

  // Build optimization stops list
  const optimizationStops = optimizableDeliveries
    .map(d => stops.find(item => item.delivery.id === d.id) || null)
    .filter(Boolean);

  const orderedOptimizationStops = preserveExistingOrder
    ? optimizationStops.slice().sort((a, b) => (Number(a.delivery?.stop_order) || 99999) - (Number(b.delivery?.stop_order) || 99999))
    : optimizationStops;

  // Lock isNextDelivery stop as first in sequence.
  // The isNextDelivery stop is the one the driver is currently heading to — it must
  // NOT be re-sequenced by HERE. If no explicit isNextDelivery exists yet (e.g. after
  // Accept All where no stop has been flagged), fall back to the first active stop.
  const explicitNextStop = orderedOptimizationStops.find(s => s.delivery.isNextDelivery === true) || null;
  const explicitNextIsActive = explicitNextStop && ACTIVE_STATUSES.includes(explicitNextStop.delivery.status);
  // If no explicit isNextDelivery, pick the first active stop as implicit next
  const implicitNextStop = !explicitNextStop
    ? orderedOptimizationStops.find(s => ACTIVE_STATUSES.includes(s.delivery.status)) || null
    : null;
  // clearNextDeliveryLock ("contest mode", used by the Return flow): the caller has
  // swept all isNextDelivery flags to false and wants EVERY active stop — including
  // the previous next stop — to compete for position 1 on equal footing so a newly
  // created return stop can genuinely win the next-stop slot. Skip the lock entirely.
  // OWNER RULE (Nov 25 2026): a stop TRANSFERRED onto this route invalidates the
  // route's existing next-stop claim — the claim belongs to the old order. Sweep
  // it so every active stop competes for position 1 and the optimizer sets the
  // flag itself after sequencing. Otherwise the old flag holder is locked first
  // and the moved stop can never take position 1 (Lothar settled at #2).
  // Only release the claim when the moved stop is IN HAND and the current claim
  // belongs to a stop nobody has started yet (the route has not really begun).
  // Once the flag holder is en_route/in_transit the driver is physically on that
  // leg, so its claim stands.
  const _transferredInHand = optimizationStops.find((s) =>
    String(s.delivery?.delivery_notes || '').includes('Delivery Transferred')
    && ['in_transit', 'en_route'].includes(String(s.delivery?.status || '').toLowerCase()));
  // OWNER REPORT (Nov 26 2026, Hamptons En Route held #1 so Lothar sat at #2):
  // the claim holder being in hand does NOT keep the lock when the route has not
  // really begun — nothing is finished yet and the driver is off duty / at home,
  // so "in hand" only means "marked started", not "being driven to". The lock now
  // holds only once a stop on the route has actually finished.
  const _routeActuallyBegun = !!latestFinishedDelivery;
  const _routeHasTransferredStop = !!_transferredInHand
    && _transferredInHand.delivery.isNextDelivery !== true
    && !!explicitNextStop
    && !_routeActuallyBegun;
  if (_routeHasTransferredStop && explicitNextStop) {
    console.warn(`[clientRouteEngine] ${source} — transferred stop on route: releasing next-stop lock on ${explicitNextStop.delivery.id} so the optimizer re-decides`);
  }
  const lockedNextStop = !preserveExistingOrder && !clearNextDeliveryLock && !_routeHasTransferredStop
    ? (explicitNextIsActive ? explicitNextStop : (implicitNextStop || null))
    : null;
  const routeOriginStop = lockedNextStop || null;
  let stopsToSequence = routeOriginStop
    ? orderedOptimizationStops.filter(s => s.delivery.id !== routeOriginStop.delivery.id)
    : orderedOptimizationStops;
  // OWNER RULE (Nov 30 2026): a retry/return run sequences the ACTIVE stops
  // only. Pending stops are set aside here and appended after the sequenced
  // actives, so a pending stop's window can never drag a new active stop
  // behind it. Numbering still covers the whole route (they are re-added).
  const _pendingAsideStops = sequenceActiveOnly
    ? stopsToSequence.filter((s) => String(s.delivery?.status || '').toLowerCase() === 'pending')
    : [];
  if (_pendingAsideStops.length > 0) {
    const _asideIds = new Set(_pendingAsideStops.map((s) => s.delivery.id));
    stopsToSequence = stopsToSequence.filter((s) => !_asideIds.has(s.delivery.id));
    console.warn(`[clientRouteEngine] ${source} — active-only sequencing: ${_pendingAsideStops.length} pending stop(s) set aside (no bearing on the order)`);
  }
  // OWNER RULE (Dec 1 2026): seed the waypoint list as a nearest-neighbour chain
  // from the driver's current location before it reaches the sequencer. HERE
  // keeps the input order of stops that share a window floor, so a tied group
  // (three stops all at 18:00) otherwise comes back in whatever order the
  // dashboard happened to hold. This is a SEED, not a tie-break: the sequencer's
  // returned order is still written untouched, and no distance-from-store
  // ordering is used here (that belongs to the Accept All grouping only).
  try {
    if (stopsToSequence.length > 1) {
      const _seedOrigin = _liveGpsOrigin || currentPosition || null;
      const _seeded = sharedSeedNearestNeighborOrder(
        stopsToSequence,
        _seedOrigin,
        (st) => ({ lat: st?.lat, lng: st?.lng }),
        resolvedHomePosition || null,
      );
      if (_seeded.length === stopsToSequence.length) {
        const _moved = _seeded.some((st, i) => st !== stopsToSequence[i]);
        stopsToSequence = _seeded;
        if (_moved) console.log(`[clientRouteEngine] ${source} — sequencer input seeded nearest-first from ${_seedOrigin ? 'the driver position' : 'the first stop'} (${_seeded.length} stop(s))`);
      }
    }
  } catch (_seedErr) {
    console.warn(`[clientRouteEngine] ${source} — sequencer seed skipped (non-fatal):`, _seedErr?.message || _seedErr);
  }
  console.log(`[clientRouteEngine] ${source} — isNextDelivery lock: explicit=${explicitNextStop?.delivery.id || 'none'}(active=${explicitNextIsActive}), implicit=${implicitNextStop?.delivery.id || 'none'}, locked=${lockedNextStop?.delivery.id || 'none'}`);

  let usedTimeWindows = true;
  let usedFallbackOrdering = false;
  let routeStops = routeOriginStop ? [routeOriginStop] : [];
  let directionsLegs = [];
  let segmentPolylines = [];

  // NOTE: The "logical segment" duration/distance for the isNextDelivery stop
  // is now derived from the first section of getMultiStopRouteHere results
  // (segmentPolylineByDeliveryId), which covers the same origin→nextStop leg.
  // This eliminates a redundant HERE Routes API call that was made on every
  // optimization. The origins are identical: both use latestFinishedCoords →
  // home → currentPosition, and the locked next stop is always first in the route.

  // Dispatch phase event: optimization (sequencing) starting
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('routeOptimizationPhase', { detail: { phase: 'optimizing', source, driverId, deliveryDate } }));
  }

  // ── Run HERE sequencing or fallback ────────────────────────────────────────
  // Helper: run callHereSequence with time-window fallback, return ordered stops + directionsLegs
  const runHereSequence = async ({ sequenceStart, stops: seqStops, origin, hereMode, withHome, destination }) => {
    if (seqStops.length === 0) return { orderedStops: [], legs: [] };
    // WIDENED SWAY LADDER (owner report Nov 4 2026): before windows are EVER
    // dropped, give HERE room — 30 min, then 60, then 90. Previously the first
    // rejection silently re-ran with no windows at all, which is how a 5:00 PM
    // stop ended up ahead of a 2:00 PM pickup.
    let attempt = null;
    let result = null;
    let waypoints = [];
    let interconnections = []; let _acceptedSway = 0;
    for (const _sway of [0, 30, 60]) {
      attempt = await callHereSequence({
        sequenceStart, stopsToSequence: seqStops,
        resolvedHomePosition: destination || (withHome ? resolvedHomePosition : null),
        hereApiKey, hereTransportMode: hereMode,
        deliveryDate, currentLocalTime, currentMinutes, includeTimeWindows: true,
        windowSway: _sway,
        driverId, userName: _driverUserName
      });
      _acceptedSway = _sway; result = Array.isArray(attempt.data?.results) ? attempt.data.results[0] : null;
      waypoints = Array.isArray(result?.waypoints) ? result.waypoints : [];
      interconnections = Array.isArray(result?.interconnections) ? result.interconnections : [];
      if (attempt.response.ok && result && waypoints.length > 0) break;
      console.warn(`⚠️ [clientRouteEngine] ${source} — windowed HERE attempt rejected (status=${attempt.response.status}) at ±${_sway} min sway`);
    }

    // ── DEADLINE-ONLY RETRY (owner report Nov 25 2026, third pass) ─────────
    // "with 11:50 and then 1:00 PM to a 3:30 end it still optimized the stop
    // after every other stop, past 6:00 PM." Start gates force HERE to WAIT,
    // and one conflicting wait makes the whole windowed request infeasible —
    // HERE then rejects it and the old code re-ran with no windows at all, so
    // the 3:30 deadline was lost. Owner spec (Nov 3 2026): a delivery END is
    // the promise, a start only says "not before". Retry with the deadlines
    // kept and the start gates released BEFORE any window is thrown away.
    if ((!attempt.response.ok || !result || waypoints.length === 0) && attempt.includeTimeWindows) {
      const _hasDeadline = seqStops.some((st) => Number.isFinite(parseTimeToMinutes(st.windowEnd)));
      if (_hasDeadline) {
        console.warn(`⚠️ [clientRouteEngine] ${source} — HERE rejected the start+end windows; retrying with DEADLINES ONLY (start gates released)`);
        const _deadlineStops = seqStops.map((st) => (st.windowStart ? { ...st, windowStart: null } : st));
        const _dlAttempt = await callHereSequence({
          sequenceStart, stopsToSequence: _deadlineStops,
          resolvedHomePosition: destination || (withHome ? resolvedHomePosition : null),
          hereApiKey, hereTransportMode: hereMode,
          deliveryDate, currentLocalTime, currentMinutes, includeTimeWindows: true,
          windowSway: 30,
          driverId, userName: _driverUserName
        });
        const _dlResult = Array.isArray(_dlAttempt.data?.results) ? _dlAttempt.data.results[0] : null;
        const _dlWaypoints = Array.isArray(_dlResult?.waypoints) ? _dlResult.waypoints : [];
        if (_dlAttempt.response.ok && _dlResult && _dlWaypoints.length > 0) {
          attempt = _dlAttempt;
          result = _dlResult;
          waypoints = _dlWaypoints;
          interconnections = Array.isArray(_dlResult.interconnections) ? _dlResult.interconnections : [];
          console.log(`✅ [clientRouteEngine] ${source} — deadline-only sequencing accepted`);
        }
      }
    }

    // ── GRACEFUL DEGRADATION BEFORE DROPPING WINDOWS (owner report Nov 25 2026)
    // "with 11:50 and then 1:00 PM to a 3:30 end, the optimizer still put Care
    // Pro's after every other stop, past 6:00 PM." ONE unsatisfiable window makes
    // HERE reject the ENTIRE windowed request; the old code then re-ran with NO
    // windows at all, so pure geography decided and a 3:30 deadline could land
    // dead last. Before windows are thrown away, retry with only the windows
    // that are still LIVE (close more than 20 min ahead). Expired windows carry
    // no information anyway — their stops are servable now.
    if ((!attempt.response.ok || !result || waypoints.length === 0) && attempt.includeTimeWindows) {
      const _nowMin = Number.isFinite(currentMinutes) ? currentMinutes : 0;
      let _droppedWindows = 0;
      const _liveStops = seqStops.map((st) => {
        const closeMin = parseTimeToMinutes(st.windowEnd);
        const isLive = Number.isFinite(closeMin) && closeMin > _nowMin + 20;
        if (isLive) return st;
        if (st.windowStart || st.windowEnd) _droppedWindows++;
        return { ...st, windowStart: null, windowEnd: null, windowStartExpired: true };
      });
      if (_droppedWindows > 0) {
        console.warn(`⚠️ [clientRouteEngine] ${source} — HERE rejected the full window set; retrying with ${seqStops.length - _droppedWindows} live window(s), ${_droppedWindows} expired window(s) released`);
        const _liveAttempt = await callHereSequence({
          sequenceStart, stopsToSequence: _liveStops,
          resolvedHomePosition: destination || (withHome ? resolvedHomePosition : null),
          hereApiKey, hereTransportMode: hereMode,
          deliveryDate, currentLocalTime, currentMinutes, includeTimeWindows: true,
          windowSway: 30,
          driverId, userName: _driverUserName
        });
        const _liveResult = Array.isArray(_liveAttempt.data?.results) ? _liveAttempt.data.results[0] : null;
        const _liveWaypoints = Array.isArray(_liveResult?.waypoints) ? _liveResult.waypoints : [];
        if (_liveAttempt.response.ok && _liveResult && _liveWaypoints.length > 0) {
          attempt = _liveAttempt;
          result = _liveResult;
          waypoints = _liveWaypoints;
          interconnections = Array.isArray(_liveResult.interconnections) ? _liveResult.interconnections : [];
        }
      }
    }

    if ((!attempt.response.ok || !result || waypoints.length === 0) && attempt.includeTimeWindows) {
      console.warn(`⚠️ [clientRouteEngine] ${source} — HERE time-window attempt FAILED (status=${attempt.response.status}), retrying WITHOUT time windows`);
      usedTimeWindows = false;
      attempt = await callHereSequence({
        sequenceStart, stopsToSequence: seqStops,
        resolvedHomePosition: destination || (withHome ? resolvedHomePosition : null),
        hereApiKey, hereTransportMode: hereMode,
        deliveryDate, currentLocalTime, currentMinutes, includeTimeWindows: false,
        driverId, userName: _driverUserName
      });
      result = Array.isArray(attempt.data?.results) ? attempt.data.results[0] : null;
      waypoints = Array.isArray(result?.waypoints) ? result.waypoints : [];
      interconnections = Array.isArray(result?.interconnections) ? result.interconnections : [];
    } else {
      console.log(`✅ [clientRouteEngine] ${source} — HERE sequencing ${usedTimeWindows ? 'WITH time windows' : 'WITHOUT time windows'} (status=${attempt.response.status}, ${waypoints.length} waypoints)`);
    }

    if (!attempt.response.ok || !result || waypoints.length === 0) {
      console.warn(`[clientRouteEngine] ${source} — HERE sequencing FAILED (mode=${hereMode}, status=${attempt.response.status}), crow-flies fallback`);
      usedFallbackOrdering = true;
      const sorted = [...seqStops].sort((a, b) => {
        const distA = calculateCrowFliesDistance(origin.lat, origin.lng, a.lat, a.lng);
        const distB = calculateCrowFliesDistance(origin.lat, origin.lng, b.lat, b.lng);
        const penA = resolvedHomePosition && withHome ? calculateCrowFliesDistance(a.lat, a.lng, resolvedHomePosition.lat, resolvedHomePosition.lng) : 0;
        const penB = resolvedHomePosition && withHome ? calculateCrowFliesDistance(b.lat, b.lng, resolvedHomePosition.lat, resolvedHomePosition.lng) : 0;
        return (distA - penA * 0.15) - (distB - penB * 0.15);
      });
      let prev = origin;
      const legs = sorted.map(s => {
        const d = calculateCrowFliesDistance(prev.lat, prev.lng, s.lat, s.lng);
        prev = { lat: s.lat, lng: s.lng };
        return { duration: Math.ceil((d / 40) * 60 * 60 * 1.3), distance: d * 1000 };
      });
      return { orderedStops: sorted, legs };
    }

    console.log(`[clientRouteEngine] ${source} — HERE sequencing OK (mode=${hereMode}): ${waypoints.length} waypoints`);
    const _seqOrder = waypoints.filter(wp => wp.id !== 'driverStart' && wp.id !== 'driverEnd').sort((a, b) => (a.sequence || 0) - (b.sequence || 0)).map(wp => wp.id);
    const _existingOrder = seqStops.map(s => s.delivery.stop_id || s.delivery.delivery_id || s.delivery.id);
    const _orderChanged = _seqOrder.length === _existingOrder.length && _seqOrder.some((id, i) => id !== _existingOrder[i]);
    console.log(`[clientRouteEngine] ${source} — HERE seq order: [${_seqOrder.join(',')}] vs existing: [${_existingOrder.join(',')}] changed=${_orderChanged}`);
    console.warn(`[HereOrder] ${source} — sway=±${_acceptedSway} changed=${_orderChanged} order=${_seqOrder.map((id) => String(id).slice(-3)).join(',')}`);
    const ordered = waypoints
      .filter(wp => wp.id !== 'driverStart' && wp.id !== 'driverEnd')
      .sort((a, b) => (a.sequence || 0) - (b.sequence || 0))
      .map(wp => ({
        stop: seqStops.find(s => (s.delivery.stop_id || s.delivery.delivery_id || s.delivery.id) === wp.id) || null,
        waypoint: wp
      }))
      .filter(item => item.stop);
    const icByTo = new Map(interconnections.map(i => [i.toWaypoint, i]));
    const legs = ordered.map((item, idx) => {
      const ic = icByTo.get(item.waypoint.id);
      if (idx === 0) {
        const d = calculateCrowFliesDistance(origin.lat, origin.lng, item.stop.lat, item.stop.lng);
        return ic ? { duration: Number(ic.time || 0), distance: Number(ic.distance || 0) }
                  : { duration: Math.ceil((d / 40) * 60 * 60 * 1.3), distance: d * 1000 };
      }
      return { duration: Number(ic?.time || 0), distance: Number(ic?.distance || 0) };
    });
    // OWNER RULE (Nov 26 2026): a start time is a floor, never an appointment —
    // fill the idle wait at a not-yet-open stop with the stops behind it.
    const _banded = enforceWindowBands(ordered.map(i => i.stop), currentMinutes, true);
    const _filled = fillUnopenedWindowWait(_banded, legs, currentMinutes);
    // A pickup must never be pushed past its own window close by stops whose
    // floors are later than the pickup's start (owner report Nov 30 2026).
    const _rescued = rescueLatePickups(_filled.stops, currentMinutes);
    // ── ENGINE PARITY PROBE (owner report Dec 1 2026) ──────────────────────
    // "both engines produced two completely different route optimizations with
    // the exact same stops and time windows". The two engines build their own
    // HERE payload, so the only way to prove where they diverge is to log the
    // SAME signature on both sides: departure, search mode, sway, window count
    // and the final order. console.warn survives release builds and lands in
    // RemoteLogEntry, so a double run can be diffed line for line.
    try {
      const _sigOrder = _rescued.map((st) => String(st?.delivery?.stop_id || st?.delivery?.id || '')).join(',');
      const _sigWin = _rescued.map((st) => `${String(st?.delivery?.stop_id || st?.delivery?.id || '').slice(-4)}:${st?.windowStart || '-'}/${st?.windowEnd || '-'}`).join(' ');
      console.warn(`[SeqParity] client depart=${buildLocalIso(deliveryDate, currentLocalTime || formatMinutesToTime(currentMinutes))} pref=${getPolylineRoutePrefs()?.routePreference || 'fastest'} traffic=${getPolylineRoutePrefs()?.trafficAware === true ? 'on' : 'off'} sway=${_acceptedSway} now=${currentMinutes} n=${_rescued.length} origin=${origin?.lat?.toFixed(5)},${origin?.lng?.toFixed(5)} order=${_sigOrder}`);
      console.warn(`[SeqParity] client windows ${_sigWin}`);
    } catch (_sigErr) {
      // A swallowed error here is why the client signature was missing from the
      // Dec 1 double run and only the server side could be diffed. Never silent.
      console.warn(`[SeqParity] client signature failed: ${_sigErr?.message || _sigErr}`);
    }
    // ── CLOSING-LOOP REPAIR (owner report Dec 21 2026) ────────────────────
    // Runs on the final order, after the window bands and the pickup rescue,
    // so it only ever smooths what those passes left in place.
    const _loop = repairClosingLoops(_rescued, origin, currentMinutes);
    if (_loop.moved > 0) {
      const _loopLegs = [];
      let _loopPrev = origin;
      for (const _st of _loop.stops) {
        const _d = calculateCrowFliesDistance(_loopPrev.lat, _loopPrev.lng, _st.lat, _st.lng);
        _loopLegs.push({ duration: Math.ceil((_d / 40) * 60 * 60 * 1.3), distance: _d * 1000 });
        _loopPrev = { lat: _st.lat, lng: _st.lng };
      }
      console.warn(`[LoopRepair] ${source} — closing loop removed, moved ${_loop.moved} stop(s): order=${_loop.stops.map((st) => String(st?.delivery?.stop_id || st?.delivery?.id || '').slice(-3)).join(',')} (legs redrawn by the repolyline pass)`);
      return { orderedStops: _loop.stops, legs: _loopLegs };
    }
    return { orderedStops: _rescued, legs: _filled.legs };
  };

  if (preserveExistingOrder) {
    // VISIBLE IN PRODUCTION (owner asked why no HERE sequencing call was made,
    // Nov 12 2026): console.log is stripped from release builds, so a skipped
    // search left no trace anywhere. This makes it explicit.
    console.warn(`[clientRouteEngine] ${source} — HERE sequencing SKIPPED: preserveExistingOrder (${orderedOptimizationStops.length} stop(s) kept in given order, no findsequence2 call)`);
    routeStops = [...orderedOptimizationStops];
    let prevPos = currentPosition;
    for (const stop of routeStops) {
      const distKm = calculateCrowFliesDistance(prevPos.lat, prevPos.lng, stop.lat, stop.lng);
      directionsLegs.push({ duration: Math.ceil((distKm / 40) * 60 * 60 * 1.3), distance: distKm * 1000 });
      prevPos = { lat: stop.lat, lng: stop.lng };
    }
  } else if (stopsToSequence.length > 0) {
    console.warn(`[clientRouteEngine] ${source} — calling HERE findsequence2 for ${stopsToSequence.length} stop(s) (locked next: ${routeOriginStop?.delivery?.id || 'none'})`);
    console.log(`[clientRouteEngine] ${source} — calling HERE findsequence2 for ${stopsToSequence.length} stops`);

    // ── Mixed-mode sequencing ─────────────────────────────────────────────
    // Detect whether we have a cycling segment (Start marker + End marker + cycling stops).
    // If so, run TWO-LEG sequencing within this single optimization call:
    //   Leg 1 (cycling): origin = last finished stop (or locked next), dest = end marker, mode = bicycle
    //   Leg 2 (driving): origin = end marker, dest = driver home, mode = car
    // Then stitch: [locked next] → [start marker] → [cycling stops (HERE-ordered)] → [end marker] → [driving stops (HERE-ordered)]
    // The start marker is NOT a HERE waypoint — it's a fixed positional anchor placed before cycling stops.
    // The end marker is the destination anchor for the cycling leg AND the origin for the driving leg.

    // Search ALL ordered stops (not just stopsToSequence) because the start marker
    // may be the locked isNextDelivery stop (routeOriginStop) and thus excluded from stopsToSequence.
    const startMarker = orderedOptimizationStops.find(s =>
      s.delivery.is_cycling_marker && (s.delivery.delivery_notes || '').toLowerCase().includes('start')
    ) || null;
    const endMarker = orderedOptimizationStops.find(s =>
      s.delivery.is_cycling_marker && (s.delivery.delivery_notes || '').toLowerCase().includes('end')
    ) || null;
    // The split requires the END marker (cycling loop exit + driving-leg origin).
    // A COMPLETED start marker does NOT disable the split: the driver is already
    // mid-loop, so the cycling leg simply originates from the locked-next stop
    // (current cycling stop) or the last finished stop — see cyclingLegOrigin.
    // Only a missing/incomplete-absent END marker falls back to single-pool
    // driving optimization (Robert's rule, Sep 8 2026).
    // OWNER DIRECTIVE (Nov 12 2026): an END marker with no cycling stops left to
    // ride is not a cycling shape — it is where driving resumes. Sequencing then
    // runs as ONE driving pool (the end marker is the locked next stop).
    const hasCyclingSegment = !!endMarker && hasPendingCyclingLoop(orderedOptimizationStops);

    if (hasCyclingSegment) {
      // Split stopsToSequence into two pools (markers are NOT waypoints):
      //   drivingPool: non-cycling, non-marker stops
      //   cyclingPool: stops with transport_mode='cycling' (excludes the markers themselves)
      const drivingPool = stopsToSequence.filter(s =>
        !s.delivery.is_cycling_marker &&
        String(s.delivery.transport_mode || 'driving').toLowerCase() !== 'cycling'
      );
      const cyclingPool = stopsToSequence.filter(s =>
        !s.delivery.is_cycling_marker &&
        String(s.delivery.transport_mode || '').toLowerCase() === 'cycling'
      );

      console.log(`[clientRouteEngine] ${source} — mixed-mode sequencing: ${drivingPool.length} driving, ${cyclingPool.length} cycling, 2 markers`);

      // Leg 1: Cycling leg
      // Origin = last finished stop (currentPosition) or locked next stop, whichever is closer to cycling
      // Destination = cycling end marker (HERE 'end' anchor)
      // Waypoints = cycling-mode stops only (bicycle mode)
      const cyclingLegOrigin = routeOriginStop
        ? { lat: routeOriginStop.lat, lng: routeOriginStop.lng }
        : currentPosition;
      const cyclingDest = { lat: endMarker.lat, lng: endMarker.lng };
      const { orderedStops: orderedCycling, legs: cyclingLegs } = await runHereSequence({
        sequenceStart: cyclingLegOrigin,
        stops: cyclingPool,
        origin: cyclingLegOrigin,
        hereMode: winterAdjustedTravelMode('cycling') === 'pedestrian' ? 'pedestrian' : 'bicycle',
        destination: cyclingDest
      });

      // Leg 2: Driving leg
      // Origin = cycling end marker (driver exits cycling loop here, gets back in car)
      // Destination = driver's home (HERE 'end' anchor via withHome=true)
      // Waypoints = driving-mode stops only (car mode)
      const drivingLegOrigin = { lat: endMarker.lat, lng: endMarker.lng };
      const { orderedStops: orderedDriving, legs: drivingLegs } = await runHereSequence({
        sequenceStart: drivingLegOrigin,
        stops: drivingPool,
        origin: drivingLegOrigin,
        hereMode: 'car',
        withHome: true
      });

      // Stitch the final route:
      // [locked next (if any)] → [start marker] → [cycling stops (HERE-ordered)] → [end marker] → [driving stops (HERE-ordered)]
      // If the start marker IS the locked next stop, don't duplicate it.
      const isRouteOriginStart = routeOriginStop && startMarker &&
        routeOriginStop.delivery.id === startMarker.delivery.id;
      // OWNER FIX (Oct 29 2026): a FINISHED cycling marker must never be
      // re-stitched into the ordered list — it already sits in the finished
      // block (startOrder counts it), so re-adding it consumed a fresh sequence
      // slot: the end marker came out one too high and the following stop shared
      // its number, pushing every later stop_order +1 across the app.
      const _isFinishedStop = (st) => ['completed', 'failed', 'cancelled'].includes(String(st?.delivery?.status || ''));
      const stitchedStops = [
        ...(routeOriginStop ? [routeOriginStop] : []),
        ...(startMarker && !isRouteOriginStart && !_isFinishedStop(startMarker) ? [startMarker] : []),
        ...orderedCycling,
        ...(endMarker && !_isFinishedStop(endMarker) ? [endMarker] : []),
        ...orderedDriving,
      ];

      // Build directionsLegs for stitched stops
      const stitchedLegs = [];
      let legCursor = currentPosition;

      for (const stop of stitchedStops) {
        const isLockedNext = routeOriginStop && stop.delivery.id === routeOriginStop.delivery.id;
        const isStart = !isLockedNext && startMarker && stop.delivery.id === startMarker.delivery.id;
        const isEnd = endMarker && stop.delivery.id === endMarker.delivery.id;
        const isCyclingStop = orderedCycling.includes(stop);
        const isDrivingStop = orderedDriving.includes(stop);

        if (isLockedNext) {
          const d = calculateCrowFliesDistance(legCursor.lat, legCursor.lng, stop.lat, stop.lng);
          stitchedLegs.push({ duration: Math.ceil((d / 40) * 60 * 60 * 1.3), distance: d * 1000 });
        } else if (isStart) {
          // Drive from locked next (or currentPosition) to Start marker
          const d = calculateCrowFliesDistance(legCursor.lat, legCursor.lng, stop.lat, stop.lng);
          stitchedLegs.push({ duration: Math.ceil((d / 40) * 60 * 60 * 1.3), distance: d * 1000 });
        } else if (isCyclingStop) {
          const idx = orderedCycling.indexOf(stop);
          stitchedLegs.push(cyclingLegs[idx] || { duration: 0, distance: 0 });
        } else if (isEnd) {
          // Cycle from last cycling stop (or start marker) to End marker
          const d = calculateCrowFliesDistance(legCursor.lat, legCursor.lng, stop.lat, stop.lng);
          stitchedLegs.push({ duration: Math.ceil((d / 20) * 60 * 60 * 1.2), distance: d * 1000 });
        } else if (isDrivingStop) {
          const idx = orderedDriving.indexOf(stop);
          stitchedLegs.push(drivingLegs[idx] || { duration: 0, distance: 0 });
        }
        legCursor = { lat: stop.lat, lng: stop.lng };
      }

      routeStops = stitchedStops;
      directionsLegs = stitchedLegs;
    } else {
      // Pure driving (or no cycling segment) — SINGLE HERE call + local window enforcement.
      //
      // HERE findsequence2's `acc` constraints are SOFT: they allow arriving BEFORE a
      // time window opens and waiting, so HERE optimizes driving time — NOT window
      // compliance. Afternoon-window stops can come back sequenced for the morning.
      //
      // Fix (Sep 10, 2026): ONE findsequence2 call for the whole pool (HERE re-sequences
      // all waypoints regardless of request order — presorting the request is ignored
      // by the API), then enforce chronology LOCALLY: stable-sort HERE's sequence by
      // 2-hour window band, preserving HERE's order WITHIN each band (its drive-time
      // optimization stays intact inside a band). Windowless stops sort last.
      // Replaces the Sep 1 per-bucket approach that cost one HERE call per window
      // band (4+ calls per optimization as window groups accumulate through the day).
      //
      // Legs for transitions that moved in the sort get crow-flies placeholders
      // (same formula as the old bucket connectors); preserved transitions keep
      // HERE's real leg data. The polyline pass that follows rebuilds ETAs/distances
      // from real road geometry, so placeholders never surface to drivers.
      // LIVE ARRIVAL ANCHOR (Nov 30 2026): with nothing finished yet the driver's live
      // GPS, not home, is where the tour really starts.
      const seqOrigin = routeOriginStop ? { lat: routeOriginStop.lat, lng: routeOriginStop.lng } : (_liveGpsOrigin || currentPosition);
      const hereMode = cyclingSegmentOnly ? cyclingHereMode : hereTransportMode;

      const hasTimeWindows = stopsToSequence.some(s =>
        s.windowStart && parseTimeToMinutes(s.windowStart) > 0
      );

      const { orderedStops, legs } = await runHereSequence({
        sequenceStart: seqOrigin,
        stops: stopsToSequence,
        origin: seqOrigin,
        hereMode,
        withHome: true
      });

      // ── OWNER SPEC (Nov 3 2026): HERE owns the order ────────────────────
      // HERE now receives the REAL windows (both sides, ±30-minute sway, past
      // starts clamped to the current time, pickups never gated), so it can
      // sequence by road while honouring the windows. The 2-hour band sort and
      // the closes-first / deadline hoists that used to run here are GONE:
      // they were what pushed a far-west stop to the middle of the route and
      // dragged the north stops into a double run. Less code, better order.
      const finalStops = orderedStops;
      const finalLegs = legs;

      routeStops = [...routeStops, ...finalStops];
      directionsLegs = routeOriginStop
        ? [
            (() => { const _o = _liveGpsOrigin || currentPosition; const d = calculateCrowFliesDistance(_o.lat, _o.lng, routeOriginStop.lat, routeOriginStop.lng); return { duration: Math.ceil((d / 40) * 60 * 60 * 1.3), distance: d * 1000 }; })(),
            ...finalLegs
          ]
        : finalLegs;
    }
  }

  // OWNER RULE (Nov 30 2026): the pending stops set aside above are appended
  // AFTER the sequenced active stops, in their existing order, so they keep
  // their place on the route without influencing the new active stop.
  if (_pendingAsideStops.length > 0) {
    const _asideSorted = _pendingAsideStops.slice().sort((a, b) =>
      (Number(a.delivery?.stop_order) || 9999) - (Number(b.delivery?.stop_order) || 9999));
    // OWNER FIX (Nov 30 2026): a set-aside pending stop goes back BEHIND its own
    // pickup, never at the end of the day. Appending them at the tail parked every
    // Kingsway pending stop after the 17:30 pickup (ETAs 18:00) and pushed the
    // ladder past Melissa's 11:30 floor.
    for (const _st of _asideSorted) {
      if (routeStops.some((x) => x.delivery?.id === _st.delivery?.id)) continue;
      const _puid = String(_st.delivery?.puid || '');
      let _at = -1;
      if (_puid) {
        for (let i = routeStops.length - 1; i >= 0; i--) {
          const _row = routeStops[i];
          const _rowKey = String(_row?.delivery?.puid || _row?.delivery?.stop_id || '');
          if (_rowKey === _puid) { _at = i; break; }
        }
      }
      if (_at >= 0) routeStops.splice(_at + 1, 0, _st);
      else routeStops.push(_st);
    }
    directionsLegs = [];
    let _prevAside = null;
    for (const _st of routeStops) {
      const _km = _prevAside ? calculateCrowFliesDistance(_prevAside.lat, _prevAside.lng, _st.lat, _st.lng) : 0;
      directionsLegs.push({ duration: Math.ceil((_km / 40) * 60 * 60 * 1.3), distance: _km * 1000 });
      _prevAside = _st;
    }
  }

  // ── NO PICKUP-BLOCK REGROUPING AFTER SEQUENCING (owner report Dec 4 2026) ──
  // "when the optimizer starts for some weird reason it's putting all of the
  // pending stops at the top of the list even though they may have pre-generated
  // etas that filter them further down the list and their stop order numbers would
  // filter them further down as well. The only real rule that matters is pending
  // stops cannot be optimized before their pickup location but an already in
  // transit stop for a pickup that has not been finished yet can be optimized
  // before it's assigned pickup location other than that it's time window based
  // and then distance based for the best, fastest, shortest route choices. And a
  // delivery time start means that delivery can be used anytime after that time."
  // The Nov 30 block pass here gathered every stop sharing a puid into ONE block at
  // the spot of its first appearance and sorted the block by start floor, in-hand
  // first. Pending Londonderry stops carry the pickup's own 16:05 start, so they
  // sorted ahead of every 17:00 to 19:30 in-transit stop and were dragged to the
  // front, undoing what HERE sequenced from windows and distance and what the
  // pre-generated ETAs and stop orders said. A start time is a gate ("usable any
  // time after"), never a position, and a pickup block is not a sequencing unit.
  // Only ONE rule survives, and it is yours: a PENDING stop is never ahead of its
  // own pickup. It is applied as a minimal repair that moves ONLY a stop that
  // breaks it (just behind its pickup), and leaves every other position exactly as
  // the sequencer and the ETA ladder produced it. In-hand stops are never touched.
  if (routeStops.length > 1) {
    const _statusOfRs = (st) => String(st?.delivery?.status || '').toLowerCase();
    const _pickupKeyOfRs = (st) => String(st?.delivery?.stop_id || st?.delivery?.puid || '');
    const _repaired = routeStops.slice();
    let _moves = 0;
    // Client parity with the server: a fresh Return/Retry (in hand) that the
    // sequencer parked BEHIND pending stops of its own pickup is lifted to just
    // ahead of the first of them, but only when its own start is at/before theirs.
    // Nothing else changes position.
    for (let i = 0; i < _repaired.length; i += 1) {
      const st = _repaired[i];
      if (!['en_route', 'in_transit'].includes(_statusOfRs(st))) continue;
      const d = st.delivery || {};
      if (!d.patient_id || !d.puid) continue;
      const fp = _repaired.findIndex((x) => _statusOfRs(x) === 'pending' && String(x.delivery?.puid || '') === String(d.puid));
      if (fp < 0 || fp > i) continue;
      const own = parseTimeToMinutes(d.delivery_time_start);
      const theirs = parseTimeToMinutes(_repaired[fp].delivery?.delivery_time_start);
      if (Number.isFinite(own) && Number.isFinite(theirs) && own > theirs) continue;
      const [m] = _repaired.splice(i, 1);
      _repaired.splice(fp, 0, m);
      _moves += 1;
    }
    for (let guard = 0; guard < _repaired.length * 2; guard += 1) {
      let fixed = true;
      for (let i = 0; i < _repaired.length; i += 1) {
        const st = _repaired[i];
        if (_statusOfRs(st) !== 'pending') continue;
        const d = st.delivery || {};
        if (!d.patient_id || !d.puid) continue;
        const pIdx = _repaired.findIndex((x) => x !== st && (x.isPickup === true || isPickupRecord(x.delivery))
          && _pickupKeyOfRs(x) === String(d.puid));
        if (pIdx < 0 || pIdx < i) continue; // pickup absent or already ahead of it
        const [moved] = _repaired.splice(i, 1);
        _repaired.splice(pIdx, 0, moved); // lands right behind its pickup (pickup shifted left by one)
        _moves += 1;
        fixed = false;
        break;
      }
      if (fixed) break;
    }
    if (_moves > 0) {
      routeStops = _repaired;
      directionsLegs = [];
      let _prevStop = null;
      for (const _st of routeStops) {
        const _km = _prevStop ? calculateCrowFliesDistance(_prevStop.lat, _prevStop.lng, _st.lat, _st.lng) : 0;
        directionsLegs.push({ duration: Math.ceil((_km / 40) * 60 * 60 * 1.3), distance: _km * 1000 });
        _prevStop = _st;
      }
      console.warn(`[clientRouteEngine] ${source} — ${_moves} pending stop(s) moved behind their own pickup (only a pending stop is gated; no block regrouping)`);
    }
  }

  // ── Enforce cycling marker positional constraints ────────────────────────
  // Markers are already sequenced by HERE along with other stops.
  // "Fixed" means only positional: Start marker must be the ORIGIN of the cycling
  // segment (before all cycling-mode stops), End marker must be AFTER all cycling-mode
  // stops and before remaining driving-mode stops. If HERE placed them correctly, this
  // is a no-op. If not (e.g. marker was in_transit and locked first), we enforce it.
  if (cyclingMarkers.length > 0) {
    for (const marker of cyclingMarkers) {
      const notes = (marker.delivery_notes || '').toLowerCase();
      const isEndMarker = notes.includes('end');
      const markerIdx = routeStops.findIndex(s => s.delivery.id === marker.id);
      if (markerIdx === -1) continue; // already handled below if missing

      if (!isEndMarker) {
        // Start marker: must be before ANY cycling-mode non-marker stop
        const firstCyclingIdx = routeStops.findIndex(s =>
          s.delivery.transport_mode === 'cycling' && !s.delivery.is_cycling_marker
        );
        if (firstCyclingIdx !== -1 && markerIdx > firstCyclingIdx) {
          // Move start marker to just before the first cycling stop
          const [removed] = routeStops.splice(markerIdx, 1);
          const newFirstCyclingIdx = routeStops.findIndex(s =>
            s.delivery.transport_mode === 'cycling' && !s.delivery.is_cycling_marker
          );
          routeStops.splice(Math.max(0, newFirstCyclingIdx), 0, removed);
          console.log(`[clientRouteEngine] ${source} — repositioned cycling START marker before cycling stops`);
        }
      } else {
        // End marker: must be after ALL cycling-mode non-marker stops
        let lastCyclingIdx = -1;
        for (let ri = 0; ri < routeStops.length; ri++) {
          if (routeStops[ri].delivery.transport_mode === 'cycling' && !routeStops[ri].delivery.is_cycling_marker) {
            lastCyclingIdx = ri;
          }
        }
        const currentMarkerIdx = routeStops.findIndex(s => s.delivery.id === marker.id);
        if (lastCyclingIdx !== -1 && currentMarkerIdx < lastCyclingIdx) {
          // Move end marker to just after the last cycling stop
          const [removed] = routeStops.splice(currentMarkerIdx, 1);
          const newLastCyclingIdx = routeStops.findIndex((s, ri) =>
            ri > 0 &&
            routeStops[ri - 1].delivery.transport_mode === 'cycling' &&
            !routeStops[ri - 1].delivery.is_cycling_marker &&
            (routeStops[ri].delivery.transport_mode !== 'cycling' || routeStops[ri].delivery.is_cycling_marker)
          );
          const insertAt = newLastCyclingIdx !== -1 ? newLastCyclingIdx : routeStops.length;
          routeStops.splice(insertAt, 0, removed);
          console.log(`[clientRouteEngine] ${source} — repositioned cycling END marker after cycling stops`);
        }
      }
    }
    console.log(`[clientRouteEngine] ${source} — cycling marker positional check complete (total routeStops=${routeStops.length})`);
  }

  // ── Unit-number micro-sort (clustered stops sort by unit) ─────────────────
  _unitNumberMicroSort(routeStops, patientMap, storeMap);

  // Dispatch phase event: polyline generation starting
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('routeOptimizationPhase', { detail: { phase: 'polylines', source, driverId, deliveryDate } }));
  }

  // ── Generate polylines via the shared helper ──────────────────────────────
  // Polyline generation is identical for current and future routes (shared
  // generateRoutePolylines helper). Only the ordering (HERE sequencing here vs
  // puid-chain in _handleFutureRoute) and the leg origin differ between paths.
  let segmentPolylineByDeliveryId = new Map();
  // Deviation-waypoint transfer bookkeeping (Sep 17 2026). Declared at function
  // scope — the writeBatch loop below (outside the polyline-phase block) reads it.
  // Empty when no transfer happened → no deviation_waypoints field is written.
  const deviationTransferChanges = new Map(); // deliveryId -> new deviation_waypoints
  // ── Order-unchanged polyline skip (owner request, Oct 5 2026) ──────────────
  // If the optimizer kept every active stop in its existing stop_order, tell
  // the generator: it then skips polyline generation entirely (same geometry
  // already stored) and only ETAs update — unless the current leg genuinely
  // differs (missing legs, moved origin anchor, live-GPS via point), in which
  // case ONLY that leg regenerates. Excluded when the caller explicitly
  // manages order/polyline intent: preserveExistingOrder (drag-reorder,
  // travel-mode change, Reset Polylines) and the cycling/driving
  // segment-only regens. Declared at function scope so the
  // ETA phase below can read it (it sits outside the polyline phase's block).
  // OWNER DIRECTIVE (re-stated Nov 12 2026, Robert's current leg home -> stop 1
  // vanished after a manual optimize / Quick Route Adjustments re-optimize and
  // only came back when deviation detection redrew it): polyline generation
  // ALWAYS regenerates. The "optimizer kept the existing order, skip polylines"
  // shortcut that lived here was re-added by the Nov 5 leg-gap-heal work and is
  // REMOVED again - it must never come back. Skipping generation left the stored
  // current leg to be cleared or stale-written, so the first leg disappeared
  // instead of being rebuilt.
  const orderUnchangedForPolylines = false;

  const activeRouteStops = routeStops.filter(s => s.delivery.status !== 'pending' || s.delivery.is_cycling_marker || (cyclingSegmentOnly && String(s.delivery.transport_mode || '').toLowerCase() === 'cycling'));
  console.log(`[clientRouteEngine] ${source} — POLYLINE PHASE: routeStops=${routeStops.length}, activeRouteStops=${activeRouteStops.length} (pending excluded from polylines)`);
  if (activeRouteStops.length > 0) {
    // ── POLYLINE ORIGIN — DETERMINISTIC (owner directive, Nov 16 2026) ───────
    // Two inputs, nothing else:
    //   1. the most recent FINISHED stop taken by STOP ORDER (highest finished
    //      stop_order), because every leg downstream is drawn in stop order; or
    //   2. the driver's home when no stop has been finished yet.
    // No live GPS origin, no cycling-marker anchor, no parked-at-stop distance
    // test, no re-anchoring pass.
    // SHARED RULE (routeRules.js pickPolylineOrigin): highest finished stop_order,
    // then home, never the live GPS and never the first active stop. The server
    // engine calls the SAME function, so the two can never disagree.
    // OWNER BUG (Nov 20 2026): the cycling start marker at stop 25 was pinned to
    // the Callingwood pickup at stop 8 - a 32.6 km leg where the real one was 3 km
    // from stop 24. Cause: a finished stop whose patient/store lookup missed was
    // DROPPED from the candidates, so the pick fell back to the newest finished
    // stop that still resolved. Every finished stop now stays in the race and its
    // coordinates are repaired from its own stored polyline end.
    const _originCoordsOf = (d) => {
      if (!d) return null;
      const patientMissing = !!d.patient_id && !patientMap?.get?.(d.patient_id);
      const direct = patientMissing ? null : getDeliveryCoords(d, patientMap, storeMap);
      if (direct) return direct;
      const fromPoly = polylineEndPoint(d);
      if (fromPoly) return fromPoly;
      return getDeliveryCoords(d, patientMap, storeMap);
    };
    const _sharedOriginPick = pickPolylineOrigin({
      finishedWithCoords: (completedDeliveries || []).map((d) => {
        const c = _originCoordsOf(d);
        return {
          lat: c ? Number(c.lat) : null,
          lng: c ? Number(c.lon ?? c.lng) : null,
          stop_order: d.stop_order,
          record: d,
        };
      }),
      home: resolvedHomePosition,
      resolveMissingCoords: (rec) => polylineEndPoint(rec),
    });
    const _lastFinishedByOrder = _sharedOriginPick?.record ? { d: _sharedOriginPick.record } : null;
    const _homeCoords = resolvedHomePosition
      ? { lat: Number(resolvedHomePosition.lat), lon: Number(resolvedHomePosition.lon ?? resolvedHomePosition.lng) }
      : null;
    let polylineOrigin = _sharedOriginPick
      ? { lat: Number(_sharedOriginPick.lat), lon: Number(_sharedOriginPick.lng) }
      : null;
    const _polylineOriginSource = _sharedOriginPick?.source || 'none';
    if (polylineOrigin) {
      console.log(`[clientRouteEngine] ${source} — polylineOrigin=(${polylineOrigin.lat.toFixed(4)}, ${polylineOrigin.lon.toFixed(4)}) originSource=${_polylineOriginSource}`);
    } else {
      console.warn(`[clientRouteEngine] ${source} — no polyline origin (no finished stop and no home on file) — legs will not be generated`);
    }


    // ── Deviation waypoint transfer (Sep 17 2026) ──────────────────────────
    // Deviation points live on the stop the driver was heading to when the
    // route deviated (recorded by currentLegRegenerator). If this run
    // re-sequenced the route so a DIFFERENT stop is now next, the points must
    // TRANSFER to the new next stop — the regenerated current leg then bends
    // through the path actually driven instead of snapping back to the
    // theoretical route (owner's request). Terminal stops never enter
    // routeStops, so completed legs keep their historical points for admin
    // completed-route regens. Changes are reflected in the writeBatch so the
    // transfer is committed atomically with stop_order/polyline.
    // HARDCENED (Sep 17 fix): the whole step is fault-isolated — corrupted or
    // blank deviation data can NEVER break an optimization.
    try {
      {
      const validWaypoint = (p) => p && Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng));
      const inFlightStops = routeStops.filter((rs) => ['en_route', 'in_transit'].includes(String(rs.delivery?.status || '')));
      const harvest = [];   // points from in-flight stops that are no longer next
      const holderStops = []; // stops whose points we may need to move
      for (const rs of inFlightStops) {
        const pts = Array.isArray(rs.delivery?.deviation_waypoints) ? rs.delivery.deviation_waypoints.filter(validWaypoint) : [];
        if (pts.length > 0) holderStops.push({ rs, pts });
      }
      if (holderStops.length > 0) {
        // New next stop — same priority formula the writeBatch uses below
        // (explicit lock → first non-ISP/ISD when the lock is cleared or the
        // route hasn't started). ISP/ISD swaps haven't run yet, but they never
        // affect the first NON-InterStore stop, so the result is identical.
        const _routeInProgress = completedDeliveries.length > 0;
        const firstNonInterStore = inFlightStops.find((rs) => !isInterStoreDelivery(rs.delivery?.delivery_id)) || null;
        // FLAG-ON-THE-STOP PARITY (owner report Nov 19 2026): the writeBatch's
        // next-stop rule honours isNextDelivery carried by the stop itself
        // (rule 2 below), but this transfer only consulted the caller's param —
        // so a mid-route run that did not pass one found newNextId = null and
        // moved NOTHING. That is exactly the cycling-marker case: the start
        // marker is flagged next after the loop is created, and the previous
        // stop's deviation points were left stranded on it (and then dropped
        // once it completed). Same ladder as the writeBatch now: caller param →
        // flag on the stop → first accepted active stop.
        const newNextId = (explicitNextDelivery && !clearNextDeliveryLock ? explicitNextDelivery.id : null)
          || (!clearNextDeliveryLock
            ? (inFlightStops.find((rs) => rs.delivery?.isNextDelivery === true)?.delivery?.id || null)
            : null)
          || (clearNextDeliveryLock || !_routeInProgress
            ? (firstNonInterStore?.delivery?.id || inFlightStops[0]?.delivery?.id || null)
            : null);
        const keepers = newNextId ? holderStops.filter((h) => h.rs.delivery.id === newNextId) : holderStops;
        const movers = newNextId ? holderStops.filter((h) => h.rs.delivery.id !== newNextId) : [];
        if (movers.length > 0 && newNextId) {
          // ── ONLY THE STOP THE DRIVER WAS HEADING TO HANDS OFF ────────────────
          // OWNER DIRECTIVE (Nov 19 2026): "if the current stop is stop 20 and
          // polyline generation starts at stop 19, anything to do with stop 18
          // shouldn't even be a factor — it's two stops back." Deviation points
          // are only ever valid as via points on the leg INTO the current next
          // stop (legContributesVias already restricts them to that one leg), so
          // the only legitimate donor is the stop that was the next stop a moment
          // ago. Every other holder is EMPTIED, never merged — merging points
          // from a stop two back dragged an old detour onto the current leg.
          const _prevNext = [...movers].sort((a, b) => {
            const af = a.rs.delivery?.isNextDelivery === true ? 0 : 1;
            const bf = b.rs.delivery?.isNextDelivery === true ? 0 : 1;
            if (af !== bf) return af - bf;
            return (Number(a.rs.delivery?.stop_order) || 999) - (Number(b.rs.delivery?.stop_order) || 999);
          })[0] || null;
          const movedPts = (_prevNext ? _prevNext.pts : [])
            .sort((a, b) => String(a.timestamp || '').localeCompare(String(b.timestamp || '')));
          // Guard: drop points that now sit BEHIND the new leg (closer to the
          // origin than to the new next stop) — the driver has already passed
          // them; routing back through them would zigzag.
          const newNextRs = inFlightStops.find((rs) => rs.delivery.id === newNextId);
          const newNextCoords = newNextRs ? { lat: newNextRs.lat, lng: newNextRs.lng } : null;
          // ── CYCLING START MARKER TARGET (owner report Nov 19 2026) ──────────
          // "Deviation points from the stop that was isNextDelivery before the
          // cycling markers were generated should have transferred to the start
          // marker." When a loop is inserted mid-leg the start marker takes over
          // as next, but its address is the LOOP MOUTH, not the old destination —
          // so the "closer to the new next stop than to the origin" test threw
          // away every point recorded on the leg actually being driven (they sit
          // near the old destination, far from the loop). For a start-marker
          // target the leg is still "origin -> driven path -> loop mouth", so the
          // right filter is the TIMESTAMP rule already used by the stale re-guard
          // below: a point is a valid midway point of this leg when it was
          // recorded AFTER the origin stop was finished. Points from an earlier
          // leg stay dropped (they are behind the origin and would zigzag).
          const _targetIsCyclingStart = !!newNextRs?.delivery?.is_cycling_marker
            && String(newNextRs?.delivery?.delivery_notes || '').toLowerCase().includes('start');
          const _originCompletedMs = latestFinishedDelivery?.actual_delivery_time
            ? new Date(latestFinishedDelivery.actual_delivery_time).getTime() : null;
          const keptPts = !newNextCoords
            ? []
            : (_targetIsCyclingStart
              ? movedPts.filter((pt) => {
                  const vt = pt?.timestamp ? new Date(pt.timestamp).getTime() : NaN;
                  if (!Number.isFinite(vt) || !Number.isFinite(_originCompletedMs)) return true;
                  return vt >= _originCompletedMs;
                })
              : movedPts.filter((pt) => {
                  const dOrigin = haversineKm(polylineOrigin.lat, polylineOrigin.lon, Number(pt.lat), Number(pt.lng));
                  const dNext = haversineKm(newNextCoords.lat, newNextCoords.lng, Number(pt.lat), Number(pt.lng));
                  return dNext <= dOrigin;
                }));
          const existingNextPts = keepers.flatMap((h) => h.pts)
            .sort((a, b) => String(a.timestamp || '').localeCompare(String(b.timestamp || '')));
          const merged = [...existingNextPts, ...keptPts]
            .sort((a, b) => String(a.timestamp || '').localeCompare(String(b.timestamp || '')));
          // No cap (owner rule Dec 11 2026): carry every deviation point of the leg.
          // Move: movers emptied, new next stop receives the merged list.
          for (const h of movers) {
            h.rs.delivery.deviation_waypoints = [];
            deviationTransferChanges.set(h.rs.delivery.id, []);
          }
          if (newNextRs) {
            newNextRs.delivery.deviation_waypoints = merged;
            deviationTransferChanges.set(newNextId, merged);
          }
          console.log(`[clientRouteEngine] ${source} — deviation waypoints transferred: ${movers.length} stop(s) emptied, ${keptPts.length}/${movedPts.length} point(s) moved onto new next stop (merged w/ ${existingNextPts.length} existing)`);
        }

        // ── STALE-POINT RE-GUARD (Oct 22 2026 fix) ──────────────────────────
        // The transfer above only re-guards MOVED points. The new-next stop's
        // OWN points are never re-checked when the ORIGIN advances — a point
        // recorded on an older leg (when a previous stop was 'next', origin
        // several stops back) keeps riding the record, and the next polyline
        // regeneration routes the current leg BACKWARD through it (owner
        // report: leg anchored at stop 21 still included coordinates near
        // stop 20 from a 14:13 deviation, drawn as a 28km zigzag).
        // A deviation point is only a valid midway point of the CURRENT leg
        // (origin = most recent finished stop) when it was recorded AFTER the
        // origin was completed. Applies with or without movers; cleans the
        // record atomically with the commit via deviationTransferChanges.
        if (newNextId) {
          const originCompletedMs = latestFinishedDelivery?.actual_delivery_time
            ? new Date(latestFinishedDelivery.actual_delivery_time).getTime() : null;
          if (Number.isFinite(originCompletedMs)) {
            const holder = holderStops.find((h) => h.rs.delivery.id === newNextId);
            const cur = holder ? (Array.isArray(holder.rs.delivery.deviation_waypoints) ? holder.rs.delivery.deviation_waypoints : []) : [];
            const keptOwn = cur.filter((pt) => {
              const vt = pt?.timestamp ? new Date(pt.timestamp).getTime() : NaN;
              return !Number.isFinite(vt) || vt >= originCompletedMs;
            });
            if (keptOwn.length !== cur.length && holder) {
              holder.rs.delivery.deviation_waypoints = keptOwn;
              deviationTransferChanges.set(newNextId, keptOwn);
              console.log(`[clientRouteEngine] ${source} — stale deviation re-guard: dropped ${cur.length - keptOwn.length} pre-origin point(s) from next stop ${newNextId}`);
            }
          }
        }
      }
    }
    } catch (_devTransferErr) {
      // Fault isolation: a deviation-data problem must never fail the
      // optimization itself. Transfer is a best-effort enhancement.
      console.warn('[clientRouteEngine] deviation waypoint transfer skipped (non-fatal):', _devTransferErr?.message || _devTransferErr);
    }

    // ── Live-GPS via point (Sep 11 2026) ─────────────────────────────────────
    // When the driver is ON DUTY with at least one in-flight (en_route/in_transit)
    // stop, inject their live GPS as a via waypoint right after the polyline origin
    // (last finished stop, or home when none finished). The current-leg polyline then
    // bends through the driver's actual position (covering detours that leave the
    // planned leg), and the next stop's ETA/distance use the GPS→stop portion only.
    // Gates: skipped for explicit segment-only regens (cycling/driving overrides
    // carry hand-picked origins), and when the GPS sits within 100m of the origin
    // (driver hasn't left the anchor — normal generation is already correct).
    const driverOnDuty = ['on_duty', 'online'].includes(String(_driverAppUser?.driver_status || '').toLowerCase());
    const driverGpsCoords = (_driverAppUser?.current_latitude != null && _driverAppUser?.current_longitude != null)
      ? { lat: Number(_driverAppUser.current_latitude), lon: Number(_driverAppUser.current_longitude) }
      : null;
    const hasInFlightStop = activeRouteStops.some(s => ['en_route', 'in_transit'].includes(String(s.delivery?.status || '')));
    // Owner rule (Oct 1 2026): the driver's LIVE GPS only belongs on TODAY's route.
    // A future-date optimization (drag-reorder with preserved order, manual FAB on
    // tomorrow's route, cycling-marker regens) must plan polylines from home/last
    // finished stop — never from where the driver happens to be standing right now.
    // Historical (past) routes get the same exclusion.
    const routeIsToday = !isFutureRoute && !historicalRoute;
    const viaPointAfterOrigin = (routeIsToday && driverOnDuty && hasInFlightStop && driverGpsCoords
      && Number.isFinite(driverGpsCoords.lat) && Number.isFinite(driverGpsCoords.lon)
      && !cyclingSegmentOnly && !drivingSegmentOnly
      && calculateCrowFliesDistance(polylineOrigin.lat, polylineOrigin.lon, driverGpsCoords.lat, driverGpsCoords.lon) > 0.1)
      ? driverGpsCoords
      : null;
    console.log(`[clientRouteEngine] ${source} — live-GPS via point: ${viaPointAfterOrigin ? `(${viaPointAfterOrigin.lat.toFixed(4)}, ${viaPointAfterOrigin.lon.toFixed(4)})` : 'off (gates: onDuty=' + driverOnDuty + ', inFlight=' + hasInFlightStop + ', gps=' + (driverGpsCoords ? 'yes' : 'no') + ')'}`);

    // ── PRE-GENERATION WAYPOINT CLEAR (owner directive Oct 27 2026 evening) ─
    // ANY time polylines are generated: deviation_waypoints are cleared on
    // every ACTIVE stop that is NOT the isNextDelivery stop — just before
    // generation, so the legs drawn in THIS run are clean. The next stop
    // KEEPS its waypoints (they are the live driven path of the current
    // leg); terminal stops keep their vias as history. Stale points on
    // other active stops (older legs, earlier attempts, transfers) must
    // never bend their inbound legs. Clears ride deviationTransferChanges →
    // writeBatch → atomic commit.
    try {
      const _clearedViaIds = [];
      let _keptInHandVia = null;
      const _preserveVias = new Set((Array.isArray(preserveDeviationStopIds) ? preserveDeviationStopIds : []).map(String));
      for (const rs of routeStops) {
        const d = rs?.delivery;
        if (!d || d.isNextDelivery) continue; // next keeps its waypoints
        // ADDRESS-EDIT PROTECTION (owner report Nov 19 2026): correcting a
        // patient's address must never cost the driver the path already driven
        // to that stop, so an explicitly preserved stop keeps its vias.
        if (_preserveVias.has(String(d.id))) continue;
        if (d.is_cycling_marker) continue; // cycling markers carry no vias
        // OWNER MODEL (Nov 9 2026): deviation points exist ONLY on finished stops
        // and on the stop the driver is travelling to. Finished stops keep history;
        // PENDING stops must never carry vias (nobody has driven to them yet), and a
        // second in-hand stop cannot own the current leg either.
        //
        // The Beverly bug: this clear ran while the in-hand stop was momentarily NOT
        // flagged isNextDelivery (the flag is only re-decided further down this same
        // run), so the driven path was wiped for good. An en_route / in_transit stop
        // IS the current target by definition, so the one such stop keeps its vias.
        const _status = String(d?.status || '').toLowerCase();
        const _inHand = _status === 'in_transit' || _status === 'en_route';
        if (_inHand) {
          // OWNER REPORT (Nov 16 2026): "my stop 35's deviation points vanished
          // after I edited the address / started a different stop." Starting a
          // stop sets it to in_transit, so a route can hold SEVERAL in-hand
          // stops at once (stops 34, 35 and 36 were all in_transit that
          // evening). The old single-holder rule kept only the FIRST one and
          // wiped the rest on every optimization, including the stop the driver
          // had actually driven to. Vias are only ever consumed for the current
          // leg and for finished stops, so an extra in-hand stop holding them
          // cannot bend any other leg. Keep them all.
          _keptInHandVia = _keptInHandVia ? `${_keptInHandVia},${d.id}` : String(d.id);
          continue; // the stop(s) being travelled keep the road actually taken
        }
        if (!Array.isArray(d.deviation_waypoints) || d.deviation_waypoints.length === 0) continue;
        d.deviation_waypoints = [];
        deviationTransferChanges.set(String(d.id), []);
        _clearedViaIds.push(String(d.id));
      }
      if (_keptInHandVia) console.log(`[clientRouteEngine] ${source} — kept deviation_waypoints on in-hand stop ${_keptInHandVia} (current leg)`);
      if (_clearedViaIds.length) {
        console.log(`[clientRouteEngine] ${source} — pre-generation clear: emptied deviation_waypoints on ${_clearedViaIds.length} future/extra stop(s)`);
      }
    } catch (_viaClearErr) {
      console.warn('[clientRouteEngine] pre-generation via clear skipped (non-fatal):', _viaClearErr?.message || _viaClearErr);
    }

    // OWNER RULE (Nov 24 2026): a PENDING stop never sits ahead of the pickup that
    // feeds it. The shared rule was applied to the RESPONSE list only, AFTER the ETA
    // ladder had already run, and its isPickup adapter read `st.isPickup` off a raw
    // delivery (always undefined — a pickup is simply a stop with no patient), so it
    // silently did nothing. Pending stops therefore chained from "now" and showed an
    // ETA before their Callingwood pickup. Reorder HERE, before the polylines and the
    // ETA ladder, so geometry, ETAs and stop_order all agree.
    {
      const _beforeIds = routeStops.map((s) => String(s.delivery?.id));
      // OWNER RULE (Nov 26 2026): a stop TRANSFERRED onto TODAY is in hand by
      // definition (the transfer marks it in_transit). A stale copy that still
      // reads 'pending' made the pickup-before-pending rule chain it after its
      // 16:00-18:00 pickup, which is exactly the #5 position with an 18:00 ETA.
      // OWNER RULE (Nov 26 2026): ONE rule for every date. A transferred stop with
      // a blank start is in hand wherever it lands — today or a future date — so it
      // is never chained behind its pickup on any date.
      const _orderingStatus = (st) => {
        const isTransferred = String(st.delivery_notes || '').includes('Delivery Transferred');
        const blankStart = !String(st.delivery_time_start || '').trim();
        if (isTransferred && blankStart) return 'in_transit';
        return st.status;
      };
      const _ordered = sharedEnforcePickupBeforePending(
        routeStops.map((s) => s.delivery),
        {
          idOf: (st) => st.id,
          patientOf: (st) => st.patient_id,
          puidOf: (st) => st.puid,
          statusOf: (st) => _orderingStatus(st),
          isPickupOf: (st) => isPickupRecord(st),
          pickupKeyOf: (st) => st.stop_id,
        },
      );
      const _afterIds = _ordered.map((d) => String(d.id));
      if (_afterIds.join('|') !== _beforeIds.join('|')) {
        const _byId = new Map(routeStops.map((s) => [String(s.delivery?.id), s]));
        const _legById = new Map(routeStops.map((s, i) => [String(s.delivery?.id), directionsLegs?.[i] ?? null]));
        routeStops = _afterIds.map((id) => _byId.get(id)).filter(Boolean);
        if (Array.isArray(directionsLegs)) {
          directionsLegs = routeStops.map((s) => _legById.get(String(s.delivery?.id)) ?? null);
        }
        console.log(`[clientRouteEngine] ${source} — pickup-before-pending reorder applied before polylines/ETAs (${_beforeIds.length} stops)`);
      }
    }

    // OWNER RULE (Oct 29 2026): on a cycling route the two segment passes below
    // replace the single mixed call — driving pass for all active stops, then the
    // cycling loop. Same number of HERE calls, no extra single-leg request.
    const _cyclingRoutePresent = !!polylineOrigin
      && routeStops.some((s) => s?.delivery?.is_cycling_marker)
      && routeStops.some((s) => String(s?.delivery?.transport_mode || '').toLowerCase() === 'cycling');
    segmentPolylineByDeliveryId = (polylineOrigin && !_cyclingRoutePresent) ? await _polylinePass({
      orderUnchanged: orderUnchangedForPolylines,
      forceRegenerate,
      stops: routeStops.map(s => ({ delivery: s.delivery, lat: s.lat, lng: s.lng })),
      // Two different addresses in one cul-de-sac are not the same stop
      // (owner report Nov 27 2026) - give the co-located rule real addresses.
      addressOf: (d) => d?.patient_address
        || (d?.patient_id ? patientMap?.get?.(d.patient_id)?.address : null)
        || null,
      originPoint: polylineOrigin,
      // OWNER SPEC (Oct 30 2026): one request covers origin -> vias -> GPS ->
      // every active stop -> the driver's HOME. Cycling passes close on their
      // own end marker instead.
      // OWNER RULE (Nov 16 2026): the route ends at its FINAL STOP, not at home.
      // Home is an optimizer input only; closing the polyline at home drew an
      // extra tail beyond the last delivery.
      destinationPoint: null,
      cyclingSegmentOnly,
      hereApiKey,
      polylineProvider,
      polylineApiKey,
      driverId,
      userName: _driverUserName,
      source,
      fallbackTravelMode: effectiveTravelMode,
      directionsLegs,
      routeStops,
      viaPointAfterOrigin,
      originCompletedAt: latestFinishedDelivery?.actual_delivery_time || null,
    }) : segmentPolylineByDeliveryId;

    // ── CYCLING ROUTE POLYLINE ORDER (owner spec Oct 29 2026) ────────────────
    // The markers are positional anchors in the sequencing split, so a mixed
    // single pass could regenerate every other leg and never request the leg
    // INTO the cycling start marker (5 blank attempts). Owner's required order,
    // still ONE call per segment (no extra single-leg calls):
    //   PASS 1 — driving mode for ALL active stops, start marker included, so its
    //            inbound driving leg is encoded with the rest;
    //   PASS 2 — the cycling loop only: start marker (or the most recent finished
    //            cycling stop) through the cycling stops to the cycling end marker.
    try {
      const _liveStops = routeStops.filter((s) => s?.delivery && !['completed', 'failed', 'cancelled'].includes(String(s.delivery.status || '')));
      const _isCyclingModeStop = (s) => String(s?.delivery?.transport_mode || '').toLowerCase() === 'cycling';
      const _startM = _liveStops.find((s) => s.delivery.is_cycling_marker && String(s.delivery.delivery_notes || '').toLowerCase().includes('start'));
      const _endM = _liveStops.find((s) => s.delivery.is_cycling_marker && String(s.delivery.delivery_notes || '').toLowerCase().includes('end'));
      let _cyclingStops = _liveStops.filter(_isCyclingModeStop);

      // OWNER REPORT (Nov 5 2026): a cycling loop made of ONLY the two markers —
      // no cycling-mode stops — regenerated the leg INTO the start marker and then
      // nothing else: the start marker -> end marker bicycle leg was never built,
      // and after the start marker was completed the next stop still carried its
      // PRE-cycling polyline. The gate required a start marker AND an end marker
      // AND at least one cycling stop, so a two-marker loop skipped BOTH passes,
      // and the start marker also had to still be live, so completing it dropped
      // the whole block again.
      const _finishedStatuses = ['completed', 'failed', 'cancelled'];
      const _markerFrom = (kind) => _liveStops.find((s) => s.delivery.is_cycling_marker
          && String(s.delivery.delivery_notes || '').toLowerCase().includes(kind))
        || (Array.isArray(allDeliveries) ? allDeliveries : []).find((d) => d && d.is_cycling_marker
          && String(d.driver_id) === String(driverId) && d.delivery_date === deliveryDate
          && String(d.delivery_notes || '').toLowerCase().includes(kind)) || null;
      const _startAny = _markerFrom('start');
      const _endAny = _markerFrom('end');
      const _startLiveM = _startAny && !_finishedStatuses.includes(String((_startAny.delivery || _startAny).status || '')) ? _startAny : null;
      const _endLiveM = _endAny && !_finishedStatuses.includes(String((_endAny.delivery || _endAny).status || '')) ? _endAny : null;

      // OWNER CORRECTION (Nov 5 2026): the loop is defined by POSITION, not by each
      // stop's transport_mode flag. The real loop was Start(10) -> Callingwood pickup
      // (11, flagged DRIVING) -> Hampton delivery (12, flagged cycling) -> End(13), so
      // the pickup sat inside the loop yet was excluded from the bicycle pass and kept
      // its pre-cycling driving leg. Any live stop whose stop_order falls between the
      // two markers now belongs to the loop regardless of its transport_mode.
      const _startOrderNum = Number(_startAny?.stop_order ?? _startAny?.delivery?.stop_order);
      const _endOrderNum = Number(_endAny?.stop_order ?? _endAny?.delivery?.stop_order);
      if (Number.isFinite(_startOrderNum) && Number.isFinite(_endOrderNum) && _endOrderNum > _startOrderNum) {
        _cyclingStops = _liveStops.filter((s) => !s.delivery.is_cycling_marker
          && (_isCyclingModeStop(s)
            || (Number(s.delivery.stop_order) > _startOrderNum && Number(s.delivery.stop_order) <= _endOrderNum)));
      }
      const _cyclingStopIds = new Set(_cyclingStops.map((s) => String(s.delivery.id)));

      if (_startAny || _endAny) {
        const _coordOf = (row) => row
          ? { lat: Number(row.lat ?? row.cycling_latitude ?? row.patient_latitude), lng: Number(row.lng ?? row.cycling_longitude ?? row.patient_longitude) }
          : null;
        const _endCoords = _coordOf(_endAny);

        // ── PASS 1A — drive INTO the loop: origin -> start marker only. Its own
        // leg must never be re-anchored at the end marker, so it is requested on
        // its own instead of sharing the driving pool's origin.
        if (_startLiveM && polylineOrigin) {
          try {
            const _entryMap = await _polylinePass({
              orderUnchanged: false,
              forceRegenerate: true,
              stops: [{ delivery: _startLiveM.delivery, lat: _startLiveM.lat, lng: _startLiveM.lng }],
              originPoint: polylineOrigin,
              cyclingSegmentOnly: false,
              hereApiKey,
              polylineProvider,
              polylineApiKey,
              driverId,
              userName: _driverUserName,
              source: `${source}:cycling_entry_pass`,
              fallbackTravelMode: 'driving',
              viaPointAfterOrigin,
              originCompletedAt: latestFinishedDelivery?.actual_delivery_time || null,
            });
            _entryMap.forEach((seg, id) => {
              if (seg && typeof seg.encodedPolyline === 'string' && seg.encodedPolyline.length > 10) {
                segmentPolylineByDeliveryId.set(String(id), seg);
              }
            });
          } catch (_) { /* keep whatever the main pass produced */ }
        }

        // ── PASS 1B — the driving legs. While a cycling loop is still open the
        // driver re-enters the car at the END marker, so every driving stop is
        // painted from there (not from the last finished stop inside the loop).
        // The START marker is driven to from wherever the driver came from, and PASS 1A already
        // builds exactly that leg. Leaving it in this pool painted it from the END marker's
        // coordinates (the car re-entry point), which is both wrong geometry and, once the loop
        // is open, a cycling-looking leg. Excluded here (owner report Nov 16 2026).
        const _driveTargets = _liveStops.filter((s) => !_cyclingStopIds.has(String(s.delivery.id))
          && !(s.delivery.is_cycling_marker && String(s.delivery.delivery_notes || '').toLowerCase().includes('start'))
          && (!_endAny || s.delivery.id !== (_endAny.delivery?.id || _endAny.id)));
        if (_driveTargets.length > 0) {
          const _driveOrigin = (_endLiveM && Number.isFinite(_endCoords?.lat))
            ? { lat: _endCoords.lat, lon: _endCoords.lng }
            : polylineOrigin;
          if (_driveOrigin) {
            const _driveMap = await _polylinePass({
              orderUnchanged: false,
              forceRegenerate: true,
              stops: _driveTargets.map((s) => ({ delivery: s.delivery, lat: s.lat, lng: s.lng })),
              originPoint: _driveOrigin,
              // Cycling passes close on their own end marker instead of home.
              destinationPoint: null, // ends at the final active stop (owner rule Nov 16 2026)
              cyclingSegmentOnly: false,
              hereApiKey,
              polylineProvider,
              polylineApiKey,
              driverId,
              userName: _driverUserName,
              source: `${source}:driving_pass`,
              fallbackTravelMode: 'driving',
              viaPointAfterOrigin: _endLiveM ? null : viaPointAfterOrigin,
              originCompletedAt: latestFinishedDelivery?.actual_delivery_time || null,
            });
            _driveMap.forEach((seg, id) => {
              if (seg && typeof seg.encodedPolyline === 'string' && seg.encodedPolyline.length > 10) {
                segmentPolylineByDeliveryId.set(String(id), seg);
              }
            });
          }
        }

        // ── PASS 2 — the cycling loop: start marker (or the most recent finished
        // cycling stop, so a completed start marker hands the loop onward instead
        // of blanking it) -> cycling stops -> end marker. Runs even when the loop
        // has NO cycling-mode stops, which is the two-marker case that used to
        // generate nothing at all.
        if (_endAny instanceof Object && _endAny.delivery) {
          // OWNER BUG (Nov 20 2026): a SECOND cycling loop of the day was anchored
          // at the FIRST loop's finished cycling stop (Callingwood), so the new
          // Londonderry marker drew a 32.6 km leg from the wrong side of the city.
          // Only cycling stops belonging to THIS loop (between its own two markers
          // in route order) may anchor it, and the loop always starts at its own
          // start marker when one exists.
          const _finishedCyclingAll = (Array.isArray(allDeliveries) ? allDeliveries : [])
            .filter((d) => d && String(d.driver_id) === String(driverId) && d.delivery_date === deliveryDate
              && _finishedStatuses.includes(String(d.status || ''))
              && (d.is_cycling_marker || String(d.transport_mode || '').toLowerCase() === 'cycling'));
          const _finishedCycling = (_startOrderNum != null && _endOrderNum != null && Number.isFinite(_startOrderNum) && Number.isFinite(_endOrderNum))
            ? _finishedCyclingAll.filter((d) => {
              const o = Number(d.stop_order);
              return Number.isFinite(o) && o >= _startOrderNum && o <= _endOrderNum;
            })
            : _finishedCyclingAll;
          _finishedCycling.sort((a, b) => String(b.actual_delivery_time || '').localeCompare(String(a.actual_delivery_time || '')));
          const _loopStartRow = _startAny || _finishedCycling[0] || null;
          const _loopOrigin = _loopStartRow
            ? { lat: Number(_loopStartRow.lat ?? _loopStartRow.cycling_latitude ?? _loopStartRow.patient_latitude), lon: Number(_loopStartRow.lng ?? _loopStartRow.cycling_longitude ?? _loopStartRow.patient_longitude) }
            : null;
          const _loopTargets = [..._cyclingStops, _endLiveM ? _endLiveM : null, ...(_finishedCycling.length === 0 ? [_endAny] : [])]
            .filter(Boolean)
            .filter((s) => s?.delivery && !_finishedStatuses.includes(String(s.delivery.status || '')));
          if (_loopOrigin && Number.isFinite(_loopOrigin.lat) && Number.isFinite(_loopOrigin.lon) && _loopTargets.length > 0) {
            const _loopMap = await _polylinePass({
              orderUnchanged: false,
              forceRegenerate: true,
              stops: _loopTargets.map((s) => ({ delivery: s.delivery, lat: s.lat, lng: s.lng })),
              originPoint: _loopOrigin,
              cyclingSegmentOnly: true,
              hereApiKey,
              polylineProvider,
              polylineApiKey,
              driverId,
              userName: _driverUserName,
              source: `${source}:cycling_pass`,
              fallbackTravelMode: 'cycling',
            });
            _loopMap.forEach((seg, id) => {
              if (seg && typeof seg.encodedPolyline === 'string' && seg.encodedPolyline.length > 10) {
                segmentPolylineByDeliveryId.set(String(id), seg);
              }
            });
          }
        }
      }
      // ── FIRST ACTIVE LEG SELF-HEAL (owner report Oct 29 2026) ─────────────
      // He pressed Start halfway between stop 12 and the new stop 13: the route
      // reorganized and every leg AFTER 13 regenerated, but the 12 -> 13 leg came
      // out blank because the origin/stop separation was small and the resolved
      // origin landed on (or beside) the destination. A next-delivery stop with
      // no inbound leg is never acceptable: rebuild that single leg explicitly as
      // anchor -> live GPS (midway) -> stop, exactly what the owner described.
      try {
        const _legUsable = (seg) => !!(seg && typeof seg.encodedPolyline === 'string' && seg.encodedPolyline.length > 10
          && !(Array.isArray(seg.coordinates) && seg.coordinates.length <= 2
            && Number.isFinite(Number(seg.estimatedDistanceKm)) && Number(seg.estimatedDistanceKm) < 0.03));
        const _firstActive = routeStops.find((st) => st?.delivery
          && ['en_route', 'in_transit'].includes(String(st.delivery.status || '')));
        // OWNER REPORT (Oct 29 2026): this heal was firing a SECOND generation call
        // on every Start even when the run had legitimately reused the stop's
        // already-good leg (order-unchanged / fast-path runs produce no new segment
        // for it, so the map looked empty). The heal must only fire when the stop
        // has NO usable leg ANYWHERE — neither in this run's output nor in its
        // stored record. Otherwise it is a wasted HERE/Google request per tap.
        const _storedLeg = _firstActive?.delivery?.encoded_polyline;
        const _storedUsable = typeof _storedLeg === 'string' && _storedLeg.length > 10;
        if (_firstActive && polylineOrigin && _firstActive.lat != null && _firstActive.lng != null
          && !_storedUsable
          && !_legUsable(segmentPolylineByDeliveryId.get(String(_firstActive.delivery.id)))) {
          console.log(`[clientRouteEngine] ${source} — no usable inbound leg for the active stop ${_firstActive.delivery.id} — rebuilding anchor -> live GPS -> stop`);
          const _healMap = await _polylinePass({
            orderUnchanged: false,
            forceRegenerate: true,
            stops: [{ delivery: _firstActive.delivery, lat: _firstActive.lat, lng: _firstActive.lng }],
            originPoint: polylineOrigin,
            cyclingSegmentOnly: false,
            hereApiKey,
            polylineProvider,
            polylineApiKey,
            driverId,
            userName: _driverUserName,
            source: `${source}:first_leg_heal`,
            fallbackTravelMode: 'driving',
            viaPointAfterOrigin,
            originCompletedAt: latestFinishedDelivery?.actual_delivery_time || null,
          });
          _healMap.forEach((seg, id) => {
            if (_legUsable(seg)) segmentPolylineByDeliveryId.set(String(id), seg);
          });
        }
      } catch (_firstLegHealErr) {
        console.warn('[clientRouteEngine] first-leg self-heal skipped (non-fatal):', _firstLegHealErr?.message || _firstLegHealErr);
      }

      // ── ACTIVE LEG GAP SELF-HEAL (owner report Nov 5 2026) ─────────────────
      // Robert's route: he pressed Start on stop 13, the stops re-sequenced and
      // the legs regenerated for 13 and for 15 onward, but stop 14 (which had been
      // the next delivery) kept the geometry it carried from BEFORE the Start, so
      // the map showed NO leg between 13 and 14. The old heal only ever covered
      // the FIRST active stop, so any later stop that loses its inbound leg stayed
      // blank. Now every active stop whose leg is missing in this run AND whose
      // stored leg is either absent or stamped with a stop_order it no longer
      // carries is rebuilt from its immediate predecessor. Capped at 5 stops so a
      // bad run can never spam the routing APIs.
      try {
        const _healUsable = (seg) => !!(seg && typeof seg.encodedPolyline === 'string' && seg.encodedPolyline.length > 10
          && !(Array.isArray(seg.coordinates) && seg.coordinates.length <= 2
            && Number.isFinite(Number(seg.estimatedDistanceKm)) && Number(seg.estimatedDistanceKm) < 0.03));
        const _orderedActive = routeStops
          .filter((st) => st?.delivery && ['en_route', 'in_transit'].includes(String(st.delivery.status || '')))
          .sort((a, b) => (Number(a.delivery.stop_order) || 0) - (Number(b.delivery.stop_order) || 0));
        let _heals = 0;
        for (let i = 0; i < _orderedActive.length && _heals < 10; i++) {
          const st = _orderedActive[i];
          if (st.lat == null || st.lng == null) continue;
          const prevRow = i > 0 ? _orderedActive[i - 1] : null;
          const anchorPoint = prevRow && prevRow.lat != null && prevRow.lng != null
            ? { lat: prevRow.lat, lon: prevRow.lng }
            : polylineOrigin;
          if (!anchorPoint || !Number.isFinite(Number(anchorPoint.lat))) continue;
          const produced = segmentPolylineByDeliveryId.get(String(st.delivery.id));
          if (_healUsable(produced)) continue;
          const _stored = st.delivery.encoded_polyline;
          const _storedOk = typeof _stored === 'string' && _stored.length > 10;
          const _stamp = st.delivery.polyline_from_order == null ? null : Number(st.delivery.polyline_from_order);
          const _order = st.delivery.stop_order == null ? null : Number(st.delivery.stop_order);
          // OWNER DIRECTIVE (Nov 5 2026): Start regenerates ALL remaining legs,
          // not only the ones whose order changed. A leg is only kept when THIS
          // run produced a usable segment for it; anything else is rebuilt even
          // if its stored stamp looks current, so a stale leg can never survive
          // a Start because nothing about its order moved.
          const _stampStale = !_storedOk || !Number.isFinite(_stamp) || !Number.isFinite(_order) || _stamp !== _order;
          if (!_stampStale && !forceRegenerate) continue;
          _heals += 1;
          console.log(`[clientRouteEngine] ${source} — rebuilding missing inbound leg for stop ${_order ?? st.delivery.id} from predecessor ${prevRow ? (prevRow.delivery.stop_order ?? prevRow.delivery.id) : 'origin'}`);
          try {
            const _gapMap = await _polylinePass({
              orderUnchanged: false,
              forceRegenerate: true,
              stops: [{ delivery: st.delivery, lat: st.lat, lng: st.lng }],
              originPoint: anchorPoint,
              cyclingSegmentOnly: String(st.delivery.transport_mode || '').toLowerCase() === 'cycling',
              hereApiKey,
              polylineProvider,
              polylineApiKey,
              driverId,
              userName: _driverUserName,
              source: `${source}:leg_gap_heal`,
              fallbackTravelMode: String(st.delivery.transport_mode || '').toLowerCase() === 'cycling' ? 'cycling' : 'driving',
            });
            _gapMap.forEach((seg, id) => {
              if (_healUsable(seg)) segmentPolylineByDeliveryId.set(String(id), seg);
            });
          } catch (gapErr) {
            console.warn(`[clientRouteEngine] leg gap heal failed for stop ${_order ?? st.delivery.id}:`, gapErr?.message || gapErr);
          }
        }
      } catch (_gapHealErr) {
        console.warn('[clientRouteEngine] leg gap self-heal skipped (non-fatal):', _gapHealErr?.message || _gapHealErr);
      }

      // Safety net only: if both segment passes produced nothing at all (HERE
      // refusal / missing coords), fall back to the single mixed call so the
      // route still gets legs. Never fires on a healthy run.
      if (_cyclingRoutePresent && segmentPolylineByDeliveryId.size === 0 && polylineOrigin) {
        console.warn(`[clientRouteEngine] ${source} — cycling segment passes produced no legs, falling back to the single mixed pass`);
        segmentPolylineByDeliveryId = await _polylinePass({
          orderUnchanged: orderUnchangedForPolylines,
          forceRegenerate,
          stops: routeStops.map((s) => ({ delivery: s.delivery, lat: s.lat, lng: s.lng })),
          originPoint: polylineOrigin,
          cyclingSegmentOnly,
          hereApiKey,
          polylineProvider,
          polylineApiKey,
          driverId,
          userName: _driverUserName,
          source,
          fallbackTravelMode: effectiveTravelMode,
          directionsLegs,
          routeStops,
          viaPointAfterOrigin,
          originCompletedAt: latestFinishedDelivery?.actual_delivery_time || null,
        });
      }
    } catch (_cyclingPassErr) {
      console.warn('[clientRouteEngine] cycling route polyline passes skipped (non-fatal):', _cyclingPassErr?.message || _cyclingPassErr);
    }


  }

  // ── ETA calculation — SHARED LADDER (routeRules.buildEtaChain) ────────────
  // OWNER REPORT (Nov 16 2026): back-to-back re-optimizations of the same route
  // from the same stop gave completely different ETAs for every stop when the
  // engine changed. The two engines had separate ladders. There is now ONE:
  // base44/functions/rxServerRouteOptimizer/routeRules.js
  //   travel  = fresh segment minutes -> same-address 2 -> fresh leg (+winter
  //             pad) -> crow-flies at the mode speed -> 5
  //   floors  = windowFloorMinutesOf (window start, delivery start, time window)
  //             plus the pickup window floor on a route that has not started
  //   dwell   = dwellMinutesForStop (15 pickup / 5 delivery / extra_time)
  // A stored estimated_duration_minutes is never used again.
  const _winterSettings = await getWinterModeSettings().catch(() => null);
  const _winterPad = _winterSettings?.enabled && Number(_winterSettings.eta_factor) > 0
    ? Number(_winterSettings.eta_factor)
    : null;
  const stageEtaMap = new Map();

  if (routeStops.length > 0) {
    // OWNER REPORT (Nov 24 2026): a PENDING stop was floored by its OWN window
    // start (a patient window like 12:00), so its ETA came out BEFORE the pickup
    // that feeds it (pickup ETA 14:50) and the Before/After panel showed ETAs that
    // ran backwards against the order. A pending stop's floor is its pickup's ETA
    // + 5 — the same rule the write path stamps into delivery_time_start.
    // OWNER RULE (Nov 24 2026): a PENDING stop's floor is its assigned pickup's
    // START or ETA, whichever is GREATER — never "now". A pending stop used to
    // chain straight from the current time (11:36), so it landed ahead of its own
    // Callingwood pickup (12:00) even though the pickup is what feeds it.
    const _findPickupFor = (d) => routeStops.map((x) => x.delivery).find((c) => c && !c.patient_id && c.stop_id === d.puid)
      || (allDeliveries || []).find((c) => c && !c.patient_id && c.stop_id === d.puid)
      || null;
    const _pendingPickupFloor = (stop, etaMap) => {
      const d = stop?.delivery || {};
      if (String(d.status || '').toLowerCase() !== 'pending') return undefined;
      if (!d.patient_id || !d.puid) return undefined;
      // OWNER RULE (Nov 26 2026): a TRANSFERRED stop with a blank start takes no
      // pickup floor either — a stale pickup ETA (18:00) was flooring it there.
      if (!String(d.delivery_time_start || '').trim()
        && String(d.delivery_notes || '').includes('Delivery Transferred')) return undefined;
      const pickup = _findPickupFor(d);
      if (!pickup) return undefined;
      const candidates = [
        sharedParseTimeToMinutes(pickup.delivery_time_start),
        sharedParseTimeToMinutes(pickup.delivery_time_eta),
        etaMap ? etaMap.get(pickup.id) : undefined,
      ].filter((v) => Number.isFinite(v));
      if (candidates.length === 0) return undefined;
      return Math.max(...candidates);
    };
    const _etaStops = routeStops.map((stop, _etaIdx) => {
      const d = stop.delivery || {};
      const pickupNotStarted = !!isFutureRoute && !routeOfficiallyStarted && !!stop.isPickup;
      // OWNER RULE (Nov 24 2026, final): a PENDING stop is floored by its pickup's
      // ETA, never by its own window start. Its pickup is always earlier in this
      // same chain (sharedEnforcePickupBeforePending), so the ladder already
      // arrives at the pickup's freshly computed ETA + dwell + travel. Any window
      // floor of its own would pull the ETA back to 12:05 and break the order, so
      // pending stops carry NO floor here.
      // Same override for the ETA ladder: a transferred-today stop is never
      // "pending" here, so it takes no pickup floor (the 18:00 source).
      const _isPendingStop = String(d.status || '').toLowerCase() === 'pending'
        && !(String(d.delivery_notes || '').includes('Delivery Transferred')
          && !String(d.delivery_time_start || '').trim());
      const _puFloor = _pendingPickupFloor(stop, null);
      return {
        id: d.id,
        // OWNER RULE (Nov 26 2026): a stop with a BLANK delivery start carries NO
        // floor. time_window_start is the denormalised PATIENT window, and passing
        // it here floored Lothar's ETA at 18:00 and chained every later stop from
        // it. Own start only; the engine's windowStart is already null for a
        // transferred stop (getEffectiveWindowStart).
        windowFloorMinutes: _isPendingStop
          ? (Number.isFinite(_puFloor) ? _puFloor : null)
          : sharedWindowFloorMinutesOf({
          windowStart: stop.windowStart,
          deliveryTimeStart: d.delivery_time_start,
          timeWindowStart: String(d.delivery_time_start || '').trim() ? d.time_window_start : null,
        }),
        pickupFloorMinutes: pickupNotStarted ? sharedParseTimeToMinutes(d.delivery_time_start) : null,
        // Same 60-minute grace as the server: a pickup with stops ahead keeps its
        // real ETA unless it is more than an hour before its window.
        pickupFloorGraceMinutes: pickupNotStarted && _etaIdx > 0 ? 60 : 0,
        dwellMinutes: sharedDwellMinutes({ extraTime: d.extra_time, isPickup: !!stop.isPickup }),
      };
    });

    const _etaRows = sharedBuildEtaChain({
      stops: _etaStops,
      startMinutes: currentMinutes,
      travelMinutesAt: (i) => {
        const stop = routeStops[i];
        const d = stop.delivery || {};
        // The first stop of a historical/completed route has no inbound leg.
        if (historicalRoute && i === 0) return 0;
        const seg = segmentPolylineByDeliveryId.get(d.id) || null;
        // Cycling markers without a generated segment are pure anchors.
        if (d.is_cycling_marker && !seg) return 0;
        // LIVE ARRIVAL ANCHOR (owner report Nov 30 2026): the first stop's drawn
        // segment runs HOME -> stop, which made a pickup the driver is parked
        // beside read 10:49. Its ETA travel is live GPS -> stop; geometry is untouched.
        if (i === 0 && _liveGpsOrigin && Number.isFinite(Number(stop.lat)) && Number.isFinite(Number(stop.lng))) {
          const _kmLive = calculateCrowFliesDistance(_liveGpsOrigin.lat, _liveGpsOrigin.lng, stop.lat, stop.lng);
          return getLegTravelMinutes({
            stop,
            leg: null,
            segmentPolyline: null,
            nearPreviousStop: _kmLive < 0.05,
            legMode: String(d.transport_mode || effectiveTravelMode || 'driving'),
            winterPadFactor: _winterPad,
            crowFliesKmValue: _kmLive,
          });
        }
        const prev = i > 0 ? routeStops[i - 1] : null;
        const hasPrev = prev && Number.isFinite(Number(prev.lat)) && Number.isFinite(Number(prev.lng)) && Number.isFinite(Number(stop.lat));
        const km = hasPrev
          ? calculateCrowFliesDistance(prev.lat, prev.lng, stop.lat, stop.lng)
          : null;
        return getLegTravelMinutes({
          stop,
          leg: directionsLegs[i],
          segmentPolyline: seg,
          nearPreviousStop: hasPrev && km < 0.05,
          legMode: String(d.transport_mode || effectiveTravelMode || 'driving'),
          // OWNER RULE (Dec 1 2026): winter padding belongs to the CURRENT leg
          // only. Every later stop inherits the shift through the ladder, so
          // padding them again multiplied the whole route by the factor.
          winterPadFactor: null,
          crowFliesKmValue: km,
        });
      },
    });

    _etaRows.forEach((row) => { if (row?.id) stageEtaMap.set(row.id, row.eta); });

    // OWNER RULE (Nov 24 2026) pass 2: the pickup's own ETA is only known once the
    // chain has run, and it can be later than its window start (window floor, dwell,
    // travel). Any pending stop still sitting before max(pickup start, pickup ETA) is
    // pushed up by the difference, together with everything behind it, so the ETA
    // order never contradicts the pickup-before-pending order.
    for (let i = 0; i < routeStops.length; i++) {
      const stop = routeStops[i];
      const floor = _pendingPickupFloor(stop, stageEtaMap);
      if (!Number.isFinite(floor)) continue;
      const eta = stageEtaMap.get(stop.delivery?.id);
      if (!Number.isFinite(eta) || eta >= floor) continue;
      const delta = floor - eta;
      for (let j = i; j < routeStops.length; j++) {
        const id = routeStops[j].delivery?.id;
        const e = stageEtaMap.get(id);
        if (Number.isFinite(e)) stageEtaMap.set(id, e + delta);
      }
      console.log(`[clientRouteEngine] ${source} — pending stop ${stop.delivery?.patient_name || stop.delivery?.id} pushed +${delta}min to its pickup floor`);
    }
  }

  // ── Build response + write batch ───────────────────────────────────────────
  const optimizedRouteStopsForResponse = routeStops.map(stop => ({
    ...stop.delivery,
    delivery_time_eta: stageEtaMap.get(stop.delivery.id) || stop.delivery.delivery_time_eta
  }));

  // NOTE: Do NOT sort pending stops to end — the HERE optimizer already sequenced them
  // correctly, and reordering here would scramble the stop_order vs polyline mapping.
  let activeStops = routeStops.map(stop => ({
    ...stop.delivery,
    delivery_time_eta: stageEtaMap.get(stop.delivery.id) || stop.delivery.delivery_time_eta
  }));

  // ── SHARED RULE: pending deliveries follow their pickup ───────────────────
  // A pending stop can't precede its own source pickup on the live route
  // (owner Oct 21 2026 'mixed up set of deliveries'). In-hand stops are free.
  activeStops = sharedEnforcePickupBeforePending(activeStops, {
    idOf: (st) => st.id,
    patientOf: (st) => st.patient_id,
    puidOf: (st) => st.puid,
    statusOf: (st) => st.status,
    // A pickup is a stop with no patient — `st.isPickup` only exists on the routeStops
    // WRAPPER, never on the delivery record, so the old adapter matched no pickups and
    // this rule was a no-op (owner report Nov 24 2026).
    isPickupOf: (st) => isPickupRecord(st),
    pickupKeyOf: (st) => st.stop_id,
  });

  // ── Enforce ISP-before-ISD ordering ──────────────────────────────────────
  // The HERE optimizer treats ISP and ISD as independent stops and may sequence ISD before
  // ISP-before-ISD ordering constraint (SHARED RULE: routeRules.js
  // enforceIspBeforeIsd). ISD.puid === ISP.stop_id — the drop-off must never
  // precede its source pickup.
  activeStops = sharedEnforceIspBeforeIsd(activeStops, {
    deliveryIdOf: (st) => st.delivery_id,
    puidOf: (st) => st.puid,
    stopIdOf: (st) => st.stop_id,
  });

  // ── WINDOW ORDER (owner spec Nov 3 2026) ─────────────────────────────────
  // Windows are HERE's job now: they ride along with the waypoints, so the
  // pickup/ISP swaps below cannot silently break a window and nothing needs a
  // second sort or a hoist pass here. Hard constraints that remain below are
  // purely about WHAT CAN PHYSICALLY HAPPEN (pickup before its delivery, an
  // in-hand stop before nothing, the cycling block), not about time.

  // ── SHARED RULE: UNIT-NUMBER MICRO-SORT (owner spec Nov 2 2026) ───────────
  // Stops that share an address or GPS point are subsorted by unit number
  // (210 -> 222 -> 312 -> 336) so the driver walks one building in order.
  // PARITY (owner report Nov 3 2026: server and client gave different orders
  // for the same stops): this pass existed ONLY on the server engine, so every
  // multi-unit building could order differently engine to engine. Same call,
  // same fields, same position (after ISP/ISD, before the in-hand repair).
  try {
    sharedUnitNumberMicroSort(activeStops, {
      idOf: (st) => st?.id,
      unitOf: (st) => st?.unit_number || patientMap.get(st?.patient_id)?.unit_number || null,
      addressOf: (st) => st?.patient_address || patientMap.get(st?.patient_id)?.address || null,
      coordsOf: (st) => (Number.isFinite(Number(st?.lat)) && Number.isFinite(Number(st?.lng))
        ? { lat: Number(st.lat), lng: Number(st.lng) } : null),
      puidOf: (st) => st?.puid || null,
      eligible: (st) => !!st && !st.isPickup && !st.is_cycling_marker &&
        ['pending', 'en_route', 'in_transit'].includes(String(st?.status || '').toLowerCase()) &&
        String(st?.delivery_id || '').toUpperCase().startsWith('DID'),
    });
  } catch (unitErr) {
    console.warn(`[clientRouteEngine] ${source} — unit micro-sort skipped: ${unitErr?.message || unitErr}`);
  }

  // ── SHARED RULE (owner directive Nov 4 2026): unfilled pickups stay in ─────
  // ascending WINDOW START order — at route start and in every live re-sequence.
  // Pickup windows are ordering signals only; their end times are not absolute.
  activeStops = sharedEnforcePickupWindowOrder(activeStops, {
    isPickupOf: (st) => !!st.isPickup,
    statusOf: (st) => st.status || st.delivery?.status,
    startOf: (st) => st.delivery_time_start,
    parseStart: parseTimeToMinutes,
  });

  // ── SHARED RULE (owner directive Nov 3 2026): an IN-HAND stop is never ────
  // dragged behind its own pickup. The pickup-first constraint only exists
  // because the driver cannot deliver meds still on the store shelf; an
  // en_route/in_transit stop already holds them, so its own window decides its
  // position. Runs LAST so no earlier swap can leave it behind the pickup.
  //
  // OWNER REPORT (Dec 3 2026): "is there still a rule in the route optimizer that
  // forces a delivery to only be optimized after its pickup? ... only pending
  // stops should be optimized after pickups ... there should be no gate preventing
  // an in-transit delivery from being delivered before its pickup." Ali
  // Abrishamian's Tuesday retry was in_transit with a 13:30 start against the
  // Londonderry 16:00 pickup and still sat at stop_order 11 behind the pickup at
  // 10. This pass was DEAD: the isPickupOf adapter read `st.isPickup` off a RAW
  // delivery record, where it is always undefined (a pickup is simply a stop with
  // no patient), so pickupByKey was empty and the rule returned the list
  // untouched. Exactly the bug that made the pending rule a no-op until Nov 24.
  // Coordinates are resolved here as well, because raw deliveries carry none and
  // the rule then falls back to "immediately before the pickup" instead of the
  // cheapest slot ahead of it.
  activeStops = sharedEnforceInHandBeforePickup(activeStops, {
    idOf: (st) => st.id,
    patientOf: (st) => st.patient_id,
    puidOf: (st) => st.puid,
    statusOf: (st) => st.status,
    // A pickup is a stop with NO patient — `isPickup` only exists on routeStops
    // wrappers, never on a delivery record (same fix as the pending rule).
    isPickupOf: (st) => isPickupRecord(st),
    pickupKeyOf: (st) => st.stop_id,
    startOf: (st) => st.delivery_time_start,
    parseStart: parseTimeToMinutes,
    latOf: (st) => {
      const c = getDeliveryCoords(st, patientMap, storeMap);
      return c ? c.lat : null;
    },
    lngOf: (st) => {
      const c = getDeliveryCoords(st, patientMap, storeMap);
      return c ? c.lon : null;
    },
  });


  // ── FINAL PASS: CYCLING BLOCK STRUCTURE (owner report Nov 3 2026) ─────────
  // "the cycling stops keep getting optimized outside the loop, non-cycling
  // stops before the cycling stops instead of after the cycling end marker" —
  // on both the manual optimize FAB and the Start button. Every pass above
  // reorders individual stops by window / pickup / ISP / unit / in-hand and has
  // no idea the loop is structural, so any of them can drop a driving stop into
  // the block or leave a cycling stop outside it. The shared rule runs LAST and
  // restores [start marker] → [cycling stops] → [end marker] → [driving stops],
  // keeping each group's internal order (SHARED RULE: routeRules.js
  // enforceCyclingBlock — identical on the server engine).
  try {
    const _cycBefore = activeStops.map((st) => String(st.id)).join(',');
    activeStops = sharedEnforceCyclingBlock(activeStops, {
      idOf: (st) => st?.id,
      notesOf: (st) => st?.delivery_notes,
      // OWNER REPORT (Dec 4 2026): the flag alone let a loop read as a plain
      // driving route when a lighter local record had dropped it. The marker's
      // own note is the durable signal, so either one marks the stop.
      isMarkerOf: (st) => st?.is_cycling_marker === true
        || /cycling\s+route\s+(start|end)/i.test(String(st?.delivery_notes || '')),
      transportModeOf: (st) => st?.transport_mode,
      statusOf: (st) => st?.status,
    });
    const _cycAfter = activeStops.map((st) => String(st.id)).join(',');
    if (_cycBefore !== _cycAfter) {
      console.log(`[clientRouteEngine] ${source} — cycling block restored: [start] cycling stops [end] then driving stops (a later ordering pass had scattered the loop)`);
    }
  } catch (cycErr) {
    console.warn('[clientRouteEngine] cycling block enforcement skipped:', cycErr?.message || cycErr);
  }

  // Use max completed stop_order + 1 (not just count) to avoid collisions when
  // completed stops have non-contiguous stop_order values (e.g. 2, 5, 7).
  const maxCompletedOrder = completedDeliveries.reduce(
    (max, d) => Math.max(max, Number(d?.stop_order) || 0), 0
  );
  const startOrder = startingStopOrder != null ? startingStopOrder : maxCompletedOrder;
  const originalActiveOrder = activeRouteDeliveries
    .slice().sort((a, b) => (Number(a?.stop_order) || 99999) - (Number(b?.stop_order) || 99999))
    .map(d => String(d.id));
  const optimizedActiveOrder = activeStops.map(s => String(s.id));
  const routeOrderChanged = preserveExistingOrder
    ? false
    : originalActiveOrder.length !== optimizedActiveOrder.length
      || originalActiveOrder.some((id, index) => id !== optimizedActiveOrder[index]);

  // Determine which stop should have isNextDelivery=true after optimization.
  // Cycling markers ARE full stops and CAN be isNextDelivery — a driver must be able to
  // start/complete them like any other stop.
  //
  // Priority:
  //   1. Explicit isNextDelivery stop (already set by the driver or a previous optimizer run)
  //   2. First non-ISP/ISD active stop if the route hasn't started yet
  //   3. null (no isNextDelivery set) — the driver hasn't started and has only interstore stops
  //
  // CRITICAL: InterStore stops (ISP/ISD) must NOT steal isNextDelivery from a regular
  // delivery stop. When an ISP/ISD is injected mid-route, preserve whatever the driver
  // was already heading to.
  // OWNER RULE (Dec 9 2026): that protection is about a flag that ALREADY EXISTS — it is
  // honoured untouched above. When NOTHING is flagged, the optimizer decides: whatever
  // stop it sequenced first takes the flag, interstore or not, because an interstore's
  // own start time is what puts it there in the first place.
  const routeInProgress = completedDeliveries.length > 0;
  const firstActiveInOrder = activeStops[0] || null;
  // OWNER REPORT (Oct 30 2026): "many times today I've had to set a stop as the
  // next delivery again ... my isNextDelivery flag is gone." A mid-route run with
  // NO flag present used to resolve nextStopId to null, so the writeBatch stamped
  // isNextDelivery:false on EVERY stop — leaving the route with no next stop at
  // all, and each later run reinforced it. Rule 3 is now a REAL fallback: if the
  // route is in progress and nothing holds the flag, promote the first accepted
  // active stop in the optimized order (interstore stops are candidates too) so the
  // route always has exactly one next stop. An existing flag still wins untouched.
  const _statusOf = (s) => String(s?.status || s?.delivery?.status || '').toLowerCase();
  // BREAK HOLDS THE ROUTE (owner rule Nov 27 2026): while the driver is on break
  // or off duty the next flag is cleared ON PURPOSE, so this run must NOT promote
  // a fallback stop. It used to promote the first accepted active stop, which is
  // how Maria Budman's flag came back on a DIFFERENT stop after Robert went on
  // break and wrecked the sequence.
  const _midRouteFallback = () => {
    if (suppressNextFlagPromotion) return null;
    // OWNER RULE (Dec 9 2026): no flag present means the first stop the optimizer
    // produced owns the next slot — interstore included. Only an EXISTING flag is
    // protected from an interstore stop; the no-flag election is not.
    const pool = activeStops;
    const accepted = pool.find((s) => _statusOf(s) !== 'pending');
    return accepted?.id || pool[0]?.id || null;
  };
  // ── THE FLAG ON THE STOP BEATS ANY COMPUTED GUESS (owner report, Nov 12 2026:
  // "the quick adjust panel chooses its own isNextDelivery stop and sets it",
  // and "the optimizer tries to make my 5:00 stop the next one instead of the
  // stops in between"). Rule 1 only consulted the CALLER's explicitNextDelivery
  // param, so any run that did not pass one - the quick-adjust re-optimize, the
  // post-completion syncs, the FAB - fell through to a computed pick and
  // re-pointed the flag at whatever the sequencer happened to put first. The
  // stop that already carries isNextDelivery is now honoured directly from the
  // active list: a run may reorder the stops, but it can no longer move the
  // driver's current stop out from under him.
  const _flaggedActiveStop = activeStops.find((s) => s?.isNextDelivery === true || s?.delivery?.isNextDelivery === true) || null;
  const nextStopId = (explicitNextDelivery && !clearNextDeliveryLock ? explicitNextDelivery.id : null)
    || (!clearNextDeliveryLock ? (_flaggedActiveStop?.id || null) : null)
    || (clearNextDeliveryLock
      ? (firstActiveInOrder?.id || null)
      : (!routeInProgress
        ? (firstActiveInOrder?.id || null)
        // MUST be invoked: this used to assign the FUNCTION itself, so a no-flag
        // mid-route run resolved nextStopId to an arrow function, stamped
        // isNextDelivery:false on EVERY stop and reported a function as the next id.
        // That is the "my next flag is gone" churn the Oct 30 2026 fallback was
        // written to fix — it never actually ran.
        : _midRouteFallback()));
  const finalizedById = new Map(activeStops.map(s => [s.id, s]));
  // TDZ FIX (owner report Oct 30 2026): this guard was a const arrow declared
  // AFTER the write-batch loop that calls it, so every polyline pass threw
  // "Cannot access 'en' before initialization" and NO leg was ever written —
  // which is why a Start cleared the current leg and manual reopt / Quick
  // Adjustments could never re-encode it. Hoisted function declaration now.
  function _segIsUsable(seg, stop) {
    // A 1-point / all-identical-points "polyline" is not a leg — writing it
    // wipes a real stored leg (owner report Oct 30 2026).
    if (!seg || typeof seg.encodedPolyline !== 'string' || seg.encodedPolyline.length <= 10) return false;
    let pts = Array.isArray(seg.coordinates) ? seg.coordinates.length : null;
    if (pts == null) {
      try {
        const _dec = decodeGooglePolyline(seg.encodedPolyline);
        if (Array.isArray(_dec)) {
          pts = new Set(_dec.map((p) => `${Number(p?.[0]).toFixed(5)},${Number(p?.[1]).toFixed(5)}`)).size;
        }
      } catch (_) { pts = null; }
    }
    const km = Number(seg.estimatedDistanceKm);
    if (pts != null && pts <= 2 && (!Number.isFinite(km) || km < 0.03)) {
      console.log(`[clientRouteEngine] degenerate leg for stop ${stop?.id} (${pts} point(s), ${Number.isFinite(km) ? km.toFixed(3) : '?'} km) — keeping the stored polyline instead of writing a stub`);
      return false;
    }
    return true;
  }

  const writeBatch = [];

  const resolvePendingStartTime = (stop) => {
    if (stop.status !== 'pending') return undefined;
    // A pending PICKUP used to have its own start re-written here on every run.
    // With a snapshot that predates a dispatcher's window edit that write stamps
    // the OLD window back and supersedes the save (owner report Dec 19 2026).
    // Only fill a blank start; never replace one the record already carries.
    if (!stop.patient_id) {
      if (String(stop.delivery_time_start || '').trim()) return undefined;
      return stop.delivery_time_eta;
    }
    if (!stop.puid) return undefined;
    const pickup = activeStops.find(c => !c.patient_id && c.stop_id === stop.puid)
      || allDeliveries.find(c => !c.patient_id && c.stop_id === stop.puid);
    if (!pickup) return undefined;
    const pickupState = finalizedById.get(pickup.id) || pickup;
    let baseMinutes = parseTimeToMinutes(pickupState.delivery_time_eta);
    if (!Number.isFinite(baseMinutes)) baseMinutes = parseTimeToMinutes(pickupState.delivery_time_start);
    if (!Number.isFinite(baseMinutes)) return undefined;
    return formatMinutesToTime(baseMinutes + 5);
  };

  // OWNER FIX (Oct 15 2026): consecutive stops at (nearly) the same coordinates
  // must not keep a STALE stored estimated_duration_minutes from an old route
  // position when their polyline segment failed to regenerate (HERE 429/timeouts).
  // The ETA ladder caps their travel; persist that cap so later completion
  // cascades (which chain from the stored estimate) stay correct too.
  // OWNER REPORT (Nov 27 2026): two DIFFERENT addresses in one cul-de-sac are
  // not the same stop. Addresses travel with the coords now, so the shared rule
  // only clusters a pair that really is the same building.
  const sameCoordsAdjacentIds = coLocatedStopIds(routeStops.map((st) => ({
    id: st?.delivery?.id,
    lat: st?.lat,
    lon: st?.lng,
    address: st?.delivery?.patient_address
      || (st?.delivery?.patient_id ? patientMap?.get?.(st.delivery.patient_id)?.address : null)
      || null,
  })).filter((x) => x.id != null));

  // Assign stop_order sequentially based on position in the final ordered array.
  // Every stop (including cycling markers) gets a clean sequential number.
  const computedStopOrders = activeStops.map((stop, i) => {
    if (preserveExistingOrder) return Number(stop.stop_order || 1);
    return startOrder + i + 1;
  });

  for (let i = 0; i < activeStops.length; i++) {
    const stop = activeStops[i];
    const newOrder = computedStopOrders[i];
    const pendingStartTime = resolvePendingStartTime(stop);
    const seg = segmentPolylineByDeliveryId.get(stop.id) || null;
    // CRITICAL: For pending stops, preserve their existing transport_mode (e.g. 'cycling').
    // effectiveTravelMode maps 'cycling' → 'driving' for the optimizer's HERE sequencing,
    // but that must NOT overwrite a stop that was explicitly set to 'cycling'.
    // Only fall back to effectiveTravelMode if the stop has no transport_mode set at all.
    const existingMode = stop?.transport_mode ? String(stop.transport_mode).toLowerCase() : null;
    const rawTransportMode = existingMode && ['driving', 'cycling', 'pedestrian'].includes(existingMode)
      ? existingMode
      : String(effectiveTravelMode).toLowerCase();
    let safeTransportMode = ['driving', 'cycling', 'pedestrian'].includes(rawTransportMode) ? rawTransportMode : 'driving';
    // OWNER REPORT (Nov 16 2026): a freshly created cycling loop came back with the START
    // marker drawn as a cycling leg - it is DRIVEN to, never cycled to. The start marker is
    // identified by delivery_notes ('Cycling Route Start') and is pinned to driving here, so a
    // plan stop that arrived without its transport_mode (or with a cycling fallback from
    // effectiveTravelMode) can never flip its identity. The end marker is pinned to cycling.
    const _markerNote = stop?.is_cycling_marker ? String(stop?.delivery_notes || '').toLowerCase() : '';
    if (_markerNote.includes('start')) safeTransportMode = 'driving';
    else if (_markerNote.includes('end')) safeTransportMode = 'cycling';
    const isNextStop = stop.id === nextStopId;
    const logicalDurationMinutes = (typeof seg?.estimatedDurationMinutes === 'number' ? seg.estimatedDurationMinutes : null);
    const logicalDistanceKm = (typeof seg?.estimatedDistanceKm === 'number' ? seg.estimatedDistanceKm : null);
    const isPending = stop.status === 'pending';

    // Correct pickup status if somehow in_transit.
    // InterStore stops (ISP/ISD) have no patient_id but are NOT regular store pickups —
    // they use in_transit → completed transitions only. Never force them to en_route.
    const isInterStoreStop = isInterStoreDelivery(stop.delivery_id);
    const isPickupStop = !stop.patient_id && !stop.is_cycling_marker && !isInterStoreStop;
    const correctedStatus = isPickupStop && stop.status === 'in_transit' ? 'en_route' : undefined;

    // CRITICAL: Carry the authoritative status into the writeBatch so the
    // bulkUpdateDeliveries server write commits status alongside stop_order/polyline.
    // Without this, the server stays at 'pending' after Accept All, and any
    // realtimeSync background fetch overwrites IDB's 'in_transit' with stale 'pending'.
    // correctedStatus takes priority (pickup en_route correction); otherwise write
    // the delivery's current status if it is 'in_transit' (transitioning deliveries).
    const statusToWrite = correctedStatus || (stop.status === 'in_transit' ? 'in_transit' : undefined);

    // ── STALE-LEG INVALIDATION (owner report Nov 12 2026) ────────────────────
    // Robert's InterStore drop-off was renumbered 19 -> 20 when the Russell
    // Richardson RETURN landed ahead of it, but no fresh leg could be produced
    // for it in that run, so the record kept a leg STAMPED 19 - geometry drawn
    // from the stop that used to precede it. The map drew the wrong leg and the
    // deviation algorithm then refused to correct it, because the driver was
    // never on that leg. Rule: if a run renumbers a stop and produces no usable
    // segment for it, the stale geometry is CLEARED (never silently retained).
    // A missing leg is honest; a mis-anchored leg poisons deviation detection.
    const _segWritable = _segIsUsable(seg, stop) && (!isPending || stop.is_cycling_marker === true);
    const _storedStamp = stop?.polyline_from_order == null ? null : Number(stop.polyline_from_order);
    const _stampMismatch = Number.isFinite(_storedStamp) && Number.isFinite(Number(newOrder)) && _storedStamp !== Number(newOrder);
    // OWNER REPORT (Nov 16 2026): a manual optimize cleared the leg INTO the cycling start
    // marker. Markers are never stripped of a leg they already have - they are the anchors the
    // rest of the loop is drawn from, and an anchor without a leg reads as a broken route.
    // OWNER REPORT (Nov 24 2026): the cycling END marker held a leg stamped order 11
    // while it sits at order 6 — geometry anchored at a stop that is no longer its
    // predecessor (a pending one). Markers were exempt from this clear, so the wrong
    // leg survived every optimize. A marker may still keep a leg it HAS (Nov 16 rule),
    // so the exemption now only covers the CURRENT leg; a stale stamp on any other
    // marker is cleared like every other stop.
    // OWNER REPORT (Dec 2 2026): coming back from a break, the blue current leg
    // appeared and then disappeared on EVERY device. The duty-resume re-optimize
    // renumbers the remaining stops (stamp mismatch), and when that same run
    // cannot build a fresh segment for the stop the driver is heading to, this
    // clear fired for the CURRENT leg - the one line he is following. It was
    // written to the server, so every device lost it until the next successful
    // pass. The server (rxServerRouteOptimizer) has always guarded this clear
    // with !isNextStop; the client now matches: the current leg keeps whatever
    // geometry it already has and is repaired by the current-leg regenerator
    // instead of being blanked. Markers lose their extra exemption because
    // !isNextStop now covers them exactly.
    const _invalidateStaleLeg = !_segWritable && _stampMismatch && !isPending && !isNextStop;

    const updateData = {
      stop_order: newOrder,
      delivery_time_eta: stop.delivery_time_eta,
      isNextDelivery: stop.id === nextStopId,
      ...(stop.id !== nextStopId ? { isNextDelivery: false } : {}),
      transport_mode: safeTransportMode,
      ...(statusToWrite ? { status: statusToWrite } : {}),
      // OWNER RULE (Oct 21 2026): travel_dist is written ONLY by polyline/
      // leg generation — the generated leg's road distance, for EVERY status
      // (pending, in_transit, finished). Prefer the polyline segment's own
      // distance (seg.estimatedDistanceKm — exactly what was painted), fall
      // back to the Google Directions leg. If NEITHER exists (no leg was
      // generated this run), OMIT the field entirely — never null out a
      // previously stamped leg distance. The live GPS tracker is retired;
      // nothing else may write this field (it used to flip between
      // km-driven and km-remaining mid-route, making the mileage card go
      // backwards).
      ...(Number.isFinite(logicalDistanceKm) ? { travel_dist: Number(logicalDistanceKm.toFixed(3)) }
        : Number(directionsLegs[i]?.distance) ? { travel_dist: Number((Number(directionsLegs[i].distance) / 1000).toFixed(3)) } : {}),
      ...(!isPending && logicalDurationMinutes != null ? { estimated_duration_minutes: logicalDurationMinutes } : {}),
      ...(!isPending && logicalDurationMinutes == null && sameCoordsAdjacentIds.has(stop.id)
        ? { estimated_duration_minutes: SAME_ADDRESS_TRAVEL_MINUTES, estimated_distance_km: 0 } : {}),
      ...(!isPending && logicalDistanceKm != null ? { estimated_distance_km: logicalDistanceKm } : {}),
      // OWNER RULE (Oct 13 2026): stamp the stop_order this leg was generated
      // under, written atomically with encoded_polyline. The generator's skip
      // compares it against the record's CURRENT stop_order — if a manual
      // reorder (adjust panel) changed stop_order without regenerating legs,
      // the mismatch forces a full regeneration of ALL remaining stops.
      // OWNER REPORT (Oct 29 2026): a freshly added CYCLING MARKER is pending
      // until the driver starts it, and this pending branch NULLED the leg that
      // had just been generated for it — so the previous stop -> cycling start
      // marker polyline never survived, no matter how many times the FAB or the
      // adjust panel regenerated it (five attempts, always blank). Markers are
      // polyline-eligible while pending (routeRules.isPolylineEligibleStop), so
      // they keep their leg; only real pending patient/pickup stops are cleared.
      // OWNER REPORT (Oct 29 2026, stop 13): pressing Start on a stop wrote a
      // 12-character TWO-POINT stub (a single '??' delta = zero length) over the
      // stop's real leg, so the newly started stop's polyline vanished from the
      // map. A degenerate leg (<= 2 points AND under 30 m) is never written: the
      // stop keeps its existing stored leg instead of being overwritten with a
      // dot, which is what the map reads as "no polyline".
      ...(_segWritable ? { encoded_polyline: seg.encodedPolyline, transport_mode: safeTransportMode, polyline_from_order: newOrder } : {}),
      ...(_invalidateStaleLeg ? { encoded_polyline: null, polyline_from_order: null } : {}),
      // OWNER REPORT (Nov 24 2026): the SECOND marker of a clustered set must have
      // NO leg. The server already nulls these; the client write path only SKIPPED
      // them (the generator returns encodedPolyline null, so nothing was written and
      // the stale leg survived every optimize). Cleared explicitly now, never on the
      // current leg (client/server parity: the first stop of a chain keeps geometry).
      ...(sameCoordsAdjacentIds.has(stop.id) && !isNextStop
        ? { encoded_polyline: null, polyline_from_order: null, estimated_distance_km: null, estimated_duration_minutes: null } : {}),
      // OWNER REPORT (Oct 30 2026: "it keeps clearing the current leg polyline
      // then redrawing it"): a stop the engine reads as pending was having its
      // stored leg NULLED on every pass — and when that stop is the leg the
      // driver is actually on (isNextDelivery), the clear/redraw alternated
      // forever, one API call per round. The current leg is never cleared.
      // OWNER REPORT (Nov 5 2026, Sharuk stop 5): after a manual optimize the
      // current leg vanished from the map while the record still held its
      // polyline online. Cause: this clear fired for any stop the ENGINE read as
      // pending, which included an in-hand stop whose snapshot lagged — the IDB
      // copy lost its geometry, the server copy kept it, and the map had nothing
      // to draw. The clear now also requires the stop's OWN status to really be
      // 'pending'; en_route / in_transit / anything in hand always keeps its leg.
      // OWNER RULE (Nov 24 2026): cycling markers are NOT exempt — a PENDING marker
      // kept its stored leg, which is how a line still ran from a pending marker to
      // the cycling end marker and to a Callingwood pickup. Only the current leg
      // (isNextDelivery) is spared.
      ...(isPending
        && String(stop?.status || stop?.delivery?.status || '').toLowerCase() === 'pending'
        && stop.delivery?.isNextDelivery !== true
        ? { encoded_polyline: null, polyline_from_order: null, estimated_distance_km: null, estimated_duration_minutes: null } : {})
    };

    if (_invalidateStaleLeg) {
      console.warn(`[clientRouteEngine] ${source} — clearing STALE leg on stop ${newOrder} (${stop.patient_name || stop.id}): no usable segment this run and the stored leg was stamped ${_storedStamp} for an old position`);
    }

    // Deviation-waypoint transfer changes ride along with stop_order/polyline
    // so the server write commits them atomically (Sep 17 2026).
    const _deviationWaypoints = deviationTransferChanges.get(stop.id);
    if (_deviationWaypoints) updateData.deviation_waypoints = _deviationWaypoints;

    if (pendingStartTime && allowPendingStartWrite) {
      updateData.delivery_time_start = pendingStartTime;
      stop.delivery_time_start = pendingStartTime;
    }

    // Apply patient time windows to the delivery record — ONLY as FALLBACK
    // (owner rule, restated 6th time Sep 30 2026): patient windows are
    // creation-time DEFAULTS. Once a delivery exists, its own
    // delivery_time_start/end take precedence; the patient window is stamped
    // ONLY when the delivery's own field is blank. The old version stamped the
    // patient window unconditionally for pending stops, overwriting per-
    // delivery windows a dispatcher had explicitly set.
    if (allowPendingStartWrite && stop.patient_id && isPending && !_isTransferredOtherDate(stop)) {
      const patient = patientMap.get(stop.patient_id);
      if (patient) {
        if (patient.time_window_start && !stop.delivery_time_start) {
          updateData.delivery_time_start = patient.time_window_start;
          stop.delivery_time_start = patient.time_window_start;
        }
        if (patient.time_window_end && !stop.delivery_time_end) {
          updateData.delivery_time_end = patient.time_window_end;
          stop.delivery_time_end = patient.time_window_end;
        }
      }
    }

    stop.stop_order = newOrder;
    stop.isNextDelivery = stop.id === nextStopId;

    writeBatch.push({ id: stop.id, data: updateData });
  }

  // OWNER RULE (Nov 25 2026): a stop TRANSFERRED to another date that is
  // already in hand keeps a BLANK window. Strip any start/end the sequencing
  // pipeline put on it before the batch reaches the commit.
  {
    const _todayKey = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Edmonton' });
    for (const w of writeBatch) {
      const src = allDeliveries.find(x => x.id === w.id) || (deliveries || []).find(x => x.id === w.id) || {};
      const effNotes = String(w.data?.delivery_notes ?? src.delivery_notes ?? '');
      const effStatus = String(w.data?.status ?? src.status ?? '').toLowerCase();
      const effDate = String(w.data?.delivery_date ?? src.delivery_date ?? '');
      if (!effNotes.includes('Delivery Transferred')) continue;
      if (!['in_transit', 'en_route'].includes(effStatus)) continue;
      if (effDate === _todayKey) continue;
      if (w.data && (w.data.delivery_time_start || w.data.delivery_time_end)) {
        console.warn('[WINDOW-GATE] stripped window from engine batch for transferred stop', w.id, w.data.delivery_time_start, w.data.delivery_time_end);
        delete w.data.delivery_time_start;
        delete w.data.delivery_time_end;
      }
    }
  }
  const _polylineWriteCount = writeBatch.filter(w => w.data?.encoded_polyline != null).length;
  const _pendingClearCount = writeBatch.filter(w => w.data?.encoded_polyline === null).length;
  console.log(`[clientRouteEngine] ${source} — WRITE BATCH: ${writeBatch.length} updates, ${_polylineWriteCount} with polylines, ${_pendingClearCount} pending-cleared`);

  // A generated leg is USABLE only when it actually carries a path: more than
  // two points, or a real distance. A zero-length two-point stub (origin ===
  // destination, e.g. Start pressed while parked on the stop) must never
  // overwrite the stop's stored polyline.

  const orderedDeliveryIds = optimizedRouteStopsForResponse.map(s => s.id);
  const optimizedRoute = optimizedRouteStopsForResponse.map((stop, index) => {
    const writeEntry = writeBatch.find(b => b.id === stop.id);
    const legIndex = routeStops.findIndex(s => s.delivery.id === stop.id);
    return {
      deliveryId: stop.id,
      newETA: stop.delivery_time_eta,
      stop_order: writeEntry?.data?.stop_order ?? (startOrder + index + 1),
      isNextDelivery: stop.id === nextStopId,
      transport_mode: stop.transport_mode || 'driving',
      // Owner fix Oct 23 2026: a leg that failed regeneration keeps its
      // EXISTING stored polyline in the response (never report null for an
      // active stop — downstream consumers read null as 'deleted').
      // A co-located stop reports NO leg. Falling back to the stored polyline here
      // (the old behaviour) handed the map the stale line back after every optimize.
      encoded_polyline: (sameCoordsAdjacentIds.has(stop.id) && stop.id !== nextStopId)
        ? null
        : (segmentPolylineByDeliveryId.get(stop.id)?.encodedPolyline || stop.encoded_polyline || null),
      estimated_distance_km: writeEntry?.data?.estimated_distance_km ?? null,
      estimated_duration_minutes: writeEntry?.data?.estimated_duration_minutes ?? null,
      travel_dist: legIndex >= 0 && Number(directionsLegs[legIndex]?.distance)
        ? Number((Number(directionsLegs[legIndex].distance) / 1000).toFixed(3)) : null
    };
  });

  return {
    success: true,
    driverId,
    deliveryDate,
    routeChanged: routeOrderChanged,
    optimizedCount: routeStops.length,
    locationSource,
    usedTimeWindows,
    usedFallbackOrdering,
    preserveExistingOrder,
    nextDeliveryId: nextStopId,
    shouldRefreshPolylines: activeStops.length > 0,
    // SINGLE POLYLINE PASS (owner directive Dec 14 2026): did this run actually
    // produce leg geometry? The coordinator uses it to decide whether the full
    // active-set repolyline still needs to run, so a route is never polylined
    // twice. False when the pass was skipped (orderUnchanged with every leg
    // intact, or no polyline origin), which is exactly when the repair pass is
    // still needed.
    polylinesDrawn: (segmentPolylineByDeliveryId?.size || 0) > 0,
    orderedDeliveryIds,
    optimizedRoute,
    writeBatch,
  };
}

// ─── Future route handler (light mode, no HERE call) ─────────────────────────

async function _handleFutureRoute({ optimizableDeliveries, storeMap, patientMap, deliveryDate, startingStopOrder, completedDeliveries, currentMinutes, source, hereApiKey, polylineProvider = 'here', polylineApiKey = null, driverHomeLocation = null, driverId = null, userName = null, effectiveTravelMode = 'driving', deferPolylinePasses = false }) {
  // ── POLYLINE PASS FOR PLANNED (FUTURE) ROUTES ───────────────────────────────
  // Owner report Dec 18 2026 21:36: "I created sharuk's route for tomorrow a few
  // hours ago and it did not optimize and polyline his route." Root cause: w321
  // (Dec 17 16:45) replaced the engine's geometry calls with the `_polylinePass`
  // helper, which is a `const` inside optimizeRouteClientSide. This function is
  // a separate top-level function, so every future-route optimization since then
  // threw `ReferenceError: _polylinePass is not defined` at the planned-polyline
  // step, AFTER the order was computed but BEFORE the writeBatch was applied —
  // which is why tomorrow's route kept the pickups' creation order and got no
  // legs at all. Vite/Rollup build free variables green, so it shipped.
  // Same contract as the main path: when the coordinator draws the geometry
  // itself (deferPolylinePasses), every pass here is a no-op Map.
  const _polylinePass = deferPolylinePasses
    ? (async () => new Map())
    : generateRoutePolylines;

  const startOrder = (startingStopOrder != null) ? startingStopOrder : completedDeliveries.length;
  const weekdayCode = getWeekdayCode(deliveryDate);
  const isWeekend = weekdayCode === 'sa' || weekdayCode === 'su';
  const isSaturday = weekdayCode === 'sa';

  const getStoreDefaultWindow = (storeId, ampm) => {
    const sw = storeMap.get(storeId);
    if (!sw) return { start: null, end: null };
    const prefix = isSaturday ? 'saturday' : isWeekend ? 'sunday' : 'weekday';
    const slot = (ampm || 'AM').toUpperCase() === 'PM' ? 'pm' : 'am';
    return { start: sw[`${prefix}_${slot}_start`] || null, end: sw[`${prefix}_${slot}_end`] || null };
  };

  const pickups = optimizableDeliveries.filter(d => !d.patient_id);

  // 1. Normalize pickups with store-default windows so every pickup has a resolvable
  //    delivery_time_start (fallback for downstream patient-window derivation).
  const normalizedPickups = pickups.map(p => {
    const dw = getStoreDefaultWindow(p.store_id, p.ampm_deliveries);
    return {
      ...p,
      delivery_time_start: p.delivery_time_start || dw.start || p.delivery_time_start,
      delivery_time_end: p.delivery_time_end || dw.end || p.delivery_time_end,
    };
  }).sort((a, b) =>
    parseTimeToMinutes(a.delivery_time_start || '00:00') -
    parseTimeToMinutes(b.delivery_time_start || '00:00')
  );

  const pickupByPuid = new Map(normalizedPickups.map(p => [p.stop_id, p]));

  // 2. Sync patient deliveries to time windows — source of truth for future sort:
  //    - Patient HAS time_window_start → delivery inherits patient's window (REPLACE).
  //    - Patient has NO time window → delivery gets pickup.delivery_time_start + 5 min.
  //    Applies to ALL patient deliveries on the future route (pending + any in_transit)
  //    since the route hasn't started yet and the driver hasn't set manual times.
  const normalizedDeliveries = optimizableDeliveries
    .filter(d => d.patient_id)
    .map(d => {
      const patient = patientMap.get(d.patient_id);
      const pickup = d.puid ? pickupByPuid.get(d.puid) : null;
      const pickupStartMin = pickup?.delivery_time_start ? parseTimeToMinutes(pickup.delivery_time_start) : Infinity;
      let newStart = d.delivery_time_start;
      let newEnd = d.delivery_time_end;
      // Owner rule (permanent, restated Oct 1 2026): the delivery's OWN
      // delivery_time_start/end take precedence. The patient's stored window is a
      // CREATION-TIME DEFAULT consulted only when the delivery's own field is
      // blank — it must never REPLACE a window the driver/dispatcher set on the
      // delivery (the old REPLACE behavior silently overwrote edited windows on
      // every future-route optimization).
      // OWNER FIX (Nov 4 2026): a pickup-derived stamp is NOT a decision. When
      // a care-pro stop was flipped Staged -> pending it took the Callingwood
      // ETA + 5 (12:05) instead of the patient's 4:00 p.m. start, which is why
      // Beverly and Londonderry came out of order once accepted. So the
      // acceptance pass re-checks: patient window wins whenever the delivery's
      // own start is blank OR is just the pickup start/ETA + 5. A window the
      // dispatcher actually typed still wins, exactly as before.
      const _ownStart = String(d.delivery_time_start || '').trim().slice(0, 5);
      const _pickupDerived = (() => {
        if (!_ownStart) return true;
        if (!pickup) return false;
        const cands = [pickup.delivery_time_start, pickup.delivery_time_eta, pickup.estimated_arrival]
          .filter(Boolean)
          .map((t) => formatMinutesToTime(parseTimeToMinutes(t) + 5));
        return cands.includes(_ownStart);
      })();
      // OWNER RULE (Nov 25 2026): a stop that is already IN HAND on a FUTURE date
      // is a TRANSFERRED stop. Its window stays exactly as the transfer left it
      // (blank) — the patient window and the pickup + 5 must NOT be stamped back
      // on. This future-route sync was refilling Lothar's start with her window
      // right after the move to tomorrow.
      // OWNER RULE (Nov 25 2026, final form): the patient window may only be
      // stamped onto a delivery dated TODAY. Any other date keeps whatever the
      // record holds (blank for a transferred stop) so that day's optimizer is
      // free to place it. This is the third refill source found.
      // OWNER RULE (Nov 26 2026, unstarted routes): a BLANK delivery start is
      // blank. The optimizer must not refill it from the patient's standing
      // window on ANY date — that is what ETA'd the flagged stop at 18:00 on a
      // route nobody has started yet.
      const _notToday = String(d.delivery_date || '') !== new Date().toLocaleDateString('en-CA', { timeZone: 'America/Edmonton' })
        || !String(d.delivery_time_start || '').trim();
      if (_notToday) {
        newStart = d.delivery_time_start;
        newEnd = d.delivery_time_end;
      } else if (patient?.time_window_start && _pickupDerived) {
        newStart = patient.time_window_start;
        if (patient.time_window_end) newEnd = patient.time_window_end;
      } else if (!d.delivery_time_start && Number.isFinite(pickupStartMin)) {
        newStart = formatMinutesToTime(pickupStartMin + 5);
      }
      // OWNER RULE (Nov 30 2026): a stop with a BLANK start is floored IN MEMORY
      // at its own pickup's start + 5 — on ANY date, for the future-route sort
      // too. This is the rule that was missing here: `_notToday` above kept a
      // blank start blank, so every windowless pending stop sorted with 99:99
      // and piled up behind the one stop in its block that did carry a window
      // (Melissa Goberdhan 11:30). Nothing is persisted; only this sort uses it.
      if (!String(d.delivery_time_start || '').trim() && Number.isFinite(pickupStartMin)) {
        newStart = formatMinutesToTime(pickupStartMin + 5);
        newEnd = null;
      }
      return {
        ...d,
        delivery_time_start: newStart || d.delivery_time_start,
        delivery_time_end: newEnd || d.delivery_time_end,
        time_window_start: patient?.time_window_start || d.time_window_start || null,
        time_window_end: patient?.time_window_end || d.time_window_end || null,
      };
    });

  // 3. ORDER (owner rule Nov 30 2026): pending stops are first sorted by their
  //    DISTANCE FROM THE STORE, blank starts are floored at the pickup start +5
  //    (already done above, in memory only), and the list is then re-sorted by
  //    start time. Equal floors therefore keep the nearest-first order.
  const _distFromStore = (d) => {
    const patient = d.patient_id ? patientMap.get(d.patient_id) : null;
    const own = Number(patient?.distance_from_store);
    if (Number.isFinite(own) && own > 0) return own;
    const store = storeMap.get(d.store_id);
    const stLat = Number(store?.latitude);
    const stLng = Number(store?.longitude);
    if (!Number.isFinite(stLat) || !Number.isFinite(stLng)) return Number.MAX_SAFE_INTEGER;
    const coords = getDeliveryCoords(d, patientMap, storeMap);
    const dLat = Number(coords?.lat);
    const dLng = Number(coords?.lon ?? coords?.lng);
    if (!Number.isFinite(dLat) || !Number.isFinite(dLng)) return Number.MAX_SAFE_INTEGER;
    return calculateCrowFliesDistance(stLat, stLng, dLat, dLng);
  };
  // OWNER RULE (Dec 1 2026): NO distance-from-store ordering in the sequencer.
  // Distance from a stop's own store only ever groups stops in the Accept All
  // flow; using it to order a route is "just unsequencing the stops" — three
  // 18:00 stops from three different stores came out 9.1/9.4/12.1 km apart and
  // 8 km worse than the geometric order. The fast path now orders by the start
  // floor ONLY (stable, so equal floors keep the incoming order) and seeds the
  // list nearest-first from the driver's location.
  const _byStart = normalizedDeliveries.slice().sort((a, b) =>
    parseTimeToMinutes(a.delivery_time_start || '99:99') -
    parseTimeToMinutes(b.delivery_time_start || '99:99')
  );
  const sortedDeliveries = sharedSeedNearestNeighborOrder(
    _byStart,
    null, // no live GPS on the fast path: the chain starts at the first stop's coords
    (d) => getDeliveryCoords(d, patientMap, storeMap),
  );

  // 4. Build ordered stop list via TIME-SORTED BLOCKS (fixed Oct 1 2026).
  //    Each pickup forms a block (anchored at the pickup's own window start,
  //    carrying its window-sorted deliveries); any delivery with no matching
  //    pickup for this route (orphan — e.g. a manually in_transit stop whose
  //    puid points at an earlier/different-day pickup not in today's optimizable
  //    set) becomes its OWN single-stop block anchored at ITS OWN window start.
  //    All blocks are then sorted together by anchor time, so an early-window
  //    orphan (e.g. 09:30) correctly lands ahead of a later pickup group (e.g.
  //    13:30) instead of being forced to the back of the route regardless of
  //    its window. Bug: previously orphans were unconditionally appended AFTER
  //    every pickup group — Lothar Strach (own delivery_time_start 09:30,
  //    in_transit, orphaned from a prior pickup) sorted last on a 6-stop route
  //    instead of first.
  // Owner rule (Oct 1 2026): an IN-HAND delivery (en_route/in_transit — the meds
  // were already collected) has NO dependency on its pickup block. It breaks out
  // as a standalone block anchored at its OWN delivery_time_start, so it sorts
  // purely by window like every other stop. A pending delivery stays inside its
  // pickup block (physical pickup-first constraint). Repro: Lothar Strach,
  // in_transit with own window 09:30 attached to tomorrow's Hamptons pickup
  // (10:00) — block anchoring kept him AFTER the pickup; pure window sort puts
  // him first, before the store.
  const _IN_HAND_STATUSES = ['en_route', 'in_transit'];
  const addedDeliveryIds = new Set();
  const blocks = [];
  // OWNER RULE (Nov 30 2026, w7): inside a pickup block the order is always
  // PICKUP -> in-hand stops (Return, then Retry) -> pending stops. An in-hand
  // stop used to break out of its pickup block as a standalone block anchored at
  // its own start, so a retry at 09:05 landed AFTER the whole Kingsway block
  // (pickup 09:00 + 11 pending stops) and picked up an ETA of 10:00 — the
  // pickup's window END. In-hand stops with a pickup on this route now stay in
  // that block directly behind the pickup; only orphans stand alone.
  for (const pickup of normalizedPickups) {
    const _blockDels = sortedDeliveries.filter((d) => d.puid === pickup.stop_id);
    const _inHandDels = _blockDels
      .filter((d) => _IN_HAND_STATUSES.includes(String(d.status || '').toLowerCase()))
      .sort((a, b) => (Number(a.stop_order) || 99999) - (Number(b.stop_order) || 99999));
    const _pendingDels = _blockDels.filter(
      (d) => !_IN_HAND_STATUSES.includes(String(d.status || '').toLowerCase())
    );
    const items = [{ delivery: pickup, isPickup: true }];
    for (const del of [..._inHandDels, ..._pendingDels]) {
      items.push({ delivery: del, isPickup: false });
      addedDeliveryIds.add(del.id);
    }
    blocks.push({ startMin: parseTimeToMinutes(pickup.delivery_time_start || '99:99'), items });
  }
  for (const del of sortedDeliveries) {
    if (addedDeliveryIds.has(del.id)) continue;
    blocks.push({ startMin: parseTimeToMinutes(del.delivery_time_start || '99:99'), items: [{ delivery: del, isPickup: false }] });
  }
  // RETRY-TRACE (owner request Nov 30 2026): show the block composition the
  // future fast path produced, so a retry/return landing in the wrong place is
  // visible without guesswork.
  if (/retry|return/i.test(String(source || ''))) {
    try {
      console.warn('[clientRouteEngine] fast-path blocks', {
        source,
        blocks: blocks.map((b) => b.items.map((it) => ({
          trk: it.delivery?.tracking_number,
          status: it.delivery?.status,
          start: it.delivery?.delivery_time_start,
          pickup: !!it.isPickup,
        }))),
      });
    } catch (_) { /* logging must never throw */ }
  }

  // OWNER SPEC (Oct 9 2026) — a start window means "deliverable ANY TIME
  // AFTER this time", never "deliver AS CLOSE TO THIS TIME AS POSSIBLE":
  //   (1) PAST/OPEN windows are not anchors. On today's pre-start route
  //       (this path also runs before 9am for TODAY) a window whose start
  //       has already passed when the optimization runs (e.g. an 08:00
  //       window at an 08:45 optimize) must NOT pin the stop to that clock
  //       value — the stop is servable RIGHT NOW, so its anchor clamps to
  //       "now" and it collapses into the servable-now group instead of
  //       sorting as an absolute morning time.
  //   (2) BLANK start times carry no time information. The old sort pinned
  //       them by pseudo-time anyway ('99:99' pushed blank blocks to the
  //       route tail, '00:00' internal pickup sort) — per the owner, blank
  //       stops are sequenced by DISTANCE (nearest-neighbor from the route
  //       origin), never by time. The same rule the live-route path applies
  //       (servable-now stops take the "now" band, which sorts FIRST, ties
  //       broken by the distance optimizer).
  // ── OWNER FIX (Oct 24 2026): respect Start clicks on future routes ─────────
  // Owner report (Sharuk/Beverly): clicking Start on a pickup for a FUTURE date
  // was overruled — this fast path sorted ALL blocks chronologically by window
  // start and handed isNextDelivery to the first windowed stop, so an 11:00
  // started pickup kept losing stop 1 (and its next flag) to a 10:00 stop on
  // every Start tap (retro/future-route setup). The Start click optimistically
  // flags the clicked stop isNextDelivery=true; that STARTED stop (en_route/
  // in_transit) now PINS FIRST as its whole block, and the chronological sort
  // applies only to the REMAINING blocks. Fallback: no flagged in-flight stop
  // but some other in-flight stop exists → pin the earliest by stop_order.
  const _inFlightStop = (d) => _IN_HAND_STATUSES.includes(String(d?.status || '').toLowerCase());
  // OWNER RULE (Nov 26 2026): a stop TRANSFERRED onto this route that is already
  // in hand pins first, like a Start click. Otherwise the earliest in-flight stop
  // by stop_order won the pin and the moved stop could never take position 1.
  const _transferredInHandPin = optimizableDeliveries.find((d) =>
    String(d?.delivery_notes || '').includes('Delivery Transferred') && _inFlightStop(d)) || null;
  const _flaggedStarted = optimizableDeliveries.find(d => d?.isNextDelivery === true && _inFlightStop(d)) || _transferredInHandPin || null;
  const _pinnedStop = _flaggedStarted || (optimizableDeliveries.some(_inFlightStop)
    ? optimizableDeliveries.filter(_inFlightStop).sort((a, b) => (Number(a?.stop_order) || 9999) - (Number(b?.stop_order) || 9999))[0]
    : null);
  const _pinnedItems = _pinnedStop
    ? (blocks.find(b => b.items.some(it => it.delivery.id === _pinnedStop.id))?.items || null)
    : null;
  if (_pinnedItems) {
    console.log(`[clientRouteEngine] ${source} — FUTURE route with a STARTED stop (${_pinnedStop.delivery_id || _pinnedStop.id}, status=${_pinnedStop.status}, flagged=${_flaggedStarted ? 'yes' : 'no'}): pinning its block FIRST; remaining blocks sort by window/distance`);
  }

  const _BLANK_ANCHOR = parseTimeToMinutes('99:99'); // sentinel — anything >= is a blank anchor
  const routeIsTodayPreStart = deliveryDate === getEdmontonTodayDateString();
  if (routeIsTodayPreStart) {
    for (const b of blocks) {
      if (Number.isFinite(b.startMin) && b.startMin < currentMinutes) b.startMin = currentMinutes;
    }
  }
  const windowedBlocks = blocks.filter(b => Number.isFinite(b.startMin) && b.startMin < _BLANK_ANCHOR);
  windowedBlocks.sort((a, b) => a.startMin - b.startMin);
  const blankBlocks = blocks.filter(b => !windowedBlocks.includes(b));

  let orderedStops;
  if (blankBlocks.length === 0) {
    orderedStops = windowedBlocks.flatMap(b => b.items);
  } else {
    // Distance-sequence the blank (servable-now) blocks as UNITS — a blank
    // pickup keeps its block cohesion (pickup first, its pending deliveries
    // attached in block order); blank in-hand deliveries are single-stop
    // units. Nearest-neighbor from the route origin (driver home → first
    // windowed stop → first blank unit), matching the polyline origin rule.
    // The NOW group LEADS the route; windowed blocks follow chronologically.
    const _unitCoords = (b) => {
      const first = b.items[0]?.delivery || null;
      const c = first ? getDeliveryCoords(first, patientMap, storeMap) : null;
      return (c && Number.isFinite(c.lat) && Number.isFinite(c.lng)) ? c : null;
    };
    const firstWindowedCoords = windowedBlocks.length ? _unitCoords(windowedBlocks[0]) : null;
    let cursor = driverHomeLocation || firstWindowedCoords || _unitCoords(blankBlocks[0]);
    const remainingBlank = blankBlocks.slice();
    const blankSeq = [];
    while (remainingBlank.length) {
      let bestIdx = 0; let bestDist = Infinity;
      for (let i = 0; i < remainingBlank.length; i++) {
        const c = _unitCoords(remainingBlank[i]);
        if (!c || !cursor) { bestIdx = i; break; }
        const d = calculateCrowFliesDistance(cursor.lat, cursor.lng, c.lat, c.lng);
        if (d < bestDist) { bestDist = d; bestIdx = i; }
      }
      blankSeq.push(remainingBlank.splice(bestIdx, 1)[0]);
      cursor = _unitCoords(blankSeq[blankSeq.length - 1]) || cursor;
    }
    console.log(`[clientRouteEngine] ${source} — FUTURE/pre-start route: ${blankBlocks.length} blank-start block(s) sequenced by DISTANCE from origin (${driverHomeLocation ? 'driver_home' : firstWindowedCoords ? 'first_windowed_stop' : 'first_blank_unit'}), leading the route; ${windowedBlocks.length} windowed block(s) follow chronologically${routeIsTodayPreStart ? ' (past windows clamped to now)' : ''}`);
    orderedStops = [...blankSeq.flatMap(b => b.items), ...windowedBlocks.flatMap(b => b.items)];
  }
  if (_pinnedItems && _pinnedItems.length > 0) {
    orderedStops = [..._pinnedItems, ...orderedStops.filter(it => !_pinnedItems.includes(it))];
  }

  const firstStop = orderedStops[0];
  // ETA base: the first stop's own window when it has one; otherwise the
  // first windowed anchor (blank-led routes still start at the first REAL
  // window — blank stops have no time to anchor to), else now/9am floor.
  let _etaBase = firstStop ? parseTimeToMinutes(firstStop.delivery.delivery_time_start || '') : NaN;
  if (!Number.isFinite(_etaBase) || _etaBase >= _BLANK_ANCHOR) {
    const _firstWindowedAnchor = windowedBlocks.find(b => Number.isFinite(b.startMin) && b.startMin < _BLANK_ANCHOR)?.startMin;
    _etaBase = Number.isFinite(_firstWindowedAnchor) ? _firstWindowedAnchor : Math.max(currentMinutes, 9 * 60);
  }
  let cumulativeTime = Number.isFinite(_etaBase) ? _etaBase : currentMinutes;
  const etaMap = new Map();
  for (let i = 0; i < orderedStops.length; i++) {
    const { delivery, isPickup } = orderedStops[i];
    // OWNER RULE (Nov 26 2026): a BLANK delivery start is blank — it must not
    // fall back to time_window_start (the denormalised patient copy). That
    // fallback put Lothar's ETA at the patient's 18:00 and pushed every later
    // stop behind it.
    //
    // PICKUP ETA RULE (owner rule Nov 27 2026): a pickup with NO stops before it
    // sits at its delivery start window. A pickup that DOES have stops ahead of
    // it keeps the real optimized ETA — even when that ETA lands before its own
    // start window. The floor only belongs on the first stop.
    const ws = parseTimeToMinutes(delivery.delivery_time_start || '');
    const pickupWithStopsAhead = isPickup && i > 0;
    if (Number.isFinite(ws)) {
      if (!pickupWithStopsAhead) {
        if (cumulativeTime < ws) cumulativeTime = ws;
      } else if (cumulativeTime < ws - PICKUP_ETA_EARLY_GRACE_MIN) {
        // Only a LARGE early gap falls back to the window (owner rule Nov 27
        // 2026): within the hour before the window the real ETA stands.
        cumulativeTime = ws;
      }
    }
    etaMap.set(delivery.id, formatMinutesToTime(cumulativeTime));
    cumulativeTime += delivery.extra_time || (isPickup ? 15 : 5);
  }

  // ── Unit-number micro-sort (owner spec Oct 26 2026): clustered future stops
  // (same address/GPS) sort by unit number. PUID-partitioned so the pickup
  // chain order is never broken — units only sort WITHIN each chain.
  try { _unitNumberMicroSort(orderedStops, patientMap, storeMap); } catch (e) { console.warn('[clientRouteEngine] unit micro-sort skipped:', e?.message || e); }

  // ── SHARED RULE (owner directive Nov 3 2026): an IN-HAND stop is never ────
  // dragged behind its own pickup (see the live-path note above). Applied to the
  // future/pre-start ordering too, on the flattened stop list, immediately
  // before the ETA ladder so times are computed from the final sequence.
  {
    const _flat = orderedStops.map((it) => ({ ...it.delivery, __isPickup: !!it.isPickup }));
    const _repaired = sharedEnforceInHandBeforePickup(_flat, {
      idOf: (st) => st.id,
      patientOf: (st) => st.patient_id,
      puidOf: (st) => st.puid,
      statusOf: (st) => st.status,
      isPickupOf: (st) => st.__isPickup,
      pickupKeyOf: (st) => st.stop_id,
      startOf: (st) => st.delivery_time_start,
      parseStart: parseTimeToMinutes,
    });
    const _before = _flat.map((x) => String(x.id)).join(',');
    const _after = _repaired.map((x) => String(x.id)).join(',');
    if (_before !== _after) {
      console.log(`[clientRouteEngine] ${source} — in-hand stop(s) lifted ahead of their pickup (in-hand negates pickup-first)`);
      const _itemBy = new Map(orderedStops.map((it) => [String(it.delivery.id), it]));
      orderedStops = _repaired.map((row) => _itemBy.get(String(row.id))).filter(Boolean);
    }
  }

  // ── FLOOR CHRONOLOGY GUARD (owner report Nov 30 2026) ─────────────────────
  // "A stop picked up at 10:30 is being optimized behind a stop with a 1:30 start
  // time." A start time is a FLOOR, so an earlier floor can never sit behind a
  // later one. Runs after every ordering pass, only when a >15 min inversion
  // exists, and keeps the first stop (the pinned/started stop) in place.
  try {
    const _floorOf = (st) => {
      const m = parseTimeToMinutes(st?.delivery?.delivery_time_start ?? st?.delivery_time_start);
      // OWNER RULE (Dec 9 2026, server parity): a start already in the past is a
      // floor already met, so on today's route it reads as NOW. Otherwise a stale
      // 15:00 stamp keeps forcing its stop ahead of 16:15 starts all afternoon.
      return routeIsTodayPreStart ? sharedFloorMinutesAtNow(m, currentMinutes) : (Number.isFinite(m) ? m : null);
    };
    const _inverted = orderedStops.some((a, i) => {
      const fa = _floorOf(a);
      if (!Number.isFinite(fa)) return false;
      return orderedStops.slice(i + 1).some((b) => {
        const fb = _floorOf(b);
        return Number.isFinite(fb) && fb < fa - 15;
      });
    });
    if (_inverted) {
      const _head = orderedStops.slice(0, 1);
      const _rest = orderedStops.slice(1);
      let _carry = null;
      const _keyed = _rest.map((st, i) => {
        const f = _floorOf(st);
        const k = Number.isFinite(f) ? f : (_carry != null ? _carry : 99999);
        if (Number.isFinite(f)) _carry = f;
        return { st, k, i };
      });
      _keyed.sort((a, b) => a.k - b.k || a.i - b.i);
      orderedStops = [..._head, ..._keyed.map((x) => x.st)];
      console.log(`[clientRouteEngine] ${source} — floor chronology guard: re-sorted by start floor (an earlier floor was behind a later one)`);
    }
  } catch (chronErr) {
    console.warn('[clientRouteEngine] floor chronology guard skipped:', chronErr?.message || chronErr);
  }

  // For future routes: first non-ISP/ISD stop gets isNextDelivery=true.
  // ISP/ISD stops must never steal isNextDelivery from regular delivery stops.
  const _futureFirstNonISPId = orderedStops.find(({ delivery: d }) => !isInterStoreDelivery(d.delivery_id))?.delivery.id || orderedStops[0]?.delivery.id || null;

  // OWNER BUG (Dec 19 2026): "I just tried to change the Londonderry pickup window
  // for Sharuk's route today from 10am-11am to 12pm-2pm. I saw it change and
  // revert twice then revert back to the 10-11 again before the route optimizer
  // kicked in." This writeBatch was the reverter: it compared the NORMALIZED copy
  // (built from the snapshot this run read) against the record and wrote the
  // normalized value whenever the two differed, so a run whose snapshot predated
  // the dispatcher's save committed the OLD window back over it — and because that
  // write is newer than the queued save, it won. A window the dispatcher typed is
  // authoritative (owner rule restated Oct 1 / Nov 4 / Nov 30 2026): the engine
  // may only FILL a blank window, never replace a non-blank one from its snapshot.
  const writeBatch = orderedStops.map(({ delivery, isPickup }, i) => {
    const newEta = etaMap.get(delivery.id);
    const updateData = { stop_order: startOrder + i + 1, delivery_time_eta: newEta, isNextDelivery: delivery.id === _futureFirstNonISPId };
    const _fillOnly = (field, candidate) => {
      if (!candidate) return;
      const own = String(delivery?.[field] || '').trim();
      if (!own) { updateData[field] = candidate; return; }
      if (own !== String(candidate).trim()) {
        console.warn(`[clientRouteEngine] ${source} — kept the record's own ${field} ${own} on stop ${delivery?.stop_order ?? delivery?.id} (snapshot said ${candidate}); a typed window is never replaced`);
      }
    };
    const np = isPickup ? normalizedPickups.find(p => p.id === delivery.id) : null;
    if (np) {
      _fillOnly('delivery_time_start', np.delivery_time_start);
      _fillOnly('delivery_time_end', np.delivery_time_end);
    }
    if (!isPickup) {
      const nd = normalizedDeliveries.find(d => d.id === delivery.id);
      if (nd) {
        _fillOnly('delivery_time_start', nd.delivery_time_start);
        _fillOnly('delivery_time_end', nd.delivery_time_end);
      }
    }
    return { id: delivery.id, data: updateData };
  });

  // ── Generate planned polylines for future route order (shared helper) ─────
  // Same generateRoutePolylines helper as the current-route path — only the
  // origin differs (driver home for future routes; last finished stop / GPS for
  // current routes). Pending stops receive NO polylines on either path.
  const futurePolylineByDeliveryId = await _polylinePass({
    stops: orderedStops.map(({ delivery }) => {
      const c = getDeliveryCoords(delivery, patientMap, storeMap);
      return { delivery, lat: c?.lat, lng: c?.lng };
    }).filter(s => Number.isFinite(s.lat) && Number.isFinite(s.lng)),
    originPoint: driverHomeLocation,
    cyclingSegmentOnly: false,
    // OWNER RULE (Oct 25 2026): pending stops NEVER get polylines — even on
    // future routes. At route creation the legs that generate here belong to
    // the en_route default pickups and any manually-set in_transit stops.
    hereApiKey,
    polylineProvider,
    polylineApiKey,
    driverId,
    userName,
    source,
    fallbackTravelMode: effectiveTravelMode,
  });

  // ── Augment writeBatch with planned polyline fields ───────────────────────
  // OWNER REPORT (Nov 24 2026): a co-located stop (second marker of a cluster) has
  // no leg of its own, so the generator emits nothing for it and the old `!seg`
  // skip left whatever leg an earlier pass had stored. The co-located ids are
  // therefore cleared from ROUTE ORDER, before any segment lookup.
  const _futureCoLocatedIds = coLocatedStopIds(orderedStops.map(({ delivery }) => {
    const c = getDeliveryCoords(delivery, patientMap, storeMap);
    return {
      id: delivery.id,
      lat: c?.lat,
      lon: c?.lng,
      address: delivery.patient_address || patientMap?.get?.(delivery.patient_id)?.address || null,
    };
  }));
  for (const w of writeBatch) {
    if (_futureCoLocatedIds.has(String(w.id)) && w.data.isNextDelivery !== true) {
      w.data.encoded_polyline = null;
      w.data.polyline_from_order = null;
      w.data.estimated_distance_km = null;
      w.data.estimated_duration_minutes = null;
      continue;
    }
    const seg = futurePolylineByDeliveryId.get(w.id);
    if (!seg) continue;
    // OWNER REQUEST (Nov 18 2026): a stop CO-LOCATED with the stop before it
    // shares that stop's line — it gets NO polyline of its own. The generator
    // marks these (routeRules.isCoLocatedStop); the stored leg must be NULLED
    // here, not skipped, or the old stub survives on the record and the map
    // keeps drawing a second line into the same door.
    if (seg.coLocatedWithPrevious) {
      w.data.encoded_polyline = null;
      w.data.polyline_from_order = null;
      w.data.estimated_distance_km = null;
      w.data.estimated_duration_minutes = null;
      continue;
    }
    if (seg.encodedPolyline != null) { w.data.encoded_polyline = seg.encodedPolyline; w.data.polyline_from_order = w.data.stop_order ?? null; }
    // OWNER REPORT (Dec 2 2026): "changing stops 9 and 10 to cycling mode ... seems like it
    // works but then reverts back to driving mode". The leg's mode is a ROUTING decision, not
    // the driver's stored choice: resolveMode() in routePolylineGenerator maps a cycling stop to
    // 'pedestrian' while winter mode is on, and to 'driving' when the cycling loop is no longer
    // pending. Writing that back re-labelled the stops the owner had explicitly set to cycling.
    // RULE (matches the winter-mode rule): a stored transport_mode is NEVER rewritten by a
    // polyline pass. Only a stop that has no stored mode at all may take the leg's mode.
    if (seg.transportMode && !w.data.is_cycling_marker && !w.data.transport_mode) w.data.transport_mode = seg.transportMode;
    if (seg.estimatedDistanceKm != null) w.data.estimated_distance_km = seg.estimatedDistanceKm;
    if (seg.estimatedDurationMinutes != null) w.data.estimated_duration_minutes = seg.estimatedDurationMinutes;
  }

  return {
    success: true, driverId: null, deliveryDate,
    routeChanged: true, optimizedCount: writeBatch.length,
    locationSource: 'future_schedule', usedTimeWindows: true, usedFallbackOrdering: false,
    preserveExistingOrder: false, shouldRefreshPolylines: true,
    orderedDeliveryIds: writeBatch.map(w => w.id),
    optimizedRoute: writeBatch.map((w, i) => ({ deliveryId: w.id, newETA: w.data.delivery_time_eta, stop_order: startOrder + i + 1, isNextDelivery: w.data.isNextDelivery === true, encoded_polyline: w.data.encoded_polyline || null, transport_mode: w.data.transport_mode || null })),
    writeBatch
  };
}

// ─── Unit-number micro-sort ──────────────────────────────────────────────────

// ── Unit-number micro-sort (owner spec Oct 26 2026) ───────────────────────────
// After optimization, CLUSTERED stops (same building: identical rounded GPS OR
// same normalized street address) are secondarily sorted by UNIT number so the
// driver walks the building in unit order. Extends the original micro-sort:
//   • pending + en_route patient stops included (was in_transit-only — assigned
//     pending clusters stayed out of unit order until the route started);
//   • address-based clustering in addition to GPS-identical (units in one
//     building often carry slightly different GPS coordinates);
//   • PUID-partitioned: within a cluster, units sort WITHIN each pickup chain
//     (same puid) only — chain order across different pickups is preserved, so
//     a delivery can never move ahead of its own pickup.
function _unitNumberMicroSort(stops, patientMap, storeMap) {
  // SHARED RULE (routeRules.js unitNumberMicroSort — one rule, two engines).
  // OWNER SPEC Nov 2 2026: clustered stops (same rounded GPS ~11 m OR same
  // normalized street address) subsort by UNIT number - 210 -> 222 -> 312 ->
  // 336 - and units sort WITHIN each pickup chain (puid) only, so a delivery
  // can never jump ahead of its own pickup. The algorithm now lives in
  // routeRules.js so the client and server engines cannot drift; this wrapper
  // only supplies the client's delivery wrappers as adapters.
  sharedUnitNumberMicroSort(stops, {
    idOf: (s) => s?.delivery?.id,
    unitOf: (s) => {
      const d = s?.delivery || {};
      return d.unit_number || patientMap.get(d.patient_id)?.unit_number || '';
    },
    addressOf: (s) => {
      const d = s?.delivery || {};
      return d.patient_address || patientMap.get(d.patient_id)?.address || '';
    },
    coordsOf: (s) => getDeliveryCoords(s?.delivery, patientMap, storeMap),
    puidOf: (s) => s?.delivery?.puid || null,
    eligible: (s) => {
      const d = s?.delivery;
      return !!d?.patient_id
        && ['pending', 'in_transit', 'en_route'].includes(String(d.status || ''))
        && String(d.delivery_id || '').toUpperCase().startsWith('DID');
    },
  });
}