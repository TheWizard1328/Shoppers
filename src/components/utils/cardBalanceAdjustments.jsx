/**
 * cardBalanceAdjustments — owner rule (Nov 18 2026, Londonderry $10.50):
 *
 * "if a cod to collect is removed from a delivery or that delivery with a cod
 *  to collect is deleted, the amount of that cod needs to be added back to the
 *  card balance"
 *
 * WHY THIS EXISTS
 * ---------------
 * A COD to collect that is created after the last true-up is DEDUCTED from the
 * store card estimate by default (computePendingCodDeduction, owner rule
 * Oct 6-7 2026): the card is presumed charged for the prescription until the
 * COD money comes back. The deduction is derived from the DELIVERY record, so
 * the moment that delivery is deleted (or its COD is cleared) the deduction
 * silently disappears from the math — but the physical card already paid that
 * money out. The card balance then reads LOW by exactly the COD amount, with
 * no row anywhere in Payment Discrepancies or Card Transfer to explain it
 * (the Square side is a CARD SPEND + CARD SPEND REFUND, which the payments
 * API never returns).
 *
 * FIX
 * ---
 * When a COD is removed or its delivery is deleted, append a durable, signed
 * adjustment to the square_balances config so the amount is added back to that
 * location's card estimate. Adjustments are additive cents and survive
 * deletes, reloads and true-ups.
 *
 * ONLY REVERSES A DEDUCTION THAT WAS REALLY APPLIED: callers must pass
 * `wasDeducted` (see shouldReverseCodDeduction) so a COD that was never
 * deducted (pre-true-up and counted, or marked Not Tapped) is not credited
 * twice.
 */

import { base44 } from '@/api/base44Client';
import { buildStoreToLocMap } from '@/components/square/useSquareBalancesSummary';

export const SETTING_KEY = 'square_balances';

const toCents = (v) => Math.round(Number(v || 0) * 100);

/** Location id for a store (Store -> SquareLocationConfig -> square_location_id). */
export async function locationIdForStore(storeId) {
  if (!storeId) return null;
  try {
    const map = await buildStoreToLocMap();
    return map?.get?.(String(storeId)) || null;
  } catch (_) {
    return null;
  }
}

/**
 * Is this COD's charge BAKED INTO the trued-up card balance?
 * (owner report Dec 18 2026, Lorne Edey's 8.51 Bonnie Doon COD: "I deleted the
 * COD amount to collect from the delivery. This is supposed to also remove the
 * Card swipe from the system too, but it did not. Now the Bonnie Doon card is
 * 8.51 to high because it added the amount back 2x.")
 *
 * The deduction is DERIVED from the delivery record — deductItems and
 * computePendingCodDeduction both require cod_total_amount_required > 0 — so
 * clearing the COD (or deleting the delivery) drops the deduction by itself and
 * the card rises by that amount on its own. A reversal on top of that credits
 * the money twice.
 *
 * The one case that needs a reversal is the opposite one: a COD counted AT the
 * true-up, whose charge is excluded from the live math (excludeIds /
 * countedKeys) and baked into trued_up_value. Clearing it releases nothing, so
 * only an explicit adjustment tells the card the money came back to the store.
 * Membership of the true-up snapshot is that test.
 */
export function shouldReverseCodDeduction(delivery, config) {
  if (!delivery) return false;
  const cents = toCents(delivery?.cod_total_amount_required);
  if (!(cents > 0)) return false;
  const tu = config?.trued_up_at ? new Date(config.trued_up_at).getTime() : null;
  if (tu == null) return false; // no true-up snapshot: every COD deducts live, so clearing it releases the deduction
  const ids = new Set((config?.trued_up_counted_ids || []).map(String));
  if (delivery?.id && ids.has(String(delivery.id))) return true;
  const keys = new Set((config?.trued_up_counted_keys || []).map(String));
  if (delivery?.store_id && delivery?.patient_id && keys.has(`${delivery.store_id}|${delivery.patient_id}|${cents}`)) return true;
  return false;
}

/** Patient-name key used to compare one COD's money across records. */
export function moneyNameKey(name) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/**
 * Money the page is DEDUCTING right now, per location: `${nameKey}|${cents}`.
 * Built from the same outstanding lists the deduction reads (items,
 * deductItems, cashItems) so an adjustment can be checked against it.
 */
export function liveDeductKeysByLoc(outstandingByLoc) {
  const out = new Map();
  if (!outstandingByLoc) return out;
  for (const loc of Object.keys(outstandingByLoc)) {
    const sets = new Set();
    const bucket = outstandingByLoc[loc] || {};
    for (const listName of ['items', 'deductItems', 'cashItems']) {
      for (const it of (Array.isArray(bucket[listName]) ? bucket[listName] : [])) {
        const cents = Math.round(Number(it?.amount || 0) * 100);
        const key = moneyNameKey(it?.patient);
        if (cents > 0 && key) sets.add(`${key}|${cents}`);
      }
    }
    if (sets.size) out.set(String(loc), sets);
  }
  return out;
}

/**
 * Sum of adjustment cents per location_id (all adjustments, or since a stamp).
 *
 * OWNER REPORT Dec 3 2026 (Diana Watamaniuk $36.63, Callingwood): clearing the
 * COD on a FAILED stop whose money is still carried by its retried stop is the
 * right step, but the reversal then credited the card back too, so the one
 * remaining deduction vanished and Callingwood read $36.63 HIGH. A reversal is
 * only owed when that money no longer deducts anywhere. So any adjustment whose
 * patient + cents is still live in the location's deduction lists is skipped
 * (this also self-heals adjustments already written).
 */
