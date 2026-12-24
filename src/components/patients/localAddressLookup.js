/**
 * Local-first address lookup for a patient created from a scanned label.
 *
 * OWNER SPEC (Dec 24 2026): "will be label scanner address lookup for a new
 * patient check existing database first before hitting the Google API just like
 * it does when we type it in. So that it finds a relatively similar address
 * matching the new patient it should use those coordinates and distance if
 * they're from the same store if they're from a different store but same address
 * use the same coordinates but then Google search the distance."
 *
 * The typed-in address field already consults the saved patients through
 * GoogleAddressAutocomplete's localSearch, but that needs a row to be TAPPED. A
 * scanned label has nobody to tap it, so the scan path used to go straight to
 * Google even when the exact address was already saved on the device.
 *
 * Matching is on the address itself, not on the patient: two people in the same
 * building share a pickup point, which is the whole reason to reuse the
 * coordinates. A different house number is never a match, however similar the
 * street name reads.
 *
 * Pure on purpose: no React and no network, so the rule can be tested directly.
 */

const STREET_TYPE_WORDS =
  /\b(street|st|avenue|ave|av|boulevard|blvd|drive|dr|road|rd|lane|ln|court|ct|place|pl|terrace|ter|trail|trl|way|crescent|cres|close|gate|parkway|pkwy|highway|hwy|northwest|nw|northeast|ne|southwest|sw|southeast|se|north|south|east|west)\b\.?/g;

// Labels print the street type glued to its number ("87AVE", "199ST"), and the
// letter that belongs to the street name goes with it ("190AST" for 190A St).
const splitGluedStreetType = (t) =>
  t.replace(
    /(\d[a-z]?)(street|st|avenue|ave|road|rd|drive|dr|boulevard|blvd|lane|ln|court|ct|place|pl|terrace|ter|trail|trl|crescent|cres|parkway|pkwy|way)\b/gi,
    '$1 $2'
  );

/** "5158 190A Street NW" -> "5158 190a" */
export const normalizeStreet = (address) =>
  splitGluedStreetType(String(address || '').toLowerCase())
    .replace(STREET_TYPE_WORDS, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** The house number, ignoring a leading unit ("217-4635 199 Street" -> "4635"). */
export const houseNumber = (address) => {
  const a = String(address || '').toLowerCase();
  const unitted = a.match(/\b\d{1,5}\s*[-–]\s*(\d{1,6})\b/);
  if (unitted) return unitted[1];
  const plain = a.match(/\b(\d{1,6})\b/);
  return plain ? plain[1] : '';
};

const editDistance = (a, b) => {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
};

const similarity = (a, b) => {
  const x = (a || '').trim();
  const y = (b || '').trim();
  if (!x || !y) return 0;
  return 1 - editDistance(x, y) / Math.max(x.length, y.length);
};

// Everything after the house number, so the number is never allowed to carry a
// match on its own and a leading unit ("217-4635 199 Street") drops away.
const streetOnly = (address) => {
  const num = houseNumber(address);
  const norm = normalizeStreet(address);
  if (!num) return norm;
  const idx = norm.indexOf(num);
  if (idx < 0) return norm;
  return norm.slice(idx + num.length).replace(/\s+/g, ' ').trim();
};

export const MIN_STREET_SIMILARITY = 0.75;

/**
 * Find a saved patient whose address is the same place as `address`.
 *
 * @param {Array<object>} patients       the saved patients already on the device
 * @param {string} address               the address read off the label
 * @param {{storeId?:string|null, excludeIds?:Array<string>}} [opts]
 * @returns {{latitude:number, longitude:number, sameStore:boolean,
 *            storedDistanceKm:number|null, patientName:string|null,
 *            address:string|null, streetSimilarity:number}|null}
 */
export function findLocalAddressMatch(patients, address, { storeId = null, excludeIds = [] } = {}) {
  const target = normalizeStreet(address);
  const targetNum = houseNumber(address);
  const targetStreet = streetOnly(address);
  if (!target || !targetNum) return null;

  const excluded = new Set((excludeIds || []).filter(Boolean));
  let best = null;

  for (const p of Array.isArray(patients) ? patients : []) {
    if (!p) continue;
    if (p.id && excluded.has(p.id)) continue;
    const lat = Number(p.latitude ?? p.lat);
    const lng = Number(p.longitude ?? p.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;

    const raw = String(p.address || '');
    const norm = normalizeStreet(raw);
    if (!norm) continue;
    // A different house number is a different place, whatever the street says.
    if (houseNumber(raw) !== targetNum) continue;

    const streetSim = similarity(targetStreet, streetOnly(raw));
    if (streetSim < MIN_STREET_SIMILARITY) continue;

    const sameStore = !!(storeId && p.store_id === storeId);
    const stored = Number(p.distance_from_store);
    const candidate = {
      latitude: lat,
      longitude: lng,
      sameStore,
      storedDistanceKm: Number.isFinite(stored) ? stored : null,
      patientName: p.full_name || p.patient_name || null,
      address: raw || null,
      streetSimilarity: streetSim,
      _score: streetSim + (sameStore ? 1 : 0),
    };
    if (!best || candidate._score > best._score) best = candidate;
  }

  if (!best) return null;
  const { _score, ...match } = best;
  return match;
}
