import { base44 } from "@/api/base44Client";
import { loadFailedRefundMarksMap } from "@/components/square/useSquareBalancesSummary";

// ── SHARED READS FOR THE REFUND BANNER ─────────────────────────────────────
// OWNER REPORT (Dec 21 2026): "why is the app pulling so much data from the
// online DB's and hitting Rate limits when we are supposed to be an offline
// first app ... everything was supposed to be read and write offline first.
// For months now."
//
// Measured cause: DispatcherRefundBanner is mounted in five places at once on the
// dashboard (DashboardView twice, StatsPanel, FABControls, AppSidebar) and every
// instance ran its own load(): two Delivery filters, an AppSettings marks read,
// one Delivery.filter per failed candidate, and up to 40 Patient.get calls. Each
// instance also reloaded on EVERY deliveriesUpdated / appSettingsUpdated /
// squareBalancesChanged event, so one delivery write cost five loads. The editor
// desktop's read log showed the COD refund filter asked 188 times in a single
// minute and the failed filter 79 times.
//
// This module is the single reader: one fetch per TTL shared by all instances,
// one in-flight promise so simultaneous mounts join instead of each fetching,
// and one debounced event subscription in place of fifteen window listeners.
// Nothing here changes what the banner decides, only how often the data behind
// it is asked for. Reads still refresh from the server, but on one schedule for
// the whole app instead of one per mounted copy.

// OWNER REPORT (Dec 22 2026, 11:36): a reload still hit the rate limit. These two
// filters were the loudest repeat in the device log (80 and 78 asks in one minute)
// because the shared copy only stood for 60s and the banner reloads on every
// deliveriesUpdated event. The inputs only change when a delivery fails, a COD is
// refunded, or a refund mark is written - all three call
// invalidateRefundBannerReads/notifyRefundInputsStale - so the standing answer can
// hold for five minutes instead of one.
const INPUTS_TTL_MS = 5 * 60 * 1000;      // one read pair per five minutes, app-wide
const PATIENT_DELIVERY_TTL_MS = 5 * 60 * 1000;
const PATIENT_NAME_TTL_MS = 10 * 60 * 1000;
const EVENT_DEBOUNCE_MS = 2500;           // a burst of writes costs one reload

const inputsCache = { at: 0, data: null, inFlight: null };
const patientDeliveryCache = new Map();   // pid -> { at, list }
const patientNameCache = new Map();       // pid -> { at, name }
const listeners = new Set();
let debounceTimer = null;

const now = () => Date.now();

export function getCachedRefundInputs() {
  return inputsCache.data;
}

/**
 * The failed / refund-requested / marks triple the banner filters.
 * Returns the shared copy unless it is older than the TTL, or `force` is set
 * (used after a refund mark is written, so the badge clears immediately).
 */
export async function getRefundInputs({ force = false } = {}) {
  if (!force && inputsCache.data && now() - inputsCache.at < INPUTS_TTL_MS) {
    return inputsCache.data;
  }
  if (inputsCache.inFlight) return inputsCache.inFlight;
  inputsCache.inFlight = (async () => {
    try {
      const [failed, marks, refundReqs] = await Promise.all([
        base44.entities.Delivery.filter({ status: 'failed' }, '-delivery_date', 200).catch(() => []),
        loadFailedRefundMarksMap().catch(() => ({})),
        base44.entities.Delivery.filter({ cod_refund_requested: true }, '-delivery_date', 200).catch(() => []),
      ]);
      const data = {
        failed: Array.isArray(failed) ? failed : [],
        marks: marks || {},
        refundReqs: Array.isArray(refundReqs) ? refundReqs : [],
      };
      inputsCache.data = data;
      inputsCache.at = now();
      return data;
    } finally {
      inputsCache.inFlight = null;
    }
  })();
  return inputsCache.inFlight;
}

/** A patient's recent deliveries, cached: the retry check asks once per stop. */
export async function getPatientDeliveriesForRefund(patientId, limit = 20) {
  const pid = String(patientId || '');
  if (!pid) return [];
  const hit = patientDeliveryCache.get(pid);
  if (hit && now() - hit.at < PATIENT_DELIVERY_TTL_MS) return hit.list;
  try {
    const list = await base44.entities.Delivery.filter({ patient_id: pid }, '-delivery_date', limit);
    const safe = Array.isArray(list) ? list : [];
    patientDeliveryCache.set(pid, { at: now(), list: safe });
    return safe;
  } catch {
    return hit?.list || [];
  }
}

/** A patient's display name, cached: the banner asked up to 40 times per load. */
export async function getPatientNameForRefund(patientId) {
  const pid = String(patientId || '');
  if (!pid) return '';
  const hit = patientNameCache.get(pid);
  if (hit && now() - hit.at < PATIENT_NAME_TTL_MS) return hit.name;
  try {
    const p = await base44.entities.Patient.get(pid);
    const name = p?.full_name || [p?.first_name, p?.last_name].filter(Boolean).join(' ') || '';
    patientNameCache.set(pid, { at: now(), name });
    return name;
  } catch {
    return hit?.name || '';
  }
}

/** Every mounted banner listens here instead of wiring its own window events. */
export function subscribeRefundRefresh(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function flushRefresh() {
  inputsCache.at = 0;
  patientDeliveryCache.clear();
  listeners.forEach((fn) => {
    try { fn(); } catch { /* a banner failing to repaint must not stop the others */ }
  });
}

/**
 * Something that can change the answer was written. Bursts collapse into one
 * reload, which then shares a single read pair across every mounted banner.
 */
export function notifyRefundInputsStale() {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    flushRefresh();
  }, EVENT_DEBOUNCE_MS);
}

// One subscription for the whole app. Registered once at module load.
if (typeof window !== 'undefined') {
  const bump = () => notifyRefundInputsStale();
  window.addEventListener('deliveriesUpdated', bump);
  window.addEventListener('appSettingsUpdated', bump);
  window.addEventListener('squareBalancesChanged', bump);
}

/** Drop everything (used after a refund is recorded, so the row leaves at once). */
export function invalidateRefundBannerReads() {
  inputsCache.data = null;
  inputsCache.at = 0;
  patientDeliveryCache.clear();
  if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
  flushRefresh();
}
