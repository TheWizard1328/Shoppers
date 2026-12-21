/**
 * TRANSFERRED-STOP PLACEMENT (owner spec Nov 3 2026)
 *
 * When a delivery moves to another date and/or driver it has to be "fished into"
 * that day's fixed pickup skeleton (home → P1 → P2 → … → Pn). This module
 * gathers the inputs and decides the four things a transfer owns:
 *
 *   1. PUID — a DATE change re-points to the patient's assigned store pickup on
 *      the new date (created first if that day has no pickups yet). A same-date
 *      DRIVER change keeps the current PUID.
 *   2. delivery_time_start — decided by the shared corridor rule in routeRules.js
 *      (09:00 lead, a pickup window + 5, or the tail pickup + 5).
 *   3. delivery_time_end — always cleared; it belongs to the old date's window.
 *   4. Driver note — "Trans [From] to [To] on [Date]" when the driver changes,
 *      "Trans [Driver] [oldDate] to [newDate]" when only the date moves, appended
 *      on a new line when the stop already carries a note (see transferNote.js).
 *
 * The geometry itself lives in routeRules.js (resolveTransferStart) so the client
 * and server engines stay on one rule base. This file only does data plumbing.
 */
import { base44 } from '@/api/base44Client';
import { resolveTransferStart } from '../../../base44/functions/rxServerRouteOptimizer/routeRules.js';
import { buildTransferNoteLine } from './transferNote';

const TERMINAL_STATUSES = ['completed', 'failed', 'cancelled'];
const BOOKED_OFF = '__booked_off__';

const dayOf = (v) => String(v || '').slice(0, 10);

const coordsOf = (row, storesById) => {
  const lat = Number(row?.latitude);
  const lng = Number(row?.longitude);
  if (Number.isFinite(lat) && Number.isFinite(lng) && !(lat === 0 && lng === 0)) return { lat, lng };
  const store = storesById.get(String(row?.store_id || ''));
  const sLat = Number(store?.latitude);
  const sLng = Number(store?.longitude);
  if (Number.isFinite(sLat) && Number.isFinite(sLng) && !(sLat === 0 && sLng === 0)) return { lat: sLat, lng: sLng };
  return null;
};

const driverHome = (drivers, driverId) => {
  const match = (drivers || []).find((d) => d && (
    String(d.id) === String(driverId)
    || String(d.user_id || '') === String(driverId)
  ));
  const lat = Number(match?.home_latitude);
  const lng = Number(match?.home_longitude);
  if (Number.isFinite(lat) && Number.isFinite(lng) && !(lat === 0 && lng === 0)) return { lat, lng };
  return null;
};

const driverLabel = (drivers, driverId, fallbackName) => {
  const match = (drivers || []).find((d) => d && (
    String(d.id) === String(driverId)
    || String(d.user_id || '') === String(driverId)
  ));
  return match?.user_name || match?.full_name || match?.driver_name || fallbackName || '';
};

/** Store + slot pairs this driver is scheduled for on a date (store day-of-week fields). */
const scheduledStoreSlots = (stores, targetDate, targetDriverId, patients = []) => {
  const dow = new Date(`${dayOf(targetDate)}T00:00:00`).getDay();
  const prefix = dow === 6 ? 'saturday' : dow === 0 ? 'sunday' : 'weekday';
  // OWNER RULE (Dec 18 2026): "when the system is generating the default pickups
  // for a driver that it overlooks pickup locations that don't have any patients
  // yet." A store with no patient on file has nothing to collect, so it never
  // earns a default pickup — the driver is not sent to a pharmacy that has no
  // patients. Only applied when the caller actually supplied a patient list: an
  // absent list must never silently wipe a driver's whole pickup skeleton.
  const filterByPatients = Array.isArray(patients) && patients.length > 0;
  const patientStoreIds = new Set(
    (patients || []).map((p) => String(p?.store_id || '')).filter(Boolean),
  );
  const out = [];
  const skippedNoPatients = [];
  for (const store of stores || []) {
    if (!store || !store.id) continue;
    const amId = store[`${prefix}_am_driver_id`];
    const pmId = store[`${prefix}_pm_driver_id`];
    const wantsAm = !!(amId && String(amId) === String(targetDriverId));
    const wantsPm = !!(pmId && String(pmId) === String(targetDriverId));
    if (!wantsAm && !wantsPm) continue;
    if (filterByPatients && !patientStoreIds.has(String(store.id))) {
      skippedNoPatients.push(store.store_name || store.name || store.id);
      continue;
    }
    if (wantsAm) out.push({ store, slot: 'AM' });
    if (wantsPm) out.push({ store, slot: 'PM' });
  }
  if (skippedNoPatients.length) {
    console.log(`[defaultPickups] skipped ${skippedNoPatients.length} pickup location(s) with no patients: ${skippedNoPatients.join(', ')}`);
  }
  return out;
};

