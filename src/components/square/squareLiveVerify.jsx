import { base44 } from '@/api/base44Client';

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
 * Trigger 4: the backup heartbeat. Runs one read when five minutes have passed
 * with no other trigger. Safe to call from more than one place; only one timer.
 */
export function startSquareIdleVerify() {
  if (idleTimer) return () => {};
  idleTimer = setInterval(() => {
    if (Date.now() - readStamp() < IDLE_MS) return;
    requestSquareLiveVerify({ reason: 'idle-5min' }).catch(() => null);
  }, 60 * 1000);
  return () => {
    if (idleTimer) clearInterval(idleTimer);
    idleTimer = null;
  };
}
