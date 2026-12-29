import { base44 } from "@/api/base44Client";
import { invalidate } from "../utils/dataManager";
import { offlineDB } from '../utils/offlineDatabase';
import { encodeGooglePolyline, getHereEncodedPolyline } from "../utils/hereRouting";
import { shouldRunRouteDeviationCheck, shouldRefreshEtasForCompletionDrift, markEtaRefreshRun } from "../utils/etaRefreshRules";

export function getCurrentLocalTimeString(date = new Date()) {
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

export async function withPausedDriverLocationPoller(callback) {
  const { driverLocationPoller } = await import("../utils/driverLocationPoller");
  driverLocationPoller.pause();
  try {
    return await callback();
  } finally {
    driverLocationPoller.resume();
  }
}

export async function waitForRouteTransitionSettle(count = 0) {
  const baseDelay = 350;
  const perStopDelay = 180;
  const maxDelay = 2500;
  const delayMs = Math.min(maxDelay, baseDelay + Math.max(0, count) * perStopDelay);
  await new Promise((resolve) => setTimeout(resolve, delayMs));
  return delayMs;
}


export function getStopCoordinates(delivery, patient, store) {
  if (!delivery) return null;
  const latitude = Number(delivery.patient_id ? patient?.latitude : store?.latitude);
  const longitude = Number(delivery.patient_id ? patient?.longitude : store?.longitude);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  return { latitude, longitude };
}

export async function syncDriverLocationToStop({ currentUser, delivery, patient, store, targetDriverId }) {
  const resolvedDriverId = targetDriverId || delivery?.driver_id || currentUser?.id;
  if (!resolvedDriverId || !delivery) return null;
  const stopCoordinates = getStopCoordinates(delivery, patient, store);
  if (!stopCoordinates) return null;

  const { offlineDB } = await import('../utils/offlineDatabase');
  const appUser = await offlineDB.getByIndex(offlineDB.STORES.APP_USERS, 'user_id', resolvedDriverId).then((rows) => rows?.[0] || null).catch(() => null);
  if (!appUser?.id || !/^[a-f0-9]{24}$/i.test(String(appUser.id))) return stopCoordinates;

  const locationUpdatedAt = new Date().toISOString();
  const updatedAppUser = {
    ...appUser,
    current_latitude: stopCoordinates.latitude,
    current_longitude: stopCoordinates.longitude,
    location_updated_at: locationUpdatedAt
  };

  await offlineDB.bulkSave(offlineDB.STORES.APP_USERS, [updatedAppUser]);
  window.dispatchEvent(new CustomEvent('driverLocationsUpdated', {
    detail: { appUsers: [updatedAppUser], singleUpdate: updatedAppUser }
  }));

  await base44.entities.AppUser.update(appUser.id, {
    current_latitude: stopCoordinates.latitude,
    current_longitude: stopCoordinates.longitude,
    location_updated_at: locationUpdatedAt
  });

  return stopCoordinates;
}

export function getFinishedLegOrigin({ delivery, allDeliveries, driver, patients = [], stores = [], finishedStatuses = [] }) {
  const previousStop = (allDeliveries || [])
    .filter((item) =>
      item &&
      item.id !== delivery.id &&
      item.driver_id === delivery.driver_id &&
      item.delivery_date === delivery.delivery_date &&
      finishedStatuses.includes(item.status) &&
      Number(item.stop_order) < Number(delivery.stop_order)
    )
    .sort((a, b) => Number(b.stop_order || 0) - Number(a.stop_order || 0))[0];

  if (previousStop) {
    const previousPatient = previousStop.patient_id
      ? (patients || []).find((item) => item && (item.id === previousStop.patient_id || item.patient_id === previousStop.patient_id))
      : null;
    const previousStore = (stores || []).find((item) => item && item.id === previousStop.store_id) || null;
    return getStopCoordinates(previousStop, previousPatient, previousStore);
  }

  const homeLatitude = Number(driver?.home_latitude);
  const homeLongitude = Number(driver?.home_longitude);
  if (!Number.isFinite(homeLatitude) || !Number.isFinite(homeLongitude)) return null;
  return { latitude: homeLatitude, longitude: homeLongitude };
}

function parseBreadcrumbPoints(deliveryRouteBreadcrumbs) {
  if (!deliveryRouteBreadcrumbs) return [];

  let parsed;
  try {
    parsed = typeof deliveryRouteBreadcrumbs === "string"
      ? JSON.parse(deliveryRouteBreadcrumbs)
      : deliveryRouteBreadcrumbs;
  } catch {
    return [];
  }

  if (!Array.isArray(parsed)) return [];

  return parsed
    .map((point) => {
      if (Array.isArray(point)) {
        return [Number(point[0]), Number(point[1])];
      }
      if (point && typeof point === "object") {
        return [Number(point.latitude ?? point.lat), Number(point.longitude ?? point.lng ?? point.lon)];
      }
      return null;
    })
    .filter((point) => Array.isArray(point) && Number.isFinite(point[0]) && Number.isFinite(point[1]));
}

async function getPendingLiveBreadcrumbPoints({ delivery, driverId }) {
  const resolvedDriverId = driverId || delivery?.driver_id;
  const deliveryStartTime = delivery?.actual_delivery_time;
  if (!resolvedDriverId || !deliveryStartTime || !delivery?.delivery_date) return [];

  try {
    const localRows = await offlineDB.getAll(offlineDB.STORES.PENDING_BREADCRUMB_LIVE).catch(() => []);
    const matchingRecord = (localRows || []).find((item) =>
      item?.driver_id === resolvedDriverId &&
      item?.delivery_date === delivery.delivery_date &&
      item?.delivery_start_time === deliveryStartTime
    ) || null;
    const parsed = parseBreadcrumbPoints(matchingRecord?.breadcrumbs || null);
    if (parsed.length > 0) return parsed;
  } catch {}

  try {
    const serverMatches = await base44.entities.PendingBreadcrumbLive.filter({
      driver_id: resolvedDriverId,
      delivery_date: delivery.delivery_date,
      delivery_start_time: deliveryStartTime
    });
    const parsed = parseBreadcrumbPoints(serverMatches?.[0]?.breadcrumbs || null);
    if (parsed.length > 0) return parsed;
  } catch {}

  return [];
}

async function getCachedFinishedLegPolyline({ delivery, origin, destination, preferredTransportMode }) {
  if (!delivery?.driver_id || !delivery?.delivery_date || !origin || !destination) return null;

  try {
    const localMatches = await offlineDB.getByDate(offlineDB.STORES.DELIVERIES, delivery.delivery_date).catch(() => []);
    const localMatch = (localMatches || []).find((item) =>
      item?.driver_id === delivery.driver_id &&
      Number(item?.segment_origin_lat) === Number(origin.latitude) &&
      Number(item?.segment_origin_lon) === Number(origin.longitude) &&
      Number(item?.segment_dest_lat) === Number(destination.latitude) &&
      Number(item?.segment_dest_lon) === Number(destination.longitude) &&
      !!item?.encoded_polyline
    );
    if (localMatch?.encoded_polyline) {
      return {
        encodedPolyline: localMatch.encoded_polyline,
        transportMode: localMatch.transport_mode || preferredTransportMode || 'driving'
      };
    }
  } catch {}

  try {
    const serverMatches = await base44.entities.Delivery.filter({
      driver_id: delivery.driver_id,
      delivery_date: delivery.delivery_date
    });
    const serverMatch = (serverMatches || []).find((item) =>
      Number(item?.segment_origin_lat) === Number(origin.latitude) &&
      Number(item?.segment_origin_lon) === Number(origin.longitude) &&
      Number(item?.segment_dest_lat) === Number(destination.latitude) &&
      Number(item?.segment_dest_lon) === Number(destination.longitude) &&
      !!item?.encoded_polyline
    );
    if (serverMatch?.encoded_polyline) {
      return {
        encodedPolyline: serverMatch.encoded_polyline,
        transportMode: serverMatch.transport_mode || preferredTransportMode || 'driving'
      };
    }
  } catch {}

  return null;
}

function buildFinishedLegPoints(origin, breadcrumbPoints, destination) {
  const routePoints = [
    [Number(origin.latitude), Number(origin.longitude)],
    ...breadcrumbPoints,
    [Number(destination.latitude), Number(destination.longitude)]
  ];

  return routePoints.filter((point, index) => {
    if (!Array.isArray(point) || !Number.isFinite(point[0]) || !Number.isFinite(point[1])) return false;
    if (index === 0) return true;
    const previousPoint = routePoints[index - 1];
    return !previousPoint || previousPoint[0] !== point[0] || previousPoint[1] !== point[1];
  });
}

function sampleFinishedLegWaypoints(points, maxWaypoints = 20) {
  if (!Array.isArray(points) || points.length <= 2) return [];

  const interiorPoints = points.slice(1, -1);
  if (interiorPoints.length <= maxWaypoints) return interiorPoints;

  const step = (interiorPoints.length - 1) / (maxWaypoints - 1);
  const sampled = [];

  for (let index = 0; index < maxWaypoints; index += 1) {
    const point = interiorPoints[Math.round(index * step)];
    if (!point) continue;
    const previousPoint = sampled[sampled.length - 1];
    if (!previousPoint || previousPoint[0] !== point[0] || previousPoint[1] !== point[1]) {
      sampled.push(point);
    }
  }

  return sampled;
}

async function getHereFinishedLegPolyline({ delivery, origin, destination, finishedLegPoints, transportMode }) {
  if (!delivery?.driver_id || !delivery?.delivery_date || !Array.isArray(finishedLegPoints) || finishedLegPoints.length < 2) return null;

  const waypointPoints = sampleFinishedLegWaypoints(finishedLegPoints, 20);

  const response = await base44.functions.invoke('getHereDirections', {
    origin: { lat: Number(origin.latitude), lng: Number(origin.longitude) },
    destination: { lat: Number(destination.latitude), lng: Number(destination.longitude) },
    waypoints: waypointPoints.map((point) => ({ lat: Number(point[0]), lng: Number(point[1]) })),
    transportMode
  }).catch(() => null);

  const data = response?.data || response;
  if (!Array.isArray(data?.polylines) && !data?.polyline) return null;

  return await getHereEncodedPolyline(
    delivery.driver_id,
    origin,
    destination,
    delivery.delivery_date,
    transportMode,
    waypointPoints.map((point) => ({ lat: Number(point[0]), lng: Number(point[1]) }))
  ).catch(() => null);
}

export async function getFinishedLegEncodedPolyline({
  delivery,
  allDeliveries,
  driver,
  patient,
  store,
  patients = [],
  stores = [],
  finishedStatuses = [],
  breadcrumbPayload = null,
  transportMode = 'driving'
}) {
  const origin = getFinishedLegOrigin({ delivery, allDeliveries, driver, patients, stores, finishedStatuses });
  const destination = getStopCoordinates(delivery, patient, store);
  if (!origin || !destination) return null;

  const pendingLiveBreadcrumbPoints = await getPendingLiveBreadcrumbPoints({ delivery, driverId: delivery?.driver_id });
  const payloadBreadcrumbPoints = parseBreadcrumbPoints(breadcrumbPayload ?? delivery?.delivery_route_breadcrumbs);
  const breadcrumbPoints = pendingLiveBreadcrumbPoints.length > 0 ? pendingLiveBreadcrumbPoints : payloadBreadcrumbPoints;

  if (breadcrumbPoints.length > 0) {
    const finishedLegPoints = buildFinishedLegPoints(origin, breadcrumbPoints, destination);
    if (finishedLegPoints.length > 1) {
      return encodeGooglePolyline(finishedLegPoints);
    }
  }

  const cachedPolyline = await getCachedFinishedLegPolyline({
    delivery,
    origin,
    destination,
    preferredTransportMode: transportMode
  });
  if (cachedPolyline?.encodedPolyline) {
    return cachedPolyline.encodedPolyline;
  }

  return delivery?.encoded_polyline || null;
}

function parseTrackingNumberParts(trackingNumber) {
  const trackingString = String(trackingNumber || '');
  const match = trackingString.match(/^(.*?)(\d+)([^\d]*)$/);

  if (!match) {
    return {
      prefix: '',
      numericValue: 0,
      suffix: '',
      padLength: 0
    };
  }

  return {
    prefix: match[1] || '',
    numericValue: parseInt(match[2], 10) || 0,
    suffix: match[3] || '',
    padLength: match[2]?.length || 0
  };
}

export function incrementTrackingNumber(trackingNumber, increment = 1) {
  const { prefix, numericValue, suffix, padLength } = parseTrackingNumberParts(trackingNumber);
  const nextValue = numericValue + increment;
  const formattedValue = padLength > 0 ? String(nextValue).padStart(padLength, '0') : String(nextValue);
  return `${prefix}${formattedValue}${suffix}`;
}

export function getNextTrackingNumberInGroup(trackingNumber, allDeliveries, driverId, deliveryDate) {
  const { numericValue: originalTR } = parseTrackingNumberParts(trackingNumber);
  const groupStart = Math.floor(originalTR / 20) * 20;
  const groupEnd = groupStart + 19;
  const existingTRsInGroup = allDeliveries
    .filter((d) => d && d.driver_id === driverId && d.delivery_date === deliveryDate)
    .map((d) => parseTrackingNumberParts(d.tracking_number).numericValue)
    .filter((tr) => !isNaN(tr) && tr >= groupStart && tr <= groupEnd);

  return existingTRsInGroup.length > 0 ? Math.max(...existingTRsInGroup) + 1 : groupStart;
}

// Owner rule (Nov 29 2026): driver notes carry a short stamped date, e.g.
// "Nov 29, 26". Used by [Redelivery], [RETRIED] and Returned: stamps.
export function stampNoteDate(value = new Date()) {
  const d = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(d.getTime())) return '';
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: '2-digit' });
}

