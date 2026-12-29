/* global Deno */
import { createClientFromRequest } from 'npm:@base44/sdk@0.8.23';
import { pickBestMaster } from '../../shared/masterBreadcrumbDedup.ts';

// ═══════════════════════════════════════════════════════════════════════════════
// consolidateBreadcrumbSegment — Sequential Home-Anchored Breadcrumb Slicing
// ═══════════════════════════════════════════════════════════════════════════════
//
// Two modes:
//
// FULL (default — the Route Viewer "resnip" scissors tool, snapMasterTimeline,
// and preview_only reclip projections):
//   1. Resolve the driver's HOME coords (AppUser.home_latitude/longitude, or
//      home_lat/home_lng override params).
//   2. Anchor the route at home: find the first master crumb within 50m of
//      home (bounded by the first crumb within 50m of stop 1, so an end-of-day
//      return home can never win). If no crumb qualifies, the home coords are
//      PREPENDED as a synthetic first point of the home→stop-1 leg.
//   3. Walk stops strictly in stop_order. For stop N, the scan window runs
//      from the previous boundary to the first crumb within 50m of stop N+1
//      (end of trail for the last stop). This bound makes drive-bys immune:
//      a later pass near stop N can never steal points from a later leg, and
//      an unvisited stop can never swallow future legs.
//   4. A crumb QUALIFIES for stop N if it is within 50m of the stop OR within
//      ±2 minutes of the stop's actual_delivery_time (rescues GPS drift — the
//      crumbs recorded at the delivery moment are at the stop even when the
//      fix drifts past 50m). Among qualifiers the ABSOLUTE CLOSEST by distance
//      wins and becomes the leg boundary.
//   5. No qualifier: if the closest approach in the window is ≤200m, the leg
//      is the trail up to that point PLUS the stop's own coords appended as
//      the final anchor (stamped with actual_delivery_time). Beyond 200m
//      (skipped/failed stop) the leg is a straight 2-point line from the
//      previous boundary to the stop coords — no unrelated trail dragged in.
//
// INCREMENTAL (mode: 'incremental' — the automatic stop-finish path):
//   The driver's GPS is freshly at the just-finished stop (the completion flow
//   force-flushes the master right before this call), so only ONE leg is cut:
//   from the final point of the PREVIOUS finished stop's saved segment (or the
//   home anchor / trail start for the first finished stop) forward through the
//   trail to the closest qualifying crumb (same 50m / ±2min rule). Earlier
//   legs are NEVER re-cut. Only the just-finished stop's segment is written.
//
// All stop types are handled identically:
//   - Patient deliveries → patient.lat/lng
//   - Store pickups → store.lat/lng
//   - ISD (inter-store dropoff) → InterStoreLocation by assignedStorePhone in delivery_id
//   - ISP (inter-store pickup) → InterStoreLocation by pickupLocationPhone in delivery_id
//   - Cycling markers → cycling_latitude/cycling_longitude on the delivery
//
// ═══════════════════════════════════════════════════════════════════════════════

// ── Constants ──────────────────────────────────────────────────────────────────
const MATCH_RADIUS_M = 50;            // crumb qualifies by proximity
const TIME_WINDOW_MS = 2 * 60 * 1000; // crumb qualifies by ±2 min of delivery time
const TIME_WINDOW_WIDE_MS = 10 * 60 * 1000; // time-priority fallback window — a visited stop should always have a crumb within ±10 min
const VISIT_RUN_MAX_M = 150;         // contiguous crumbs within this of the pin belong to one visit
const NEAR_MISS_MAX_M = 200;          // closest approach beyond this → straight synthetic line
// OWNER RULE (Nov 24 2026): splice on the crumb CLOSEST to the stop's exact coords,
// never the first crumb that happens to be near it. The ladder starts at the owner's
// 100m and only widens when the trail never came that close (GPS drift, indoor, ramp).
const ANCHOR_RADII_M = [100, 200, 400, 800];
// OWNER REPORT (Dec 28 2026) — "it is slicing very badly. The slice points most
// of the time are not even close to the actual coords for the stop being
// finished or the previously finished stops."
// A stop's scan window must never reach past the NEXT stop's own visit. The
// absolute-closest anchor rule (Nov 24 2026) is right in principle, but with an
// UNBOUNDED window it picks a LATER visit to the same place: on Robert's
// 2026-12-28 route the Londonderry store pickup (stop 24) anchored on the 16:36
// return to that store (19 m away) instead of its own 15:29 pickup (38 m away),
// so leg 24 swallowed 494 trail points and stops 25-29's visits with it. The
// cursor then sat past five stops, and each of those fell through to the
// synthetic fallbacks as 1-2 point straight lines running BACKWARDS (stop 27
// started at crumb 2959 and ended at 2570), which is what he saw on the map.
// This slack keeps a stop's own late tap (a driver who marks it finished after
// driving off) inside the window while cutting off the next stop's visit.
const NEXT_STOP_TIME_SLACK_MS = 5 * 60 * 1000;
const POLY_PRECISION = 1e7;           // breadcrumb trails are 1e7 (legacy 1e5 auto-detected)

// ── Polyline encode/decode ───────────────────────────────────────────────────
function encodePolylineValue(value) {
  let v = Math.round(value * POLY_PRECISION);
  v = v < 0 ? (-v * 2 - 1) : (v * 2);
  let result = '';
  while (v >= 0x20) {
    result += String.fromCharCode((0x20 + (v % 0x20)) + 63);
    v = Math.floor(v / 0x20);
  }
  result += String.fromCharCode(v + 63);
  return result;
}

function encodePolyline(points) {
  let prevLat = 0, prevLon = 0, result = '';
  for (const point of points) {
    result += encodePolylineValue(point[0] - prevLat);
    result += encodePolylineValue(point[1] - prevLon);
    prevLat = point[0];
    prevLon = point[1];
  }
  return result;
}

function decodePolyline(encoded) {
  if (!encoded || typeof encoded !== 'string') return [];
  let index = 0, lat = 0, lng = 0;
  const rawLats = [];
  const rawLngs = [];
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
    rawLats.push(lat);
    rawLngs.push(lng);
  }
  // Robust precision auto-detect: skip (0,0) null-island leading points so a single
  // bad fix at the start of the trail can't flip a 1e7 trail to 1e5 decoding.
  let firstLat = 0;
  for (let i = 0; i < rawLats.length; i++) {
    if (Math.abs(rawLats[i]) > 0 || Math.abs(rawLngs[i]) > 0) { firstLat = rawLats[i]; break; }
  }
  const divisor = Math.abs(firstLat) > 9_000_000 ? 1e7 : 1e5;
  return rawLats.map((rl, i) => [rl / divisor, rawLngs[i] / divisor]);
}

// Detect corrupted points: null-island (0,0) bad GPS fixes, the old bitwise-overflow
// encoder pattern, and out-of-range coordinates. Null-island points break the
// precision auto-detect (firstLat=0 picks 1e5 for a 1e7 trail → 100x distance inflation)
// and inflate distances with a ~11,500 km jump to the Atlantic.
function isCorruptedPoint(lat, lng) {
  if (Math.abs(lat) < 0.01 && Math.abs(lng) < 0.01) return true; // null-island
  if (Math.abs(lat) > 1 && Math.abs(lng) < 0.01) return true;     // old bitwise overflow
  if (Math.abs(lat) > 85 || Math.abs(lng) > 180) return true;    // out of range
  return false;
}

// ── Haversine distance (meters) ─────────────────────────────────────────────
function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
    Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// ── Edmonton wall-clock ("YYYY-MM-DD HH:MM:SS") → epoch ms ───────────────────
// actual_delivery_time is stored as a LOCAL Edmonton wall-clock string. The
// master trail timestamps are epoch ms (UTC). Convert via a two-iteration
// Intl offset lookup so DST is handled correctly.
function edmontonOffsetMs(utcMs) {
  try {
    const dtf = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Edmonton',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    });
    const parts = dtf.formatToParts(new Date(utcMs));
    const get = (t) => Number(parts.find((p) => p.type === t)?.value || 0);
    const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'));
    return asUtc - utcMs; // Edmonton is behind UTC → negative offset
  } catch {
    return -6 * 3600 * 1000; // MDT fallback
  }
}

// OWNER REPORT (Dec 26 2026): "the route viewer is still slicing and marking the last
// time stamp on each leg at the actual delivery time instead of The arrival times."
// The slice's final crumb is the stop's own pin, and it was stamped with dtMs (the
// completion tap). The leg is the DRIVE to the stop, so that pin belongs at the ARRIVAL.
// arrival_time is often minute-only ("HH:MM") on older writes, so it is resolved against
// the delivery's own date here instead of being thrown away.
function stopArrivalEpochMs(delivery, dtMs) {
  if (!delivery) return null;
  const raw = delivery.arrival_time;
  if (raw == null || raw === '') return null;
  let ms = null;
  if (typeof raw === 'string' && /^\d{1,2}:\d{2}/.test(raw.trim()) && !/\d{4}-\d{2}-\d{2}/.test(raw)) {
    const dateKey = String(delivery.delivery_date || '').slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
      const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(raw.trim());
      ms = deliveryTimeToEpochMs(`${dateKey} ${String(m[1]).padStart(2, '0')}:${m[2]}:${m[3] || '00'}`);
    }
  } else {
    ms = deliveryTimeToEpochMs(raw);
  }
  if (ms == null) return null;
  // Bad data: an arrival after the completion tap cannot be real.
  if (dtMs != null && ms > dtMs + 60000) return null;
  return ms;
}

function deliveryTimeToEpochMs(raw) {
  if (raw == null) return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw > 1e9 ? raw * 1000 : null;
  }
  const s = String(raw).trim();
  if (!s) return null;
  // "YYYY-MM-DD HH:MM:SS" (Edmonton local, seconds or minute precision)
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/.exec(s);
  if (m) {
    const naive = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] || 0));
    // Two-iteration refinement handles DST boundaries correctly
    const o1 = edmontonOffsetMs(naive);
    const e1 = naive - o1;
    const o2 = edmontonOffsetMs(e1);
    return naive - o2;
  }
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) ? parsed : null;
}

