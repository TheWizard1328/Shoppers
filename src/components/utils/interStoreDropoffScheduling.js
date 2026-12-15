// src/components/utils/interStoreDropoffScheduling.js
//
// OWNER SPEC (Dec 15 2026), verbatim:
// "The delivery start time for the interstore drop off would match the delivery
// start time for the originating stores delivery start time window plus 1 minute.
// And if we click the today button the driver notes for the interstore pickup will
// get a note added to it saying to be dropped off later today. If tomorrow button
// is clicked then the note would read will be dropped off tomorrow's date. And the
// interstore drop off driver's notes would get the phrase picked up earlier today
// if the today button was clicked and the driver notes for the interstore drop off
// when tomorrow is clicked will have picked up and the yesterday's date."
//
// So the drop-off confirm offers Today or Tomorrow (mirroring the Retry/Return
// dialogs), and each choice writes TWO notes:
//   • the pickup's driver notes say when the bags go back
//     ("To be dropped off later today" / "To be dropped off Dec 16, 26")
//   • the new drop-off's driver notes say when they were collected
//     ("Picked up earlier today" / "Picked up Dec 15, 26")
// The drop-off's start time is the pickup's own delivery start (the delivery that
// originated at that store) plus one minute, so it keeps the pickup's window
// instead of being stamped "now + 5" like an accept does. The Store row carries no
// delivery window of its own, so the pickup's window is the originating store's
// window; the store fields are still read first if a window is ever added there.

/** Local (device) day key 'YYYY-MM-DD' for a Date plus an offset in days. */
export function localDayKey(value = new Date(), offsetDays = 0) {
  const d = value instanceof Date ? value : new Date(value);
  const base = Number.isFinite(d.getTime()) ? d : new Date();
  const shifted = new Date(base.getFullYear(), base.getMonth(), base.getDate() + offsetDays);
  return `${shifted.getFullYear()}-${String(shifted.getMonth() + 1).padStart(2, '0')}-${String(shifted.getDate()).padStart(2, '0')}`;
}

/** 'today' | 'tomorrow' -> the drop-off's delivery_date key. */
export function dropoffDayKey(choice, now = new Date()) {
  return localDayKey(now, String(choice).toLowerCase() === 'tomorrow' ? 1 : 0);
}

/** Same short stamped date the driver notes already use: "Dec 15, 26". */
export function stampNoteDate(dayKeyOrDate) {
  const raw = dayKeyOrDate instanceof Date ? dayKeyOrDate : null;
  let d = raw;
  if (!d) {
    const key = String(dayKeyOrDate || '').slice(0, 10);
    const [y, m, day] = key.split('-').map(Number);
    d = y && m && day ? new Date(y, m - 1, day, 12, 0, 0) : new Date(dayKeyOrDate);
  }
  if (!Number.isFinite(d.getTime())) return '';
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: '2-digit' });
}

/** 'HH:MM' or 'H:MM' -> minutes since midnight, or null. */
function toMinutes(value) {
  const m = String(value || '').trim().match(/^(\d{1,2}):(\d{2})/);
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (!Number.isFinite(h) || !Number.isFinite(mi) || h > 23 || mi > 59) return null;
  return h * 60 + mi;
}

function fromMinutes(total) {
  const wrapped = ((Math.round(total) % 1440) + 1440) % 1440;
  return `${String(Math.floor(wrapped / 60)).padStart(2, '0')}:${String(wrapped % 60).padStart(2, '0')}`;
}

/** A 'HH:MM' value plus one minute. Returns null when the input is unusable. */
export function addOneMinute(hhmm) {
  const mins = toMinutes(hhmm);
  return mins == null ? null : fromMinutes(mins + 1);
}

/**
 * The drop-off's delivery_time_start: the originating store's delivery start
 * window (the pickup stop's own start) plus one minute. Falls back to a store
 * window if one is ever stored on the Store row, then to now + 5 minutes so a
 * stop can never be created without a start time.
 */
export function resolveDropoffStartTime({ pickup, store, now = new Date() } = {}) {
  const pickupStart = addOneMinute(pickup?.delivery_time_start || pickup?.time_window_start);
  if (pickupStart) return pickupStart;
  const storeStart = addOneMinute(
    store?.delivery_time_start || store?.pickup_time_start || store?.delivery_window_start
  );
  if (storeStart) return storeStart;
  const at = now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date();
  return fromMinutes(at.getHours() * 60 + at.getMinutes() + 5);
}

/** The line added to the PICKUP's driver notes: when the bags go back. */
export function buildPickupScheduledNote(dropoffKey, pickupKey) {
  const target = String(dropoffKey || '').slice(0, 10);
  const origin = String(pickupKey || '').slice(0, 10);
  if (!target || !origin || target === origin) return 'To be dropped off later today';
  return `To be dropped off ${stampNoteDate(target)}`;
}

/** The line added to the new DROP-OFF's driver notes: when they were collected. */
export function buildDropoffPickedUpNote(dropoffKey, pickupKey) {
  const target = String(dropoffKey || '').slice(0, 10);
  const origin = String(pickupKey || '').slice(0, 10);
  if (!target || !origin || target === origin) return 'Picked up earlier today';
  return `Picked up ${stampNoteDate(origin)}`;
}

/** Append one note line, never twice. */
export function appendNoteLine(existingNotes, line) {
  const base = String(existingNotes || '').trim();
  const text = String(line || '').trim();
  if (!text) return base;
  if (base.includes(text)) return base;
  return base ? `${base}\n${text}` : text;
}