/** Existing pickups for the driver + date, in the day's preset order. */
const pickupsForDay = (allDeliveries, targetDate, targetDriverId) => (allDeliveries || [])
  .filter((d) => d
    && !d.patient_id
    && dayOf(d.delivery_date) === dayOf(targetDate)
    && String(d.driver_id || '') === String(targetDriverId)
    && d.driver_id !== BOOKED_OFF
    && !d.is_cycling_marker)
  .sort((a, b) => (Number(a.stop_order) || 9999) - (Number(b.stop_order) || 9999));

/**
 * Every pickup the driver already has on a date, FINISHED ONES INCLUDED
 * (owner report Nov 25 2026: transferring Lothar from yesterday to today
 * recreated all four of his pickups although all four were already completed —
 * "the pickup's status does not matter, as long as they exist").
 *
 * The panel's `allDeliveries` only carries the rows the dashboard is showing, so
 * a completed pickup can be absent from it. This reads the date from the server
 * by driver + date with NO status filter and merges it with the local rows.
 */
const fetchPickupsForDay = async (nextDate, targetDriverId) => {
  try {
    const rows = await base44.entities.Delivery.filter(
      { driver_id: targetDriverId, delivery_date: nextDate },
      '-created_date',
      500,
    );
    return (Array.isArray(rows) ? rows : []).filter((d) => d
      && !d.patient_id
      && d.driver_id !== BOOKED_OFF
      && !d.is_cycling_marker);
  } catch (err) {
    console.warn('[transferPlacement] pickup lookup failed:', err?.message || err);
    return [];
  }
};

const dedupePickups = (rows) => {
  const seen = new Set();
  return (rows || []).filter((d) => {
    const key = String(d.stop_id || d.puid || d.id || '');
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  }).sort((a, b) => (Number(a.stop_order) || 9999) - (Number(b.stop_order) || 9999));
};

/**
 * Creates the driver's default pickups for a date that has none yet.
 * Owner rule: "if I had no stops tomorrow I would need all of my default pickups
 * created first before the stop is transferred."
 */
const createDefaultPickups = async ({ stores, targetDate, targetDriverId, targetDriverName, patients = [] }) => {
  const created = [];
  const pairs = scheduledStoreSlots(stores, targetDate, targetDriverId, patients);
  for (const { store, slot } of pairs) {
    try {
      const res = await base44.functions.invoke('ensurePickupForDelivery', {
        storeId: store.id,
        deliveryDate: dayOf(targetDate),
        driverId: targetDriverId,
        ampmDeliveries: slot,
        allowCreateIfMissing: true,
      });
      const pickup = res?.data?.pickup || null;
      if (pickup) {
        created.push({ ...pickup, ...(pickup.driver_name ? {} : { driver_name: targetDriverName }) });
      }
    } catch (err) {
      console.warn('[transferPlacement] ensurePickupForDelivery failed', store?.name, slot, err?.message || err);
    }
  }
  return created;
};