// ── ISD/ISP delivery_id parsing (mirrors interStoreDisplayName.jsx) ──────────
function parseInterStoreDeliveryId(deliveryId) {
  if (!deliveryId) return null;
  const upper = String(deliveryId).toUpperCase();
  const isISP = upper.startsWith('ISP-');
  const isISD = upper.startsWith('ISD-');
  if (!isISP && !isISD) return null;
  const parts = String(deliveryId).split('-');
  if (parts.length < 3) return null;
  return {
    type: isISP ? 'ISP' : 'ISD',
    pickupLocationPhone: parts[2] ? parts[2].replace(/\D/g, '') : null,
    assignedStorePhone: parts[3] ? parts[3].replace(/\D/g, '') : null,
  };
}

function stripPhone(s) {
  return (s || '').replace(/\D/g, '');
}

// ── Resolve coordinates for a single delivery ───────────────────────────────
function resolveDeliveryCoords(delivery, phoneToInterStore, patientMap, storeMap) {
  if (!delivery) return null;

  // Cycling markers — coords embedded directly on the delivery
  if (delivery.is_cycling_marker) {
    const cLat = Number(delivery.cycling_latitude);
    const cLng = Number(delivery.cycling_longitude);
    if (Number.isFinite(cLat) && Number.isFinite(cLng) && cLat !== 0 && cLng !== 0) {
      return { lat: cLat, lng: cLng };
    }
  }

  // ISD/ISP — resolve via InterStoreLocation by phone number from delivery_id
  const parsed = parseInterStoreDeliveryId(delivery.delivery_id || delivery.id);
  if (parsed) {
    // ISP → pickup FROM source store → use pickupLocationPhone (parts[2])
    // ISD → dropoff TO dest store → use assignedStorePhone (parts[3])
    const phone = parsed.type === 'ISD'
      ? parsed.assignedStorePhone
      : parsed.pickupLocationPhone;
    if (phone) {
      const loc = phoneToInterStore.get(phone);
      if (loc) {
        const lat = Number(loc.store_latitude);
        const lng = Number(loc.store_longitude);
        if (Number.isFinite(lat) && Number.isFinite(lng)) {
          return { lat, lng };
        }
      }
    }
    // Fallback: if the ISD has an assigned store_id, try store coords
    if (delivery.store_id && storeMap.has(delivery.store_id)) {
      const store = storeMap.get(delivery.store_id);
      const lat = Number(store.latitude);
      const lng = Number(store.longitude);
      if (Number.isFinite(lat) && Number.isFinite(lng)) {
        return { lat, lng };
      }
    }
    return null;
  }

  // Patient delivery → patient.lat/lng
  if (delivery.patient_id) {
    const patient = patientMap.get(delivery.patient_id);
    if (patient) {
      const lat = Number(patient.latitude);
      const lng = Number(patient.longitude);
      if (Number.isFinite(lat) && Number.isFinite(lng)) {
        return { lat, lng };
      }
    }
    return null;
  }

  // Store pickup → store.lat/lng
  if (delivery.store_id) {
    const store = storeMap.get(delivery.store_id);
    if (store) {
      const lat = Number(store.latitude);
      const lng = Number(store.longitude);
      if (Number.isFinite(lat) && Number.isFinite(lng)) {
        return { lat, lng };
      }
    }
  }

  return null;
}

// ── Shared slicing helpers ────────────────────────────────────────────────────

/**
 * Find the first trail index (scanning from `from`) whose point is within
 * `radiusM` of (lat,lng). Returns the index or -1.
 */
function firstIndexWithin(masterPoints, from, lat, lng, radiusM) {
  for (let i = Math.max(0, from); i < masterPoints.length; i++) {
    if (haversineMeters(lat, lng, masterPoints[i][0], masterPoints[i][1]) <= radiusM) return i;
  }
  return -1;
}

/**
 * First trail index (scanning from `from`) whose crumb clock is at/after `ms`.
 * Returns -1 when the trail carries no usable timestamps or none qualify.
 */
function firstIndexAtOrAfter(masterPoints, from, ms) {
  if (ms == null || !Number.isFinite(Number(ms))) return -1;
  for (let i = Math.max(0, from); i < masterPoints.length; i++) {
    const t = masterPoints[i][2] || 0;
    if (t > 0 && t >= ms) return i;
  }
  return -1;
}

/**
 * OWNER RULE (Nov 24 2026) — absolute-closest anchor inside a radius ladder.
 *
 * The old walk took the FIRST crumb inside MATCH_RADIUS_M, which splices a block
 * early whenever the trail brushes past the address on the way in (and is off by
 * a whole block of driving time, not crow-flight distance). This returns the
 * single crumb with the SMALLEST distance in [from, to), searched at 100m first
 * and widened only if nothing is inside. The crumb's timestamp gives the splice
 * point: it ends this stop's slice, and the next crumb in time starts the next
 * stop's slice (the caller advances its cursor past it).
 *
 * Location-only on purpose: a driver who has already driven away and THEN marks
 * the stop finished still splices at the stop, because the nearest crumb is
 * still the one recorded at the address.
 *
 * Returns { idx, dist, radius } or null when the trail never came within the
 * widest radius.
 */
function scanClosestRadius(masterPoints, from, to, lat, lng) {
  const start = Math.max(0, from);
  const end = Math.min(to, masterPoints.length);
  for (const radius of ANCHOR_RADII_M) {
    let bestIdx = -1;
    let bestDist = Infinity;
    for (let i = start; i < end; i++) {
      const p = masterPoints[i];
      if (isCorruptedPoint(p[0], p[1])) continue;
      const d = haversineMeters(lat, lng, p[0], p[1]);
      if (d < bestDist) { bestDist = d; bestIdx = i; }
    }
    if (bestIdx !== -1 && bestDist <= radius) {
      return { idx: bestIdx, dist: bestDist, radius };
    }
  }
  return null;
}

/**
 * Scan window [from, to) for the stop at (lat,lng) with delivery time `dtMs`.
 * A crumb qualifies when within MATCH_RADIUS_M of the stop OR within
 * TIME_WINDOW_MS of the delivery time. Returns:
 *   qualifierIdx/qualifierDist — absolute-closest qualifying crumb
 *   closestIdx/closestDist     — closest approach regardless of qualification
 */
function scanWindow(masterPoints, from, to, lat, lng, dtMs, arrMs = null) {
  // POSITION IS PRIMARY (Oct 7 2026 final redesign, validated on real data):
  // recorded stop times (actual_delivery_time / arrival_time) can be 20-30 min
  // away from when the phone was physically at the stop (batched / delayed taps;
  // e.g. 10-06 stops 9-10 were logged ~25 min before the GPS trail reached
  // them), so time can neither define a leg end nor bound the scan window.
  //   1. VISIT: the first crumb at/after `from` within 50m of the pin starts a
  //      visit; the crumb CLOSEST to the pin inside that contiguous visit
  //      (<=150m run, max 400 crumbs) is the leg end.
  //   2. NEAR-MISS / TIME-PRIORITY: unchanged fallbacks (closest approach; the
  //      crumb nearest delivery time within +-10 min) when no visit exists.
  let qualifierIdx = null, qualifierDist = Infinity;
  let closestIdx = null, closestDist = Infinity;
  let timePriorityIdx = null, timePriorityDelta = Infinity;
  const lo = Math.max(0, from);
  const hi = Math.min(to, masterPoints.length);

  let firstVisit = -1;
  for (let i = lo; i < hi; i++) {
    const mp = masterPoints[i];
    const dist = haversineMeters(lat, lng, mp[0], mp[1]);
    if (dist < closestDist) { closestDist = dist; closestIdx = i; }
    if (firstVisit === -1 && dist <= MATCH_RADIUS_M) firstVisit = i;
    if (dtMs != null) {
      const dt = mp[2] || 0;
      if (dt > 0) {
        const delta = Math.abs(dt - dtMs);
        if (delta <= TIME_WINDOW_WIDE_MS && delta < timePriorityDelta) {
          timePriorityDelta = delta; timePriorityIdx = i;
        }
      }
    }
  }
  if (firstVisit !== -1) {
    qualifierIdx = firstVisit;
    qualifierDist = haversineMeters(lat, lng, masterPoints[firstVisit][0], masterPoints[firstVisit][1]);
    let j = firstVisit;
    while (j + 1 < hi && j + 1 - firstVisit < 400) {
      const d = haversineMeters(lat, lng, masterPoints[j + 1][0], masterPoints[j + 1][1]);
      if (d > VISIT_RUN_MAX_M) break;
      j++;
      if (d < qualifierDist) { qualifierDist = d; qualifierIdx = j; }
    }
  }
  return { qualifierIdx, qualifierDist, closestIdx, closestDist, timePriorityIdx, timePriorityDelta };
}

// ═══════════════════════════════════════════════════════════════════════════════
// Main handler
// ═══════════════════════════════════════════════════════════════════════════════

