/**
 * COD card-spend mark sync — the link between the Square card badge on the
 * Add to Route / Edit Delivery forms and the Square Balances page.
 *
 * OWNER REQUEST (Dec 24 2026): "Now that not tapped and card spend feature we
 * just added we need that to link to the square balances page so that the not
 * tapped in the card spend badge and totals match up."
 *
 * The two sides already speak the same language, they just never talked:
 *   • the form badge writes `cod_card_spend_expected` on the Delivery
 *     (true = green Card Spend, false = red Not Swiped);
 *   • Square Balances keeps its per-COD pill in the `square_card_spend_marks`
 *     AppSettings row, `{ [deliveryId]: { mode, notTapped, touchedAt, by } }`,
 *     and that row is the ONLY thing the card math reads when it decides
 *     whether a pending COD deducts from the card estimate.
 *
 * So a red badge on a delivery that never got a mark showed "Card Spend" on the
 * balances page and kept deducting, which is exactly the mismatch he reported.
 * This module writes the mark from the form side (and the balances page writes
 * the delivery flag back), so both views and both totals agree.
 *
 * Rules:
 *   • red  → mode 'not_tapped' (never deducts, added back to the card estimate)
 *   • green → mode 'card' (deducts), written only when a mark already exists, so
 *     an untouched COD keeps the old "no mark yet" behaviour and nothing about
 *     the true-up math changes for deliveries the owner never clicked.
 *   • a COD that was removed from the stop drops its mark, so no phantom row.
 */
import { base44 } from '@/api/base44Client';
import { getFreshAppSettingRows } from '@/components/utils/appSettingsCache';

export const SPEND_MARKS_KEY = 'square_card_spend_marks';
const SPEND_MARKS_DESCRIPTION = 'Card Spend toggle state — {mode, notTapped, touchedAt, by} per delivery; written by the Square card badge on the delivery forms and by the Square Balances pill';

/** Newest record wins — duplicate records with this key have existed before. */
const newestRecord = (rows) =>
  (rows || []).filter(Boolean).sort((a, b) => String(b?.updated_date || '').localeCompare(String(a?.updated_date || '')))[0] || null;

/** Normalize every stored shape (legacy {notTappedAt}, {notTapped,touchedAt}, {mode}) to {mode, notTapped, touchedAt, by}. */
export function normalizeSpendMarks(raw) {
  const value = {};
  for (const [k, v] of Object.entries(raw && typeof raw === 'object' ? raw : {})) {
    if (!v || typeof v !== 'object') continue;
    const mode = v.mode || (v.notTapped === true ? 'not_tapped' : 'card');
    if (v.notTappedAt) value[k] = { mode: 'not_tapped', notTapped: true, touchedAt: v.notTappedAt, by: v.by };
    else if (v.touchedAt || v.mode) value[k] = { mode, notTapped: mode !== 'card', touchedAt: v.touchedAt, by: v.by };
  }
  return value;
}

export function currentSpendMode(marks, deliveryId) {
  const mark = marks?.[String(deliveryId)];
  if (!mark) return null;
  return mark.mode || (mark.notTapped === true ? 'not_tapped' : 'card');
}

/**
 * Apply card-spend choices to the shared marks row in ONE read and ONE write.
 *
 * entries: [{ deliveryId, cardSpend }] where cardSpend is
 *   true  → Card Spend (green)
 *   false → Not Tapped (red)
 *   null  → the COD is gone, drop the mark
 *
 * Returns { ok, changed, written } — never throws, so a save path can call it
 * fire-and-forget without failing the delivery write.
 */
