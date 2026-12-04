/**
 * cyclingLocationCache
 *
 * One shared, TTL-cached CyclingLocation.list() per session.
 *
 * WHY (owner report Nov 15 2026): RouteActionButtons re-listed the whole
 * CyclingLocation entity on every dashboard mount, and CyclingMarkerStopCard
 * kept its OWN module-level copy — so each app refresh fired the read again
 * (those were the `CyclingLocation · GET` entries in the RATE LIMIT tooltip)
 * even though the data is a small, rarely-changing location library.
 */

import { useEffect, useState } from 'react';
import { base44 } from '@/api/base44Client';

const TTL_MS = 5 * 60 * 1000;

let cache = null;
let cachedAt = 0;
let inflight = null;

export const getCyclingLocationsCached = async () => {
  if (cache && Date.now() - cachedAt < TTL_MS) return cache;
  if (inflight) return inflight;
  inflight = base44.entities.CyclingLocation.list()
    .then((rows) => {
      cache = rows || [];
      cachedAt = Date.now();
      return cache;
    })
    .catch(() => cache || [])
    .finally(() => { inflight = null; });
  return inflight;
};

/** Keep the shared cache current after a create/update from the form. */
export const invalidateCyclingLocationCache = () => {
  cache = null;
  cachedAt = 0;
};
// ── Marker -> location NAME ──────────────────────────────────────────────────
// OWNER REPORT (Dec 4 2026): the immersive top panel showed a cycling start
// marker as "53.5059°N, 113.6277°W" instead of the place it is, and the marker
// on his screen was Callingwood Flo. A cycling marker is created by picking a
// spot from this library, so its coordinates identify the spot: match them and
// show the saved name. Markers made before cycling_location_name was persisted
// (and any marker moved by hand) resolve here instead of printing numbers.
const MARKER_MATCH_DEG = 0.0005;   // ~50 m, the same tolerance the stop card uses
const MARKER_NEAREST_DEG = 0.0025; // ~275 m, only used when nothing matches closely

/** Name of the saved CyclingLocation a marker sits on, or null. */
export const findCyclingLocationName = (locations, lat, lng) => {
  const la = Number(lat);
  const lo = Number(lng);
  if (!Number.isFinite(la) || !Number.isFinite(lo)) return null;
  const rows = (locations || []).filter((loc) =>
    Number.isFinite(Number(loc?.latitude)) && Number.isFinite(Number(loc?.longitude)));
  if (rows.length === 0) return null;
  const near = rows.find((loc) =>
    Math.abs(Number(loc.latitude) - la) < MARKER_MATCH_DEG &&
    Math.abs(Number(loc.longitude) - lo) < MARKER_MATCH_DEG);
  if (near?.name) return near.name;
  let best = null;
  let bestD = Infinity;
  rows.forEach((loc) => {
    const d = Math.hypot(Number(loc.latitude) - la, Number(loc.longitude) - lo);
    if (d < bestD) { bestD = d; best = loc; }
  });
  if (best?.name && bestD < MARKER_NEAREST_DEG) return best.name;
  return null;
};

/**
 * React hook: the display name of a cycling marker's location.
 * Persisted name first, then the shared CyclingLocation library by GPS.
 */
export const useCyclingLocationName = (delivery) => {
  const saved = delivery?.cycling_location_name || null;
  const lat = delivery?.cycling_latitude;
  const lng = delivery?.cycling_longitude;
  const [name, setName] = useState(saved);
  useEffect(() => {
    if (saved) { setName(saved); return undefined; }
    if (lat == null || lng == null) { setName(null); return undefined; }
    let alive = true;
    getCyclingLocationsCached()
      .then((rows) => { if (alive) setName(findCyclingLocationName(rows, lat, lng)); })
      .catch(() => { if (alive) setName(null); });
    return () => { alive = false; };
  }, [saved, lat, lng]);
  return name;
};