/**
 * OWNER RULE (Dec 16 2026): "when creating the Return or Retry for Tomorrow and
 * there are no stops we need to make sure that the drivers default pickups for
 * the date are created first."
 *
 * A day that has no stops has no pickup skeleton either, so a return or retry
 * dropped there used to land as a one-stop orphan with no PUID to anchor it.
 * This creates every store+slot the driver is scheduled for that day (the same
 * set a transfer creates) but ONLY when the day has no pickups at all, so a
 * normal day is never touched and nothing is duplicated. Local rows are checked
 * first, then the server, because the dashboard list may only carry the date on
 * screen.
 *
 * Returns { created, existing, createdAny } — callers merge `created` into the
 * destination day's rows so the new stop resolves against the real skeleton.
 */
export async function ensureDefaultPickupsForDay({
  targetDate,
  driverId,
  driverName = '',
  stores = [],
  allDeliveries = [],
  patients = [],
}) {
  const day = dayOf(targetDate);
  if (!day || !driverId) return { created: [], existing: [], createdAny: false };
  const localPickups = pickupsForDay(allDeliveries, day, driverId);
  if (localPickups.length) return { created: [], existing: localPickups, createdAny: false };
  const serverPickups = dedupePickups(await fetchPickupsForDay(day, driverId));
  if (serverPickups.length) return { created: [], existing: serverPickups, createdAny: false };
  const created = await createDefaultPickups({
    stores,
    targetDate: day,
    targetDriverId: driverId,
    targetDriverName: driverName,
    patients,
  });
  console.log(`[defaultPickups] ${day} had no pickups for ${driverName || driverId} — created ${created.length}`);
  return { created, existing: [], createdAny: created.length > 0 };
}

/**
 * Resolves everything a transfer needs. Returns null when there is nothing to
 * decide (no coords, no pickups possible) so the caller keeps its current values.
 */
