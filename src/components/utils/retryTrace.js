/**
 * RETRY TRACE (owner request Nov 30 2026)
 *
 * One switch to follow a Retry click through every step: button press, dialog
 * choice, date resolution, pickup/PUID lookup, start floor, tracking number,
 * record creation, stamp write, COD handling, optimization args, the resulting
 * stop order and the ETA each stop ended up with.
 *
 * Uses console.warn (not console.log) because production builds strip
 * console.log/debug but keep warn/error. Filter the console by `RETRY-TRACE`.
 *
 * Turn it off with:  window.__RETRY_TRACE = false
 */
const TRACE_PREFIX = '[RETRY-TRACE]';
const RETURN_PREFIX = '[RETURN-TRACE]';

export function retryTraceEnabled() {
  try {
    if (typeof window !== 'undefined' && window.__RETRY_TRACE === false) return false;
  } catch (_) { /* no window */ }
  return true;
}

export function retryTrace(step, data) {
  if (!retryTraceEnabled()) return;
  try {
    const t = new Date().toLocaleTimeString('en-CA', { hour12: false });
    if (data === undefined) console.warn(`${TRACE_PREFIX} ${t} — ${step}`);
    else console.warn(`${TRACE_PREFIX} ${t} — ${step}`, data);
  } catch (_) { /* never throw from logging */ }
}

/** Compact one-line view of a route row: order, status, start, eta, trk. */
export function retryRowSummary(d) {
  if (!d) return null;
  return {
    id: d.id,
    trk: d.tracking_number,
    sid: d.stop_id,
    puid: d.puid,
    status: d.status,
    stop_order: d.stop_order,
    start: d.delivery_time_start,
    eta: d.delivery_time_eta,
    km: d.travel_dist,
    dur: d.estimated_duration_minutes,
    patient: d.patient_name || (d.patient_id ? d.patient_id : 'PICKUP'),
  };
}

/** Log the whole route in stop_order so a wrong ETA is visible at a glance. */
export function retryTraceRoute(label, rows) {
  if (!retryTraceEnabled()) return;
  try {
    const list = (Array.isArray(rows) ? rows : [])
      .filter(Boolean)
      .slice()
      .sort((a, b) => (Number(a?.stop_order) || 99999) - (Number(b?.stop_order) || 99999));
    retryTrace(`${label} — ${list.length} stop(s)`, list.map(retryRowSummary));
  } catch (_) { /* ignore */ }
}

/** Return-path twin of retryTrace (same switch, its own prefix). */
export function returnTrace(step, data) {
  if (!retryTraceEnabled()) return;
  try {
    const t = new Date().toLocaleTimeString('en-CA', { hour12: false });
    if (data === undefined) console.warn(`${RETURN_PREFIX} ${t} — ${step}`);
    else console.warn(`${RETURN_PREFIX} ${t} — ${step}`, data);
  } catch (_) { /* never throw from logging */ }
}

/** Return-path route dump (same shape as retryTraceRoute). */
export function returnTraceRoute(label, rows) {
  if (!retryTraceEnabled()) return;
  try {
    const list = (Array.isArray(rows) ? rows : [])
      .filter(Boolean).slice()
      .sort((a, b) => (Number(a?.stop_order) || 99999) - (Number(b?.stop_order) || 99999));
    returnTrace(`${label} — ${list.length} stop(s)`, list.map(retryRowSummary));
  } catch (_) { /* ignore */ }
}
