import { base44 } from '@/api/base44Client';
import { EDITOR_HOST_DEVICE_NAME, getCurrentDevice } from '@/components/utils/deviceManager';

/**
 * WHEN THE APP READS SQUARE (owner spec, Jan 2 2027)
 *
 * "read the actual square data as soon as a COD delivery has been entered into
 * the system as Pending or In Transit to verify that the swipe exists. And again
 * about 3 min after a COD delivery has been finished. And when ever the Shadow
 * balance page is loaded or the refresh square button is clicked. And as a back
 * up once every 5 min after the last of these has happened. This would catch the
 * card to card transfers and any late card collected transactions."
 *
 * The four triggers, in one place so they cannot drift:
 *   1. a COD delivery enters the system as pending / in transit  -> read now
 *   2. a COD delivery finishes                                  -> read 3 min later
 *   3. the shadow page loads, or Refresh Square is pressed      -> read now
 *   4. nothing else for 5 minutes                               -> read (heartbeat)
 *
 * WHAT A READ CAN AND CANNOT SEE: this pulls Square's payments through the app's
 * own backend (squareLedgerSync + squarePendingSwipes), which is what proves a
 * swipe exists and catches a card collection that landed late. Square's API has
 * NO card spends, NO card-to-card transfers and NO card balance - those exist
 * only on the dashboard - so the 5-minute heartbeat cannot catch a transfer. A
 * transfer needs the dashboard read (the SquareLiveSnapshot), which the agent
 * makes; the page then true-ups to it.
 *
 * The read budget is why everything here is single-flight with a 45s floor: a
 * route can enter or finish a dozen CODs in a minute, and each read costs the
 * app's shared 210-reads-per-60s allowance.
 */
const LS_KEY = 'rxdeliver_square_live_verify_at';
const MIN_GAP_MS = 45 * 1000;
const IDLE_MS = 5 * 60 * 1000;
const FINISH_DELAY_MS = 3 * 60 * 1000;

let inFlight = null;
const finishTimers = new Map();
let idleTimer = null;

const readStamp = () => {
  try {
    const raw = localStorage.getItem(LS_KEY);
    const ms = raw ? Number(raw) : NaN;
    return Number.isFinite(ms) ? ms : 0;
  } catch { return 0; }
};
const writeStamp = (ms) => {
  try { localStorage.setItem(LS_KEY, String(ms)); } catch { /* private mode */ }
};

export const lastSquareLiveVerifyAt = readStamp;

/** Is this delivery one that carries money (so a swipe should exist)? */
export function carriesCod(delivery) {
  if (!delivery) return false;
  const cents = Math.round(Number(delivery.cod_total_amount_required ?? delivery.cod_amount ?? 0) * 100);
  return cents > 0;
}

/**
 * Read Square now (subject to the floor). Returns { ran, reason } - never throws.
 */
export async function requestSquareLiveVerify({ reason = 'manual', deliveryId = null, force = false } = {}) {
  const now = Date.now();
  const since = now - readStamp();
  if (!force && since < MIN_GAP_MS) return { ran: false, reason: 'recent' };
  if (inFlight) return inFlight;
  writeStamp(now);
  inFlight = (async () => {
    try {
      const startDate = new Date(now - 3 * 86400000).toISOString();
      // Payments first: this is what proves a swipe exists.
      await base44.functions.invoke('squareLedgerSync', { startDate, includeCodOutstanding: true });
      // Then the pending-swipe probe, which is the strip the owner reads.
      await base44.functions.invoke('squarePendingSwipes', { hours: 18 }).catch(() => null);
      return { ran: true, reason, deliveryId };
    } catch (error) {
      console.warn('[squareLiveVerify] read failed:', reason, error?.message || error);
      return { ran: false, reason: 'failed' };
    } finally {
      writeStamp(Date.now());
      inFlight = null;
    }
  })();
  return inFlight;
}

/** Trigger 1: a COD delivery was entered as pending / in transit. */
export function verifyCodEntered(delivery, reason = 'cod-entered') {
  if (!carriesCod(delivery)) return;
  requestSquareLiveVerify({ reason, deliveryId: delivery?.id || null }).catch(() => null);
}

/** Trigger 2: a COD delivery finished - read once, 3 minutes later. */
export function verifyCodFinished(delivery, reason = 'cod-finished') {
  if (!carriesCod(delivery)) return;
  const key = String(delivery?.id || `anon-${Date.now()}`);
  const existing = finishTimers.get(key);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    finishTimers.delete(key);
    requestSquareLiveVerify({ reason, deliveryId: delivery?.id || null, force: true }).catch(() => null);
  }, FINISH_DELAY_MS);
  finishTimers.set(key, timer);
}

/**
 * WHO RUNS THE FIVE-MINUTE BACKUP (owner spec, Jan 2 2027)
 *
 * "the 5 minute square account page read should only be done by The-Desktop(Editor)
 * or fall back to The-Desktop(PWA) if the editor is not running."
 *
 * Same designation the rest of the app already uses for the always-running host:
 * THE-DESKTOP(Editor) owns the backup read, and THE-DESKTOP(PWA) takes it over
 * only when the editor has not been seen for ten minutes. Phones, tablets and
 * every other owner device never run it, so a pocket full of devices cannot each
 * read Square every five minutes.
 */
const PWA_HOST_DEVICE_NAME = 'THE-DESKTOP(PWA)';
const EDITOR_SILENT_MS = 10 * 60 * 1000;
let hostCache = { key: null, at: 0, value: false };

export async function isSquareReadHost(userId) {
  try {
    if (!userId) return false;
    const key = String(userId);
    if (hostCache.key === key && Date.now() - hostCache.at < 5 * 60 * 1000) return hostCache.value;
    const me = await getCurrentDevice(key).catch(() => null);
    const name = String(me?.device_name || '');
    let value = false;
    if (name === EDITOR_HOST_DEVICE_NAME) {
      value = true;
    } else if (name === PWA_HOST_DEVICE_NAME) {
      // Only the PWA desktop may stand in, and only while the editor is silent.
      const rows = await base44.entities.UserDevice.filter({ device_name: EDITOR_HOST_DEVICE_NAME }).catch(() => []);
      const rec = Array.isArray(rows) ? rows[0] : null;
      if (!rec) {
        value = true;
      } else {
        const seen = new Date(rec.last_active_at || rec.last_seen_at || rec.updated_date || 0).getTime();
        value = !Number.isFinite(seen) || Date.now() - seen > EDITOR_SILENT_MS;
      }
    }
    hostCache = { key, at: Date.now(), value };
    return value;
  } catch {
    return false;
  }
}

/**
 * Trigger 4: the backup heartbeat. Runs one read when five minutes have passed
 * with no other trigger, on the designated host device only.
 */
export function startSquareIdleVerify(userId) {
  if (idleTimer) return () => {};
  let allowed = false;
  isSquareReadHost(userId).then((yes) => { allowed = yes; }).catch(() => { allowed = false; });
  idleTimer = setInterval(() => {
    if (!allowed) return;
    if (Date.now() - readStamp() < IDLE_MS) return;
    requestSquareLiveVerify({ reason: 'idle-5min' }).catch(() => null);
  }, 60 * 1000);
  return () => {
    if (idleTimer) clearInterval(idleTimer);
    idleTimer = null;
  };
}
