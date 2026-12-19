/**
 * cardTransfers — manual money moves between the store Square Cards and the
 * Folder (owner report Dec 2 2026).
 *
 * WHY THIS EXISTS
 * ---------------
 * The owner moves money between the cards himself ("LD -> BD $16", "Folder ->
 * LD $75"). Square does not expose those moves to the app: they are Square Card
 * / balance-folder transfers, not payments, and /v2/payouts returns nothing for
 * them, so squareLedgerSync never writes a row and the Card Transfers (since
 * true-up) panel stayed empty. The real cards change, but the estimate is
 * rebuilt from delivery data + owner rates every load, so each settlement threw
 * the transfer away again and the balance read wrong by the net move.
 *
 * FIX
 * ---
 * Record each transfer in the square_balances config as a durable, signed row
 * (config.manual_transfers) and apply it to the estimate: the source card loses
 * the money, the destination card gains it, the Folder does the same. Only
 * transfers at/after the last true-up apply — everything earlier is already
 * baked into the true-up values the owner typed.
 */

import { base44 } from '@/api/base44Client';

export const SETTING_KEY = 'square_balances';
export const FOLDER_KEY = '__folder';

const toCents = (v) => Math.round(Number(v || 0) * 100);

/** Transfers that count against the current window (since the last true-up). */
export function manualTransfersSince(config, sinceIso = null) {
  const since = sinceIso ? new Date(sinceIso).getTime() : null;
  const list = Array.isArray(config?.manual_transfers) ? config.manual_transfers : [];
  return list
    .filter((t) => {
      const cents = Math.round(Number(t?.amount_cents || 0));
      if (!(cents > 0)) return false;
      if (!t?.from && !t?.to) return false;
      if (since == null) return true;
      const at = t?.at ? new Date(t.at).getTime() : null;
      return at != null && Number.isFinite(at) && at >= since;
    })
    .sort((a, b) => new Date(a?.at || 0) - new Date(b?.at || 0));
}

/**
 * Net cents per card location since the true-up: positive = money arrived on
 * that card, negative = money left it. FOLDER_KEY carries the folder's net.
 */
export function sumManualTransfersByLoc(config, sinceIso = null) {
  const out = new Map();
  for (const t of manualTransfersSince(config, sinceIso)) {
    const cents = Math.round(Number(t.amount_cents || 0));
    const from = String(t?.from || '');
    const to = String(t?.to || '');
    if (from) out.set(from, (out.get(from) || 0) - cents);
    if (to) out.set(to, (out.get(to) || 0) + cents);
  }
  return out;
}

async function loadConfigRow() {
  const rows = await base44.entities.AppSettings.filter({ setting_key: SETTING_KEY }, '-updated_date', 1).catch(() => []);
  const row = Array.isArray(rows) ? rows[0] : rows?.items?.[0];
  return row || null;
}

/** Append one transfer to the config. Returns the new row's id. */
export async function addManualTransfer({ from, to, amountCents, note = null, byName = null }) {
  const cents = Math.round(Number(amountCents || 0));
  const src = String(from || '');
  const dst = String(to || '');
  if (!src || !dst || src === dst || !(cents > 0)) return { ok: false, reason: 'invalid' };
  try {
    const row = await loadConfigRow();
    if (!row?.id) return { ok: false, reason: 'no_config' };
    const config = { ...(row?.setting_value || {}) };
    const list = Array.isArray(config.manual_transfers) ? [...config.manual_transfers] : [];
    const entry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
      from: src,
      to: dst,
      amount_cents: cents,
      note: note || null,
      at: new Date().toISOString(),
      by_name: byName || null,
    };
    list.push(entry);
    config.manual_transfers = list;
    await base44.entities.AppSettings.update(row.id, { setting_value: config });
    return { ok: true, id: entry.id, entry };
  } catch (e) {
    console.warn('[cardTransfers] append failed:', e?.message || e);
    return { ok: false, reason: 'error' };
  }
}

/** Remove one transfer by id. */
export async function deleteManualTransfer(id) {
  if (!id) return { ok: false, reason: 'invalid' };
  try {
    const row = await loadConfigRow();
    if (!row?.id) return { ok: false, reason: 'no_config' };
    const config = { ...(row?.setting_value || {}) };
    const list = Array.isArray(config.manual_transfers) ? config.manual_transfers : [];
    const next = list.filter((t) => String(t?.id || '') !== String(id));
    if (next.length === list.length) return { ok: false, reason: 'not_found' };
    config.manual_transfers = next;
    await base44.entities.AppSettings.update(row.id, { setting_value: config });
    return { ok: true };
  } catch (e) {
    console.warn('[cardTransfers] delete failed:', e?.message || e);
    return { ok: false, reason: 'error' };
  }
}

/**
 * REVERSE A TRANSFER (owner request Dec 19 2026: "now I need a way to reverse a
 * card to card transfer" / "on the Square Balances page").
 *
 * A reversal is a NEW mirrored row (to -> from, same cents), never a deletion of
 * the original. Deleting would silently rewrite history, and once a transfer has
 * been folded into a true-up it is no longer inside the window at all, so deleting
 * it changes nothing on screen while the money stays where it went. A
 * counter-entry dated now is the correct move: the card the money left gets it
 * back and the card it landed on loses it, in this window.
 *
 * The new row carries reverses: <original id>. An entry that is itself a reversal,
 * or that already has one pointing at it, is refused, so a transfer can never be
 * reversed twice and a reversal can never be reversed into an endless pair.
 */
export async function reverseManualTransfer(id, { byName = null, note = null } = {}) {
  const targetId = String(id || '');
  if (!targetId) return { ok: false, reason: 'invalid' };
  try {
    const row = await loadConfigRow();
    if (!row?.id) return { ok: false, reason: 'no_config' };
    const config = { ...(row?.setting_value || {}) };
    const list = Array.isArray(config.manual_transfers) ? [...config.manual_transfers] : [];
    const original = list.find((t) => String(t?.id || '') === targetId);
    if (!original) return { ok: false, reason: 'not_found' };
    if (original.reverses) return { ok: false, reason: 'is_reversal' };
    if (list.some((t) => String(t?.reverses || '') === targetId)) return { ok: false, reason: 'already_reversed' };
    const cents = Math.round(Number(original.amount_cents || 0));
    if (!(cents > 0)) return { ok: false, reason: 'invalid' };
    const entry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
      from: String(original.to || ''),
      to: String(original.from || ''),
      amount_cents: cents,
      note: note || `Reversal of ${String(original.from || '')} -> ${String(original.to || '')}`,
      at: new Date().toISOString(),
      by_name: byName || null,
      reverses: targetId,
    };
    list.push(entry);
    config.manual_transfers = list;
    await base44.entities.AppSettings.update(row.id, { setting_value: config });
    return { ok: true, id: entry.id, entry };
  } catch (e) {
    console.warn('[cardTransfers] reverse failed:', e?.message || e);
    return { ok: false, reason: 'error' };
  }
}

/** Ids of transfers that already have a reversal pointing at them. */
export function reversedTransferIds(config) {
  const list = Array.isArray(config?.manual_transfers) ? config.manual_transfers : [];
  const out = new Set();
  for (const t of list) {
    const r = String(t?.reverses || '');
    if (r) out.add(r);
  }
  return out;
}
