import { careProsStopName } from './careProsNaming';
export function resolveFailedPatientName({ originalDelivery, originalPatient, patients }) {
  // Resolve patient name: prefer passed originalPatient, then look up from patients array by patient_id,
  // then try extracting from existing notes, then fallback
  const resolvedPatient = originalPatient || (patients && originalDelivery?.patient_id ? patients.find((p) => p && p.id === originalDelivery.patient_id) : null);
  const extractedPatientName = originalDelivery?.delivery_notes?.match(/For:\s*(.+?)(?:\n|$)/)?.[1]?.trim();
  const baseName = [
    resolvedPatient?.full_name,
    originalDelivery?.patient_name,
    extractedPatientName && extractedPatientName !== 'Unknown' ? extractedPatientName : null
  ].find((value) => typeof value === 'string' && value.trim() && value.trim() !== 'Unknown') || resolvedPatient?.full_name || 'Unknown';
  // OWNER RULE (Dec 16 2026): the Return notes follow the CarePros naming rule —
  // the "For: <name>" line (and the "And: <name>" merge line) reads "CP <cp_name>"
  // whenever the failed stop is a Care Pro stop. Resolved here, so the dialog's
  // preview and the written note can never disagree. Never double-prefixed.
  const cpName = careProsStopName({ delivery: originalDelivery, patient: resolvedPatient });
  if (cpName) return cpName;
  if (String(baseName).trim().startsWith('CP ')) return String(baseName).trim();
  return baseName;
}

// ── Return km override (owner spec Nov 4 2026) ───────────────────────────────
// "if the delivery extra kilometer override is blank then we use the patient's
// distance from store otherwise it's the delivery's extra kilometer override
// field". The FAILED delivery's patient is the distance source; the store's
// Return patient only lends its name/phone to the return stop.
export function resolveReturnKmOverride({ originalDelivery, patients, originalPatient }) {
  const deliveryOverride = Number(originalDelivery?.paid_km_override);
  if (Number.isFinite(deliveryOverride) && deliveryOverride > 0) return deliveryOverride;
  const failedPatientId = originalDelivery?.patient_id || null;
  const failedPatient = failedPatientId
    ? ((patients || []).find((p) => p && p.id === failedPatientId)
        || (originalPatient && originalPatient.id === failedPatientId ? originalPatient : null))
    : null;
  const patientKm = Number(failedPatient?.distance_from_store);
  if (Number.isFinite(patientKm) && patientKm > 0) return patientKm;
  return null;
}