export function sumAdjustmentsByLoc(config, sinceIso = null, liveKeysByLoc = null) {
  const out = new Map();
  const since = sinceIso ? new Date(sinceIso).getTime() : null;
  // SELF-HEAL (owner report Dec 18 2026, Lorne Edey 8.51): a reversal is only
  // ever owed for a COD counted AT the true-up, because only that charge is
  // excluded from the live deduction math. An adjustment for any other delivery
  // was written by the old inverted rule and credits money the delivery's own
  // cleared COD already released, so it is ignored here even if it is still
  // stored on the config.
  const countedIds = new Set((config?.trued_up_counted_ids || []).map(String));
  for (const a of Array.isArray(config?.card_adjustments) ? config.card_adjustments : []) {
    const loc = String(a?.location_id || '');
    if (!loc) continue;
    if (since != null) {
      const at = a?.at ? new Date(a.at).getTime() : null;
      if (at == null || !Number.isFinite(at) || at < since) continue;
    }
    const cents = Math.round(Number(a?.amount_cents || 0));
    if (!cents) continue;
    if (a?.delivery_id && !countedIds.has(String(a.delivery_id))) continue;
    const live = liveKeysByLoc?.get?.(loc);
    if (live && live.has(`${moneyNameKey(a?.patient_name)}|${cents}`)) continue;
    out.set(loc, (out.get(loc) || 0) + cents);
  }
  return out;
}

/**
 * Append one adjustment to the square_balances config.
 * Idempotent per (delivery_id, kind): re-running the same delete cannot
 * double-credit.
 */
export async function addCardBalanceAdjustment({
  locationId,
  storeId = null,
  storeName = null,
  deliveryId = null,
  patientName = null,
  amountCents,
  kind = 'cod_removed',
  reason = null,
}) {
  const cents = Math.round(Number(amountCents || 0));
  if (!locationId || !(cents > 0)) return { ok: false, reason: 'invalid' };
  try {
    const existingRows = await base44.entities.AppSettings.filter({ setting_key: SETTING_KEY }, '-updated_date', 1).catch(() => []);
    const row = Array.isArray(existingRows) ? existingRows[0] : existingRows?.items?.[0];
    if (!row?.id) return { ok: false, reason: 'no_config' };
    const config = { ...(row?.setting_value || {}) };
    const list = Array.isArray(config.card_adjustments) ? [...config.card_adjustments] : [];
    const dupe = list.some((a) => String(a?.delivery_id || '') === String(deliveryId || '')
      && String(a?.kind || '') === String(kind)
      && String(a?.location_id || '') === String(locationId));
    if (dupe) return { ok: true, skipped: 'duplicate' };
    list.push({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
      location_id: String(locationId),
      store_id: storeId ? String(storeId) : null,
      store_name: storeName || null,
      delivery_id: deliveryId ? String(deliveryId) : null,
      patient_name: patientName || null,
      amount_cents: cents,
      kind,
      reason: reason || null,
      at: new Date().toISOString(),
    });
    config.card_adjustments = list;
    await base44.entities.AppSettings.update(row.id, { setting_value: config });
    return { ok: true, amount_cents: cents };
  } catch (e) {
    console.warn('[cardBalanceAdjustments] append failed:', e?.message || e);
    return { ok: false, reason: 'error' };
  }
}

/** Config loader (fresh, one row). */
export async function loadSquareBalancesConfig() {
  try {
    const rows = await base44.entities.AppSettings.filter({ setting_key: SETTING_KEY }, '-updated_date', 1);
    const row = Array.isArray(rows) ? rows[0] : rows?.items?.[0];
    return row?.setting_value || null;
  } catch (_) {
    return null;
  }
}

/**
 * One-call helper for the delete / COD-removal paths.
 * Reads the config, decides whether a reversal is owed, appends it.
 */
export async function reverseCodDeductionForDelivery(delivery, { kind = 'cod_removed', storeName = null } = {}) {
  if (!delivery) return { ok: false, reason: 'no_delivery' };
  // SERVER PATH FIRST: the backend runs as the service role, so the reversal is
  // recorded no matter which role deleted the stop. Falls back to a direct
  // AppSettings write (owner/admin) if the function is unavailable.
  try {
    const res = await base44.functions.invoke('codCardReversal', {
      deliveryId: delivery?.id || null,
      storeId: delivery?.store_id || null,
      amountCents: toCents(delivery?.cod_total_amount_required),
      patientName: delivery?.patient_name || null,
      patientId: delivery?.patient_id || null,
      createdDate: delivery?.created_date || null,
      codCardSpendAt: delivery?.cod_card_spend_at || null,
      kind,
    });
    const data = res?.data || res;
    if (data?.success) return { ok: true, via: 'function', added: data?.added_cents || 0, skipped: data?.skipped || null };
  } catch (_) { /* fall through to the local write */ }
  try {
    const config = await loadSquareBalancesConfig();
    if (!config) return { ok: false, reason: 'no_config' };
    if (!shouldReverseCodDeduction(delivery, config)) return { ok: false, reason: 'live_deduction_released' };
    const locationId = await locationIdForStore(delivery?.store_id);
    if (!locationId) return { ok: false, reason: 'no_location' };
    return await addCardBalanceAdjustment({
      locationId,
      storeId: delivery?.store_id || null,
      storeName,
      deliveryId: delivery?.id || null,
      patientName: delivery?.patient_name || null,
      amountCents: toCents(delivery?.cod_total_amount_required),
      kind,
      reason: `COD ${kind === 'delivery_deleted' ? 'removed with deleted delivery' : 'removed'} — added back to the card`,
    });
  } catch (e) {
    console.warn('[cardBalanceAdjustments] reverse failed:', e?.message || e);
    return { ok: false, reason: 'error' };
  }
}
