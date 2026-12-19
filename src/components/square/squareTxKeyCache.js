/**
 * SQUARE TRANSACTION KEY CACHE (owner report Dec 19 2026)
 *
 * "there is also an issue where when the page loads the grouped transactions are
 * being split up into individual cards until the page syncs again later."
 *
 * HOW A GROUPED CARD IS FORMED: computeCodCollectedToday merges collected rows
 * that share one Square payment, and the ONLY source of that payment id is a live
 * SquareLedgerEntry read (square_id, with a `:delivery` suffix per split COD). So
 * when that read 429s or times out on a pass, `ledgerReadFailed` leaves every row
 * separate — the page paints the combined swipe as one card per COD. The pass that
 * runs immediately after a page load is the one most likely to be rate-limited
 * (the whole boot read burst lands on it), which is exactly when the owner sees it:
 * split on load, then merged again once the background sync re-runs the compute
 * with a clean ledger read.
 *
 * THE FIX: remember the delivery -> payment key every time a pass DOES learn it,
 * on the device, so a later pass (or the next page load) can still group without a
 * fresh ledger read. The live entry always wins when it is present; the cache is
 * only a fallback, and it is only trusted for a CARD-collected row so a COD that
 * was since changed to Cash / E-Trans / Cheque can never be pulled into a card
 * swipe it no longer belongs to.
 */

const LS_KEY = 'rx_square_tx_keys_v1';
// A swipe is a single instant; a delivery only ever joins the payment that took
// its money. Keep a week so yesterday's grouped cards survive a weekend reload.
const MAX_AGE_MS = 7 * 86400000;
const MAX_ENTRIES = 1200;

/** The payment id behind a SquareLedgerEntry square_id (strips the `:delivery` split suffix). */
export const stripTxKey = (squareId) => String(squareId || '').replace(/:[^:]*$/, '');

const safeStorage = (storage) => {
  if (storage) return storage;
  try { return globalThis.localStorage || null; } catch { return null; }
};

/** Read the persisted map: { [deliveryId]: { key, at } }. Never throws. */
export function readTxKeyCache(storage) {
  const st = safeStorage(storage);
  if (!st) return {};
  try {
    const raw = st.getItem(LS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    const out = {};
    for (const [id, v] of Object.entries(parsed)) {
      const key = String(v?.key || '');
      const at = Number(v?.at || 0);
      if (!id || !key) continue;
      out[String(id)] = { key, at: Number.isFinite(at) ? at : 0 };
    }
    return out;
  } catch { return {}; }
}

const prune = (cache, now) => {
  const out = {};
  const rows = [];
  for (const [id, v] of Object.entries(cache || {})) {
    const at = Number(v?.at || 0);
    if (!v?.key) continue;
    if (at > 0 && now - at > MAX_AGE_MS) continue;
    rows.push([String(id), { key: String(v.key), at }]);
  }
  rows.sort((a, b) => (b[1].at || 0) - (a[1].at || 0));
  for (const [id, v] of rows.slice(0, MAX_ENTRIES)) out[id] = v;
  return out;
};

/** Prune (age + size) and persist. Returns the pruned map. Never throws. */
export function writeTxKeyCache(cache, storage, now = Date.now()) {
  const st = safeStorage(storage);
  const pruned = prune(cache, now);
  if (!st) return pruned;
  try { st.setItem(LS_KEY, JSON.stringify(pruned)); } catch { /* quota — memory copy still works */ }
  return pruned;
}

/**
 * Fold freshly read ledger entries into the map.
 * `entries` = [{ delivery_id, square_id, occurred_at }]. Returns { cache, changed }.
 */
export function rememberTxKeys(cache, entries, now = Date.now()) {
  const next = { ...(cache || {}) };
  let changed = false;
  for (const e of entries || []) {
    const id = e?.delivery_id ? String(e.delivery_id) : '';
    const key = stripTxKey(e?.square_id);
    if (!id || !key) continue;
    const at = Date.parse(String(e?.occurred_at || '')) || now;
    const prev = next[id];
    // A newer payment always replaces an older one; the same key is a no-op.
    if (prev && prev.key === key && prev.at === at) continue;
    if (prev && Number(prev.at || 0) > at && prev.key !== key) continue;
    next[id] = { key, at };
    changed = true;
  }
  return { cache: next, changed };
}

const CARD_LABELS = /^(debit|credit)$/i;

/**
 * The remembered payment key for a delivery, or null. Only a CARD-collected row
 * may use it: once a COD is switched to Cash / E-Trans / Cheque the row must not
 * be pulled back into the card swipe it was once part of.
 */
export function cachedTxKey(cache, deliveryId, collectedLabel) {
  const id = deliveryId ? String(deliveryId) : '';
  if (!id) return null;
  if (!CARD_LABELS.test(String(collectedLabel || ''))) return null;
  const hit = cache?.[id];
  return hit?.key ? String(hit.key) : null;
}

/**
 * The single decision the grouping pass makes for one collected row.
 *   row.__txKey            — a ledger-only row carries its own payment key
 *   entryByDelivery        — the LIVE ledger read wins whenever it has this delivery
 *   cachedTxKey            — fallback so a failed / rate-limited read still groups
 * Returns the payment key or null (row stays its own card).
 */
export function txKeyForRow({ row, entryByDelivery, cache } = {}) {
  if (row?.__txKey) return String(row.__txKey);
  const id = row?.delivery_id ? String(row.delivery_id) : '';
  if (!id) return null;
  const e = entryByDelivery && typeof entryByDelivery.get === 'function' ? entryByDelivery.get(id) : null;
  if (e?.square_id) return stripTxKey(e.square_id);
  return cachedTxKey(cache, id, row?.collectedLabel);
}

/**
 * Seed the map from rows a snapshot painted, so a device that has just loaded the
 * page (or is offline) knows the grouping before its first compute runs. A
 * combined row's key is `tx-<paymentKey>::<locId>` and each combined item carries
 * the delivery it covers.
 */
export function seedTxKeysFromRows(cache, byLoc, now = Date.now()) {
  const next = { ...(cache || {}) };
  let changed = false;
  for (const rows of Object.values(byLoc || {})) {
    for (const r of Array.isArray(rows) ? rows : []) {
      const k = String(r?.key || '');
      if (!k.startsWith('tx-')) continue;
      const paymentKey = stripTxKey(k.slice(3).replace(/::[^:]*$/, ''));
      if (!paymentKey) continue;
      const at = Number(r?.sortMs) > 0 ? Number(r.sortMs) : now;
      for (const it of Array.isArray(r?.combinedItems) ? r.combinedItems : []) {
        const id = it?.delivery_id ? String(it.delivery_id) : '';
        if (!id) continue;
        const prev = next[id];
        if (prev && prev.key === paymentKey) continue;
        next[id] = { key: paymentKey, at };
        changed = true;
      }
    }
  }
  return { cache: next, changed };
}