// OWNER RULE (Nov 30 2026): a return stop is a store run, not an appointment —
// it must not inherit the FAILED delivery's window (that parked it hours after
// its own pickup). Its floor is 5 minutes after its pickup's window start, so
// it lands right behind the pickup it belongs to.
export function pickupFloorStart(pickupWindowStart, padMinutes = 5) {
  const raw = String(pickupWindowStart || '').trim();
  if (!raw) return null;
  const [h, m] = raw.split(':').map(Number);
  if (!Number.isFinite(h)) return null;
  const total = h * 60 + (Number.isFinite(m) ? m : 0) + padMinutes;
  return `${String(Math.floor(total / 60) % 24).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

export function buildReturnDeliveryData({ originalDelivery, originalPatient, returnPatient, store, routeDate, routeDateDeliveries, finalStoreId, finalAmpm, currentUser, generateUniqueSID, nextTrackingNumber, patients, preferredTravelMode, pickupWindowStart = null, puid: resolvedPuid = null, nowHHMM = null, dmrReturn = false, failedPatientNameOverride = '' }) {
  // OWNER FIX (Nov 30 2026): the CALLER resolves the pickup that exists on the
  // ROUTE DATE. This used to ignore it and take the failed delivery's puid, so a
  // return placed on another day pointed at a pickup from the failed day (the
  // Return twin of the retry's PsY bug).
  const puid = resolvedPuid || originalDelivery?.puid || originalDelivery?.stop_id || null;
  // OWNER DIRECTION (Dec 29 2026): a hospital drop is filed against a
  // placeholder patient, and the real person rides on the "For <name>" line.
  // The caller resolves that patient's own record and passes the name, so the
  // return names the person whose meds came back, not the ward.
  const failedPatientName = String(failedPatientNameOverride || '').trim()
    || resolveFailedPatientName({ originalDelivery, originalPatient, patients });
  // OWNER RULE (Dec 2 2026): the return stop names the patient AND the failed
  // delivery's date on one line — "For: Dianne Bourgeois [Dec 01, 26]" — so the
  // driver can see which day's order this run belongs to. The old raw
  // "From: 2026-12-01" line is gone; the bracketed short date replaces it and
  // matches the stamp wording used everywhere else.
  // OWNER REQUEST (Dec 23 2026): a DMR return (Dead Meds Return, created from a
  // 'DMR Pickup' stop) is written against the store's own DMR patient and says so
  // in its notes, so the driver and the store both see it is a meds return.
  const driverNotes = dmrReturn
    ? `DMR Dropoff for ${failedPatientName}`
    : `For: ${failedPatientName}${returnDateTag(originalDelivery?.delivery_date)}\n(RTN)`;

  // OWNER RULE (Dec 10 2026): today returns never start before now.
  const _returnStart = clampTodayStart(pickupFloorStart(pickupWindowStart), { routeDate, nowHHMM: nowHHMM || null });

  return {
    delivery_id: `DID-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`,
    created_by_app_user_id: currentUser?.id || null,
    dispatcher_id: originalDelivery?.dispatcher_id || null,
    patient_id: returnPatient?.id,
    store_id: finalStoreId,
    driver_id: originalDelivery?.driver_id,
    driver_name: originalDelivery?.driver_name,
    delivery_date: routeDate,
    // OWNER RULE (Nov 30 2026): a return is a store run — its start comes from
    // its OWN pickup (+5), never from the failed delivery's window.
    // OWNER RULE (Dec 10 2026): ...but a return confirmed for TODAY is never
    // stamped earlier than the current time, so clampTodayStart lifts a floor
    // that has already passed up to now.
    delivery_time_start: _returnStart,
    // OWNER RULE (Nov 30 2026, aligned with Retry): the return carries its own
    // ETA = the same pickup floor, so the ladder cannot invent one.
    delivery_time_eta: _returnStart,
    delivery_time_end: null,
    status: 'in_transit',
    delivery_notes: driverNotes,
    patient_name: returnPatient?.full_name,
    patient_phone: returnPatient?.phone || store?.phone || '',
    store_phone: store?.phone || '',
    stop_id: generateUniqueSID(routeDateDeliveries || []),
    puid,
    tracking_number: String(nextTrackingNumber),
    // Owner spec Nov 4 2026: a brand-new return for this store inherits the
    // failed delivery's km override, or the failed patient's distance from
    // store when that override is blank. An existing return stop keeps the
    // LARGER of its own override and this value (handled in the merge path).
    paid_km_override: resolveReturnKmOverride({ originalDelivery, patients, originalPatient: null }),
    // Owner spec Nov 4 2026: fridge and oversized handling follows the item back
    // to the store, so a failed delivery carrying either flag passes it to the
    // return stop (temperature chain + handling both apply on the way back).
    fridge_item: originalDelivery?.fridge_item === true,
    oversized: originalDelivery?.oversized === true,
    ampm_deliveries: finalAmpm,
    transport_mode: (() => {
      // Prefer original delivery's transport_mode, then infer from route's other stops, then driver preference
      if (originalDelivery?.transport_mode) return originalDelivery.transport_mode;
      if (routeDateDeliveries && routeDateDeliveries.length > 0) {
        const modes = routeDateDeliveries.filter((d) => d?.transport_mode).map((d) => d.transport_mode);
        if (modes.length > 0) {
          const counts = modes.reduce((acc, m) => { acc[m] = (acc[m] || 0) + 1; return acc; }, {});
          return Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0];
        }
      }
      return preferredTravelMode || 'driving';
    })()
  };
}

// ── Return-merge helpers ─────────────────────────────────────────────────────
// When a return is requested for a failed delivery, the driver's route may already
// contain an incomplete return stop for the same store (created by an earlier
// failed delivery from that store). Instead of creating a second return stop, the
// new patient's name is appended to the existing return's notes as "And: <name>"
// directly below the original "For: <name>" line.

// "Dec 01, 26" for a delivery_date key, or '' when there is no date. Local to this
// module so the builder stays dependency-free (no circular import with the helpers).
export function returnDateTag(dateKey) {
  const key = String(dateKey || '').slice(0, 10);
  if (!key) return '';
  const d = new Date(`${key}T12:00:00`);
  if (!Number.isFinite(d.getTime())) return '';
  return ` [${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: '2-digit' })}]`;
}

const EDM_DATE_FORMATTER = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Edmonton', year: 'numeric', month: '2-digit', day: '2-digit' });
export const getEdmontonDate = () => {
  const p = EDM_DATE_FORMATTER.formatToParts(new Date());
  return `${p.find(x => x.type === 'year').value}-${p.find(x => x.type === 'month').value}-${p.find(x => x.type === 'day').value}`;
};

const EDM_TIME_FORMATTER = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Edmonton', hour: '2-digit', minute: '2-digit', hour12: false });
export const getEdmontonTime = () => EDM_TIME_FORMATTER.format(new Date());

// OWNER RULE (Dec 10 2026): the pickup floor (+5 on the store's window) is the
// rule for a return placed on ANOTHER day — the Tomorrow button, or the only
// Confirm button when the failed date is already past. It is NOT the rule for a
// return confirmed for TODAY: "if we are confirming a return for today then the
// delivery start time cannot be before the current time." So a today return
// takes the later of its floor and the Edmonton clock; a floor still ahead of
// now keeps winning, and a blank floor becomes now instead of staying blank.
export function clampTodayStart(start, { routeDate = null, nowHHMM = null } = {}) {
  const isToday = String(routeDate || '').slice(0, 10) === getEdmontonDate();
  if (!isToday) return start;
  const now = /^\d{1,2}:\d{2}$/.test(String(nowHHMM || '').trim()) ? String(nowHHMM).trim() : getEdmontonTime();
  const raw = String(start || '').trim();
  if (!/^\d{1,2}:\d{2}$/.test(raw)) return now;
  const [rh, rm] = raw.split(':').map(Number);
  const [nh, nm] = now.split(':').map(Number);
  return (rh * 60 + rm) >= (nh * 60 + nm) ? raw : now;
}

/**
 * Find an existing incomplete return stop for the same store on the driver's route.
 * Match criteria: same driver, same route date, patient_id = the store's return
 * patient record, non-terminal status (still on the route), and not the delivery
 * being returned. Returns the earliest-in-route (lowest stop_order) match, or null.
 */
export function findExistingReturnDelivery({ allDeliveries = [], originalDelivery, returnPatient, routeDate }) {
  if (!returnPatient?.id || !originalDelivery?.driver_id || !routeDate) return null;
  const TERMINAL = new Set(['completed', 'failed', 'cancelled']);
  const candidates = (allDeliveries || []).filter((d) =>
    d
    && d.id !== originalDelivery.id
    && d.patient_id === returnPatient.id
    && d.driver_id === originalDelivery.driver_id
    && d.delivery_date === routeDate
    && !TERMINAL.has(String(d.status || ''))
  );
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => (Number(a.stop_order) || 99999) - (Number(b.stop_order) || 99999));
  return candidates[0];
}

/**
 * Append a returned patient's name to an existing return stop's notes as
 * "And: <name>" on the line directly below the "For:" line (keeping "(RTN)" last).
 * Multiple merges stack additional "And:" lines below the first one.
 */
export function buildMergedReturnNotes(existingNotes, failedPatientName, failedDateKey = null) {
  const notes = String(existingNotes || '').split('\n');
  const name = String(failedPatientName || 'Unknown').trim();
  // OWNER REQUEST (Dec 30 2026): every name a return carries must also carry ITS
  // OWN failed-delivery date, because deleting the return re-opens the failures
  // by store + failure date + the day the return was placed. The "For:" line has
  // always had the date; a merged "And:" line did not, so a merged patient could
  // not be dated. "And: Lisa Kunce [Dec 08, 26]" now matches the For: line.
  const andLine = `And: ${name}${returnDateTag(failedDateKey)}`;

  // Already merged for this patient? Don't duplicate the line (an older, dateless
  // "And: <name>" still counts as already merged).
  if (notes.some((l) => /^\s*And:/i.test(l) && String(l).toLowerCase().includes(name.toLowerCase()))) return notes.join('\n');

  // A DMR return's first line reads 'DMR Dropoff for <name>' (owner request Dec 23 2026).
  const forIdx = notes.findIndex((l) => /^\s*(?:For:|DMR\s+Dropoff\s+for\b)/i.test(l));
  if (forIdx >= 0) {
    // Insert directly below the For: line (or below the last existing And: line).
    let insertAt = forIdx + 1;
    while (insertAt < notes.length && /^\s*And:/i.test(notes[insertAt])) insertAt++;
    notes.splice(insertAt, 0, andLine);
    return notes.join('\n');
  }
  const fromIdx = notes.findIndex((l) => /^\s*From:/i.test(l));
  if (fromIdx >= 0) {
    notes.splice(fromIdx + 1, 0, andLine);
    return notes.join('\n');
  }
  // No recognizable structure — prepend so it's visible.
  notes.unshift(andLine);
  return notes.join('\n');
}