// Owner rule (Nov 29 2026): notes read "[Retried] [Today]" or
// "[Returned] [Nov 30, 26]" — today is spelled Today, other days get the date.
export function stampNoteLabel(value = new Date()) {
  const d = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(d.getTime())) return 'Today';
  const now = new Date();
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  return sameDay ? 'Today' : stampNoteDate(d);
}

// Local YYYY-MM-DD for the device clock.
export function localDateKey(value = new Date()) {
  const d = value instanceof Date ? value : new Date(value);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// OWNER RULE (Nov 29 2026): the retry confirm dialog must show the EXACT text
// that gets written. The retry delivery's notes read
// "[Redelivery] From Today" / "[Redelivery] From Nov 28, 26" (the ORIGINAL
// failed date) followed by the original notes, and the failed original gets
// "[Retried] From Today" / "[Retried] From Nov 30, 26" (the retry date).
// OWNER RULE (Dec 17 2026): "when the failed delivery has had the [Returned] or
// [Retried] note then the Retry and return buttons should be disabled."
// Once a retry or a return has been recorded against a failed stop, acting on it
// again would duplicate the work, so both buttons lock. The marker test matches
// the one DispatcherRefundBanner uses: a hand-typed brace ("[Retried} Nov 21, 26")
// counts too, and the word must open a bracket so ordinary prose ("returned to
// pharmacy") never locks a stop.
export function hasRetryOrReturnMarker(deliveryOrNotes) {
  const notes = typeof deliveryOrNotes === 'string'
    ? deliveryOrNotes
    : String(deliveryOrNotes?.delivery_notes || '');
  if (!notes) return false;
  return /\[returned[\s\]}]/i.test(notes) || /\[retried[\s\]}]/i.test(notes);
}