export async function syncCodCardSpendMarks(entries, userId = null) {
  const list = (Array.isArray(entries) ? entries : []).filter((e) => e && e.deliveryId);
  if (list.length === 0) return { ok: true, changed: 0, written: false };
  try {
    const rows = await getFreshAppSettingRows(SPEND_MARKS_KEY).catch(() => []);
    const rec = newestRecord(rows);
    const current = normalizeSpendMarks(rec?.setting_value);
    const next = { ...current };
    const nowIso = new Date().toISOString();
    let changed = 0;

    for (const entry of list) {
      const key = String(entry.deliveryId);
      const existing = currentSpendMode(current, key);
      // null cardSpend = the COD left the stop.
      if (entry.cardSpend === null || entry.cardSpend === undefined) {
        if (key in next) { delete next[key]; changed += 1; }
        continue;
      }
      const targetMode = entry.cardSpend ? 'card' : 'not_tapped';
      if (existing === targetMode) continue;
      // Green is the default: only claim it when this delivery was explicitly
      // marked Not Tapped / Driver Tapped before, so a plain COD save never
      // stamps the "explicitly clicked since True-Up" evidence by itself.
      if (targetMode === 'card' && !existing) continue;
      next[key] = { mode: targetMode, notTapped: targetMode !== 'card', touchedAt: nowIso, by: userId || null };
      changed += 1;
    }

    if (changed === 0) return { ok: true, changed: 0, written: false };

    if (rec?.id) {
      await base44.entities.AppSettings.update(rec.id, { setting_value: next });
    } else {
      await base44.entities.AppSettings.create({
        setting_key: SPEND_MARKS_KEY,
        setting_value: next,
        description: SPEND_MARKS_DESCRIPTION,
      });
    }
    // The summary reads this key through a 60s cache, so a cached copy would
    // hand the compute the PRE-save marks and leave the COD deducted — the same
    // trap the balances pill hit in Nov 2026.
    getFreshAppSettingRows(SPEND_MARKS_KEY).catch(() => {});
    try { window.dispatchEvent(new CustomEvent('squareBalancesRefreshed')); } catch { /* no window */ }
    return { ok: true, changed, written: true };
  } catch (e) {
    console.error('[codCardSpendMarkSync] mark write failed:', e);
    return { ok: false, changed: 0, written: false };
  }
}

/** One delivery convenience wrapper. */
export function syncCodCardSpendMark(deliveryId, cardSpend, userId = null) {
  if (!deliveryId) return Promise.resolve({ ok: true, changed: 0, written: false });
  return syncCodCardSpendMarks([{ deliveryId, cardSpend }], userId);
}

/**
 * ONE ANSWER FOR THE COLOUR, everywhere (owner rule Dec 25 2026).
 *
 * "now we need to make sure that all of the Card tapped badges on the stop cards,
 * and Edit Delivery form show the correct Green or red to match the Balances
 * page."
 *
 * The Square Balances page reads the shared marks row, while the pill on a stop
 * card and in the Edit Delivery form read the delivery's own
 * cod_card_spend_expected flag. When a tap on the balances page reached the marks
 * row but the delivery write did not land (offline, throttled, or a row saved
 * before the link shipped), the surfaces disagreed: red on the balances page,
 * green on the stop card. The order is fixed and shared now:
 *   an explicit mark wins (the owner's last choice), then the delivery flag,
 *   then green (Card Spend) as the default.
 */
export function resolveCardSpendMode({ deliveryId = null, delivery = null, marks = null } = {}) {
  const marked = currentSpendMode(marks, deliveryId ?? delivery?.id);
  if (marked === 'not_tapped' || marked === 'card') return marked;
  return deliveryPrefersNotTapped(delivery) ? 'not_tapped' : 'card';
}

/** True when this delivery should read as Not Tapped even with no mark yet. */
export function deliveryPrefersNotTapped(delivery) {
  return delivery?.cod_card_spend_expected === false;
}

/**
 * The reverse link: the Square Balances pill writes the delivery's badge back,
 * so the form shows the same colour the balances page shows.
 */
export async function writeDeliveryCardSpendFlag(deliveryId, cardSpend) {
  if (!deliveryId) return false;
  try {
    await base44.entities.Delivery.update(String(deliveryId), { cod_card_spend_expected: cardSpend !== false });
    return true;
  } catch (e) {
    console.warn('[codCardSpendMarkSync] delivery flag write skipped:', e?.message || e);
    return false;
  }
}