// ── Edmonton-local YYYY-MM-DD for N days ago (delivery_date is a local date string) ──
function edmontonDateDaysAgo(days) {
  const d = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Edmonton',
    year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(d);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

// ── Cycle mode discovery: driver-date pairs with a master trail (stop_order = -1) ──
// for today + yesterday (Edmonton). A late-night trail synced after midnight is
// still picked up by the next morning's pass since yesterday is included.
// ── PayrollSummary month sync (Oct 4 2026) ───────────────────────────────────
// After a stop finishes, the affected PayrollSummary month record (per city) is
// rebuilt so the payroll page's summary-first fast path stays fresh in real
// time. Field whitelists MUST match getAdminMetricsAndPayrollData's
// DELIVERY_FIELDS / PATIENT_FIELDS and its PAYROLL_SUMMARY_VERSION — update
// both sides together.
const PAYROLL_DELIVERY_FIELDS = ['id', 'delivery_date', 'delivery_id', 'driver_id', 'store_id', 'patient_id', 'status', 'after_hours_pickup', 'paid_km_override', 'travel_dist', 'oversized', 'no_charge', 'delivery_notes', 'actual_delivery_time'];
const PAYROLL_PATIENT_FIELDS = ['id', 'full_name', 'distance_from_store', 'address'];
const PAYROLL_SUMMARY_VERSION = '1';

// ── NUMERIC MATCHING + DUPLICATE SELF-HEAL (owner report, Oct 29 2026) ────────
// Numeric schema fields are stored as STRINGS with a float tail ('2026.0',
// '12.0'). filter({ year: 2026, month: 12 }) therefore matched NOTHING and every
// completion cycle created ANOTHER PayrollSummary snapshot (131 records /
// 50.7MB before cleanup). Filter on the two verbatim string keys (city_id, kind)
// and compare year/month numerically; collapse strays to the newest record.
const payrollSummaryNum = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const payrollSummaryRecency = (rec) => `${rec?.calculated_at || ''}|${rec?.updated_date || ''}|${rec?.created_date || ''}`;

const fetchPayrollMonthMatches = async (base44, cityId, year, month) => {
  const candidates = await base44.asServiceRole.entities.PayrollSummary
    .filter({ city_id: cityId, kind: 'month' }, '', 200)
    .catch(() => []);
  return (candidates || []).filter((rec) => (
    String(rec?.city_id || '') === String(cityId || '')
    && payrollSummaryNum(rec?.year) === payrollSummaryNum(year)
    && payrollSummaryNum(rec?.month) === payrollSummaryNum(month)
  ));
};

const payrollPickFields = (record, fields) => {
  const out = {};
  (fields || []).forEach((f) => { out[f] = record?.[f]; });
  return out;
};

async function rebuildPayrollMonthRecord(base44, cityId, year, month) {
  const pad = String(month).padStart(2, '0');
  const startStr = `${year}-${pad}-01`;
  const endDay = new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate();
  const endStr = `${year}-${pad}-${String(endDay).padStart(2, '0')}`;
  const now = new Date().toISOString();

  const cityStores = await base44.asServiceRole.entities.Store.filter({ city_id: cityId }, '', 5000).catch(() => []);
  const cityStoreIds = (cityStores || []).map((st) => st?.id).filter(Boolean);
  if (cityStoreIds.length === 0) return { city: cityId, month, success: false, reason: 'no stores' };

  const deliveryFilter = { delivery_date: { $gte: startStr, $lte: endStr }, store_id: { $in: cityStoreIds } };
  const allDeliveries = [];
  let skip = 0;
  for (;;) {
    const page = await base44.asServiceRole.entities.Delivery.filter(deliveryFilter, '-delivery_date', 1000, skip).catch(() => []);
    if (!Array.isArray(page) || page.length === 0) break;
    allDeliveries.push(...page);
    if (page.length < 1000) break;
    skip += page.length;
    if (skip > 20000) break; // hard safety cap
  }
  const deliveries = allDeliveries.map((d) => payrollPickFields(d, PAYROLL_DELIVERY_FIELDS));

  // Patients referenced by this month's deliveries (valid-object-id guard
  // mirrors the gather path: temp ids crash the Patient query with a 500).
  const isValidObjectId = (id) => typeof id === 'string' && /^[a-f0-9]{24}$/.test(id);
  const patientIds = Array.from(new Set(deliveries.map((d) => d.patient_id).filter(isValidObjectId)));
  const patients = [];
  for (let i = 0; i < patientIds.length; i += 150) {
    const chunk = patientIds.slice(i, i + 150);
    const rows = await base44.asServiceRole.entities.Patient.filter({ id: { $in: chunk } }, '', 5000).catch(() => []);
    (rows || []).forEach((p) => patients.push(payrollPickFields(p, PAYROLL_PATIENT_FIELDS)));
  }

  const payload = {
    city_id: cityId,
    year: Number(year),
    month: Number(month),
    kind: 'month',
    deliveries,
    patients,
    delivery_count: deliveries.length,
    calculated_at: now,
    summary_version: PAYROLL_SUMMARY_VERSION
  };
  const matches = await fetchPayrollMonthMatches(base44, cityId, year, month);
  if (matches.length === 0) {
    await base44.asServiceRole.entities.PayrollSummary.create(payload).catch(() => null);
    // Race guard: a concurrent writer may have created the same snapshot.
    const afterCreate = await fetchPayrollMonthMatches(base44, cityId, year, month).catch(() => []);
    if ((afterCreate || []).length > 1) {
      const ordered = afterCreate.slice().sort((a, b) => payrollSummaryRecency(b).localeCompare(payrollSummaryRecency(a)));
      const [keep, ...dupes] = ordered;
      await base44.asServiceRole.entities.PayrollSummary.update(keep.id, payload).catch(() => null);
      for (const stray of dupes) {
        await base44.asServiceRole.entities.PayrollSummary.delete(stray.id).catch(() => null);
      }
    }
  } else {
    // Keep ONE record: rewrite the newest, delete any duplicates left behind.
    const ordered = matches.slice().sort((a, b) => payrollSummaryRecency(b).localeCompare(payrollSummaryRecency(a)));
    const [keep, ...dupes] = ordered;
    await base44.asServiceRole.entities.PayrollSummary.update(keep.id, payload).catch(() => null);
    for (const stray of dupes) {
      await base44.asServiceRole.entities.PayrollSummary.delete(stray.id).catch(() => null);
    }
  }
  return { city: cityId, month, success: true, deliveries: deliveries.length };
}

// Owner spec (Oct 5 2026): a stop finish must NOT re-gather the whole month.
// It should ADD the finished stop to the existing PayrollSummary month record —
// the driver's and store's delivery counts are derived by consumers from the
// stored deliveries array, so merging the finished delivery in IS the update.
// Full rebuild happens ONLY when the city+month record doesn't exist yet (the
// month's first completion). The old behavior — full re-read of the entire
// city+month of deliveries + patients on EVERY stop finish — was a constant
// heavy-read loop during work hours that pushed the app over the platform's
// entity-read volume limit (Oct 5 midday: app-wide sluggishness, a driver stuck
// at the load screen, platform 429s).
async function syncPayrollMonthSnapshots(base44, recentCompleted) {
  if (!Array.isArray(recentCompleted) || recentCompleted.length === 0) return [];
  const storeIds = Array.from(new Set(recentCompleted.map((d) => d?.store_id).filter(Boolean)));
  if (storeIds.length === 0) return [];
  const storeById = new Map();
  for (let i = 0; i < storeIds.length; i += 150) {
    const chunk = storeIds.slice(i, i + 150);
    const rows = await base44.asServiceRole.entities.Store.filter({ id: { $in: chunk } }, '', 5000).catch(() => []);
    (rows || []).forEach((st) => st?.id && storeById.set(st.id, st));
  }
  // Group the finished stops by city|year|month, keeping the delivery objects
  // so they can be merged straight into the stored record.
  const pairs = new Map();
  recentCompleted.forEach((d) => {
    const cityId = storeById.get(d?.store_id)?.city_id;
    const month = d?.delivery_date ? Number(String(d.delivery_date).slice(5, 7)) : 0;
    const year = d?.delivery_date ? Number(String(d.delivery_date).slice(0, 4)) : 0;
    if (!cityId || !month || !year) return;
    const key = `${cityId}|${year}|${month}`;
    if (!pairs.has(key)) pairs.set(key, { cityId, year, month, finished: [] });
    pairs.get(key).finished.push(d);
  });
  const isValidObjectId = (id) => typeof id === 'string' && /^[a-f0-9]{24}$/.test(id);
  const results = [];
  for (const { cityId, year, month, finished } of pairs.values()) {
    try {
      const matches = await fetchPayrollMonthMatches(base44, cityId, year, month);
      if (matches.length === 0) {
        // First completion of the month — no record to merge into yet.
        const r = await rebuildPayrollMonthRecord(base44, cityId, year, month);
        results.push(r);
        console.log(`💰 [payroll sync] ${r.success ? 'rebuilt (new)' : 'skipped'} city=${cityId} ${year}-${month} deliveries=${r.deliveries ?? 0}`);
        continue;
      }
      // Fetch only the finished stops' patients (same valid-object-id guard as
      // the gather path — temp ids crash the Patient query with a 500).
      const patientIds = Array.from(new Set(finished.map((d) => d?.patient_id).filter(isValidObjectId)));
      const freshPatients = [];
      for (let i = 0; i < patientIds.length; i += 150) {
        const chunk = patientIds.slice(i, i + 150);
        const rows = await base44.asServiceRole.entities.Patient.filter({ id: { $in: chunk } }, '', 5000).catch(() => []);
        (rows || []).forEach((pt) => freshPatients.push(payrollPickFields(pt, PAYROLL_PATIENT_FIELDS)));
      }
      const finishedIds = new Set(finished.map((d) => d?.id).filter(Boolean).map(String));
      const now = new Date().toISOString();
      let mergedCount = 0;
      for (const rec of matches) {
        const prevDeliveries = Array.isArray(rec.deliveries) ? rec.deliveries : [];
        // Replace any stored copy of the same delivery (e.g. it was already in
        // the month as pending), then append the fresh completed snapshot.
        const kept = prevDeliveries.filter((d) => !finishedIds.has(String(d?.id)));
        const merged = [...kept, ...finished.map((d) => payrollPickFields(d, PAYROLL_DELIVERY_FIELDS))];
        const prevPatients = Array.isArray(rec.patients) ? rec.patients : [];
        const patSet = new Set(prevPatients.map((pt) => String(pt?.id || pt?.patient_id || '')).filter(Boolean));
        const mergedPatients = [...prevPatients, ...freshPatients.filter((pt) => {
          const k = String(pt?.id || pt?.patient_id || '');
          return k && !patSet.has(k);
        })];
        await base44.asServiceRole.entities.PayrollSummary.update(rec.id, {
          deliveries: merged,
          patients: mergedPatients,
          delivery_count: merged.length,
          calculated_at: now,
        });
        mergedCount = merged.length;
      }
      results.push({ city: cityId, month, success: true, deliveries: mergedCount, incremental: true });
      console.log(`💰 [payroll sync] incremental city=${cityId} ${year}-${month} +${finished.length} stop(s), total=${mergedCount}`);
    } catch (e) {
      results.push({ city: cityId, month, success: false, error: e?.message || String(e) });
    }
  }
  return results;
}

// Completion-driven discovery: return ONLY the driver+date pairs whose route
// just had a stop finish (status flipped to completed) within the lookback
// window. The 5-min cron calls this constantly, but when no stop has finished
// recently the result is empty and NOTHING is re-sliced — the wasteful
// "re-slice every driver-date every 5 minutes, 24/7" behavior is gone.
// Lookback 12 min covers two missed cron ticks; pairs use the finished
// delivery's OWN driver_id + delivery_date so midnight-crossing routes resolve
// to the correct date. A later completion on the same route re-slices all
// finished legs anyway (full walk), so anything missed self-heals.
async function discoverSliceTargets(base44) {
  const lookbackMs = 12 * 60 * 1000;
  const byKey = new Map();
  const push = (driver_id, delivery_date) => {
    if (!driver_id || !delivery_date) return;
    byKey.set(`${driver_id}|${delivery_date}`, { driver_id, delivery_date });
  };
  // Recently completed deliveries: proven query shape (equality + sort +
  // limit — range objects are NOT supported by the backend filter), then
  // timestamp-check in code. Most-recent-200 completed is far more than any
  // 12-minute window, so recent finishes can't fall off the page.
  const recentCompleted = [];
  try {
    const recs = await base44.asServiceRole.entities.Delivery.filter({ status: 'completed' }, '-updated_date', 200).catch(() => []);
    for (const r of recs || []) {
      const ts = r?.actual_delivery_time || r?.updated_date;
      if (!ts) continue;
      const t = Date.parse(ts);
      if (!Number.isFinite(t) || t < Date.now() - lookbackMs) continue;
      push(r?.driver_id, r?.delivery_date);
      recentCompleted.push(r);
    }
  } catch (_) { /* fall through to empty list */ }

  // ── Stale-tiny-segment self-heal (owner report Oct 7 2026) ──────────────
  // The completion-driven window above MISSES routes whose last finish was
  // more than 12 min ago — exactly the routes that got stuck with 0-2 point
  // stub legs while the slicer ran through a stale code window. Unscaled
  // segments with <=2 points whose route has a real master trail are
  // suspicious: re-slice them once they're between 1h and 7d stale (the 1h
  // floor keeps freshly-cycled routes out — every pass rewrites their
  // segments, so updated_date stays recent while the route is active).
  try {
    const staleSegs = await base44.asServiceRole.entities.DeliveryBreadcrumbs.filter(
      { saved_to_route: false }, '-updated_date', 200
    ).catch(() => []);
    const nowMs = Date.now();
    let healAdded = 0;
    for (const seg of (staleSegs || [])) {
      if (healAdded >= 5) break; // bound work per tick — remaining pairs queue for later ticks
      const pc = Number(seg?.point_count ?? -1);
      if (pc < 0 || pc > 2) continue;
      if (seg?.stop_order === -1 || !seg?.driver_id || !seg?.delivery_date) continue;
      const upd = Date.parse(seg?.updated_date || seg?.created_date || '') || 0;
      if (!upd || upd > nowMs - 60 * 60 * 1000 || upd < nowMs - 7 * 86400000) continue;
      const key = `${seg.driver_id}|${seg.delivery_date}`;
      if (byKey.has(key)) continue;
      byKey.set(key, { driver_id: seg.driver_id, delivery_date: seg.delivery_date, heal: true });
      healAdded++;
    }
    if (healAdded > 0) console.log(`🍞 [consolidateBreadcrumbSegment] Tiny-segment heal: ${healAdded} stale route(s) queued`);
  } catch (_) { /* non-critical */ }
  return { targets: [...byKey.values()], recentCompleted };
}

// ── Per-driver slicing core (full or incremental mode) ──
async function handleSingle(base44, body) {
  try {
    const {
      driver_id,
      delivery_date,
      delivery_id: _triggeredDeliveryId,  // just-finished stop in incremental mode
      selected_stop_orders = null,
      force_replace = false,
      master_polyline = null,
      master_timestamps = null,
      preview_only = false,
      // NEW — 'full' (default, scissors/snap/preview) | 'incremental' (stop-finish tail cut)
      mode = 'full',
      // NEW — optional home coords override (else fetched from AppUser)
      home_lat = null,
      home_lng = null,
    } = body || {};

    if (!driver_id || !delivery_date) {
      return Response.json({ success: false, error: 'driver_id and delivery_date are required' }, { status: 400 });
    }

    const isIncremental = mode === 'incremental';

    // INCREMENTAL RETIRED (owner report Oct 7 2026: auto-sliced legs collapsing
    // to 0-2 pts while manual reclip works). Legacy production clients still
    // invoke mode:'incremental' at each stop finish; combined with offline-drain
    // bursts (the slicer invoke racing the master flush / reading a just-seeded
    // 1-pt master) it wrote synthetic 1-2 point stubs leg after leg (same failure
    // as the Sep 28 renumber-collapse bug, 6db0bb45a). The server-side slice
    // cycle full-walks every route within ~5-12 min of each completion and
    // self-heals earlier legs, so the per-stop incremental cut is now a NO-OP.
    if (isIncremental) {
      console.log(`🍞 [consolidateBreadcrumbSegment] Incremental mode retired — no-op (slice cycle handles ${driver_id}/${delivery_date} within minutes)`);
      return Response.json({
        success: true,
        mode: 'incremental-retired',
        driver_id,
        delivery_date,
        segments: [{ delivery_id: _triggeredDeliveryId, skipped: true, reason: 'incremental_retired' }],
        total_segments: 0,
      });
    }

    // Normalize the optional selected_stop_orders into a Set<number> (empty = full route).
    const selectedSet = Array.isArray(selected_stop_orders) && selected_stop_orders.length > 0
      ? new Set(selected_stop_orders.map((n) => Number(n)).filter(Number.isFinite))
      : null;
    const explicitlySelected = !!selectedSet;

    console.log(`🍞 [consolidateBreadcrumbSegment] ${isIncremental ? 'INCREMENTAL tail cut' : 'FULL home-anchored walk'} for driver=${driver_id}, date=${delivery_date}${_triggeredDeliveryId ? `, target ${_triggeredDeliveryId}` : ''}`);

    // ── 1. Read the master trail (stop_order = -1) ─────────────────────────────
    const usePassedMaster = typeof master_polyline === 'string' && master_polyline.length > 0;

    const masterPointsArr = [];

    const pushDecodedCoords = (encoded, tsStr) => {
      const coords = decodePolyline(encoded);
      const tsArr = (typeof tsStr === 'string' && tsStr.length > 0)
        ? tsStr.split(',').map(Number)
        : [];
      for (let i = 0; i < coords.length; i++) {
        const lat = coords[i][0], lng = coords[i][1];
        if (!Number.isFinite(lat) || !Number.isFinite(lng) || isCorruptedPoint(lat, lng)) continue;
        const ts = Number(tsArr[i]) || 0; // 0 when missing — kept, not dropped
        masterPointsArr.push([lat, lng, ts]);
      }
    };

    if (usePassedMaster) {
      console.log(`🍞 [consolidateBreadcrumbSegment] Using PASSED master polyline (${master_polyline.length} chars) — skipping DB read`);
      pushDecodedCoords(master_polyline, master_timestamps);
    } else {
      const masterRecords = await base44.asServiceRole.entities.DeliveryBreadcrumbs.filter({
        driver_id,
        delivery_date,
        stop_order: -1
      });

      if (Array.isArray(masterRecords) && masterRecords.length > 1) {
        console.warn(`⚠️ [consolidateBreadcrumbSegment] Found ${masterRecords.length} duplicate master records for driver=${driver_id} date=${delivery_date} — using best, deleting stale.`);
      }

      const { best: bestMaster, rest: dupMasters } = pickBestMaster(masterRecords);

      console.log(`🍞 [consolidateBreadcrumbSegment] Using master ${bestMaster?.id} (${bestMaster?.point_count ?? 0} pts)${bestMaster?.is_snapped === true ? ' [SNAPPED]' : ''} — deleting ${dupMasters.length} stale duplicate(s)`);
      for (const dup of dupMasters) {
        if (dup?.id) {
          await base44.asServiceRole.entities.DeliveryBreadcrumbs.delete(dup.id).catch(() => null);
        }
      }
      if (bestMaster?.encoded_polyline) {
        pushDecodedCoords(bestMaster.encoded_polyline, bestMaster.timestamps);
      }
    }

    const masterPoints = masterPointsArr;

    if (masterPoints.length === 0) {
      return Response.json({
        success: false,
        error: 'No master breadcrumb trail found for this driver/date',
        driver_id,
        delivery_date,
        point_count: 0
      }, { status: 404 });
    }

    console.log(`🍞 [consolidateBreadcrumbSegment] Master trail: ${masterPoints.length} points`);

    // ── 2. Fetch all deliveries for this driver/date, sorted by stop_order ────
    const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled']);
    const allDeliveries = await base44.asServiceRole.entities.Delivery.filter({
      driver_id,
      delivery_date
    });

    const stops = (allDeliveries || [])
      .filter(d => d && d.stop_order != null && Number.isFinite(Number(d.stop_order)) && TERMINAL_STATUSES.has(String(d.status || '').toLowerCase()))
      .sort((a, b) => Number(a.stop_order) - Number(b.stop_order));

    if (stops.length === 0) {
      return Response.json({ success: false, error: 'No deliveries with stop_order found', point_count: 0 }, { status: 404 });
    }

    console.log(`🍞 [consolidateBreadcrumbSegment] ${stops.length} finished stops`);

    // ── 3. Build lookup maps for coordinate resolution ────────────────────────
    const patientIds = new Set();
    const storeIds = new Set();
    const interStorePhones = new Set();

    for (const d of stops) {
      if (d.is_cycling_marker) continue; // cycling markers have embedded coords
      const parsed = parseInterStoreDeliveryId(d.delivery_id || d.id);
      if (parsed) {
        const phone = parsed.type === 'ISD' ? parsed.assignedStorePhone : parsed.pickupLocationPhone;
        if (phone) interStorePhones.add(phone);
        if (d.store_id) storeIds.add(d.store_id);
        continue;
      }
      if (d.patient_id) patientIds.add(d.patient_id);
      if (d.store_id) storeIds.add(d.store_id);
    }

    const phoneToInterStore = new Map();
    if (interStorePhones.size > 0) {
      const allInterStoreLocs = await base44.asServiceRole.entities.InterStoreLocation.list().catch(() => []);
      for (const loc of (allInterStoreLocs || [])) {
        const phone = stripPhone(loc.store_phone);
        if (phone) phoneToInterStore.set(phone, loc);
      }
    }

    const patientMap = new Map();
    if (patientIds.size > 0) {
      const allPatients = await base44.asServiceRole.entities.Patient.list().catch(() => []);
      for (const p of (allPatients || [])) {
        if (patientIds.has(p.id)) patientMap.set(p.id, p);
      }
    }

    const storeMap = new Map();
    if (storeIds.size > 0) {
      const allStores = await base44.asServiceRole.entities.Store.list().catch(() => []);
      for (const s of (allStores || [])) {
        if (storeIds.has(s.id)) storeMap.set(s.id, s);
      }
    }

    // ── 4. Resolve coordinates + delivery times for each stop ─────────────────
    const stopsWithCoords = [];
    const stopsWithoutCoords = [];

    for (const d of stops) {
      const coords = resolveDeliveryCoords(d, phoneToInterStore, patientMap, storeMap);
      const dtMs = deliveryTimeToEpochMs(d.actual_delivery_time);
      const arrMs = stopArrivalEpochMs(d, dtMs);
      if (coords) {
        stopsWithCoords.push({ delivery: d, coords, dtMs, arrMs });
      } else {
        stopsWithoutCoords.push(d);
      }
    }

    if (stopsWithCoords.length === 0) {
      return Response.json({
        success: false,
        error: 'Could not resolve coordinates for any stops',
        point_count: 0,
        unresolved_count: stops.length
      }, { status: 500 });
    }

    if (stopsWithoutCoords.length > 0) {
      console.log(`⚠️ [consolidateBreadcrumbSegment] ${stopsWithoutCoords.length} stops with unresolvable coords (will be skipped)`);
    }

    // ── 5. Resolve home coords ─────────────────────────────────────────────────
    let homeCoords = null;
    if (Number.isFinite(Number(home_lat)) && Number.isFinite(Number(home_lng))) {
      homeCoords = { lat: Number(home_lat), lng: Number(home_lng) };
    } else {
      const appUsers = await base44.asServiceRole.entities.AppUser.filter({ user_id: driver_id }).catch(() => []);
      const au = (appUsers || [])[0];
      const hLat = Number(au?.home_latitude);
      const hLng = Number(au?.home_longitude);
      if (Number.isFinite(hLat) && Number.isFinite(hLng)) {
        homeCoords = { lat: hLat, lng: hLng };
      }
    }

    // ═════════════════════════════════════════════════════════════════════════
    // 6a. INCREMENTAL MODE — tail-only cut for the just-finished stop
    // ═════════════════════════════════════════════════════════════════════════
    if (isIncremental) {
      const target = stopsWithCoords.find((s) =>
        s.delivery.id === _triggeredDeliveryId || s.delivery.delivery_id === _triggeredDeliveryId
      ) || stopsWithCoords[stopsWithCoords.length - 1]; // fallback: highest stop_order

      if (!target) {
        return Response.json({ success: false, error: 'Just-finished stop not found among terminal stops', point_count: 0 }, { status: 404 });
      }

      const stopOrder = Number(target.delivery.stop_order);
      console.log(`🍞 [consolidateBreadcrumbSegment] Incremental target: stop #${stopOrder} (dt=${target.dtMs ?? 'n/a'})`);

      const existingAll = await base44.asServiceRole.entities.DeliveryBreadcrumbs.filter({
        driver_id,
        delivery_date
      }).catch(() => []);

      // Find the anchor: previous finished stop (by stop_order) with a saved segment
      let cursor = -1;            // boundary index in the trail (-1 = trail start)
      let anchorPoint = null;     // synthetic home point prepended to a first leg
      const prevStops = stopsWithCoords.filter((s) => Number(s.delivery.stop_order) < stopOrder);
      let prevSegmentRecord = null;
      let prevStop = null;

      for (let i = prevStops.length - 1; i >= 0 && !prevSegmentRecord; i--) {
        const cand = prevStops[i];
        const rec = (existingAll || []).find((r) => Number(r.stop_order) === Number(cand.delivery.stop_order));
        if (rec?.encoded_polyline) { prevSegmentRecord = rec; prevStop = cand; }
      }

      if (prevSegmentRecord) {
        // Anchor = final point of the previous stop's saved leg. Use the last
        // NON-null-island point (a trailing (0,0) would mis-locate the anchor
        // 14,000 km away). Locate it in the master trail via 1m then 50m.
        const segPts = decodePolyline(prevSegmentRecord.encoded_polyline);
        let last = null;
        for (let i = segPts.length - 1; i >= 0; i--) {
          if (segPts[i] && !isCorruptedPoint(segPts[i][0], segPts[i][1])) { last = segPts[i]; break; }
        }
        if (last) {
          let idx = firstIndexWithin(masterPoints, 0, last[0], last[1], 1);
          if (idx === -1) idx = firstIndexWithin(masterPoints, 0, last[0], last[1], MATCH_RADIUS_M);
          if (idx !== -1) {
            cursor = idx;
            console.log(`🍞 [consolidateBreadcrumbSegment] Anchor: prev stop #${Number(prevStop.delivery.stop_order)} final point → trail idx ${idx}`);
          } else if (prevStop?.dtMs != null) {
            // Fallback: the previous segment's end can't be located in the master
            // (precision-corrupted or synthetic). Anchor at the master crumb closest
            // in TIME to the previous stop's delivery — the driver was there then.
            let bestIdx = -1, bestDelta = Infinity;
            for (let i = 0; i < masterPoints.length; i++) {
              const dt = masterPoints[i][2] || 0;
              if (dt <= 0) continue;
              const delta = Math.abs(dt - prevStop.dtMs);
              if (delta < bestDelta) { bestDelta = delta; bestIdx = i; }
            }
            if (bestIdx !== -1) {
              cursor = bestIdx;
              console.log(`🍞 [consolidateBreadcrumbSegment] Anchor fallback: prev stop #${Number(prevStop.delivery.stop_order)} time-based → trail idx ${bestIdx} (±${Math.round(bestDelta / 1000)}s)`);
            }
          }
        }
      }

      // No previous segment (first finished stop) → anchor at home / trail start
      if (cursor === -1) {
        if (homeCoords) {
          const stop1Approach = firstIndexWithin(masterPoints, 0, target.coords.lat, target.coords.lng, MATCH_RADIUS_M);
          const homeBound = stop1Approach === -1 ? masterPoints.length : stop1Approach;
          const homeIdx = firstIndexWithin(masterPoints, 0, homeCoords.lat, homeCoords.lng, MATCH_RADIUS_M);
          if (homeIdx !== -1 && homeIdx < homeBound) {
            cursor = homeIdx;
          } else {
            const firstDist = haversineMeters(homeCoords.lat, homeCoords.lng, masterPoints[0][0], masterPoints[0][1]);
            if (firstDist > MATCH_RADIUS_M) {
              anchorPoint = [homeCoords.lat, homeCoords.lng, masterPoints[0][2] || 0];
            }
            cursor = 0;
          }
        } else {
          cursor = 0;
        }
      }

      // Scan forward through the trail for the target stop.
      // HARD TIME BOUND (owner report Dec 28 2026, same trap as the full walk):
      // the scan must stop at the NEXT stop's own visit, or the absolute-closest
      // anchor can land on a LATER visit to the same place — the Londonderry
      // store pickup anchored on that store's 16:36 return instead of its own
      // 15:29 pickup, which is what pushed the cursor past five stops.
      const cursorStart = cursor + 1;
      let scanEnd = masterPoints.length;
      {
        const tIdx = stopsWithCoords.findIndex((s) => s === target);
        const nextStop = tIdx >= 0 ? stopsWithCoords[tIdx + 1] : null;
        const nextMs = nextStop ? (nextStop.arrMs ?? nextStop.dtMs ?? null) : null;
        if (nextMs != null) {
          const timeBound = firstIndexAtOrAfter(masterPoints, cursorStart, nextMs + NEXT_STOP_TIME_SLACK_MS);
          if (timeBound !== -1 && timeBound > cursorStart) scanEnd = timeBound;
        }
      }
      if (scanEnd <= cursorStart) scanEnd = Math.min(masterPoints.length, cursorStart + 1);
      const win = scanWindow(masterPoints, cursorStart, scanEnd, target.coords.lat, target.coords.lng, target.dtMs);
      const anchorHit = scanClosestRadius(masterPoints, cursorStart, scanEnd, target.coords.lat, target.coords.lng);

      let segPts;
      let matchDistance;
      let method;

      if (anchorHit) {
        // Absolute-closest splice (owner rule) for the single-stop scissors path.
        segPts = masterPoints.slice(cursorStart, anchorHit.idx + 1).map((p) => [p[0], p[1], p[2] || 0]);
        if (anchorPoint) segPts.unshift(anchorPoint);
        matchDistance = anchorHit.dist;
        method = `incremental-closest-${anchorHit.radius}m`;
      } else if (win.qualifierIdx !== null) {
        segPts = masterPoints.slice(cursorStart, win.qualifierIdx + 1).map((p) => [p[0], p[1], p[2] || 0]);
        if (anchorPoint) segPts.unshift(anchorPoint);
        matchDistance = win.qualifierDist;
        method = 'incremental-proximity';
      } else if (win.closestIdx !== null && win.closestDist <= NEAR_MISS_MAX_M) {
        segPts = masterPoints.slice(cursorStart, win.closestIdx + 1).map((p) => [p[0], p[1], p[2] || 0]);
        if (anchorPoint) segPts.unshift(anchorPoint);
        segPts.push([target.coords.lat, target.coords.lng, target.arrMs ?? target.dtMs ?? 0]);
        matchDistance = win.closestDist;
        method = 'incremental-near-miss-anchor';
      } else if (win.timePriorityIdx !== null) {
        // Time-priority: no crumb within 50m/±2min, but a crumb exists within ±10min
        // of delivery time — the driver was there. Cut the leg at that crumb and
        // append the stop coords as the anchor if it's >50m away.
        segPts = masterPoints.slice(cursorStart, win.timePriorityIdx + 1).map((p) => [p[0], p[1], p[2] || 0]);
        if (anchorPoint) segPts.unshift(anchorPoint);
        const tpDist = haversineMeters(target.coords.lat, target.coords.lng, masterPoints[win.timePriorityIdx][0], masterPoints[win.timePriorityIdx][1]);
        if (tpDist > MATCH_RADIUS_M) segPts.push([target.coords.lat, target.coords.lng, target.arrMs ?? target.dtMs ?? 0]);
        matchDistance = tpDist;
        method = 'incremental-time-priority';
      } else if (target.dtMs != null) {
        // Unbounded time-priority fallback: no qualifier/near-miss/±10min crumb
        // in the bounded window. Scan the entire remaining trail for the crumb
        // closest in time to the delivery — the driver was at the stop then.
        let ubIdx = -1, ubDelta = Infinity;
        for (let i = cursorStart; i < masterPoints.length; i++) {
          const dt = masterPoints[i][2] || 0;
          if (dt <= 0) continue;
          const delta = Math.abs(dt - target.dtMs);
          if (delta < ubDelta) { ubDelta = delta; ubIdx = i; }
        }
        if (ubIdx !== -1) {
          segPts = masterPoints.slice(cursorStart, ubIdx + 1).map((p) => [p[0], p[1], p[2] || 0]);
          if (anchorPoint) segPts.unshift(anchorPoint);
          const ubDist = haversineMeters(target.coords.lat, target.coords.lng, masterPoints[ubIdx][0], masterPoints[ubIdx][1]);
          if (ubDist > MATCH_RADIUS_M) segPts.push([target.coords.lat, target.coords.lng, target.arrMs ?? target.dtMs ?? 0]);
          matchDistance = ubDist;
          method = 'incremental-time-priority-unbounded';
        } else {
          const anchorCoords = cursor >= 0
            ? [masterPoints[cursor][0], masterPoints[cursor][1], masterPoints[cursor][2] || 0]
            : (anchorPoint || [masterPoints[0][0], masterPoints[0][1], masterPoints[0][2] || 0]);
          segPts = [anchorCoords, [target.coords.lat, target.coords.lng, target.arrMs ?? target.dtMs ?? 0]];
          matchDistance = win.closestDist;
          method = 'incremental-synthetic';
        }
      } else {
        const anchorCoords = cursor >= 0
          ? [masterPoints[cursor][0], masterPoints[cursor][1], masterPoints[cursor][2] || 0]
          : (anchorPoint || [masterPoints[0][0], masterPoints[0][1], masterPoints[0][2] || 0]);
        segPts = [anchorCoords, [target.coords.lat, target.coords.lng, target.arrMs ?? target.dtMs ?? 0]];
        matchDistance = win.closestDist;
        method = 'incremental-synthetic';
      }

      // Transport mode resolution (mirrors full mode)
      let segTransportMode = 'driving';
      if (target.delivery.is_cycling_marker) {
        const notes = String(target.delivery.delivery_notes || '').toLowerCase();
        if (notes.includes('end')) segTransportMode = 'cycling';
      } else if (String(target.delivery.transport_mode || '').toLowerCase() === 'cycling') {
        segTransportMode = 'cycling';
      }

      // ── Write ONLY the target segment ──────────────────────────────────────
      // Match by linked_delivery_id FIRST (stable across stop_order renumbers).
      // Legacy records with no linked_delivery_id fall back to stop_order.
      let existing = (existingAll || []).find((rec) => rec.linked_delivery_id && rec.linked_delivery_id === target.delivery.id) || null;
      const dupIds = [];
      for (const rec of (existingAll || [])) {
        if (rec.id === existing?.id) continue;
        const sameDelivery = rec.linked_delivery_id ? rec.linked_delivery_id === target.delivery.id : Number(rec.stop_order) === stopOrder;
        if (!sameDelivery) continue;
        if (!existing || (rec.saved_to_route === true && existing.saved_to_route !== true)) {
          if (existing) dupIds.push(existing.id);
          existing = rec;
        } else {
          dupIds.push(rec.id);
        }
      }
      for (const id of dupIds) {
        await base44.asServiceRole.entities.DeliveryBreadcrumbs.delete(id).catch(() => null);
      }

      // Respect manual saves — a saved_to_route leg is never auto-overwritten
      if (existing?.saved_to_route === true) {
        console.log(`⏭️ [consolidateBreadcrumbSegment] Incremental: stop #${stopOrder} already saved_to_route — skipping write`);
        return Response.json({
          success: true,
          segments: [{ stop_order: stopOrder, skipped: true }],
          total_segments: 1,
          master_point_count: masterPoints.length,
          driver_id,
          delivery_date,
        });
      }

      const segEncoded = encodePolyline(segPts.map((p) => [p[0], p[1]]));
      const segTimestamps = segPts.map((p) => p[2] || 0).join(',');
      const payload = {
        driver_id,
        delivery_date,
        stop_order: stopOrder,
        linked_delivery_id: target.delivery.id,
        encoded_polyline: segEncoded,
        timestamps: segTimestamps,
        transport_mode: segTransportMode,
        point_count: segPts.length,
        saved_to_route: false,
      };

      if (existing?.id) {
        await base44.asServiceRole.entities.DeliveryBreadcrumbs.update(existing.id, payload);
      } else {
        await base44.asServiceRole.entities.DeliveryBreadcrumbs.create(payload);
      }

      console.log(`✅ [consolidateBreadcrumbSegment] Incremental cut stop #${stopOrder}: ${segPts.length} pts (${method}, ${Math.round(matchDistance || 0)}m)`);

      return Response.json({
        success: true,
        segments: [{
          stop_order: stopOrder,
          delivery_id: target.delivery.delivery_id || target.delivery.id,
          point_count: segPts.length,
          match_distance_m: Math.round(matchDistance || 0),
          method,
          has_polyline: !!segEncoded,
        }],
        total_segments: 1,
        master_point_count: masterPoints.length,
        driver_id,
        delivery_date,
      });
    }

    // ═════════════════════════════════════════════════════════════════════════
    // 6b. FULL MODE — sequential home-anchored walk through every stop
    // ═════════════════════════════════════════════════════════════════════════
    const segments = [];
    {
      // ── Home anchor ────────────────────────────────────────────────────────
      let homePrepend = null;   // synthetic home point prepended to stop 1's leg
      let cursor = 0;           // first crumb index of the current leg (inclusive)
      let boundaryIdx = -1;     // last crumb index of the previous leg
      let boundaryCoords = null;

      if (homeCoords) {
        // Bound the home scan at the first crumb within 50m of stop 1, so an
        // end-of-day return home can never be mistaken for the route start.
        const firstStop = stopsWithCoords[0];
        const stop1Approach = firstIndexWithin(masterPoints, 0, firstStop.coords.lat, firstStop.coords.lng, MATCH_RADIUS_M);
        const homeBound = stop1Approach === -1 ? masterPoints.length : stop1Approach;
        let homeIdx = -1;
        let bestHomeDist = Infinity;
        for (let i = 0; i < homeBound; i++) {
          const d = haversineMeters(homeCoords.lat, homeCoords.lng, masterPoints[i][0], masterPoints[i][1]);
          if (d <= MATCH_RADIUS_M && d < bestHomeDist) { bestHomeDist = d; homeIdx = i; }
        }
        if (homeIdx !== -1) {
          cursor = homeIdx; // leg 1 starts AT the home crumb (pre-route crumbs dropped)
          console.log(`🍞 [consolidateBreadcrumbSegment] Home anchor: crumb idx ${homeIdx} (${Math.round(bestHomeDist)}m from home)`);
        } else if (masterPoints.length > 0) {
          const firstDist = haversineMeters(homeCoords.lat, homeCoords.lng, masterPoints[0][0], masterPoints[0][1]);
          if (firstDist > MATCH_RADIUS_M) {
            homePrepend = [homeCoords.lat, homeCoords.lng, masterPoints[0][2] || 0];
            console.log(`🍞 [consolidateBreadcrumbSegment] No home crumb within 50m — prepending synthetic home point (first crumb ${Math.round(firstDist)}m from home)`);
          }
        }
      }

      // ── Sequential walk ─────────────────────────────────────────────────────
      for (let s = 0; s < stopsWithCoords.length; s++) {
        const swc = stopsWithCoords[s];
        const stopLat = swc.coords.lat;
        const stopLng = swc.coords.lng;
        const stopOrder = Number(swc.delivery.stop_order);

        // Window bound: the leg for stop N ends before stop N+1. The TIME bound
        // is primary — the crumb closest in time to stop N+1's actual_delivery_time
        // is the natural chronological boundary. The proximity bound (first crumb
        // within 50m of stop N+1) is only used when stop N+1 has no delivery time.
        //
        // Why time-primary: for cycling stops the driver parks and cycles to the
        // stop, so no driving crumb lands within 50m of the stop's coords — the
        // proximity bound never triggers and the leg swallows all subsequent
        // stops (e.g. a 633-pt cycling-marker leg absorbing stops 29-33). Worse,
        // an EARLY drive-by of stop N+1's location (before stop N is even reached)
        // makes the proximity bound trigger too early, excluding stop N's real
        // qualifier and forcing the unbounded fallback. The delivery-time bound
        // is immune to both: it lands at the true chronological handoff.
        // Position-first window: the leg for stop N may run up to the FIRST
        // visit of stop N+1 on the remaining trail (so a later drive-by of N
        // after visiting N+1 cannot swallow N+1's leg). Time is NOT used to
        // bound the window: recorded times can be 20-30 min off the GPS trail
        // (validated Oct 7 2026) and a time bound landed BEFORE the real visit.
        let windowEnd = masterPoints.length;
        if (s < stopsWithCoords.length - 1) {
          const next = stopsWithCoords[s + 1];
          const proxBound = firstIndexWithin(masterPoints, cursor, next.coords.lat, next.coords.lng, MATCH_RADIUS_M);
          if (proxBound !== -1 && proxBound > cursor) {
            // Only bound when THIS stop also has a visit before it; otherwise a
            // pin shared/near the next stop's pin would erase this leg.
            const own = firstIndexWithin(masterPoints, cursor, stopLat, stopLng, MATCH_RADIUS_M);
            if (own !== -1 && own < proxBound) windowEnd = proxBound;
          }
          // HARD TIME BOUND (owner report Dec 28 2026). The proximity bound above
          // gives up whenever the next stop's pin is far from this stop's (a
          // cycling marker 330 m off the store, two visits to one address), and
          // the window then ran to the END of the trail — which is how stop 24
          // anchored on the 16:36 return instead of its 15:29 pickup. Cut the
          // window at the next stop's own arrival (+ slack) so an absolute-closest
          // anchor can only ever come from THIS stop's visit.
          const nextMs = next.arrMs ?? next.dtMs ?? null;
          if (nextMs != null) {
            const timeBound = firstIndexAtOrAfter(masterPoints, cursor, nextMs + NEXT_STOP_TIME_SLACK_MS);
            if (timeBound !== -1 && timeBound > cursor) windowEnd = Math.min(windowEnd, timeBound);
          }
        }
        // A window can never be empty or backwards: the cursor is the first crumb
        // of this leg, so the scan must have at least one crumb to consider.
        if (windowEnd <= cursor) windowEnd = Math.min(masterPoints.length, cursor + 1);

        const win = scanWindow(masterPoints, cursor, windowEnd, stopLat, stopLng, swc.dtMs, swc.arrMs);
        const anchorHit = scanClosestRadius(masterPoints, cursor, windowEnd, stopLat, stopLng);

        let pts;
        let matchDistance;
        let method;
        let synthetic = false;

        if (anchorHit) {
          // Absolute-closest splice (owner rule). Everything up to and including
          // the closest crumb belongs to this stop; the next crumb in time opens
          // the next stop's slice because the cursor advances past it.
          pts = masterPoints.slice(cursor, anchorHit.idx + 1).map((p) => [p[0], p[1], p[2] || 0]);
          if (s === 0 && homePrepend) pts.unshift(homePrepend);
          matchDistance = anchorHit.dist;
          method = `closest-${anchorHit.radius}m`;
          boundaryIdx = anchorHit.idx;
          boundaryCoords = [masterPoints[anchorHit.idx][0], masterPoints[anchorHit.idx][1]];
          cursor = anchorHit.idx + 1;
        } else if (win.qualifierIdx !== null) {
          pts = masterPoints.slice(cursor, win.qualifierIdx + 1).map((p) => [p[0], p[1], p[2] || 0]);
          if (s === 0 && homePrepend) pts.unshift(homePrepend);
          matchDistance = win.qualifierDist;
          method = win.qualifierDist <= MATCH_RADIUS_M ? 'proximity-50m' : 'visit';
          boundaryIdx = win.qualifierIdx;
          boundaryCoords = [masterPoints[win.qualifierIdx][0], masterPoints[win.qualifierIdx][1]];
          cursor = win.qualifierIdx + 1;
        } else if (win.closestIdx !== null && win.closestDist <= NEAR_MISS_MAX_M) {
          // Near miss: trail got close but never within 50m / ±2min — cut up to
          // the closest approach and append the stop coords as the leg anchor.
          pts = masterPoints.slice(cursor, win.closestIdx + 1).map((p) => [p[0], p[1], p[2] || 0]);
          if (s === 0 && homePrepend) pts.unshift(homePrepend);
          pts.push([stopLat, stopLng, swc.arrMs ?? swc.dtMs ?? 0]);
          matchDistance = win.closestDist;
          method = 'near-miss-anchor';
          boundaryIdx = win.closestIdx;
          boundaryCoords = [stopLat, stopLng];
          cursor = win.closestIdx + 1;
        } else if (win.timePriorityIdx !== null) {
          // Time-priority: no crumb within 50m/±2min, but a crumb exists within
          // ±10min of delivery time. Cut the leg up to that crumb; append stop
          // coords as the anchor if it's >50m away (GPS drifted past the stop).
          pts = masterPoints.slice(cursor, win.timePriorityIdx + 1).map((p) => [p[0], p[1], p[2] || 0]);
          if (s === 0 && homePrepend) pts.unshift(homePrepend);
          const tpDist = haversineMeters(stopLat, stopLng, masterPoints[win.timePriorityIdx][0], masterPoints[win.timePriorityIdx][1]);
          if (tpDist > MATCH_RADIUS_M) pts.push([stopLat, stopLng, swc.arrMs ?? swc.dtMs ?? 0]);
          matchDistance = tpDist;
          method = 'time-priority';
          boundaryIdx = win.timePriorityIdx;
          boundaryCoords = tpDist > MATCH_RADIUS_M ? [stopLat, stopLng] : [masterPoints[win.timePriorityIdx][0], masterPoints[win.timePriorityIdx][1]];
          cursor = win.timePriorityIdx + 1;
        } else if (swc.dtMs != null) {
          // Unbounded time-priority fallback: the bounded window (cut at the next
          // stop's drive-by) had no qualifier, near-miss, or ±10min crumb. Scan
          // the ENTIRE remaining trail for the crumb closest in time to the
          // delivery — the driver was at the stop then, so that crumb is the
          // correct leg boundary even though it sits outside the drive-by window.
          let ubIdx = -1, ubDelta = Infinity;
          for (let i = cursor; i < masterPoints.length; i++) {
            const dt = masterPoints[i][2] || 0;
            if (dt <= 0) continue;
            const delta = Math.abs(dt - swc.dtMs);
            if (delta < ubDelta) { ubDelta = delta; ubIdx = i; }
          }
          if (ubIdx !== -1) {
            pts = masterPoints.slice(cursor, ubIdx + 1).map((p) => [p[0], p[1], p[2] || 0]);
            if (s === 0 && homePrepend) pts.unshift(homePrepend);
            const ubDist = haversineMeters(stopLat, stopLng, masterPoints[ubIdx][0], masterPoints[ubIdx][1]);
            if (ubDist > MATCH_RADIUS_M) pts.push([stopLat, stopLng, swc.arrMs ?? swc.dtMs ?? 0]);
            matchDistance = ubDist;
            method = 'time-priority-unbounded';
            boundaryIdx = ubIdx;
            boundaryCoords = ubDist > MATCH_RADIUS_M ? [stopLat, stopLng] : [masterPoints[ubIdx][0], masterPoints[ubIdx][1]];
            cursor = ubIdx + 1;
          } else {
            // No timestamped crumb anywhere — genuine straight line.
            // ORIGIN RULE (owner report Nov 24 2026): the leg starts at the crumb
            // immediately AFTER the previous stop's end crumb, never at the
            // previous stop's coords. Using boundaryCoords here made the origin a
            // synthetic point (timestamp 0) sitting on the old stop instead of the
            // real crumb the driver recorded next.
            const anchor = (cursor < masterPoints.length)
              ? [masterPoints[cursor][0], masterPoints[cursor][1], masterPoints[cursor][2] || 0]
              : (boundaryCoords
                ? [boundaryCoords[0], boundaryCoords[1], 0]
                : (s === 0 && homePrepend
                  ? [homePrepend[0], homePrepend[1], homePrepend[2]]
                  : [stopLat, stopLng, 0]));
            pts = [anchor, [stopLat, stopLng, swc.arrMs ?? swc.dtMs ?? 0]];
            matchDistance = win.closestDist;
            method = 'far-miss-synthetic';
            synthetic = true;
            cursor = cursor + 1;
            boundaryIdx = cursor - 1;
            boundaryCoords = [stopLat, stopLng];
          }
        } else {
          // No delivery time — no time anchor, genuine straight 2-point line.
          // Same ORIGIN RULE as above: the first point is the crumb right after
          // the previous stop's end crumb (pickups and time-less stops hit this
          // branch, which is why their legs started on the previous stop's pin).
          const anchor = (cursor < masterPoints.length)
            ? [masterPoints[cursor][0], masterPoints[cursor][1], masterPoints[cursor][2] || 0]
            : (boundaryCoords
              ? [boundaryCoords[0], boundaryCoords[1], 0]
              : (s === 0 && homePrepend
                ? [homePrepend[0], homePrepend[1], homePrepend[2]]
                : [stopLat, stopLng, 0]));
          pts = [anchor, [stopLat, stopLng, swc.arrMs ?? swc.dtMs ?? 0]];
          matchDistance = win.closestDist;
          method = 'far-miss-synthetic';
          synthetic = true;
          cursor = cursor + 1;
          boundaryIdx = cursor - 1;
          boundaryCoords = [stopLat, stopLng];
        }

        segments.push({ delivery: swc.delivery, stopOrder, points: pts, pointCount: pts.length, matchDistance, method, synthetic });
      }
    }

    const syntheticCount = segments.filter(s => s.synthetic).length;
    console.log(`🍞 [consolidateBreadcrumbSegment] Sliced ${segments.length} segments (${syntheticCount} synthetic): ${segments.map(s => `#${s.stopOrder}:${s.pointCount}pts:${s.method}`).join(', ')}`);

    // ── PREVIEW MODE ─────────────────────────────────────────────────────────
    if (preview_only) {
      const existingSegs = await base44.asServiceRole.entities.DeliveryBreadcrumbs.filter({
        driver_id,
        delivery_date,
      }).catch(() => []);
      const currentByStop = new Map();
      for (const rec of (existingSegs || [])) {
        if (rec && rec.stop_order != null && rec.stop_order !== -1) {
          currentByStop.set(Number(rec.stop_order), rec.point_count ?? 0);
        }
      }
      const preview = segments.map((seg) => {
        const so = Number(seg.delivery.stop_order);
        return {
          stop_order: so,
          delivery_id: seg.delivery.delivery_id || seg.delivery.id,
          projected_point_count: seg.pointCount,
          current_point_count: currentByStop.has(so) ? currentByStop.get(so) : null,
          match_distance_m: Math.round(seg.matchDistance),
          method: seg.method,
        };
      });
      return Response.json({
        success: true,
        preview_only: true,
        driver_id,
        delivery_date,
        master_point_count: masterPoints.length,
        segments: preview,
      });
    }

    // ── 7. Save each segment to DeliveryBreadcrumbs ────────────────────────────
    let existingSegments;
    try {
      existingSegments = await base44.asServiceRole.entities.DeliveryBreadcrumbs.filter({
        driver_id,
        delivery_date
      });
    } catch (e) {
      // Oct 15 2026: a failed read used to fall through to [] and every segment
      // then took the CREATE branch — duplicating the whole route (owner report).
      // Abort instead: the caller can retry once the read succeeds.
      return Response.json({ error: 'Failed to read existing breadcrumb records — aborting to avoid duplicates: ' + (e?.message || e) }, { status: 503 });
    }

    // Two indexes: linked_delivery_id (stable, preferred) and stop_order
    // (legacy fallback for records sealed before linked_delivery_id existed).
    // A segment keeps following its delivery even after a repairStopOrders
    // renumber — only legacy un-migrated records can still be mismatched.
    //
    // DUPLICATE RULE (owner report, Oct 17 2026 — "many duplicate snipped
    // crumbs in the Route Viewer"): records are deduped PER (driver, date,
    // stop_order), NOT per namespaced key. The old code keyed linked records
    // as `d:<delivery_id>` and legacy ones as `s:<stop_order>`, so a linked
    // record and a legacy record for the SAME stop never collided — the
    // legacy twin (created by the client breadcrumb flush, which doesn't set
    // linked_delivery_id) survived forever as a visible duplicate. Now: group
    // by stop_order, keep exactly ONE best record per stop (linked id wins,
    // then saved_to_route, then newest updated_date), delete the rest.
    const duplicateCrumbIds = [];
    const byStopOrder = new Map(); // stop_order -> best record
    for (const rec of (existingSegments || [])) {
      if (rec.stop_order === -1) continue;
      const so = Number(rec.stop_order);
      const prev = byStopOrder.get(so);
      if (!prev) { byStopOrder.set(so, rec); continue; }
      const rank = (r) => (r.linked_delivery_id ? 2 : 0) + (r.saved_to_route === true ? 1 : 0);
      const prevRank = rank(prev), recRank = rank(rec);
      let keep, drop;
      if (prevRank !== recRank) { keep = prevRank > recRank ? prev : rec; drop = prevRank > recRank ? rec : prev; }
      else { keep = String(prev.updated_date || '') >= String(rec.updated_date || '') ? prev : rec; drop = keep === prev ? rec : prev; }
      byStopOrder.set(so, keep);
      duplicateCrumbIds.push(drop.id);
    }
    const existingByDeliveryId = new Map();
    const existingByStopOrder = new Map();
    for (const rec of byStopOrder.values()) {
      if (rec.linked_delivery_id) existingByDeliveryId.set(rec.linked_delivery_id, rec);
      else existingByStopOrder.set(Number(rec.stop_order), rec);
    }

    for (const dupId of duplicateCrumbIds) {
      console.log(`🗑️ [consolidateBreadcrumbSegment] Deleting duplicate breadcrumb record ${dupId}`);
      await base44.asServiceRole.entities.DeliveryBreadcrumbs.delete(dupId).catch(() => null);
    }

    const results = [];

    for (const seg of segments) {
      const stopOrder = Number(seg.delivery.stop_order);

      if (explicitlySelected && !selectedSet.has(stopOrder)) {
        continue;
      }

      const segCoords = seg.points.map(p => [p[0], p[1]]);
      const segEncoded = encodePolyline(segCoords);
      const segTimestamps = seg.points.map(p => p[2]).join(',');

      let segTransportMode = 'driving';
      if (seg.delivery.is_cycling_marker) {
        const notes = String(seg.delivery.delivery_notes || '').toLowerCase();
        if (notes.includes('end')) {
          segTransportMode = 'cycling';
        }
      } else if (String(seg.delivery.transport_mode || '').toLowerCase() === 'cycling') {
        segTransportMode = 'cycling';
      }

      // Prefer the stable linked_delivery_id match — this is what makes a
      // sealed leg follow its delivery after a stop_order renumber instead of
      // being orphaned (deleted below) or silently detached from its stop.
      const existing = existingByDeliveryId.get(seg.delivery.id) || existingByStopOrder.get(stopOrder);

      const preserveSavedToRoute = (explicitlySelected || force_replace) && existing?.saved_to_route === true;

      const payload = {
        driver_id,
        delivery_date,
        stop_order: stopOrder,
        linked_delivery_id: seg.delivery.id,
        encoded_polyline: segEncoded,
        timestamps: segTimestamps,
        transport_mode: segTransportMode,
        point_count: seg.pointCount,
        saved_to_route: preserveSavedToRoute ? true : false,
      };

      if (existing?.id) {
        existingByDeliveryId.delete(seg.delivery.id);
        existingByStopOrder.delete(Number(existing.stop_order));
        if (!explicitlySelected && !force_replace && existing.saved_to_route === true) {
          console.log(`⏭️ [consolidateBreadcrumbSegment] Skipping stop #${stopOrder} — already saved_to_route`);
          // Re-stamp stop_order + linked_delivery_id even while skipping the
          // polyline itself, so a sealed leg that drifted to a NEW stop_order
          // (repairStopOrders ran after it was sealed) is re-anchored to the
          // correct current number instead of staying stuck at its old one.
          if (Number(existing.stop_order) !== stopOrder || !existing.linked_delivery_id) {
            await base44.asServiceRole.entities.DeliveryBreadcrumbs.update(existing.id, {
              stop_order: stopOrder,
              linked_delivery_id: seg.delivery.id,
            }).catch(() => null);
          }
          results.push({
            stop_order: stopOrder,
            delivery_id: seg.delivery.delivery_id || seg.delivery.id,
            point_count: existing.point_count || 0,
            match_distance_m: Math.round(seg.matchDistance),
            has_polyline: !!existing.encoded_polyline,
            skipped: true,
          });
          continue;
        }
        await base44.asServiceRole.entities.DeliveryBreadcrumbs.update(existing.id, payload);
      } else {
        await base44.asServiceRole.entities.DeliveryBreadcrumbs.create(payload);
      }

      results.push({
        stop_order: stopOrder,
        delivery_id: seg.delivery.delivery_id || seg.delivery.id,
        point_count: seg.pointCount,
        match_distance_m: Math.round(seg.matchDistance),
        method: seg.method,
        has_polyline: !!segEncoded,
      });
    }

    // ── 8. Clean up orphaned segments for stops that no longer exist ──────────
    // Both maps had every CLAIMED record removed above (by delivery or by
    // stop_order) — anything left here belongs to no current terminal stop
    // under either key, so it's a genuine orphan (delivery deleted/cancelled).
    if (!explicitlySelected) {
      for (const [, rec] of existingByDeliveryId) {
        console.log(`🗑️ [consolidateBreadcrumbSegment] Deleting orphaned segment for linked_delivery_id=${rec.linked_delivery_id}`);
        await base44.asServiceRole.entities.DeliveryBreadcrumbs.delete(rec.id).catch(() => null);
      }
      const validStopOrders = new Set(stops.map(d => Number(d.stop_order)));
      for (const [stopOrder, rec] of existingByStopOrder) {
        if (!validStopOrders.has(stopOrder)) {
          console.log(`🗑️ [consolidateBreadcrumbSegment] Deleting orphaned segment for stop_order=${stopOrder}`);
          await base44.asServiceRole.entities.DeliveryBreadcrumbs.delete(rec.id).catch(() => null);
        }
      }
    }

    // ── POST-SAVE DEDUPE SWEEP (Oct 15 2026) ──────────────────────────────────
    // Owner report: resnip duplicated stops that already had a record (same
    // route, identical point counts). The pre-save index keys by
    // linked_delivery_id OR stop_order, so a legacy record without a linked id
    // can coexist with a newer one that has it, and concurrent resnips can
    // race the fetch. Sweep all per-stop records for this route, keep ONE per
    // effective key (prefer saved_to_route, then newest), delete the rest.
    let dupes_deleted = 0;
    try {
      const sweep = await base44.asServiceRole.entities.DeliveryBreadcrumbs.filter({
        driver_id, delivery_date
      });
      const byKey = new Map();
      const toDelete = [];
      for (const rec of (sweep || [])) {
        if (rec?.stop_order == null || Number(rec.stop_order) === -1) continue;
        const key = rec.linked_delivery_id ? `d:${rec.linked_delivery_id}` : `s:${Number(rec.stop_order)}`;
        const cur = byKey.get(key);
        if (!cur) { byKey.set(key, rec); continue; }
        const better = (a, b) => {
          if ((a.saved_to_route === true) !== (b.saved_to_route === true)) return a.saved_to_route === true ? a : b;
          return (Date.parse(a.updated_date || 0) >= Date.parse(b.updated_date || 0)) ? a : b;
        };
        const winner = better(cur, rec);
        const loser = winner === cur ? rec : cur;
        toDelete.push(loser.id);
        byKey.set(key, winner);
      }
      for (const id of toDelete) {
        await base44.asServiceRole.entities.DeliveryBreadcrumbs.delete(id).catch(() => null);
        dupes_deleted += 1;
      }
      if (toDelete.length) console.log(`🧹 [consolidateBreadcrumbSegment] Dedupe sweep deleted ${toDelete.length} duplicate segment(s) for driver=${driver_id}, date=${delivery_date}`);
    } catch (e) {
      console.warn('[consolidateBreadcrumbSegment] dedupe sweep failed (non-fatal):', e?.message || e);
    }

    console.log(`✅ [consolidateBreadcrumbSegment] Home-anchored slicing complete: ${results.length} segments saved, dupes_deleted=${dupes_deleted}, driver=${driver_id}, date=${delivery_date}`);

    return Response.json({
      success: true,
      segments: results,
      total_segments: results.length,
      master_point_count: masterPoints.length,
      unresolved_stops: stopsWithoutCoords.length,
      dupes_deleted,
      driver_id,
      delivery_date,
    });

  } catch (error) {
    console.error('❌ [consolidateBreadcrumbSegment] Error:', error?.message || error);
    return Response.json({ error: error?.message || 'Unknown error' }, { status: 500 });
  }
}

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    const body = await req.json().catch(() => ({}));

    // CYCLE mode — scheduled-workflow invocation (service context, no user
    // session; same service-role pattern as purgeOldBreadcrumbs). Discovers
    // every driver-date with a master trail for today + yesterday (Edmonton)
    // and runs the FULL home-anchored walk once per pair. This moves the
    // per-stop-finish slicing work OFF the driver devices: the phone only
    // force-flushes its master trail; the server slices within 5 minutes.
    // Cycle trigger: any invocation without a driver_id+delivery_date pair —
    // explicit mode 'cycle' OR a body-less call. Production observation: the
    // scheduled workflow's invoke arrives with an EMPTY body AND carries a user
    // session, so neither mode nor auth state can identify it; the only stable
    // signature is "no specific route requested". Legitimate client calls
    // (scissors button / Route Viewer) always carry driver_id+delivery_date.
    const isCycleTrigger = !body?.driver_id || !body?.delivery_date;
    if (isCycleTrigger) {
      const { targets, recentCompleted } = await discoverSliceTargets(base44);
      const outcomes = [];
      for (const t of targets) {
        try {
          const r = await handleSingle(base44, { driver_id: t.driver_id, delivery_date: t.delivery_date, mode: 'full' });
          const data = await r.json().catch(() => ({}));
          outcomes.push({ driver_id: t.driver_id, delivery_date: t.delivery_date, success: data?.success === true, segments: data?.total_segments ?? 0 });
        } catch (e) {
          outcomes.push({ driver_id: t.driver_id, delivery_date: t.delivery_date, success: false, error: e?.message || String(e) });
        }
      }
      // Payroll freshness: rebuild the affected PayrollSummary month records so
      // the payroll page's summary-first path serves data that includes this
      // completion. Failures never break the slicing result.
      let payrollSync = null;
      try {
        payrollSync = await syncPayrollMonthSnapshots(base44, recentCompleted);
      } catch (e) {
        payrollSync = [{ success: false, error: e?.message || String(e) }];
      }
      return Response.json({ success: true, mode: 'cycle', targets: targets.length, outcomes, payroll_sync: payrollSync, payroll_mode: 'incremental' });
    }

    // Direct invocation (client scissors / admin tools) — requires a user session.
    if (!user) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }
    return await handleSingle(base44, body);
  } catch (error) {
    console.error('❌ [consolidateBreadcrumbSegment] Error:', error?.message || error);
    return Response.json({ error: error?.message || 'Unknown error' }, { status: 500 });
  }
});