export async function resolveTransferPlacement({
  delivery,
  targetDate,
  targetDriverId,
  targetDriverName,
  allDeliveries = [],
  stores = [],
  drivers = [],
  patients = [],
  options = null,
  // BULK ONLY (owner spec Nov 3 2026): a bulk move sends several stops to the
  // same target day. `cache` builds that day's pickup skeleton ONCE and lets
  // every stop rank against the same skeleton; `usedStarts` keeps two moved
  // stops off the same clock minute.
  cache = null,
  usedStarts = null,
}) {
  if (!delivery || !targetDate || !targetDriverId) return null;
  const nextDate = dayOf(targetDate);
  const prevDate = dayOf(delivery.delivery_date);
  const dateChanged = nextDate !== prevDate;
  const driverChanged = String(delivery.driver_id || '') !== String(targetDriverId || '');
  if (!dateChanged && !driverChanged) return null;
  if (delivery.is_cycling_marker || !delivery.patient_id) return null;

  const storesById = new Map((stores || []).filter((s) => s?.id).map((s) => [String(s.id), s]));
  const dayKey = `${String(targetDriverId)}::${nextDate}`;

  // ── 1. default pickups for the target day (owner rule Nov 9 2026, part 2) ──
  // "If a delivery is transferred to another driver and they have default
  // pickups for that day that haven't been added to their route yet, the default
  // pickups must be created first, THEN the stop is transferred." The transferred
  // stop itself never gets a new PUID and never gets its own pickup created
  // (part 1): the day's default pickups are what make its route valid.
  // OWNER RULE (Nov 25 2026): "as long as they exist the transferring of stops
  // to another date should not be creating the default stops, only if the date
  // the stops are being moved to has no pickups yet." So the test is whether the
  // DATE has any pickup for this driver at all — not whether a particular
  // store+slot is missing, and never whether those pickups are finished.
  let createdPickups = [];
  let existingPickups = dedupePickups(pickupsForDay(allDeliveries, nextDate, targetDriverId));
  try {
    const serverPickups = await fetchPickupsForDay(nextDate, targetDriverId);
    existingPickups = dedupePickups([...existingPickups, ...serverPickups]);
    // OWNER REPORT (Dec 21 2026): "when a driver transfers a delivery to another
    // driver the transfer is creating a pickup and it should not create a pickup".
    // Both owner rules above are about another DATE (Nov 9: "transferred to
    // another driver and they have default pickups for that day"; Nov 25: "the
    // date the stops are being moved to has no pickups yet"), but the branch ran
    // on a same-date driver move too, so handing one stop to another driver built
    // that driver's whole default pickup skeleton on a route that never asked for
    // it. A same-date transfer keeps the pickup the stop was collected on (see
    // section 2: the PUID never changes), so it creates nothing. Pickups are read
    // either way, because the start-time corridor still needs the skeleton.
    if (!dateChanged) {
      console.log(`[transferPlacement] same-date driver transfer to ${targetDriverName || targetDriverId}: ${existingPickups.length} pickup(s) read, none created`);
    } else if (existingPickups.length === 0) {
      createdPickups = await createDefaultPickups({ stores, targetDate: nextDate, targetDriverId, targetDriverName, patients });
      console.log(`[transferPlacement] created ${createdPickups.length} default pickup(s) for ${targetDriverName || targetDriverId} on ${nextDate} before transferring the stop (the date had none)`);
    } else {
      console.log(`[transferPlacement] ${existingPickups.length} pickup(s) already on ${nextDate} for ${targetDriverName || targetDriverId}; none created`);
    }
  } catch (err) {
    console.warn('[transferPlacement] default pickup pre-creation failed:', err?.message || err);
  }
  // ── 1b. THE MOVED STOP'S OWN STORE+SLOT PICKUP (owner report Dec 16 2026) ──
  // "It did its job of creating his default pickups except it missed the Bonnie
  // Doon PM pickup." The date-level test above only creates pickups when the day
  // has NONE, so a PM stop moved onto a day that already had its AM pickups (or a
  // day whose store schedule does not list this driver for that slot) landed with
  // no pickup of its own store and slot. The moved stop's own pickup is now
  // guaranteed to exist, whatever else the day already has.
  const slotOfStart = (v) => {
    const m = String(v || '').match(/(\d{1,2}):(\d{2})/);
    if (!m) return null;
    return (Number(m[1]) * 60 + Number(m[2])) >= 15 * 60 ? 'PM' : 'AM';
  };
  const movedSlot = slotOfStart(delivery.delivery_time_start) || slotOfStart(delivery.delivery_time_eta);
  // Same owner report: the Bonnie Doon rule is a DATE rule (a PM stop landing on
  // a day that already had its AM pickups). A same-date driver transfer creates
  // nothing, so this stays behind the date test too.
  if (dateChanged && movedSlot && delivery.store_id) {
    const _hasOwn = [...existingPickups, ...createdPickups].some((p) => String(p.store_id || '') === String(delivery.store_id)
      && String(slotOfStart(p.delivery_time_start) || '') === movedSlot);
    if (!_hasOwn) {
      try {
        const res = await base44.functions.invoke('ensurePickupForDelivery', {
          storeId: delivery.store_id,
          deliveryDate: nextDate,
          driverId: targetDriverId,
          ampmDeliveries: movedSlot,
          allowCreateIfMissing: true,
        });
        const pickup = res?.data?.pickup || null;
        if (pickup) {
          createdPickups.push({ ...pickup, ...(pickup.driver_name ? {} : { driver_name: targetDriverName }) });
          console.log(`[transferPlacement] created the missing ${movedSlot} pickup for store ${delivery.store_id} on ${nextDate} for ${targetDriverName || targetDriverId}`);
        }
      } catch (err) {
        console.warn('[transferPlacement] ensurePickupForDelivery (moved stop store/slot) failed:', err?.message || err);
      }
    }
  }

  const skeletonRows = dedupePickups([...existingPickups, ...createdPickups]);
  const skeleton = skeletonRows.map((p, i) => {
    // Coordinates are what the shared corridor rule measures against. The old
    // skeleton carried none, so resolveTransferStart could never have worked
    // even if it had been called (it bails on a pickup without lat/lng).
    const c = coordsOf(p, storesById);
    return {
      stopId: p.stop_id || p.puid || p.id || null,
      start: p.delivery_time_start || '',
      order: Number(p.stop_order) || i + 1,
      storeId: String(p.store_id || ''),
      status: String(p.status || '').toLowerCase(),
      actual: p.actual_delivery_time || p.arrival_time || '',
      lat: c?.lat ?? null,
      lng: c?.lng ?? null,
    };
  });

  // ── 2. PUID never changes (owner rule Nov 9 2026) ─────────────────────────
  // The delivery was already collected, so it keeps the pickup it was collected
  // on. Re-pointing it at the receiving driver's store pickup stranded the stop
  // under a pickup that does not exist on their route.
  const nextPuid = null;

  // ── 3. route origin: home before duty, last-reached stop once running ──────
  const dayStops = (allDeliveries || []).filter((d) => d
    && d.patient_id
    && dayOf(d.delivery_date) === nextDate
    && String(d.driver_id || '') === String(targetDriverId));
  const touched = dayStops
    .filter((d) => d.arrival_time || d.actual_delivery_time)
    .sort((a, b) => String(b.actual_delivery_time || b.arrival_time || '').localeCompare(String(a.actual_delivery_time || a.arrival_time || '')))[0];
  const origin = (touched && coordsOf(touched, storesById)) || driverHome(drivers, targetDriverId);

  // ── 4. the stop's own point ───────────────────────────────────────────────
  const patient = (patients || []).find((p) => p && String(p.id) === String(delivery.patient_id));
  const point = coordsOf({ ...delivery, latitude: delivery.latitude ?? patient?.latitude, longitude: delivery.longitude ?? patient?.longitude }, storesById);
  if (!point) return null;

  // ── 5. start time ──────────────────────────────────────────────────────────
  // OWNER RULE (Nov 25 2026, second pass): on a DATE change the patient's window
  // must NOT be copied onto the start. The start is left BLANK so the new date's
  // optimizer places the stop freely — EXCEPT when the target date is TODAY
  // (Edmonton), where the stop is live right now and the start is pinned to:
  //   1. the patient's own time_window_start, if she has one,
  //   2. else the store pickup's delivery_time_start when that pickup is en route,
  //   3. else the pickup's actual_delivery_time when it is finished,
  //   4. else blank.
  // A same-date driver move keeps the old rule: a past start is preserved,
  // otherwise now + 5.
  const hhmm = (v) => {
    const str = String(v || '').trim();
    const m = str.match(/(\d{1,2}):(\d{1,2})/);
    return m ? `${m[1].padStart(2, '0')}:${m[2].padStart(2, '0')}` : '';
  };
  const existingStart = String(delivery.delivery_time_start || '').slice(0, 16);
  const existingMs = existingStart ? new Date(existingStart.replace(' ', 'T')).getTime() : NaN;
  const placement = { startTime: existingStart };
  let clearStart = false;
  // OWNER RULE (Nov 26 2026, final): ANY move to a different date clears the
  // start — including a move onto TODAY. Only a same-date driver move keeps the
  // stop's own window. (Supersedes the Nov 25 "move to today pins the patient
  // window" rule.)
  // OWNER REPORT (Dec 10 2026): a return moved to tomorrow's route landed as
  // STOP 1 with NO time window, ahead of its own store's 2:00 pickup, even though
  // the pickups for that day already existed. Cause: this module imports the
  // shared corridor rule and documents it as the thing that decides the start,
  // but the code blanked the start on every date change and never called the
  // rule, so the optimizer had nothing to sort the stop by and put it first.
  // The corridor rule (pickup window + 5, the 09:00 home lead, or the tail
  // pickup + 5) now decides it. A rule that finds nothing still leaves it blank,
  // which is the Nov 26 2026 behaviour and keeps the optimizer free.
  // ── OWNER RULE (Dec 16 2026): the transferred stop "gets a delivery start
  // time of 5 minutes after the assigned driver's first pickup." This is the
  // primary rule now; the corridor heuristic below only fills in when the target
  // day has no pickup carrying a start time at all.
  const _addFive = (v) => {
    const m = String(v || '').match(/(\d{1,2}):(\d{2})/);
    if (!m) return '';
    const total = (Number(m[1]) * 60 + Number(m[2]) + 5) % (24 * 60);
    return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
  };
  let firstPickupStart = '';
  if (dateChanged) {
    const firstPickup = (skeleton || [])
      .filter((p) => p && p.start && !TERMINAL_STATUSES.includes(String(p.status || '')))
      .sort((a, b) => ((Number(a.order) || 9999) - (Number(b.order) || 9999)))[0];
    if (firstPickup?.start) firstPickupStart = _addFive(firstPickup.start);
  }

  let corridor = null;
  if (dateChanged && !firstPickupStart) {
    try {
      corridor = resolveTransferStart({ point, origin, skeleton });
    } catch (err) {
      console.warn('[transferPlacement] corridor rule failed:', err?.message || err);
      corridor = null;
    }
  }
  if (dateChanged) {
    if (firstPickupStart) {
      placement.startTime = firstPickupStart;
      clearStart = false;
      console.log(`[transferPlacement] first-pickup rule → start ${firstPickupStart} (assigned driver's first pickup + 5)`);
    } else if (corridor?.startTime) {
      placement.startTime = corridor.startTime;
      clearStart = false;
      console.log(`[transferPlacement] ${corridor.kind} corridor → start ${corridor.startTime} (pickup ${corridor.pickupStopId || 'n/a'})`);
    } else {
      placement.startTime = '';
      clearStart = true;
      console.log('[transferPlacement] corridor found no pickup anchor — start left blank');
    }
  } else if (!Number.isFinite(existingMs) || existingMs > Date.now()) {
    const bumped = new Date(Date.now() + 5 * 60 * 1000);
    placement.startTime = `${String(bumped.getHours()).padStart(2, '0')}:${String(bumped.getMinutes()).padStart(2, '0')}`;
  }

  // Two stops moved to the same day must not share a clock minute.
  let startTime = placement.startTime || '';
  if (startTime && usedStarts) {
    const used = usedStarts.get(dayKey) || new Set();
    let guard = 0;
    while (used.has(startTime) && guard < 24) {
      const [hh, mm] = startTime.split(':').map(Number);
      const bumped = new Date(2000, 0, 1, hh || 0, mm || 0);
      bumped.setMinutes(bumped.getMinutes() + 5);
      startTime = `${String(bumped.getHours()).padStart(2, '0')}:${String(bumped.getMinutes()).padStart(2, '0')}`;
      guard += 1;
    }
    used.add(startTime);
    usedStarts.set(dayKey, used);
  }

  // ── 6. driver note ─────────────────────────────────────────────────────────
  // OWNER SPEC (Dec 20 2026): "Trans Sharuk to Mathew on 2026-12-18" — the words
  // "Delivery" and "Transferred from" are gone and the line now names both sides.
  // Grammar lives in transferNote.js so the patient-portal parser reads exactly
  // what this writes.
  const oldDriverName = delivery.driver_name || driverLabel(drivers, delivery.driver_id, '');
  const toDriverName = driverLabel(drivers, targetDriverId, targetDriverName || '');
  const fromDate = prevDate || dayOf(delivery.created_date);
  const line = buildTransferNoteLine({
    driverChanged,
    oldDriverName,
    toDriverName,
    fromDate,
    nextDate,
  });
  const existingNote = String(delivery.delivery_notes || '').trim();
  const nextNotes = !line
    ? existingNote
    : existingNote && !existingNote.includes(line)
      ? `${existingNote}\n${line}`
      : (existingNote || line);

  return {
    dateChanged,
    driverChanged,
    clearStart,
    puid: nextPuid,
    delivery_time_start: startTime,
    delivery_time_end: '',
    delivery_notes: nextNotes,
    placement: { ...placement, startTime },
    skeleton,
    dayKey,
    origin,
    createdPickups,
  };
}

export default resolveTransferPlacement;
