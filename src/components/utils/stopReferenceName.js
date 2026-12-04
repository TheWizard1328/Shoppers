/**
 * stopReferenceName — name a stop the way its card names it.
 *
 * OWNER REQUEST (Dec 4 2026): the Edit Activity Segments dialog read
 * "Auto on duty · arrival geofence dwell at stop 6b12c4a8f5fded5d2f22bfe4".
 * A duty-status reason must never print a raw id: it has to read the store
 * pickup, the patient, the cycling marker or the inter-store stop name.
 *
 * Two halves:
 *   stopDisplayNameFor(delivery, patient, store)  — sync, pure, the same names
 *     the stop card shows (cycling marker, ISP/ISD, store pickup, patient).
 *   describeStopForReason(delivery)               — async, for the writer, so a
 *     NEW DutyStatusLog row carries the name instead of the id.
 *   resolveStopNamesByIds(ids) + humanizeStopReferences(text, map) — for the
 *     reader, so rows written before this fix (which already hold an id) still
 *     display a name, and fall back to plain words when the stop is gone.
 */
import { base44 } from '@/api/base44Client';
import { offlineDB } from './offlineDatabase';
import { getCyclingMarkerDisplayInfo, getDeliveryTypeFlags } from './deliveryTypeUtils';
import {
  getInterStoreKindOf,
  getInterStoreLocationForRecordSync,
  interStoreKindFromPatientName,
  getAllLocations
} from './interStoreDisplayName';

/** A Base44 record id: 24 lowercase hex characters. */
export const RECORD_ID_RE = /\b[0-9a-f]{24}\b/gi;

/**
 * The name a stop card would show for this delivery record.
 * Cycling marker -> 'Cycling Route Start' / 'Cycling Route End'
 * Inter-store    -> 'InterStore DropOff' / '{Store}(ISP)'
 * Store pickup   -> '{Store} Pickup'
 * Patient        -> the patient's full name
 */
export function stopDisplayNameFor(delivery, patient = null, store = null) {
  if (!delivery) return null;
  const cycling = getCyclingMarkerDisplayInfo(delivery);
  if (cycling.isCyclingMarker) return cycling.cyclingName;
  const kind = getInterStoreKindOf(delivery);
  if (kind) {
    if (kind === 'ISD') return 'InterStore DropOff';
    const loc = getInterStoreLocationForRecordSync(delivery);
    return loc?.store_name ? `${loc.store_name}(ISP)` : 'InterStore PickUp';
  }
  // "(ISP) Pick up from Kingsway" style names typed into the patient field.
  if (interStoreKindFromPatientName(delivery)) {
    const tagged = String(delivery.patient_name || delivery.patientName || '').trim();
    if (tagged) return tagged;
  }
  const flags = getDeliveryTypeFlags(delivery);
  if (flags.isPickup) return `${store?.name || 'Store'} Pickup`;
  const name = patient?.full_name || patient?.name || delivery.patient_name || delivery.patientName;
  if (name) return String(name);
  return 'a stop';
}

// ── Writer side ──────────────────────────────────────────────────────────────
// Patient and store lookups are cached in memory for a few minutes so an arrival
// never re-reads two whole tables on every GPS tick.
const NAME_CACHE_TTL_MS = 5 * 60 * 1000;
let nameCacheAt = 0;
let patientById = new Map();
let storeById = new Map();

async function ensureNameCaches() {
  if (patientById.size && Date.now() - nameCacheAt < NAME_CACHE_TTL_MS) return;
  const [patients, stores] = await Promise.all([
    offlineDB.getAll(offlineDB.STORES.PATIENTS).catch(() => []),
    offlineDB.getAll(offlineDB.STORES.STORES).catch(() => []),
    // Warms the shared inter-store location cache so an ISP stop names its
    // source store ("Meadows(ISP)") instead of the generic label.
    getAllLocations().catch(() => [])
  ]);
  patientById = new Map((patients || []).filter((p) => p?.id).map((p) => [String(p.id), p]));
  storeById = new Map((stores || []).filter((s) => s?.id).map((s) => [String(s.id), s]));
  nameCacheAt = Date.now();
}

/**
 * Resolve a stop record to a printable name for a duty-status reason.
 * Never throws and never returns an id: 'a stop' is the last resort.
 */
export async function describeStopForReason(delivery) {
  if (!delivery) return 'a stop';
  try {
    await ensureNameCaches();
  } catch (_) { /* names are a nicety, never a blocker */ }
  return stopDisplayNameFor(
    delivery,
    patientById.get(String(delivery.patient_id || '')) || null,
    storeById.get(String(delivery.store_id || '')) || null
  ) || 'a stop';
}

// ── Reader side ──────────────────────────────────────────────────────────────
/**
 * id -> stop name. Reads the device mirror first (instant, works offline), then
 * asks the server once for anything the device does not hold. Ids that resolve
 * to nothing (a stop deleted by a later optimization) stay out of the map.
 */
export async function resolveStopNamesByIds(ids) {
  const wanted = new Set((ids || []).filter(Boolean).map((id) => String(id).toLowerCase()));
  const out = new Map();
  if (!wanted.size) return out;

  const [deliveries, patients, stores] = await Promise.all([
    offlineDB.getAll(offlineDB.STORES.DELIVERIES).catch(() => []),
    offlineDB.getAll(offlineDB.STORES.PATIENTS).catch(() => []),
    offlineDB.getAll(offlineDB.STORES.STORES).catch(() => []),
    // Inter-store names need their own cache warm (IDB first, then API).
    getAllLocations().catch(() => [])
  ]);
  const pById = new Map((patients || []).filter((p) => p?.id).map((p) => [String(p.id), p]));
  const sById = new Map((stores || []).filter((s) => s?.id).map((s) => [String(s.id), s]));
  const dById = new Map((deliveries || []).filter((d) => d?.id).map((d) => [String(d.id), d]));

  const nameOf = (d) => stopDisplayNameFor(
    d,
    pById.get(String(d.patient_id || '')) || null,
    sById.get(String(d.store_id || '')) || null
  );

  for (const id of wanted) {
    const d = dById.get(id);
    if (d) {
      const name = nameOf(d);
      if (name) out.set(id, name);
    }
  }

  const missing = [...wanted].filter((id) => !out.has(id));
  if (missing.length) {
    try {
      const rows = await base44.entities.Delivery.filter({ id: { $in: missing.slice(0, 50) } });
      for (const d of rows || []) {
        const name = nameOf(d);
        if (name && d?.id) out.set(String(d.id).toLowerCase(), name);
      }
    } catch (_) { /* offline or denied: keep what the device knew */ }
  }
  return out;
}

/**
 * Replace raw ids inside a reason string with stop names.
 *   'arrival geofence dwell at stop 6b12...' -> 'arrival geofence dwell at Kingsway Pickup'
 * A stop that no longer exists reads as plain words instead of an id, because a
 * duty log must stay readable years later.
 */
export function humanizeStopReferences(text, nameById) {
  if (!text) return text || '';
  const lookup = (id) => {
    const key = String(id).toLowerCase();
    if (!nameById) return null;
    if (typeof nameById.get === 'function') return nameById.get(key) || null;
    return nameById[key] || null;
  };
  return String(text)
    // 'stop <id>', 'store <id>', 'delivery <id>', 'patient <id>'
    .replace(/\b(stop|store|delivery|patient)\s+([0-9a-f]{24})\b/gi, (match, word, id) => {
      const name = lookup(id);
      return name || 'a stop that is no longer on the route';
    })
    // Any other bare id.
    .replace(RECORD_ID_RE, (id) => lookup(id) || 'a removed stop');
}
