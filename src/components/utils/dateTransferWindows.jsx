/**
 * dateTransferWindows
 *
 * OWNER RULE (Nov 25 2026): "when a delivery is transferred between different
 * dates, when it's assigned to the new date the patient time windows must be
 * respected and repopulated into the delivery time windows, regardless of
 * whatever times are currently set. If there is no patient time window then the
 * delivery time start is set to 5 minutes after the first stop of that driver's
 * route on that date, or 5 minutes after any assigned pickups for that patient's
 * store on that date."
 *
 * So a date move IGNORES the record's existing delivery_time_start/end:
 *   1. patient.time_window_start (and end, when set) win outright
 *   2. otherwise first stop of the driver's route that date + 5 min
 *   3. otherwise that store's assigned pickup for that date + 5 min
 *   4. when both 2 and 3 exist the LATER of the two wins, so the stop never
 *      lands before the pickup it rides with
 *   5. nothing to go on → leave the window blank (Accept All stamps now + 5)
 *
 * A move to a different DRIVER on the same date is not a date transfer and is
 * left alone (the optimizer re-times those).
 */

import { offlineDB } from './offlineDatabase';
import { addMinutesToTime } from '@/components/dashboard/DashboardHelpers';

const norm = (v) => String(v || '').trim().slice(0, 5);
const dayOf = (v) => String(v || '').slice(0, 10);
const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'returned']);

/** True when this update really moves the stop onto a different calendar day. */
export function hasDateChange(existing, updates) {
  const nextDate = dayOf(updates?.delivery_date);
  if (!nextDate) return false;
  const prevDate = dayOf(existing?.delivery_date);
  if (!prevDate) return false;
  return nextDate !== prevDate;
}

const minutesOf = (t) => {
  const v = norm(t);
  if (!v) return null;
  const [h, m] = v.split(':').map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
  return h * 60 + m;
};

/** Pick the LATER of two 'HH:MM' strings (either may be null). */
const laterOf = (a, b) => {
  const am = minutesOf(a);
  const bm = minutesOf(b);
  if (am == null) return b || null;
  if (bm == null) return a || null;
  return am >= bm ? a : b;
};

const stopStartOf = (stop) => norm(stop?.delivery_time_start || stop?.delivery_time_eta || stop?.estimated_arrival) || null;

/**
 * Resolve the window a stop should carry on its NEW date.
 * Returns a partial update object, or null when nothing could be resolved.
 */
export async function applyDateTransferWindows({ existing, updates }) {
  if (!updates) return null;
  if (!hasDateChange(existing, updates)) return null;

  const merged = { ...(existing || {}), ...updates };
  const newDate = dayOf(merged.delivery_date);

  // ── OWNER RULE (Dec 16 2026) — SUPERSEDES THE BLANK-WINDOW RULE ──────────
  // "make sure ... the transferred stop ... gets a delivery start time of 5
  // minutes after the assigned driver's first pickup."
  // The Nov 25/26 rules blanked the window on every date change, which is why a
  // moved stop landed with no time at all and then had its refilled window wiped
  // again by two separate gates. Now the start is derived once, here, from the
  // assigned driver's FIRST pickup on the target date.
  // A start the transfer placement already resolved is never overwritten.
  if (norm(merged.delivery_time_start)) return null;

  let dayRows = [];
  try {
    dayRows = (await offlineDB.getByDate(offlineDB.STORES.DELIVERIES, newDate)) || [];
  } catch (_) { dayRows = []; }

  const assignedDriver = String(merged.driver_id || '');
  const firstPickup = (dayRows || [])
    .filter((d) => d
      && !d.patient_id
      && !d.is_cycling_marker
      && dayOf(d.delivery_date) === newDate
      && String(d.driver_id || '') === assignedDriver
      && !TERMINAL.has(String(d.status || '').toLowerCase()))
    .map((d) => ({ start: stopStartOf(d), order: Number(d.stop_order) || 9999 }))
    .filter((d) => d.start)
    .sort((a, b) => (a.order - b.order) || ((minutesOf(a.start) ?? 0) - (minutesOf(b.start) ?? 0)))[0];

  if (firstPickup?.start) {
    const startTime = addMinutesToTime(firstPickup.start, 5);
    if (startTime) {
      return {
        delivery_time_start: startTime,
        delivery_time_end: '',
        delivery_time_eta: '',
        time_window_start: '',
        time_window_end: '',
      };
    }
  }

  // No pickup to anchor on: leave the window blank so the optimizer is free.
  if (!merged.delivery_time_start && !merged.delivery_time_end && !merged.delivery_time_eta) return null;
  return {
    delivery_time_start: '',
    delivery_time_end: '',
    delivery_time_eta: '',
    time_window_start: '',
    time_window_end: '',
  };

}

export default applyDateTransferWindows;
