/**
 * squareTopUpRequests — durable record of dispatcher "put money on my card"
 * requests (owner request, Dec 23 2026).
 *
 * WHY
 * ---
 * The request used to be fire-and-forget: one in-app message plus one push. If
 * the owner was on the phone or driving, the push slid away and the request was
 * forgotten. He asked for three things:
 *   1. a PERSISTENT in-app banner while the app is open, which only goes away
 *      when he taps it, and that tap lands on Square Balances;
 *   2. repeated PERSISTENT pushes while the app is closed or minimised, whose
 *      tap opens Square Balances;
 *   3. the Funds Transfer panel opened for him with the requesting store in the
 *      destination field and the requested amount filled in.
 *
 * This module is the shared record those three read. It lives in one AppSettings
 * row (the same durable-blob pattern as square_balances / cardTransfers) so no
 * new entity is needed and every device, the banner, the balances page and the
 * reminder workflow all agree.
 *
 * Lifecycle: pending -> acknowledged (owner tapped the banner or the push, or
 * opened the prefilled transfer) -> fulfilled (the transfer was saved).
 * Only 'pending' requests banner or push. Nothing ever deletes history.
 */
import { base44 } from '@/api/base44Client';

export const TOPUP_SETTING_KEY = 'square_topup_requests';
export const TOPUP_EVENT = 'squareTopUpRequestsChanged';
/** A request stops bannering/pushing after this long. */
export const TOPUP_FRESH_MS = 12 * 60 * 60 * 1000;
const MAX_KEEP = 25;

const asMs = (iso) => {
  const t = iso ? new Date(iso).getTime() : NaN;
  return Number.isFinite(t) ? t : null;
};

export function notifyTopUpChanged() {
  try { window.dispatchEvent(new CustomEvent(TOPUP_EVENT)); } catch (_) { /* no window */ }
}

/** Read the whole store: { recordId, requests } (requests newest first). */
export async function readTopUpStore() {
  try {
    const rows = await base44.entities.AppSettings.filter({ setting_key: TOPUP_SETTING_KEY }, '-updated_date', 1);
    const row = Array.isArray(rows) ? rows[0] : rows?.items?.[0];
    const requests = Array.isArray(row?.setting_value?.requests) ? row.setting_value.requests : [];
    return { recordId: row?.id || null, requests };
  } catch (_) {
    return { recordId: null, requests: [] };
  }
}

async function writeTopUpStore({ recordId, requests }) {
  const value = {
    requests: [...(requests || [])]
      .sort((a, b) => (asMs(b?.requested_at) || 0) - (asMs(a?.requested_at) || 0))
      .slice(0, MAX_KEEP),
  };
  if (recordId) {
    await base44.entities.AppSettings.update(recordId, { setting_value: value });
    notifyTopUpChanged();
    return recordId;
  }
  const created = await base44.entities.AppSettings.create({
    setting_key: TOPUP_SETTING_KEY,
    setting_value: value,
    description: 'Dispatcher Square card top-up requests — persistent banner + reminder pushes until handled',
  });
  notifyTopUpChanged();
  return created?.id || null;
}

/**
 * Record a dispatcher's request. `notify_user_ids` is resolved by the caller
 * (the App Owner(s) the message and first push went to) so the reminder
 * workflow never has to guess who the owners are.
 */
export async function createTopUpRequest({
  storeId = '', storeName = '', locationId = '', amount = 0, requestedAmount = 0,
  requestedById = '', requestedByName = '', companyId = '',
  cardEstimate = null, messageId = '', notifyUserIds = [],
} = {}) {
  const rounded = Math.round(Number(amount) || 0);
  if (!(rounded > 0)) return { ok: false, reason: 'invalid_amount' };
  const request = {
    id: `tu_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    store_id: String(storeId || ''),
    store_name: String(storeName || ''),
    location_id: String(locationId || ''),
    company_id: String(companyId || ''),
    amount: rounded,
    requested_amount: Math.round(Number(requestedAmount) || rounded),
    requested_by_id: String(requestedById || ''),
    requested_by_name: String(requestedByName || ''),
    card_estimate_at_request: Number.isFinite(Number(cardEstimate)) ? Number(cardEstimate) : null,
    message_id: String(messageId || ''),
    notify_user_ids: (notifyUserIds || []).map(String).filter(Boolean),
    status: 'pending',
    requested_at: new Date().toISOString(),
    acknowledged_at: null,
    acknowledged_by: null,
    fulfilled_at: null,
    fulfilled_by: null,
    push_count: 0,
    last_push_at: null,
  };
  try {
    const { recordId, requests } = await readTopUpStore();
    await writeTopUpStore({ recordId, requests: [request, ...requests] });
    return { ok: true, request };
  } catch (e) {
    console.error('[SquareTopUp] could not record the request:', e?.message || e);
    return { ok: false, reason: 'write_failed', request };
  }
}

/** Patch one request in place. Returns the updated request (or null). */
export async function patchTopUpRequest(requestId, patch = {}) {
  if (!requestId) return null;
  try {
    const { recordId, requests } = await readTopUpStore();
    let updated = null;
    const next = requests.map((r) => {
      if (!r || r.id !== requestId) return r;
      updated = { ...r, ...patch };
      return updated;
    });
    if (!updated) return null;
    await writeTopUpStore({ recordId, requests: next });
    return updated;
  } catch (e) {
    console.error('[SquareTopUp] could not update the request:', e?.message || e);
    return null;
  }
}

export const acknowledgeTopUpRequest = (requestId, byName = '') =>
  patchTopUpRequest(requestId, { status: 'acknowledged', acknowledged_at: new Date().toISOString(), acknowledged_by: byName || null });

export const fulfilTopUpRequest = (requestId, { byName = '', amount = null } = {}) =>
  patchTopUpRequest(requestId, {
    status: 'fulfilled',
    fulfilled_at: new Date().toISOString(),
    fulfilled_by: byName || null,
    fulfilled_amount: amount == null ? null : Math.round(Number(amount) || 0),
  });

/** Requests that should banner/push right now (pending and still fresh). */
export function pendingTopUpRequests(requests, now = Date.now()) {
  return (requests || []).filter((r) => {
    if (!r || r.status !== 'pending') return false;
    const at = asMs(r.requested_at);
    return at != null && now - at <= TOPUP_FRESH_MS;
  });
}