export function redeliveryHead(delivery, retryDateKey) {
  const origKey = String(delivery?.delivery_date || '').slice(0, 10);
  const retryKey = String(retryDateKey || '').slice(0, 10) || localDateKey();
  // OWNER RULE (Nov 30 2026): the label is relative to the CHOSEN retry day —
  // same day as the original reads "From Today", any other day reads the
  // original date, e.g. retry tomorrow on today's failure = "From Nov 29, 26".
  const sameDay = !origKey || origKey === retryKey;
  const fromLabel = sameDay ? 'Today' : stampNoteDate(`${origKey}T12:00:00`);
  return `[Redelivery] From ${fromLabel}`;
}

// OWNER RULE (Nov 30 2026): the retry delivery must NOT carry the original's
// [FAILED] reason lines — that history stays on the failed stop only.
export function redeliveryCarriedNotes(delivery) {
  return String(delivery?.delivery_notes || '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !/^\[?failed\]?\b/i.test(line))
    .join('\n')
    .trim();
}

export function redeliveryNoteText(delivery, retryDateKey) {
  const head = redeliveryHead(delivery, retryDateKey);
  const base = redeliveryCarriedNotes(delivery);
  return base ? `${head}\n${base}` : head;
}

// OWNER RULE (Nov 30 2026): the stamp describes the ORIGINAL failed stop's own
// day, not the retry's target day. A stop that failed yesterday reads
// "[Retried] From Yesterday" no matter when the retry goes out.
export function failedDayStampPhrase(failedDateKey) {
  const key = String(failedDateKey || '').slice(0, 10);
  if (!key) return null;
  const today = localDateKey();
  const y = new Date();
  y.setDate(y.getDate() - 1);
  const yesterday = localDateKey(y);
  if (key === today) return 'Today';
  if (key === yesterday) return 'From Yesterday';
  return `From ${stampNoteDate(`${key}T12:00:00`)}`;
}

// OWNER RULE (Nov 30 2026): the stamp names the day the action lands on —
// "Tomorrow", or the CURRENT date when the failed stop is more than a day past.
// A same-day failure keeps the familiar "[Today]" / "Later Today" wording.
function _localKey(offsetDays = 0) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function _shortDate(key) {
  return stampNoteDate(`${String(key).slice(0, 10)}T12:00:00`);
}
function _addDays(key, n) {
  const [y, m, d] = String(key).slice(0, 10).split('-').map(Number);
  const dt = new Date(y, (m || 1) - 1, d || 1);
  dt.setDate(dt.getDate() + n);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}
// OWNER 4-PATH RULE (Nov 30 2026):
//   Path 1 failed today + Today          -> "Later Today" / "[Today]"
//   Path 2 failed today + Tomorrow       -> "Tomorrow"
//   Path 3 failed yesterday + Confirm    -> "Tomorrow"
//   Path 4 failed 2+ days ago + Confirm  -> the CURRENT date
// i.e. the stamp names the day AFTER the failed stop (Tomorrow), today when the
// retry stays on the failed day, and the current date when it is older.
function _daySuffix(failedDateKey, targetDateKey, { sameDayToday = '[Today]', laterToday = '[Today]' } = {}) {
  const failed = String(failedDateKey || '').slice(0, 10);
  const target = String(targetDateKey || '').slice(0, 10) || _localKey(0);
  const today = _localKey(0);
  // OWNER RULE (Nov 30 2026): the stamp names the TARGET day. A failure 2+ days
  // past prints the CURRENT date; a yesterday failure confirmed for TODAY reads
  // "Later Today" (it was wrongly reading "Tomorrow" because the old order
  // checked failed+1 before today).
  if (failed && failed < _addDays(target, -1)) return _shortDate(_localKey(0));
  if (target === today) return failed === today ? sameDayToday : laterToday;
  if (target === _localKey(1)) return 'Tomorrow';
  return _shortDate(target);
}

// The exact token written to the failed stop's notes for a Return.
export function returnedStampText(failedDateKey, targetDateKey = null) {
  const suffix = _daySuffix(failedDateKey, targetDateKey);
  return suffix.startsWith('[') ? `[Returned] ${suffix}` : `[Returned] ${suffix}`;
}

// Suffix only — appendDatedNote already writes the "[Returned]" token.
// OWNER RULE (Dec 2 2026): the Return stamp names the RETURN day in full whenever
// the failed delivery belongs to another day — "[Returned] [Dec 02, 26]". The
// stamp is written on a card from a different date, so "[Today]" is meaningless
// there. "[Today]" now survives only on a same-day return.
// (The Retry stamp keeps its own 4-path wording via _daySuffix.)
export function returnedStampSuffix(failedDateKey, targetDateKey = null) {
  const target = String(targetDateKey || '').slice(0, 10) || _localKey(0);
  const failed = String(failedDateKey || '').slice(0, 10);
  if (failed && failed !== target) return `[${_shortDate(target)}]`;
  return '[Today]';
}

export function retriedStampText(failedDateKey, targetDateKey = null) {
  const suffix = _daySuffix(failedDateKey, targetDateKey, { sameDayToday: 'Later Today', laterToday: 'Later Today' });
  return `[Retried] ${suffix}`;
}

// Appends one dated token to an existing notes string, never twice.
export function appendDatedNote(existingNotes, token, dateStr) {
  const base = String(existingNotes || '').trim();
  if (base.includes(token)) return base;
  const line = `${token} ${dateStr}`.trim();
  return base ? `${base}\n${line}` : line;
}

// OWNER RULE (Nov 30 2026): a retry moved to another date must be linked to a
// pickup (PUID) that actually exists on that NEW date — the original's pickup
// belongs to the failed date. Preference: an ACTIVE (not finished) pickup for
// the same store, else the FIRST finished one. Returns null when the date has
// no usable pickup yet (the caller then ensures/creates one).
// OWNER RULE (Nov 30 2026): a new ACTIVE stop (retry / return) is placed
// immediately AFTER its own pickup in the day's order — the pending stops keep
// their relative order behind it and never drag it down the route. Returns the
// stop_order (and ETA) updates the caller should persist.
export function placeNewActiveStopAfterPickup({ dayDeliveries = [], newStop, anchorEta = null }) {
  if (!newStop?.id) return { orderUpdates: [], etaUpdates: [] };
  const orderOf = (d) => (Number(d?.stop_order) || 9999);
  const others = (dayDeliveries || [])
    .filter((d) => d && d.id !== newStop.id)
    .sort((a, b) => orderOf(a) - orderOf(b));
  const pickupKey = String(newStop.puid || newStop.stop_id || '');
  const pickupIdx = others.findIndex((d) => !d.patient_id && String(d.stop_id || d.puid || '') === pickupKey);
  // OWNER FIX (Nov 30 2026): if the pickup is not in this list we must NOT move
  // the stop at all — inserting at 0 put the retry/return BEFORE the pickup.
  if (pickupIdx < 0) return { ordered: null, orderUpdates: [] };
  const insertAt = pickupIdx + 1;
  const ordered = [...others.slice(0, insertAt), newStop, ...others.slice(insertAt)];
  const orderUpdates = [];
  ordered.forEach((d, i) => {
    const next = i + 1;
    if (Number(d.stop_order) !== next) orderUpdates.push({ id: d.id, stop_order: next });
  });
  return { ordered, orderUpdates };
}

// OWNER RULE (Nov 30 2026): a store has ONE pickup window per weekday (Kingsway
// weekday 9-10am), so every new Retry or Return must start at that window +5 —
// 09:05 — no matter which pickup row happens to be on the day. Take the EARLIEST
// store-scoped pickup start on that date, then the store's own weekday window.
export function resolvePickupFloorStart({ storeId, dayDeliveries = [], store = null, padMinutes = 5 }) {
  const key = String(storeId || '');
  const starts = (dayDeliveries || [])
    .filter((d) => d && !d.patient_id && (!key || String(d.store_id || '') === key))
    .map((d) => String(d.delivery_time_start || d.delivery_time_eta || '').trim())
    .filter((v) => /^\d{1,2}:\d{2}$/.test(v))
    .sort();
  if (starts.length) return pickupFloorStart(starts[0], padMinutes);
  const storeStart = String(
    store?.weekday_am_start || store?.delivery_time_start || store?.am_start || ''
  ).trim();
  if (/^\d{1,2}:\d{2}$/.test(storeStart)) return pickupFloorStart(storeStart, padMinutes);
  return null;
}

function pickupFloorStart(value, padMinutes = 5) {
  const raw = String(value || '').trim();
  const [h, m] = raw.split(':').map(Number);
  if (!Number.isFinite(h)) return null;
  const total = h * 60 + (Number.isFinite(m) ? m : 0) + padMinutes;
  return `${String(Math.floor(total / 60) % 24).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

export function resolveRetryPickupStopId({ delivery, retryDate, allDeliveries = [] }) {
  if (!delivery || !retryDate) return null;
  const dayOf = (v) => String(v || '').slice(0, 10);
  if (dayOf(delivery.delivery_date) === dayOf(retryDate)) return null; // same date keeps the original link
  const candidates = (allDeliveries || []).filter((d) =>
    d && !d.patient_id && (d.stop_id || d.puid) && !d.is_cycling_marker &&
    dayOf(d.delivery_date) === dayOf(retryDate) &&
    String(d.store_id || '') === String(delivery.store_id || '') &&
    !['failed', 'cancelled'].includes(String(d.status || ''))
  );
  if (!candidates.length) return null;
  const byOrder = (a, b) => (Number(a.stop_order) || 9999) - (Number(b.stop_order) || 9999);
  const sameDriver = candidates.filter((d) => String(d.driver_id || '') === String(delivery.driver_id || ''));
  const pool = sameDriver.length ? sameDriver : candidates;
  const active = pool
    .filter((d) => !['completed', 'failed', 'cancelled'].includes(String(d.status || '')))
    .sort(byOrder);
  if (active.length) return active[0].stop_id || active[0].puid || null;
  const finished = pool.filter((d) => String(d.status || '') === 'completed').sort(byOrder);
  return finished.length ? (finished[0].stop_id || finished[0].puid || null) : null;
}

export function buildRetryDelivery(delivery, nextTrackingNumber, deliveryDate = delivery?.delivery_date, forcedDate = null) {
  const now = new Date();
  const localTodayDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const currentHour = now.getHours();
  // OWNER RULE (Nov 29 2026): the Retry confirm dialog picks the day, so an
  // explicit forcedDate (today / tomorrow) always wins over the 9pm rule.
  const effectiveDeliveryDate = forcedDate || (currentHour < 21 ? localTodayDate : (deliveryDate || delivery?.delivery_date || localTodayDate));

  // Fresh-day redelivery gets a FRESH time window: now+5min. When the retry
  // lands on a different date than the original (e.g. failed yesterday →
  // retried today), the original stop's delivery_time_start (yesterday's
  // window) is stale — carrying it forward leaves the retry showing
  // yesterday's start time. Mirrors the Accept flows' now+5 rule.
  const pad2 = (n) => String(n).padStart(2, '0');
  const nowPlus5 = new Date(now.getTime() + 5 * 60000);
  const nowPlus5Str = `${pad2(nowPlus5.getHours())}:${pad2(nowPlus5.getMinutes())}`;
  const isFreshDate = effectiveDeliveryDate && delivery?.delivery_date && effectiveDeliveryDate !== delivery.delivery_date;

  const retryDelivery = {
    ...delivery,
    delivery_date: effectiveDeliveryDate,
    status: "in_transit",
    tracking_number: String(nextTrackingNumber),
    // OWNER RULE (Nov 30 2026): a retry moved to another date gets NO start
    // time (and no window), so the optimizer is free to slot it into the best
    // order on that day instead of inheriting the failed stop's window.
    ...(isFreshDate ? { delivery_time_start: null, delivery_time_eta: null, delivery_time_end: null } : {}),
    // OWNER RULE (Nov 29 2026): the redelivery note carries the ORIGINAL
    // failed date and keeps the current notes —
    // "[Redelivery] From Today" / "[Redelivery] From Nov 28, 26" then the notes.
    delivery_notes: redeliveryNoteText(delivery, effectiveDeliveryDate),
    arrival_time: null,
    actual_delivery_time: null,
    isNextDelivery: false,
    signature_image_url: null,
    proof_photo_urls: [],
    // OWNER REPORT (Nov 17 2026): retrying a failed delivery from YESTERDAY
    // created today's stop carrying yesterday's encoded leg — the map drew the
    // old route again and the optimizer had nothing to rebuild. buildRetryDelivery
    // spreads ...delivery, so every geometry field came along. A retry is a NEW
    // leg, so strip the whole geometry set and let the optimizer draw it fresh.
    encoded_polyline: null,
    deviation_waypoints: [],
    polyline_from_order: null,
    polyline_saved_at: null,
    PolylineUpdated: false,
    finished_leg_encoded_polyline: null
  };

  delete retryDelivery.id;
  delete retryDelivery.created_date;
  delete retryDelivery.updated_date;
  delete retryDelivery.created_by;
  // RETRY-OWNED COD STATE IS NEVER INHERITED (owner rule Nov 27 2026): the
  // retry carries the COD to collect, so it must start clean — a stale
  // retried/refunded/collected stamp copied from the failed original would
  // hide the new retry from the balances page or pre-mark it refunded.
  delete retryDelivery.cod_retried_at;
  delete retryDelivery.cod_retry_delivery_id;
  delete retryDelivery.cod_retried_amount;
  // A REFUND REQUEST IS NEVER INHERITED (owner rule Dec 29 2026). The request
  // belongs to the failed original; spreading ...delivery carried
  // cod_refund_requested and the Refund payment row onto the redelivery, so the
  // brand-new stop was born marked as needing a refund. Retry from the refund
  // banner clears the request on the original and must not recreate it here.
  delete retryDelivery.cod_refund_requested;
  delete retryDelivery.cod_refund_requested_at;
  delete retryDelivery.cod_refund_requested_by_name;
  if (Array.isArray(retryDelivery.cod_payments)) {
    const kept = retryDelivery.cod_payments.filter((pm) => !String(pm?.type || '').toLowerCase().startsWith('refund'));
    if (kept.length) retryDelivery.cod_payments = kept; else delete retryDelivery.cod_payments;
  }
  delete retryDelivery.cod_refunded_at;
  delete retryDelivery.cod_refunded_amount;
  delete retryDelivery.cod_refunded_tender;
  delete retryDelivery.cod_returned_at;
  delete retryDelivery.cod_confirmed_collected;

  return retryDelivery;
}

export async function clearNextDeliveryFlags({ driverDeliveries, currentDelivery, currentDeliveryId, updateDeliveryLocal }) {
  const activeNextStops = driverDeliveries.filter((d) =>
    d?.isNextDelivery &&
    d.id !== currentDeliveryId &&
    (!currentDelivery || (
      d.driver_id === currentDelivery.driver_id &&
      d.delivery_date === currentDelivery.delivery_date
    ))
  );
  await Promise.all(
    activeNextStops.map((d) => updateDeliveryLocal(d.id, { isNextDelivery: false }, { skipSmartRefresh: true }))
  );
}

export function getDriverRouteDeliveries(allDeliveries = [], delivery) {
  if (!delivery) return [];
  return (allDeliveries || []).filter((item) =>
    item &&
    item.driver_id === delivery.driver_id &&
    item.delivery_date === delivery.delivery_date
  );
}

export function getNextActiveDelivery(driverDeliveries = [], currentDeliveryId = null, finishedStatuses = []) {
  return (driverDeliveries || [])
    .filter((item) =>
      item &&
      item.id !== currentDeliveryId &&
      !finishedStatuses.includes(item.status) &&
      (item.status !== 'pending' || item.is_cycling_marker === true)
    )
    .sort((a, b) => (a.stop_order || 0) - (b.stop_order || 0))[0] || null;
}

export function reorderActiveRouteLocally(driverDeliveries = [], nextDeliveryId = null) {
  const scopedDeliveries = (driverDeliveries || []).filter(Boolean);
  const finishedStatuses = ['completed', 'failed', 'cancelled'];
  const finished = scopedDeliveries
    .filter((item) => finishedStatuses.includes(item.status))
    .sort((a, b) => {
      // Sort finished stops by actual_delivery_time (not stop_order) so
      // out-of-sequence completions are ordered by when they actually finished.
      const ta = new Date(a.actual_delivery_time || '').getTime();
      const tb = new Date(b.actual_delivery_time || '').getTime();
      const aHas = Number.isFinite(ta);
      const bHas = Number.isFinite(tb);
      if (aHas && bHas && ta !== tb) return ta - tb;
      if (aHas && !bHas) return -1;
      if (!aHas && bHas) return 1;
      return (a.stop_order || 0) - (b.stop_order || 0);
    });
  const pending = scopedDeliveries
    .filter((item) => item.status === 'pending')
    .sort((a, b) => (a.stop_order || 0) - (b.stop_order || 0));
  const active = scopedDeliveries
    .filter((item) => !finishedStatuses.includes(item.status) && item.status !== 'pending')
    .sort((a, b) => {
      if (nextDeliveryId) {
        if (a.id === nextDeliveryId) return -1;
        if (b.id === nextDeliveryId) return 1;
      }
      return (a.stop_order || 0) - (b.stop_order || 0);
    });

  return [...finished, ...active, ...pending].map((item, index) => ({
    ...item,
    stop_order: index + 1,
    isNextDelivery: !!nextDeliveryId && item.id === nextDeliveryId
  }));
}

export function collapseAllStopCards(detail = {}) {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent('collapseAllStopCards', { detail }));
}

export async function collapseExpandedStopCardsForDriver(driverId) {
  if (typeof window === 'undefined' || !driverId) return;
  // Scan the DOM for an expanded card belonging to this driver.
  // Only one card can be expanded at a time so we stop at the first hit.
  // If nothing is expanded, skip the event dispatch and double-RAF stall entirely.
  const expandedCard = Array.from(document.querySelectorAll('[data-driver-id]')).find((el) => {
    if (el.getAttribute('data-driver-id') !== driverId) return false;
    const surface = el.querySelector('.rounded-xl');
    return surface ? surface.offsetHeight > 72 : false;
  });
  if (!expandedCard) return;
  collapseAllStopCards({ driverId });
  // CRITICAL: Use Promise.race with a setTimeout fallback instead of bare double-RAF.
  // requestAnimationFrame STOPS FIRING when the app is backgrounded or the screen
  // turns off (Android WebView throttles/suspends RAF). A bare double-RAF await would
  // never resolve, hanging the entire Start/Restart action flow — the spinner would
  // cycle forever because resetActionLocks is never called. The 150ms setTimeout
  // fallback ensures resolution even when backgrounded.
  await Promise.race([
    new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    new Promise((resolve) => setTimeout(resolve, 150)),
  ]);
}

export function centerDeliveryCard(deliveryId) {
  if (!deliveryId || typeof window === 'undefined') return;

  const scrollToCard = () => {
    const nextCardElement = document.getElementById(`stop-card-${deliveryId}`);
    if (nextCardElement) {
      nextCardElement.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
    }
  };

  scrollToCard();
  requestAnimationFrame(scrollToCard);
  setTimeout(scrollToCard, 0);
}

export async function setAndCenterNextDelivery({
  driverDeliveries = [],
  targetDeliveryId = null,
  updateDeliveryLocal,
  updateDeliveriesLocally,
  driverId,
  deliveryDate,
  collapseCards = true,
  skipBackgroundSync = false,
  persistToBackend = false
}) {
  const scopedDeliveries = (driverDeliveries || []).filter(Boolean);

  // CRITICAL: IDB write + React state update FIRST — the double-RAF collapse
  // is cosmetic and doesn't need to block the isNextDelivery flag write.
  const changedDeliveries = await syncNextDeliveryFlagsLocally({
    driverDeliveries: scopedDeliveries,
    nextDeliveryId: targetDeliveryId,
    updateDeliveriesLocally,
    persistToBackend
  });

  // Collapse AFTER the IDB write — cosmetic, fire-and-forget
  if (collapseCards) {
    collapseExpandedStopCardsForDriver(driverId).catch(() => {});
  }

  if (targetDeliveryId) {
    centerDeliveryCard(targetDeliveryId);
  }

  return { targetDeliveryId, changedDeliveries };
}

export async function syncNextDeliveryFlagsLocally({ driverDeliveries = [], nextDeliveryId = null, updateDeliveriesLocally, persistToBackend = false }) {
  const scopedDeliveries = (driverDeliveries || []).filter(Boolean);
  if (scopedDeliveries.length === 0) return [];

  // OWNER RULE (Oct 21 2026): travel_dist belongs to its own leg and is
  // written ONLY by polyline/leg generation. The old Start-time transfer
  // (carry the previous next-stop's accumulated km to the new next stop and
  // zero the old one) was part of the retired live-GPS tracking model and
  // corrupted the leg distances the polyline writes own. Only the
  // isNextDelivery flag flips here.
  const updatedDeliveries = scopedDeliveries.map((item) => ({
    ...item,
    isNextDelivery: !!nextDeliveryId && item.id === nextDeliveryId,
  }));
  const changedDeliveries = updatedDeliveries.filter((item, index) => {
    const original = scopedDeliveries[index] || {};
    return item.isNextDelivery !== original.isNextDelivery;
  });

  if (changedDeliveries.length === 0) return [];

  // ── SNAPSHOT VERSION GATE (owner fix Nov 16 2026) ─────────────────────────
  // A device holding an older delivery snapshot used to spend every refresh
  // clearing a next-stop flag it had no business touching: the write gate
  // refused it, the guard restored it, and the cycle repeated (~46 blocked
  // clears an hour across 6 devices). Gate the clear on record version first, so
  // a stale snapshot never attempts it at all.
  let _changedToWrite = changedDeliveries;
  const _staleClearedIds = new Set();
  try {
    const { filterStaleNextFlagClears } = await import('../utils/offlineDatabase');
    const _clearing = changedDeliveries.filter((d) => d.isNextDelivery !== true);
    if (_clearing.length > 0) {
      const _skipped = await filterStaleNextFlagClears(_clearing);
      _skipped.forEach((id) => _staleClearedIds.add(String(id)));
      if (_staleClearedIds.size > 0) {
        _changedToWrite = changedDeliveries.filter((d) => !_staleClearedIds.has(String(d.id)));
      }
    }
  } catch (error) {
    console.warn('[stopCardActionHelpers] next-stop version gate skipped:', error?.message || error);
  }
  if (_changedToWrite.length === 0 && _staleClearedIds.size > 0) return [];

  try {
    const { offlineDB } = await import('../utils/offlineDatabase');
    await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, _changedToWrite);
  } catch (error) {
    console.warn('[stopCardActionHelpers] Failed to sync next-delivery flags to offline DB:', error?.message || error);
  }

  if (updateDeliveriesLocally) {
    // Stale-cleared stops keep the flag they already had, in the UI as well.
    const _uiDeliveries = _staleClearedIds.size === 0
      ? updatedDeliveries
      : updatedDeliveries.map((d) => {
          if (!_staleClearedIds.has(String(d.id))) return d;
          const original = scopedDeliveries.find((o) => String(o.id) === String(d.id)) || {};
          return { ...d, isNextDelivery: original.isNextDelivery === true };
        });
    updateDeliveriesLocally(_uiDeliveries, false);
  }

  if (persistToBackend) {
    // CRITICAL: Server sync is fire-and-forget — IDB write + UI update
    // already happened above. smartRefreshManager has registered all
    // affected delivery IDs, so WebSocket echoes arrive as no-ops.
    Promise.all(_changedToWrite.map((item) =>
      base44.entities.Delivery.update(item.id, {
        isNextDelivery: !!item.isNextDelivery,
        travel_dist: item.travel_dist
      }).catch(() => null)
    )).catch(() => {});
  }

  return _changedToWrite;
}

export async function refreshDriverRoute({ driverId, deliveryDate, forceRefreshDriverDeliveries, triggeredBy, actualDeliveryTime = null, etaPayload = null }) {
  invalidate("Delivery");
  await forceRefreshDriverDeliveries(driverId, deliveryDate);

  const shouldRunEtaRefresh = !!etaPayload || (actualDeliveryTime && shouldRefreshEtasForCompletionDrift({
    driverId,
    deliveryDate,
    actualDeliveryTime,
    now: new Date()
  }));

  if (shouldRunEtaRefresh) {
    const now = new Date();
    const currentLocalTime = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    await base44.functions.invoke('calculateRealTimeETA', etaPayload || {
      driverId,
      deliveryDate,
      currentLocalTime
    }).catch(() => null);
    markEtaRefreshRun({ driverId, deliveryDate, now: Date.now() });
  }

  if (triggeredBy) {
    // CRITICAL: preserveLocalState=true prevents downstream listeners (stopOrderManager,
    // ImmediateNextDeliveryController, etc.) from triggering full re-processing that
    // could revert optimistic completion state during the lockout window.
    window.dispatchEvent(new CustomEvent("deliveriesUpdated", {
      detail: { triggeredBy, driverId, deliveryDate, preserveLocalState: true }
    }));
  }
}

export async function rehydrateLiveBreadcrumbsForRestart(delivery) {
  if (!delivery?.driver_id || !delivery?.actual_delivery_time || !delivery?.delivery_date || !delivery?.delivery_route_breadcrumbs) return;

  let parsedBreadcrumbs = null;
  try {
    parsedBreadcrumbs = typeof delivery.delivery_route_breadcrumbs === 'string'
      ? JSON.parse(delivery.delivery_route_breadcrumbs)
      : delivery.delivery_route_breadcrumbs;
  } catch {
    return;
  }

  if (!Array.isArray(parsedBreadcrumbs) || parsedBreadcrumbs.length === 0) return;

  try {
    if (!base44.entities.PendingBreadcrumbLive) return;
    const existing = await base44.entities.PendingBreadcrumbLive.filter({
      driver_id: delivery.driver_id,
      delivery_date: delivery.delivery_date,
      delivery_start_time: delivery.actual_delivery_time
    });

    if (existing && existing[0]?.id) {
      await base44.entities.PendingBreadcrumbLive.update(existing[0].id, {
        stop_order: Number(delivery.stop_order || 0),
        breadcrumbs: parsedBreadcrumbs
      });
    } else {
      await base44.entities.PendingBreadcrumbLive.create({
        driver_id: delivery.driver_id,
        delivery_date: delivery.delivery_date,
        delivery_start_time: delivery.actual_delivery_time,
        stop_order: Number(delivery.stop_order || 0),
        breadcrumbs: parsedBreadcrumbs
      });
    }
  } catch (error) {
    console.warn('[stopCardActionHelpers] Could not rehydrate live breadcrumbs:', error?.message || error);
  }
}

const routeOptimizationInflight = new Map();

export async function optimizeRouteAndApplyNextDelivery({
  driverId,
  deliveryDate,
  updateDeliveryLocal,
  updateDeliveriesLocally,
  forceRefreshDriverDeliveries,
  fallbackNextDeliveryId = null,
  shouldRegeneratePolylines = false,
  runOptimization = false
}) {
  const optimizationKey = `${driverId || 'unknown'}:${deliveryDate || 'unknown'}`;
  if (routeOptimizationInflight.has(optimizationKey)) {
    return routeOptimizationInflight.get(optimizationKey);
  }

  const optimizationPromise = (async () => {
    await refreshDriverRoute({ driverId, deliveryDate, forceRefreshDriverDeliveries, triggeredBy: 'nextDeliverySyncOnly' });

    let optimizeData = {
      skipped: true,
      reason: 'next_delivery_sync_only',
      routeChanged: false,
      activeStopCountChanged: false
    };

    if (runOptimization) {
      const { performRouteOptimization } = await import('@/components/utils/routeOptimizationCoordinator');
      const optimizeResponse = await performRouteOptimization({
        driverId,
        deliveryDate,
        source: 'next_delivery_sync',
        // OWNER REPORT (Nov 30 2026): "I click Start on Claudette Paris, 2 minutes
        // away, and it gives her ETA 16:34 at stop order five." The engine pins the
        // stop that carries isNextDelivery, but on a Start that flag has not been
        // written yet, so the OLD next stop got pinned and the started stop was
        // sequenced like any other. Hand the started stop to the engine explicitly.
        startDeliveryId: fallbackNextDeliveryId || null,
      }).catch(() => null);
      optimizeData = optimizeResponse?.optimizeData || optimizeResponse || optimizeData;
    }

    const refreshedDriverDeliveries = await base44.entities.Delivery.filter({ driver_id: driverId, delivery_date: deliveryDate });
    // OWNER REPORT (Nov 30 2026): after pressing Start the route looked unchanged for
    // a couple of minutes until smartRefreshManager happened to run, so it read as
    // "nothing is working" and drivers kept pressing Start (burning API calls). Apply
    // the optimized snapshot the moment the optimizer returns, instead of waiting for
    // a background refresh.
    if (typeof updateDeliveriesLocally === 'function' && Array.isArray(refreshedDriverDeliveries) && refreshedDriverDeliveries.length) {
      try { updateDeliveriesLocally(refreshedDriverDeliveries, false); } catch (_) { /* non-fatal */ }
    }
    const firstEligibleActiveStop = (refreshedDriverDeliveries || [])
      .filter((item) => item && (
        !['completed', 'failed', 'cancelled', 'pending'].includes(item.status) ||
        item.is_cycling_marker === true
      ))
      .sort((a, b) => (Number(a?.stop_order) || 0) - (Number(b?.stop_order) || 0))[0] || null;
    const resolvedNextDeliveryId = fallbackNextDeliveryId || refreshedDriverDeliveries.find((item) => item?.isNextDelivery === true)?.id || firstEligibleActiveStop?.id || null;
    await setAndCenterNextDelivery({
      driverDeliveries: refreshedDriverDeliveries,
      targetDeliveryId: resolvedNextDeliveryId,
      updateDeliveryLocal,
      updateDeliveriesLocally,
      driverId,
      deliveryDate
    });

    if (shouldRegeneratePolylines) {
      const activeCount = (refreshedDriverDeliveries || []).filter((item) => item && !['completed', 'failed', 'cancelled', 'pending'].includes(item.status)).length;
      const orderedIds = (refreshedDriverDeliveries || [])
        .filter(Boolean)
        .sort((a, b) => (Number(a?.stop_order) || 0) - (Number(b?.stop_order) || 0))
        .map((item) => item.id)
        .filter(Boolean);
      return {
        optimizeData: {
          ...optimizeData,
          optimizedRoute: orderedIds,
          activeCount
        },
        optimizedRoute: orderedIds,
        nextOptimizedStopId: resolvedNextDeliveryId,
        refreshedDriverDeliveries
      };
    }

    return {
      optimizeData,
      optimizedRoute: Array.isArray(optimizeData?.optimizedRoute) ? optimizeData.optimizedRoute : [],
      nextOptimizedStopId: resolvedNextDeliveryId,
      refreshedDriverDeliveries
    };
  })();

  routeOptimizationInflight.set(optimizationKey, optimizationPromise);

  try {
    return await optimizationPromise;
  } finally {
    routeOptimizationInflight.delete(optimizationKey);
  }
}