// ─── Which store is this device standing at? (owner report Dec 11 2026) ───────
// "the store filter on the Add New Patient form is still not auto populating based
// on the same store filter rules as the Add to Route form. I had to manually select
// the store even though I am at Hamptons yet the Add To Route form is working for
// the patient sort."
//
// Add to Route already resolves a store: the selected driver's next stop when that
// is a pickup, otherwise a 150 m radius match against store coordinates. The gap was
// TIMING. The radius match could only start from the live tracker's cache, and when
// that cache was empty the form fell back to one navigator.geolocation call with a
// 6 s timeout. A driver who opens the form and types an address in a few seconds
// reaches "Add New Patient" BEFORE that call returns, so the store the form had
// resolved a moment later never reached the dialog, which had already mounted blank.
//
// These helpers give both forms the same synchronous evidence, so the store is known
// on the very first frame: the last position the tracker uploaded onto the AppUser
// (current_latitude / current_longitude, stamped location_updated_at) matched to a
// store inside the same 150 m radius. No fix, no store, exactly as the owner ruled:
// a store is never guessed.

export const STORE_MATCH_RADIUS_M = 150;
// A parked phone's last uploaded fix is still its real position, so it stays usable
// far longer than a live-tracker cache read, and it matches the 30 minute window the
// live tracker cache now gets. Still bounded: a fix from hours ago at a different
// store must not opt that store in.
export const APP_USER_FIX_MAX_AGE_MS = 30 * 60 * 1000;

const toEpochMs = (value) => {
  if (value === null || value === undefined || value === '') return NaN;
  if (typeof value === 'number') return value;
  const s = String(value);
  // Server timestamps are UTC. A value with no zone marker is UTC, not local time
  // (parsing a bare timestamp as local shifted results by the Edmonton offset).
  const iso = /[zZ]$|[+-]\d{2}:?\d{2}$/.test(s) ? s : `${s}Z`;
  const ms = new Date(iso).getTime();
  return Number.isFinite(ms) ? ms : NaN;
};

/** Haversine distance in kilometres (no external deps, safe to call anywhere). */
export const haversineKm = (lat1, lng1, lat2, lng2) => {
  const a = Number(lat1); const b = Number(lng1); const c = Number(lat2); const d = Number(lng2);
  if (![a, b, c, d].every(Number.isFinite)) return null;
  const R = 6371;
  const dLat = ((c - a) * Math.PI) / 180;
  const dLng = ((d - b) * Math.PI) / 180;
  const s1 = Math.sin(dLat / 2);
  const s2 = Math.sin(dLng / 2);
  const h = s1 * s1 + Math.cos((a * Math.PI) / 180) * Math.cos((c * Math.PI) / 180) * s2 * s2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
};

/**
 * The last position the tracker uploaded for this AppUser, when it is recent enough
 * to describe where the device is right now.
 * @returns {{lat:number, lng:number, ageMs:number, source:string}|null}
 */
export const readAppUserFix = (appUser, maxAgeMs = APP_USER_FIX_MAX_AGE_MS) => {
  if (!appUser) return null;
  const lat = Number(appUser.current_latitude);
  const lng = Number(appUser.current_longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  if (lat === 0 && lng === 0) return null;
  const stamp = toEpochMs(appUser.location_updated_at);
  if (!Number.isFinite(stamp)) return null;
  const ageMs = Date.now() - stamp;
  if (ageMs < 0 || ageMs > maxAgeMs) return null;
  return { lat, lng, ageMs, source: `appuser ${Math.round(ageMs / 60000)} min old` };
};

/**
 * The ONE store inside `radiusM` of the given position, or null.
 * Only a real radius hit counts; nothing is ever guessed or "nearest".
 * @returns {{storeId:string, metres:number, label:string}|null}
 */
export const matchStoreWithinRadius = ({ stores, lat, lng, radiusM = STORE_MATCH_RADIUS_M }) => {
  const latN = Number(lat); const lngN = Number(lng);
  if (!Number.isFinite(latN) || !Number.isFinite(lngN)) return null;
  let best = null;
  let bestM = Infinity;
  (stores || []).forEach((st) => {
    if (!st || st.latitude == null || st.longitude == null) return;
    const km = haversineKm(latN, lngN, Number(st.latitude), Number(st.longitude));
    if (km == null) return;
    const metres = km * 1000;
    if (metres < bestM) { bestM = metres; best = st; }
  });
  if (!best || bestM > radiusM) return null;
  return { storeId: best.id, metres: bestM, label: best.abbreviation || best.name || best.id };
};
