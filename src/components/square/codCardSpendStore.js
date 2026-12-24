/**
 * COD card-spend store — one optimistic, app-wide, offline-safe source for the
 * Card Spend / Not Tapped colour.
 *
 * OWNER (Dec 24 2026): "if I tap the badge to change it to not tapped on the stop
 * card or in the edit delivery form I need those to reflect right away and the
 * money back on the card. And if I tap it again to say card spend I need you to
 * reflect right away throughout the app that the money has been deducted off the
 * card."
 *
 * Before this, a tap had two ways to be slow:
 *   1. the pill flipped locally, but the Square Balances totals only moved once
 *      the marks row reached the server and came back over the websocket, so a
 *      second device (or a slow connection) showed the old card figure;
 *   2. the mark write was fire-and-forget, so an offline tap or a failed write
 *      was simply lost — the delivery flag synced later, the mark never did, and
 *      Square Balances kept deducting a COD the driver had marked Not Tapped.
 *
 * So the colour now lives here first and the network second:
 *   • apply() records the choice in memory, notifies every listener (badges,
 *     Square Balances) and broadcasts one window event, so the whole app moves on
 *     the same tick as the tap;
 *   • the write goes into a durable queue in localStorage and is retried on
 *     online, on focus, on the next tap and on a slow timer, so a tap made in a
 *     dead zone lands as soon as there is signal;
 *   • the queue is idempotent: replaying a choice writes the same value again,
 *     and the newest choice for a delivery always wins.
 *
 * Nothing here talks to Square. The pill only decides whether a pending COD is
 * deducted from the app's card estimate; Square's real balance moves only when
 * money is actually loaded or spent.
 */
import { syncCodCardSpendMark, normalizeSpendMarks } from './codCardSpendMarkSync';

const PENDING_KEY = 'rxdeliver_cod_card_spend_pending';
const EVENT = 'rxdeliver:cod-card-spend-changed';
const RETRY_INTERVAL_MS = 30 * 1000;

/** deliveryId -> { cardSpend, touchedAt } — the newest choice, not yet proven written */
const _optimistic = new Map();
const _listeners = new Set();
let _flushing = false;
let _retryTimer = null;
let _bound = false;

const readQueue = () => {
  if (typeof localStorage === 'undefined') return {};
  try {
    const raw = JSON.parse(localStorage.getItem(PENDING_KEY) || '{}');
    return raw && typeof raw === 'object' ? raw : {};
  } catch { return {}; }
};

const writeQueue = (queue) => {
  if (typeof localStorage === 'undefined') return;
  try {
    const keys = Object.keys(queue || {});
    if (keys.length === 0) localStorage.removeItem(PENDING_KEY);
    else localStorage.setItem(PENDING_KEY, JSON.stringify(queue));
  } catch { /* quota or private mode: the in-memory state still applies */ }
};

/** The colour every view should paint for this delivery, right now. */
export function optimisticCodCardSpend(deliveryId) {
  if (deliveryId == null) return null;
  const entry = _optimistic.get(String(deliveryId));
  return entry ? entry.cardSpend : null;
}

/** Everything still queued or optimistic, for a view that wants the whole map. */
export function getOptimisticCodCardSpendMap() {
  const out = {};
  _optimistic.forEach((entry, id) => { out[id] = entry.cardSpend; });
  return out;
}

export function subscribeCodCardSpend(listener) {
  if (typeof listener !== 'function') return () => {};
  _listeners.add(listener);
  return () => _listeners.delete(listener);
}

const notify = (deliveryId, cardSpend) => {
  _listeners.forEach((fn) => {
    try { fn(deliveryId, cardSpend); } catch { /* one bad listener never blocks the rest */ }
  });
  try {
    window.dispatchEvent(new CustomEvent(EVENT, { detail: { deliveryId: String(deliveryId), cardSpend } }));
  } catch { /* no window */ }
};

const scheduleRetry = () => {
  if (_retryTimer || typeof window === 'undefined') return;
  _retryTimer = setInterval(() => {
    const queue = readQueue();
    if (Object.keys(queue).length === 0) return;
    flushCodCardSpendWrites();
  }, RETRY_INTERVAL_MS);
  // A browser never needs this; a Node harness would hang forever on the timer.
  _retryTimer?.unref?.();
};

const bindRetries = () => {
  if (_bound || typeof window === 'undefined') return;
  _bound = true;
  window.addEventListener('online', () => { flushCodCardSpendWrites(); });
  window.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') flushCodCardSpendWrites();
  });
  window.addEventListener('focus', () => { flushCodCardSpendWrites(); });
  scheduleRetry();
  // anything left over from a previous session goes out on boot
  setTimeout(() => { flushCodCardSpendWrites(); }, 1500);
};

/**
 * Record a choice everywhere at once, then make sure it reaches the server.
 * cardSpend true  = Card Spend (green, deducts from the card estimate)
 *          false = Not Tapped (red, money stays back on the card)
 */
export function applyCodCardSpend(deliveryId, cardSpend, { persist = true, by = null } = {}) {
  if (deliveryId == null) return;
  const id = String(deliveryId);
  const flag = cardSpend !== false;
  _optimistic.set(id, { cardSpend: flag, touchedAt: new Date().toISOString(), by });
  notify(id, flag);
  if (!persist) return;
  const queue = readQueue();
  queue[id] = { cardSpend: flag, at: new Date().toISOString(), by };
  writeQueue(queue);
  bindRetries();
  flushCodCardSpendWrites();
}

/** Cancel an unsaved form tap: put the colour back where the record says it is. */
export function revertCodCardSpend(deliveryId, originalCardSpend, { persist = true, by = null } = {}) {
  if (deliveryId == null) return;
  applyCodCardSpend(deliveryId, originalCardSpend !== false, { persist, by });
}

/**
 * Push every queued choice to the shared marks row. Safe to call any time:
 * one read plus one write, newest choice per delivery wins, failures stay queued.
 */
export async function flushCodCardSpendWrites() {
  if (_flushing) return { ok: true, flushed: 0 };
  const queue = readQueue();
  const ids = Object.keys(queue);
  if (ids.length === 0) return { ok: true, flushed: 0 };
  _flushing = true;
  let flushed = 0;
  try {
    for (const id of ids) {
      const entry = queue[id];
      if (!entry) continue;
      const res = await syncCodCardSpendMark(id, entry.cardSpend !== false, entry.by ?? null).catch(() => ({ ok: false }));
      if (res?.ok === false) break; // still offline: keep the rest queued, retry later
      const latest = readQueue();
      // only clear the entry we actually wrote; a newer tap keeps its own value
      if (latest[id] && latest[id].at === entry.at) {
        delete latest[id];
        writeQueue(latest);
      }
      flushed += 1;
    }
  } finally {
    _flushing = false;
  }
  return { ok: true, flushed };
}

/** How many choices are still waiting for the server (0 when everything landed). */
export function pendingCodCardSpendWrites() {
  return Object.keys(readQueue()).length;
}

/** Seed the store from a marks row so a fresh mount paints the saved colour. */
export function seedCodCardSpendFromMarks(rawMarks) {
  const marks = normalizeSpendMarks(rawMarks);
  for (const [id, mark] of Object.entries(marks)) {
    if (_optimistic.has(String(id))) continue; // a live tap always outranks the saved row
    _optimistic.set(String(id), { cardSpend: mark.mode !== 'not_tapped', touchedAt: mark.touchedAt || null });
  }
}
