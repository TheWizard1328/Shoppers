// SQUARE BALANCES COMPUTE — SERVER-SIDE (owner spec Oct 9 2026, "take the load
// off the drivers' devices"): the badge/balance summary math that every device
// used to run client-side (45-day delivery scan per device on every COD event,
// page load and refresh — the phone-slowing sync the owner reported) now runs
// HERE. A device invokes this function (page load, Refresh, debounced COD
// delivery events), receives the FINISHED payload, paints it and writes the
// shared SquareBalancesSnapshot record client-side — a client entity write
// broadcasts over WS, so every other device converges with one small read.
// No 5-minute schedule: delivery create/update with a COD (completion, failure,
// back-to-transit, amount or tender change), page load and the Refresh button
// are the only initiators.
//
// SELF-CONTAINED PORT of the client pipeline (useSquareBalancesSummary.js):
// fee sheet + whole-cent rounding, isCounted true-up rules, cod_card_spend_at
// post-true-up conversions, stored combined-swipe cents, retry-pair dedupe,
// failed-COD refund detection, pending-deduction marks, weekly/daily windows.
// The payload shape is IDENTICAL to buildSummaryPayload so the client applies
// it through the same deserializeSummary path as its IDB snapshot.
import { createClientFromRequest } from 'npm:@base44/sdk@0.8.31';

class HttpError extends Error { constructor(s, m) { super(m); this.status = s; } }
const requireUser = async (b44) => { const u = await b44.auth.me().catch(() => null); if (!u) throw new HttpError(401, 'Unauthorized'); return u; };

// ── Alberta wall-clock — SHARED Intl-backed helper ───────────────────────────
// OWNER DIRECTIVE (Nov 1 2026): the previous copy of this math hardcoded a
// "permanent UTC-6 from Nov 1 2026" rule that was false (Alberta kept MST/-7 and
// the normal DST cycle), so every November instant resolved an hour late. The
// offset now comes from the tz database via base44/shared/albertaWall.ts — never
// a hardcoded offset or transition date.
import { edmontonBusinessDayKey, edmontonWallString } from '../../shared/albertaWall.ts';

// ── Fee sheet + whole-cent rounding (owner spec Oct 7 2026) ──
const DEFAULT_FOLDER_RATE = 0.02;
const CARD_FEE_SHEET = {
  debit: (amt) => 0.07 + amt * 0.0075,
  interac: (amt) => 0.07 + amt * 0.0075,
  credit: (amt) => amt * 0.025,
};
const estimateCardFeeCents = (amountCents, cardType) => {
  const key = String(cardType || '').toLowerCase();
  const fn = CARD_FEE_SHEET[key] || CARD_FEE_SHEET.credit;
  return Math.max(0, Math.round(fn(Number(amountCents || 0) / 100) * 100));
};
const folderCentsFor = (grossC, folderRate) => Math.floor(grossC * Number(folderRate ?? DEFAULT_FOLDER_RATE));
const centsOf = (n) => Math.round(Number(n || 0) * 100);

/**
 * REFUND REQUESTS ARE NOT MONEY COLLECTED (owner rule Dec 22 2026): "the
 * Refunding state is supposed to keep the COD amount off the card until I mark
 * it as Refunded."
 * A Refund row in cod_payments records that the store has to hand the customer
 * their COD back; the money has NOT moved and the card is still short it. It
 * must therefore never be subtracted from the amount to collect, because that
 * subtraction is exactly what made a refund-requested COD read as $0
 * outstanding, drop off the Uncollected lists and release its card deduction
 * before the refund was processed. Only refundCodDelivery's stamp
 * (cod_refunded_at) returns money to the card.
 */
const codCollectedNonCashCents = (payments) =>
  (Array.isArray(payments) ? payments : [])
    .filter((p) => {
      const t = String(p?.type || '').toLowerCase();
      if (t === 'cash') return false;
      if (t.startsWith('refund')) return false; // a request, not a collection
      return true;
    })
    .reduce((sum, p) => sum + centsOf(p?.amount), 0);
const BALANCE_BAND = 20;
const getBalanceLevel = (balance, codAvg) => {
  const diff = (Number(balance) || 0) - (Number(codAvg) || 0);
  if (diff > BALANCE_BAND) return 'green';
  if (diff >= -BALANCE_BAND) return 'yellow';
  return 'red';
};
const dedupeBySquareId = (rows) => {
  const seen = new Set(); const out = [];
  for (const r of rows || []) { const key = r?.square_id || r?.id || null; if (!key || seen.has(key)) continue; seen.add(key); out.push(r); }
  return out;
};

const COD_WINDOW_DAYS = 7;
const DEBOUNCE_MS = 90_000; // server-side: a fresh compute is at most one per 90s unless forced

async function pagedFilter(b44, entity, filter, sort, maxPages = 40) {
  const out = []; let skip = 0;
  for (let p = 0; p < maxPages; p++) {
    const rows = await b44.entities[entity].filter(filter, sort, 500, skip).catch((e) => { throw e; });
    const list = rows || [];
    out.push(...list);
    if (list.length < 500) break;
    skip += 500;
  }
  return out;
}
const getSettingRows = async (b44, key) => {
  const rows = await b44.entities.AppSettings.filter({ setting_key: key }, '-updated_date', 20, 0).catch(() => []);
  return (rows || []).filter(Boolean).sort((a, b) => String(b?.updated_date || '').localeCompare(String(a?.updated_date || '')));
};

async function fetchPatientNames(b44, ids) {
  const out = {};
  const unique = [...new Set((ids || []).filter(Boolean).map(String))];
  if (!unique.length) return out;
  try {
    // $in attempt (one call); fall back to per-id gets in small batches.
    const rows = await b44.entities.Patient.filter({ id: { $in: unique } }, undefined, 500, 0);
    for (const p of rows || []) if (p?.id && p?.full_name) out[String(p.id)] = p.full_name;
    if (Object.keys(out).length) return out;
  } catch { /* fall through */ }
  for (let i = 0; i < unique.length; i += 8) {
    const chunk = unique.slice(i, i + 8);
    const rows = await Promise.all(chunk.map((id) => b44.entities.Patient.get(id).catch(() => null)));
    rows.forEach((p, idx) => { if (p?.full_name) out[chunk[idx]] = p.full_name; });
  }
  return out;
}

async function computeSummary(b44, userId) {
  // ── config (AppSettings 'square_balances') ──
  const cfgRec = (await getSettingRows(b44, 'square_balances'))[0];
  const config = cfgRec?.setting_value?.locations?.length ? cfgRec.setting_value : null;
  if (!config) throw new HttpError(409, 'Square balances config not initialized');
  const cfgRecordId = cfgRec?.id || null;
  const tu = config?.trued_up_at ? new Date(config.trued_up_at) : null;
  const tuMs = tu ? tu.getTime() : null;
  const cutoffDate = (tu ? new Date(tu.getTime() - 6 * 3600000) : new Date(Date.now() - 6 * 3600000)).toISOString().slice(0, 10);
  const today = edmontonBusinessDayKey(new Date());
  const weekFrom = new Date(new Date(today + 'T00:00:00Z').getTime() - 7 * 86400000).toISOString().slice(0, 10);

  // ── reference data (Stores, SquareLocationConfig, marks) ──
  const [storesRaw, cfgsRaw, marksRec, failedMarksRec] = await Promise.all([
    b44.entities.Store.list().catch(() => []),
    b44.entities.SquareLocationConfig.list().catch(() => []),
    getSettingRows(b44, 'square_card_spend_marks'),
    getSettingRows(b44, 'square_failed_refund_marks'),
  ]);
  const cfgLoc = new Map();
  (cfgsRaw || []).forEach((c) => { if (c?.id && c?.square_location_id) cfgLoc.set(c.id, c.square_location_id); });
  const storeToLoc = new Map();
  const storeNames = new Map();
  const storeInfoById = new Map();
  (storesRaw || []).forEach((s) => {
    const loc = s?.square_location_config_id ? cfgLoc.get(s.square_location_config_id) : null;
    if (s?.id && loc) storeToLoc.set(String(s.id), loc);
    if (s?.id) { storeNames.set(String(s.id), s?.name || String(s.id)); storeInfoById.set(String(s.id), { abbreviation: s?.abbreviation || null, color: s?.color || null }); }
  });
  // ── THE CARD SQUARE RANG IT ON (owner report Dec 29 2026) ────────────────
  // "The balances on the Square Balance page are off ... Card: +$36.73, Fees:
  // +$0.73, Loan: -$6.06." A COD's card was decided only by the store's
  // configured Square location, but Square books the money against whichever
  // card the driver rang it on: every Scona COD rings on the Callingwood card
  // while Scona's store record points at the Bonnie Doon location. So the
  // $36.73 Ksenia Arontz Credit of 12/28 was credited to Bonnie Doon at BD's
  // 16.5% loan rate (loan 6.06, folder 0.73) instead of Callingwood's real
  // 17.25% cut (634/73), its 36.73 COD charge was deducted off Bonnie Doon, and
  // Callingwood then re-credited the same settled money as an unlinked arrival
  // — leaving Callingwood $36.73 high, Bonnie Doon's loan $6.06 low and its
  // folder $0.73 high. Square's own collected row decides the card; the store's
  // configured card stays the fallback (and the only answer before Square sees
  // the COD). Mirrors the client summary exactly.
  const cardLocByDelivery = new Map<string, string>();
  try {
    const locRows = await pagedFilter(b44, 'SquareLedgerEntry', { entry_kind: 'collected', occurred_at: { $gte: tuMs != null ? new Date(tuMs).toISOString() : cutoffDate } }, '-occurred_at', 20).catch(() => []);
    for (const r of locRows || []) {
      const did = r?.delivery_id ? String(r.delivery_id) : '';
      const lid = r?.location_id ? String(r.location_id) : '';
      if (did && lid && !cardLocByDelivery.has(did)) cardLocByDelivery.set(did, lid);
    }
  } catch { /* fall back to the store's configured card */ }
  const locOfDelivery = (d: any) => (d?.id && cardLocByDelivery.get(String(d.id))) || storeToLoc.get(String(d?.store_id || '')) || null;
  const storeBadgeOf = (sid) => {
    const si = sid ? storeInfoById.get(String(sid)) : null;
    return si ? { storeAbbrev: si.abbreviation, storeColor: si.color } : { storeAbbrev: null, storeColor: null };
  };
  // marks map {id: {notTapped, touchedAt}} (legacy {notTappedAt} normalized)
  const marksMap = {};
  const marksVal = marksRec?.[0]?.setting_value;
  for (const [k, v] of Object.entries(marksVal && typeof marksVal === 'object' ? marksVal : {})) {
    if (!v || typeof v !== 'object') continue;
    if (v.notTappedAt) marksMap[k] = { notTapped: true, touchedAt: v.notTappedAt };
    else if (v.touchedAt) marksMap[k] = { notTapped: !!v.notTapped, touchedAt: v.touchedAt };
  }
  const manualRefundMarks = {};
  const failedVal = failedMarksRec?.[0]?.setting_value;
  for (const [k, v] of Object.entries(failedVal && typeof failedVal === 'object' ? failedVal : {})) {
    if (v && typeof v === 'object' && (v.at || v.refundedAt)) manualRefundMarks[k] = true;
  }

  // ── delivery windows ──
  const countedSnapshot = new Set((config?.trued_up_counted_ids || []).map(String));
  const isCountedCredits = (d) => {
    if (tuMs == null) return String(d?.delivery_date || '') >= cutoffDate;
    const spendAt = d?.cod_card_spend_at ? new Date(d.cod_card_spend_at).getTime() : null;
    if (spendAt != null && Number.isFinite(spendAt) && spendAt >= tuMs) return true;
    const done = d?.actual_delivery_time ? new Date(d.actual_delivery_time).getTime() : null;
    if (done != null && Number.isFinite(done)) return done >= tuMs;
    const id = d?.id ? String(d.id) : null;
    if (id && countedSnapshot.has(id)) return false;
    return String(d?.delivery_date || '') >= cutoffDate;
  };
  const isCountedDate = (d) => String(d?.delivery_date || '') >= cutoffDate;

  const activeSince = cutoffDate < today ? cutoffDate : today;
  const completedSince = cutoffDate < weekFrom ? cutoffDate : weekFrom;
  const [pendingRows, transitRows, enRouteRows, failedRows, completedWindowRows] = await Promise.all([
    pagedFilter(b44, 'Delivery', { status: 'pending', delivery_date: { $gte: activeSince } }, '-delivery_date'),
    pagedFilter(b44, 'Delivery', { status: 'in_transit', delivery_date: { $gte: activeSince } }, '-delivery_date'),
    pagedFilter(b44, 'Delivery', { status: 'en_route', delivery_date: { $gte: activeSince } }, '-delivery_date'),
    pagedFilter(b44, 'Delivery', { status: 'failed', delivery_date: { $gte: activeSince } }, '-delivery_date'),
    pagedFilter(b44, 'Delivery', { status: 'completed', delivery_date: { $gte: completedSince } }, '-delivery_date'),
  ]);
  // Post-true-up completions of OLDER-dated deliveries (parity with the
  // client's isCountedCredits: completion or cod_card_spend_at after the
  // true-up instant, even when delivery_date predates the window).
  const recentUpdated = await pagedFilter(b44, 'Delivery', { status: 'completed' }, '-updated_date', 4);
  const completedTail = (recentUpdated || []).filter((d) => isCountedCredits(d) && String(d?.delivery_date || '') < completedSince);
  const allDeliveries = [...pendingRows, ...transitRows, ...enRouteRows, ...failedRows, ...completedWindowRows, ...completedTail];
  const completedAll = [...completedWindowRows, ...completedTail];

  // OWNER-SWITCHED CODs (owner spec Dec 21 2026: "When we finally change the
  // Not Swiped to Card Spend I need these items ... and the amount should be
  // deducted from the card balance"). A COD the owner touched since the last
  // true-up must take its amount off the card even when its delivery date is
  // older than every window read above, and the date-based reads above can
  // never find it (Bonnie Doon 12/18, switched 12/21). Those deliveries are
  // fetched BY ID from the marks, so the snapshot agrees with the page.
  const touchedIds = Object.keys(marksMap).filter((id) => {
    const m: any = (marksMap as any)[id];
    const t = m?.touchedAt ? new Date(m.touchedAt).getTime() : null;
    if (t == null || !Number.isFinite(t)) return false;
    if (tuMs != null && t < tuMs) return false;
    return !completedAll.some((d) => String(d?.id) === id);
  });
  const touchedCompleted: any[] = [];
  for (let i = 0; i < touchedIds.length && i < 200; i += 50) {
    const chunk = touchedIds.slice(i, i + 50);
    const rows = await b44.asServiceRole.entities.Delivery
      .filter({ id: { $in: chunk } }, '-delivery_date', 50)
      .catch(() => []);
    for (const d of rows || []) {
      if (String(d?.status || '') !== 'completed') continue;
      if (Number(d?.cod_total_amount_required || 0) <= 0) continue;
      touchedCompleted.push(d);
    }
  }

  // ── delivery card credits (loadDeliveryCardCredits port) ──
  const folderRate = Number(config?.folder_rate ?? DEFAULT_FOLDER_RATE);
  const loanRateByLoc = new Map();
  (config?.locations || []).forEach((l) => { if (l?.location_id) loanRateByLoc.set(l.location_id, Number(l.loan_rate || 0)); });
  const deliveryCredits = new Map();
  const aggForCredit = (locId) => {
    if (!deliveryCredits.has(locId)) deliveryCredits.set(locId, { gross: 0, fees: 0, loan: 0, folder: 0, credits: 0, count: 0, lastAt: null });
    return deliveryCredits.get(locId);
  };
  // ── OWNER REQUEST (Oct 9 2026 night): cash-collected deliveries that were
  // actually SWIPED on Square as Debit/Credit must be reflected in the card
  // balance, loan fees and folder fees — without waiting for a manual tender
  // fix in the discrepancy viewer. Square truth lives in the ledger
  // cod_collection rows: a delivery_id-linked row with a card brand means the
  // swipe really happened. The delivery stays recorded Cash in-app (its full
  // amount already DEDUCTS as cash_awaiting_card, mirroring the swipe leaving
  // the card); here we add back the settled net with the ledger's REAL
  // Square fee / loan% / folder% cents. A later viewer Confirm converts the
  // tender, gives the delivery card payments, and this pass skips it
  // (hasCard) — no double count.
  const swipeSince = tuMs != null ? new Date(tuMs - 6 * 3600000).toISOString() : cutoffDate;
  const swipeRowsRaw = await pagedFilter(b44, 'SquareLedgerEntry', { sale_class: 'cod_collection', occurred_at: { $gte: swipeSince } }, '-occurred_at', 20).catch(() => []);
  const swipeIdx = new Map(); // delivery_id -> [ledger rows]
  for (const r of swipeRowsRaw || []) {
    if (String(r?.status || '').toUpperCase() !== 'COMPLETED') continue;
    if (!r?.delivery_id || !String(r?.card_brand || '')) continue;
    const k = String(r.delivery_id);
    if (!swipeIdx.has(k)) swipeIdx.set(k, []);
    swipeIdx.get(k).push(r);
  }
  const seenDelivId = new Set();
  for (const d of completedAll) {
    if (!d?.id || seenDelivId.has(String(d.id))) continue; // tail overlap
    seenDelivId.add(String(d.id));
    // A REFUND IS NOT A COLLECTION (owner report Dec 22 2026): mirrors the client
    // summary — the refund credit is gated by WHEN THE REFUND HAPPENED, not by
    // the collection window, so refunding a COD already counted at the last
    // true-up credits the card instead of moving nothing.
    const _refundStamp = String(d?.cod_refunded_at || '');
    const _refundMs = _refundStamp ? new Date(_refundStamp).getTime() : null;
    const refundSinceTrueUp = _refundMs != null && Number.isFinite(_refundMs) && (tuMs == null || _refundMs >= tuMs);
    if (d?.status !== 'completed' || (!isCountedCredits(d) && !refundSinceTrueUp)) continue;
    const payments = Array.isArray(d?.cod_payments) ? d.cod_payments : [];
    const cardPayments = payments.filter((p) => ['debit', 'credit'].includes(String(p?.type || '').toLowerCase()) && Number(p?.amount) > 0);
    // OWNER REPORT (Nov 29 2026): mirror of the client summary — a COD
    // collected on a card for a store with no Square location (Beverly,
    // Sherwood Park) must credit the card the charge actually rang on.
    let locId = locOfDelivery(d);
    if (!locId) {
      const _swipeRows = swipeIdx.get(String(d?.id)) || [];
      const _swipeRow = _swipeRows.find((r) => r?.location_id) || null;
      locId = _swipeRow?.location_id ? String(_swipeRow.location_id) : null;
    }
    if (!locId) continue;
    const loanRate = loanRateByLoc.get(locId) || 0;
    // Cash-recorded but Square-swiped: credit the settled net from the
    // linked ledger rows (real cents). Recorded card payments below keep
    // their existing per-payment math.
    // REFUNDED COD (owner spec Nov 17 2026): mirrors the client summary — a
    // refunded collected COD keeps the settled money on the store card, and the
    // fee, loan repayment and folder contribution already taken on the sale are
    // not reversed.
    const refundTender = String(d?.cod_refunded_tender || '').toLowerCase();
    const refundOnCard = refundTender ? (refundTender === 'debit' || refundTender === 'credit') : true;
    if (String(d?.cod_refunded_at || '') && !cardPayments.length && refundOnCard) {
      const grossC = Math.round(Number(d?.cod_refunded_amount || 0) * 100);
      if (grossC > 0) {
        const agg = aggForCredit(locId);
        // OWNER SPEC (Dec 7 2026): a refund takes no fee, no loan slice and no
        // folder slice — the entire refunded amount settles back to the card.
        // Mirrors useSquareBalancesSummary (Londonderry 43.82 was crediting 34.28).
        const feeC = 0;
        const loanC = 0;
        const folderC = 0;
        const settledC = grossC;
        agg.gross += grossC; agg.fees += feeC; agg.loan += loanC; agg.folder += folderC;
        agg.credits += settledC; agg.count += 1;
        const refundOcc = String(d?.cod_refunded_at || '');
        if (refundOcc && String(agg.lastAt || '') < refundOcc) agg.lastAt = refundOcc;
      }
      continue;
    }
    if (!cardPayments.length) {
      const swipeRows = swipeIdx.get(String(d.id)) || [];
      if (swipeRows.length) {
        const agg = aggForCredit(locId);
        for (const r of swipeRows) {
          const grossC = Math.round(Number(r?.amount_cents || 0));
          if (!(grossC > 0)) continue;
          const brandTender = String(r.card_brand || '').toUpperCase() === 'INTERAC' ? 'debit' : 'credit';
          const feeC = Number.isFinite(r?.fee_cents) ? Math.round(Number(r.fee_cents)) : estimateCardFeeCents(grossC, brandTender);
          const loanC = Number.isFinite(r?.loan_cents) ? Math.round(Number(r.loan_cents)) : Math.round(grossC * loanRate);
          const folderC = Number.isFinite(r?.folder_cents) ? Math.round(Number(r.folder_cents)) : folderCentsFor(grossC, folderRate);
          const settledC = Number.isFinite(r?.settled_cents) ? Math.round(Number(r.settled_cents)) : Math.max(0, grossC - feeC - loanC - folderC);
          agg.gross += grossC; agg.fees += feeC; agg.loan += loanC; agg.folder += folderC;
          agg.credits += settledC; agg.count += 1;
          const occ = String(r?.occurred_at || '');
          if (occ && String(agg.lastAt || '') < occ) agg.lastAt = occ;
        }
      }
      continue;
    }
    const agg = aggForCredit(locId);
    for (const p of cardPayments) {
      const grossC = Math.round(Number(p.amount) * 100);
      const type = String(p.type || '').toLowerCase();
      // NULL-SAFE (owner report Oct 9 2026 night, fees/settled all ZERO):
      // Number(null) === 0 is "finite", so server reads (explicit nulls for
      // absent fields) made every driver-tapped card payment look like it
      // carried stored 0-cent splits — fee/loan/folder/credits all 0 and the
      // card estimate missed the whole day's settlements. Number.isFinite
      // alone does NOT coerce: null/undefined correctly fail the check.
      const storedC = Number.isFinite(p?.fee_c) && Number.isFinite(p?.folder_c) && Number.isFinite(p?.loan_c);
      // COMBINED-SWIPE LEDGER OVERRIDE (owner Oct 22 2026): a card payment
      // WITHOUT stored split cents that was actually part of a multi-COD
      // swipe must NOT use per-item fee estimates — each item estimating the
      // swipe's fee charges the flat $0.07 portion once PER ITEM and the
      // settlement lands off. squareLedgerSync writes one split entry per COD
      // with the REAL proportional fee/loan/folder/settled cents of the ONE
      // transaction; when the delivery's linked ledger entry carries real
      // cents, those win over estimates. Single-payment swipes are unaffected
      // (their entry cents equal the estimate modulo rounding).
      let feeC = estimateCardFeeCents(grossC, type);
      let loanC = Math.round(grossC * loanRate);
      let folderC = folderCentsFor(grossC, folderRate);
      let settledC = Number.isFinite(p?.settled_c) ? Math.round(Number(p.settled_c)) : -1;
      if (storedC) {
        feeC = Math.round(Number(p.fee_c));
        loanC = Math.round(Number(p.loan_c));
        folderC = Math.round(Number(p.folder_c));
      } else {
        const rows = swipeIdx.get(String(d.id)) || [];
        const match = rows.find((r: any) => Math.round(Number(r?.amount_cents || 0)) === grossC) || (rows.length === 1 ? rows[0] : null);
        if (match && Number.isFinite(match?.fee_cents)) {
          feeC = Math.round(Number(match.fee_cents));
          loanC = Number.isFinite(match.loan_cents) ? Math.round(Number(match.loan_cents)) : loanC;
          folderC = Number.isFinite(match.folder_cents) ? Math.round(Number(match.folder_cents)) : folderC;
          if (!Number.isFinite(p?.settled_c) && Number.isFinite(match.settled_cents)) settledC = Math.round(Number(match.settled_cents));
        }
      }
      if (settledC < 0) settledC = grossC - feeC - loanC - folderC;
      agg.gross += grossC; agg.fees += feeC; agg.loan += loanC; agg.folder += folderC;
      agg.credits += settledC;
      agg.count += 1;
    }
    const doneAt = String(d.actual_delivery_time || '');
    if (doneAt && String(agg.lastAt || '') < doneAt) agg.lastAt = doneAt;
  }
  for (const agg of deliveryCredits.values()) {
    agg.gross = agg.gross / 100; agg.fees = agg.fees / 100; agg.loan = agg.loan / 100;
    agg.folder = agg.folder / 100; agg.credits = agg.credits / 100;
  }

  // ── payouts: real withdrawals only (loadCardPayouts port) ──
  let payouts = [];
  if (config?.trued_up_at) {
    const rows = await pagedFilter(b44, 'SquareLedgerEntry', { occurred_at: { $gte: config.trued_up_at } }, 'created_date', 20).catch(() => []);
    const seenId = new Set(); payouts = [];
    for (const r of rows || []) {
      if (String(r?.entry_kind || '') !== 'store_withdraw') continue;
      const st = String(r?.status || '').toUpperCase();
      if (st === 'PENDING' || st === 'IN_PROGRESS' || st === 'FAILED') continue;
      if (!r?.id || !r?.square_id || seenId.has(r.square_id)) continue;
      seenId.add(r.square_id);
      const cents = Math.abs(Math.round(Number(r.amount_cents || 0)));
      payouts.push({ id: r.id, location_id: r.location_id, amount: cents / 100, amount_cents: cents, occurred_at: r.occurred_at, status: r.status });
    }
  }
  const payoutsByLocMap = new Map();
  for (const p of payouts || []) {
    if (!p?.location_id) continue;
    payoutsByLocMap.set(p.location_id, (payoutsByLocMap.get(p.location_id) || 0) + (Number(p.amount) || 0));
  }
  const payoutCentsByLoc = new Map();
  for (const pw of payouts || []) {
    if (!pw?.location_id) continue;
    if (!payoutCentsByLoc.has(pw.location_id)) payoutCentsByLoc.set(pw.location_id, []);
    payoutCentsByLoc.get(pw.location_id).push(Math.round(Number(pw.amount_cents || 0)));
  }

  // ── refunds window (loadFailedRefundEntries port) ──
  const windowSince = (() => {
    const cutoffD = (tu ? new Date(tu.getTime() - 6 * 3600000) : new Date(Date.now() - 6 * 3600000)).toISOString().slice(0, 10);
    return new Date(new Date(`${cutoffD}T00:00:00Z`).getTime() - 3 * 86400000).toISOString();
  })();
  const refundRows = dedupeBySquareId(await pagedFilter(b44, 'SquareLedgerEntry', { entry_kind: 'refund', occurred_at: { $gte: windowSince } }, 'created_date', 20).catch(() => []));
  const isFailedCodRefunded = (item, locIdForStore) => {
    if (!item) return false;
    const id = item.delivery_id ? String(item.delivery_id) : null;
    const cents = Math.round(Number(item.amount || 0) * 100);
    const delivDate = String(item.date || '').slice(0, 10);
    const locId = locIdForStore ? String(locIdForStore(item.store_id)) : null;
    for (const r of refundRows || []) {
      if (id && String(r?.delivery_id || '') === id) return true;
      if (cents > 0 && Math.round(Number(r?.amount_cents || 0)) === cents &&
        (!locId || String(r?.location_id || '') === locId) &&
        (!delivDate || !r?.occurred_at || String(edmontonWallString(new Date(r.occurred_at))).slice(0, 10) >= delivDate)) return true;
    }
    return false;
  };

  // ── patient names for item rows ──
  const neededPatientIds = [];
  for (const d of allDeliveries) if (d?.patient_id) neededPatientIds.push(d.patient_id);
  const patientNameOf = (pid) => (pid ? patientNames[String(pid)] || null : null);
  const patientNames = await fetchPatientNames(b44, neededPatientIds);

  // ── outstanding detailed (computeCodOutstandingDetailed port) ──
  const byLoc = new Map();
  const aggFor = (locId) => {
    if (!byLoc.has(locId)) byLoc.set(locId, { total: 0, pendingCount: 0, awaitingCount: 0, items: [] });
    return byLoc.get(locId);
  };
  // RETRY INDEXES (owner spec Oct 27 2026 evening): a FAILED COD SHOWS on
  // the store card UNLESS a successfully COMPLETED delivery exists later
  // (same day or another date) for the same patient + amount — that
  // completed retry collected the money, so the failed original must stop
  // showing/deducting. The cod_retried_at stamp and active-retry signatures
  // alone NO LONGER hide a failed row (mirror of the client compute).
  // retryIdx (pending/in_transit/en_route/FAILED) pairs for the
  // EARLIEST-DATE rule — failed retries are covered too, so failed->failed
  // chains collapse to the OLDEST failed row (charged once).
  const retryIdx = new Map();
  const completedRetryIdx = new Map();
  for (const x of allDeliveries) {
    if (!x?.patient_id || !x?.id || !x?.created_date) continue;
    const amt = Math.round(centsOf(x?.cod_total_amount_required));
    if (!(amt > 0)) continue;
    const st = String(x?.status || '');
    const target = ['pending', 'in_transit', 'en_route', 'failed'].includes(st) ? retryIdx
      : (st === 'completed' ? completedRetryIdx : null);
    if (!target) continue;
    const k = String(x.patient_id);
    if (!target.has(k)) target.set(k, []);
    target.get(k).push({ amt, createdT: new Date(x.created_date).getTime(), id: String(x.id) });
  }
  const hasCompletedRetry = (d, amtCents) => {
    const createdT = d?.created_date ? new Date(d.created_date).getTime() : 0;
    for (const e of completedRetryIdx.get(String(d?.patient_id || '')) || []) {
      if (e.amt === amtCents && e.createdT > createdT) return true;
    }
    return false;
  };
  const failedKeepIds = new Set();
  const retryCoveredIds = new Set();
  // OWNER SPEC (Nov 17 2026, failed COD with a scheduled future return): a
  // failed COD whose notes name the patient plus a return dated inside a 3-day
  // window after the failure must STAY on the uncollected card (so it can be
  // marked refunded before it clears), even when a retry or a later completed
  // same-amount delivery would otherwise hide it. A hard 7-day backstop stops
  // anything older from surfacing; today and every future date are included.
  const edmDayKey = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Edmonton', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
  const failedWeekFloor = edmDayKey(Date.now() - 7 * 86400000);
  const normName = (v) => String(v || '').toLowerCase().replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();
  const returnDatesInText = (text, base) => {
    const out = [];
    const baseYear = base.slice(0, 4);
    const years = Array.from(new Set([baseYear, String(new Date().getUTCFullYear())]));
    for (const m of text.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) out.push(`${m[1]}-${m[2]}-${m[3]}`);
    for (const m of text.matchAll(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/g)) {
      const yr = m[3] ? (m[3].length === 2 ? `20${m[3]}` : m[3]) : baseYear;
      out.push(`${yr}-${String(m[1]).padStart(2, '0')}-${String(m[2]).padStart(2, '0')}`);
    }
    const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
    for (const m of text.matchAll(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})\b/gi)) {
      const idx = months.indexOf(m[1].toLowerCase().slice(0, 3));
      if (idx < 0) continue;
      for (const yr of years) out.push(`${yr}-${String(idx + 1).padStart(2, '0')}-${String(m[2]).padStart(2, '0')}`);
    }
    return out;
  };
  const hasFutureReturnWithin3d = (d) => {
    const text = [d?.delivery_notes, d?.delivery_instructions].filter(Boolean).join(' ');
    if (!text) return false;
    const base = String(d?.delivery_date || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(base)) return false;
    const baseMs = Date.parse(base + 'T12:00:00Z');
    if (!Number.isFinite(baseMs)) return false;
    const inWindow = returnDatesInText(text, base).some((ds) => {
      const ms = Date.parse(ds + 'T12:00:00Z');
      return Number.isFinite(ms) && ms > baseMs && ms <= baseMs + 3 * 86400000;
    });
    if (!inWindow) return false;
    const flat = normName(text);
    const name = normName(d?.patient_name);
    if (name && flat.includes(name)) return true;
    const parts = name.split(' ').filter((w) => w.length > 2);
    if (parts.length && parts.every((w) => flat.includes(w))) return true;
    return /return|redeliver|re-deliver|retry/i.test(text);
  };

  // Failed CODs whose Refunded mark is bookkeeping only (no Square refund):
  // they keep deducting the card but never show in the Uncollected lists.
  const refundKeptByLoc = new Map();
  const coversByFailed = new Map();
  const failedHiddenByCompleted = new Set(); // completed same-amount retry collected it
  // RETRY-PAIR REGISTRY (owner report Oct 27 2026 evening, Carmen $64.38
  // Callingwood): a retried COD's CHARGE belongs to its failed ORIGINAL.
  // The completed retry's deductItem is tagged with the ORIGINAL's
  // id/date/created so the true-up gates in computePendingCodDeduction
  // judge the ONE real charge — without this, a failed COD already counted
  // at a card true-up got re-deducted through its retry's 'collected_charge',
  // taking the amount off the card total twice.
  const retryPairById = new Map(); // retryDeliveryId -> { id, date, created }
  // Oldest-first so failed->failed chains collapse to the EARLIEST row.
  const failedRowsAsc = allDeliveries
    .filter((x) => x?.status === 'failed')
    .sort((a, b) => (new Date(a?.created_date || 0).getTime() - new Date(b?.created_date || 0).getTime()));
  const futureReturnIds = new Set();
  for (const d of failedRowsAsc) {
    if (!d?.id) continue;
    if (String(d?.delivery_date || '').slice(0, 10) < failedWeekFloor) continue;
    if (hasFutureReturnWithin3d(d)) futureReturnIds.add(String(d.id));
  }
  for (const d of failedRowsAsc) {
    const required = Number(d?.cod_total_amount_required || 0);
    if (required <= 0 || !isCountedDate(d) || d?.cod_confirmed_collected || !d?.id) continue;
    const amtC = Math.round(centsOf(required));
    const item0 = { delivery_id: d.id, amount: amtC / 100, date: String(d.delivery_date || '').slice(0, 10), store_id: d.store_id };
    const refunded = !!manualRefundMarks[String(d.id)] || isFailedCodRefunded(item0, (sid) => storeToLoc.get(String(sid || '')));
    if (refunded) continue;
    const _createdT = d?.created_date ? new Date(d.created_date).getTime() : 0;
    const _pairOf = { id: String(d.id), date: String(d.delivery_date || '').slice(0, 10), created: d.created_date || null };
    const _setPair = (rid) => { if (rid && !retryPairById.has(String(rid))) retryPairById.set(String(rid), _pairOf); };
    if (d?.cod_retry_delivery_id) _setPair(d.cod_retry_delivery_id);
    const _pk = String(d?.patient_id || '');
    for (const e of (retryIdx.get(_pk) || [])) { if (e.amt === amtC && e.createdT > _createdT) _setPair(e.id); }
    for (const e of (completedRetryIdx.get(_pk) || [])) { if (e.amt === amtC && e.createdT > _createdT) _setPair(e.id); }
    if (retryCoveredIds.has(String(d.id)) && !futureReturnIds.has(String(d.id))) continue; // covered by an OLDER kept failed — chain collapses
    // OWNER SPEC (Oct 27 2026 evening): hide the failed original ONLY when a
    // successfully COMPLETED delivery exists later (same day or another date)
    // for the same amount — it collected the money.
    if (hasCompletedRetry(d, amtC) && !futureReturnIds.has(String(d.id))) { failedHiddenByCompleted.add(String(d.id)); continue; }
    const createdT = d?.created_date ? new Date(d.created_date).getTime() : 0;
    const covers = [];
    for (const e of retryIdx.get(String(d?.patient_id || '')) || []) {
      if (e.amt === amtC && e.createdT > createdT) covers.push(e.id);
    }
    if (covers.length) {
      failedKeepIds.add(String(d.id));
      coversByFailed.set(String(d.id), covers);
      covers.forEach((cid) => retryCoveredIds.add(cid));
    }
  }
  const autoRefundedFailed = [];
  for (const status of ['pending', 'in_transit', 'en_route', 'failed']) {
    const rows = allDeliveries.filter((d) => d?.status === status);
    for (const d of rows || []) {
      const required = Number(d?.cod_total_amount_required || 0);
      if (required <= 0 || !isCountedDate(d) || d?.cod_confirmed_collected) continue;
      // OWNER SPEC (Nov 17 2026): failed CODs only surface inside the hard
      // 7-day lookback; nothing older than a week is listed.
      if (status === 'failed' && String(d?.delivery_date || '').slice(0, 10) < failedWeekFloor) continue;
      const locId = locOfDelivery(d);
      if (!locId) continue;
      const payments = Array.isArray(d?.cod_payments) ? d.cod_payments : [];
      const nonCash = codCollectedNonCashCents(payments);
      const outstanding = Math.max(0, centsOf(required) - nonCash);
      if (outstanding <= 0) continue;
      if (retryCoveredIds.has(String(d.id)) && !(status === 'failed' && futureReturnIds.has(String(d.id)))) continue; // covered by an older kept failed (active OR failed retry)
      // FAILED + COMPLETED retry (owner spec Oct 27 2026 evening): a
      // successfully completed delivery later for the same amount collected
      // the money — the failed original must NOT show or deduct. A stamp or
      // an active/pending retry alone no longer hides a failed row.
      if (status === 'failed' && failedHiddenByCompleted.has(String(d.id)) && !futureReturnIds.has(String(d.id))) continue;
      const item = { delivery_id: d.id, status, amount: outstanding / 100, reason: status === 'failed' ? 'failed_uncollected' : 'pending_or_in_transit', date: String(d.delivery_date || '').slice(0, 10), created_date: d.created_date || null, spend_at: d?.cod_card_spend_at || null, patient: patientNameOf(d.patient_id), store_id: d.store_id, driver_id: d.driver_id || null, delivery_notes: d.delivery_notes || null, ...storeBadgeOf(d.store_id) };
      if (status === 'failed' && failedKeepIds.has(String(d.id))) item.covers_retry_ids = coversByFailed.get(String(d.id)) || [];
      if (status === 'failed') {
        // OWNER REPORT (Dec 25 2026, Bonnie Doon + Callingwood): a manual
        // Refunded mark on a failed COD is bookkeeping — the refund was handled
        // outside the card, so the card keeps its deduction until Square itself
        // shows the refund. Client parity with useSquareBalancesSummary.
        const _ledgerRefunded = isFailedCodRefunded(item, (sid) => storeToLoc.get(String(sid || '')));
        if (!_ledgerRefunded && (manualRefundMarks[String(d.id)] || String(d?.cod_refunded_at || ''))) {
          if (!refundKeptByLoc.has(locId)) refundKeptByLoc.set(locId, []);
          refundKeptByLoc.get(locId).push({ ...item, reason: 'refunded_bookkeeping' });
          continue;
        }
        if (manualRefundMarks[String(d.id)]) continue;
        if (isFailedCodRefunded(item, (sid) => storeToLoc.get(String(sid || '')))) {
          const amtC = Math.round(centsOf(required));
          const rr = (refundRows || []).find((r) => String(r?.delivery_id || '') === String(d.id) ||
            (Math.round(Number(r?.amount_cents || 0)) === amtC && String(r?.location_id || '') === locId));
          autoRefundedFailed.push({ ...item, loc_id: locId, refund_at: rr?.occurred_at || null });
          continue;
        }
      }
      const agg = aggFor(locId);
      agg.total += outstanding; agg.pendingCount += 1;
      agg.items.push(item);
    }
  }
  // cash-collected completed CODs (display rows; deduction via deductItems)
  const cashByLoc = new Map();
  const seenCash = new Set();
  for (const d of completedAll) {
    if (!d?.id || seenCash.has(String(d.id))) continue;
    seenCash.add(String(d.id));
    const required = Number(d?.cod_total_amount_required || 0);
    if (required <= 0 || !isCountedDate(d)) continue;
    const payments = Array.isArray(d?.cod_payments) ? d.cod_payments : [];
    // Cash AND E-Transfer (owner spec Nov 20 2026) both await the drawer.
    const hasCash = payments.some((p) => ['cash', 'e-transfer', 'etransfer', 'e_transfer', 'e transfer'].includes(String(p?.type || '').trim().toLowerCase()));
    const hasCard = payments.some((p) => ['debit', 'credit'].includes(String(p?.type || '').toLowerCase()));
    if (!hasCash || hasCard) continue;
    const locId = locOfDelivery(d);
    if (!locId) continue;
    if (!cashByLoc.has(locId)) cashByLoc.set(locId, []);
    cashByLoc.get(locId).push({
      delivery_id: d.id, status: 'completed', amount: centsOf(required) / 100,
      reason: 'cash_collected', date: String(d.delivery_date || '').slice(0, 10),
      created_date: d.created_date || null,
      patient: patientNameOf(d.patient_id), store_id: d.store_id, driver_id: d.driver_id || null, ...storeBadgeOf(d.store_id)
    });
  }
  // collected-charge / cash-awaiting-card deduction items (owner rules Oct 7/Oct 9)
  const deductByLoc = new Map();
  const seenDeduct = new Set();
  for (const d of [...completedAll, ...touchedCompleted]) {
    if (!d?.id || seenDeduct.has(String(d.id))) continue;
    seenDeduct.add(String(d.id));
    const required = Number(d?.cod_total_amount_required || 0);
    // A delivery the owner explicitly touched since the true-up, or one whose
    // card spend landed after it, stays in the deduction pool whatever its
    // date (client parity: inBalanceScope / isCountedCredits).
    const _markTouch = (marksMap as any)[String(d.id)]?.touchedAt
      ? new Date((marksMap as any)[String(d.id)].touchedAt).getTime() : null;
    const touchedAfterTrueUp = _markTouch != null && Number.isFinite(_markTouch) && (tuMs == null || _markTouch >= tuMs);
    const _spendT = d?.cod_card_spend_at ? new Date(d.cod_card_spend_at).getTime() : null;
    const spentAfterTrueUp = _spendT != null && Number.isFinite(_spendT) && (tuMs == null || _spendT >= tuMs);
    if (required <= 0 || !(isCountedDate(d) || touchedAfterTrueUp || spentAfterTrueUp)) continue;
    const locId = locOfDelivery(d);
    if (!locId) continue;
    const pays = Array.isArray(d?.cod_payments) ? d.cod_payments : [];
    const cardCollected = pays.some((p) => ['debit', 'credit'].includes(String(p?.type || '').toLowerCase()));
    if (!deductByLoc.has(locId)) deductByLoc.set(locId, []);
    // RETRY PAIR (Oct 27 2026): a completed retry of a failed ORIGINAL
    // carries the ORIGINAL's charge identity — the true-up gates then see
    // one charge, counted once.
    const _pair = retryPairById.get(String(d.id));
    deductByLoc.get(locId).push({
      delivery_id: _pair ? _pair.id : d.id, status: 'completed', amount: centsOf(required) / 100,
      // in_window drives DISPLAY only: a past-window completed charge still
      // deducts, it just is not part of the current figure.
      in_window: isCountedDate(d),
      reason: cardCollected ? 'collected_charge' : 'cash_awaiting_card',
      // CARD-SPEND STAMP (owner report Nov 3 2026, Callingwood/Scona Anastasia
      // $97.97 — parity with the client that was fixed Nov 1): a COD converted
      // to Debit/Credit on the Square card AFTER the true-up is credited as new
      // card money, so its charge must pull the same amount back off the card.
      // Without the stamp on the item the deduction gate could not see it.
      spend_at: _pair ? null : (d?.cod_card_spend_at || null),
      date: _pair ? _pair.date : String(d.delivery_date || '').slice(0, 10),
      created_date: _pair ? _pair.created : (d.created_date || null),
      patient: patientNameOf(d.patient_id), store_id: d.store_id,
      driver_id: d.driver_id || null, ...storeBadgeOf(d.store_id),
    });
  }
  const codOutstandingDetailed = {};
  if (autoRefundedFailed.length) codOutstandingDetailed.autoRefundedFailed = autoRefundedFailed;
  const allLocs = new Set([...byLoc.keys(), ...deductByLoc.keys(), ...cashByLoc.keys()]);
  for (const locId of allLocs) {
    const agg = byLoc.get(locId) || { total: 0, pendingCount: 0, awaitingCount: 0, items: [] };
    codOutstandingDetailed[locId] = { location_id: locId, total: agg.total / 100, pending_count: agg.pendingCount, awaiting_count: agg.awaitingCount, items: agg.items.slice(0, 50), deductItems: deductByLoc.get(locId) || [], cashItems: cashByLoc.get(locId) || [] };
  }
  const codOutstanding = {};
  for (const [locId, agg] of Object.entries(codOutstandingDetailed)) {
    if (locId === 'autoRefundedFailed') continue;
    codOutstanding[locId] = agg?.total ?? agg;
  }

  // ── weekly totals + daily remaining ──
  const weeklyByStore = new Map();
  for (const d of allDeliveries) {
    const dd = String(d?.delivery_date || '');
    if (dd < weekFrom || dd >= today) continue;
    if (d?.status === 'cancelled') continue;
    const required = Number(d?.cod_total_amount_required || 0);
    if (required <= 0 || !d?.store_id) continue;
    weeklyByStore.set(String(d.store_id), (weeklyByStore.get(String(d.store_id)) || 0) + required);
  }
  const dailyRemainingByStore = new Map();
  for (const status of ['pending', 'in_transit', 'en_route', 'failed']) {
    for (const d of allDeliveries.filter((x) => x?.status === status)) {
      if (String(d?.delivery_date || '') !== today) continue;
      const required = Number(d?.cod_total_amount_required || 0);
      if (required <= 0 || d?.cod_confirmed_collected) continue;
      const payments = Array.isArray(d?.cod_payments) ? d.cod_payments : [];
      const nonCash = codCollectedNonCashCents(payments);
      const out = Math.max(0, centsOf(required) - nonCash);
      if (out <= 0) continue;
      const key = String(d?.store_id || '');
      const rec = dailyRemainingByStore.get(key) || { count: 0, total: 0 };
      rec.count += 1; rec.total += out / 100;
      dailyRemainingByStore.set(key, rec);
    }
  }
  const weeklyAvgByLoc = {};
  {
    const totals = new Map();
    for (const [storeId, locId] of storeToLoc.entries()) {
      const t = Number(weeklyByStore.get(String(storeId)) || 0);
      if (!t) continue;
      totals.set(locId, (totals.get(locId) || 0) + t);
    }
    for (const [locId, t] of totals.entries()) weeklyAvgByLoc[locId] = t / COD_WINDOW_DAYS;
  }

  // ── per-card balance math (computeByLocId port) ──
  const byLocId = new Map();
  // CARD ADJUSTMENTS (owner rule Nov 18 2026, Londonderry $10.50): a COD that
  // was deducted from the card estimate and then removed (COD cleared, or its
  // delivery deleted) is added back here so the balance stops reading short.
  // Scope mirrors credits/withdrawals: since the last true-up.
  const adjCentsByLoc = new Map<string, number>();
  // OWNER REPORT Dec 3 2026 (Diana Watamaniuk $36.63, Callingwood): clearing the
  // COD on a FAILED stop whose money is still carried by the retried stop is the
  // right step, but the reversal then also credited the card back, so the one
  // remaining deduction vanished and the card read $36.63 HIGH. A reversal is
  // only owed when that money no longer deducts anywhere, so any adjustment
  // whose patient + cents is still live in the location's deduction lists is
  // skipped (this also self-heals adjustments already written).
  const _moneyKey = (name: any) => String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const liveDeductKeysByLoc = new Map<string, Set<string>>();
  for (const [locId, bucket] of Object.entries((codOutstandingDetailed as any) || {})) {
    const keys = new Set<string>();
    for (const listName of ['items', 'deductItems', 'cashItems']) {
      for (const it of (((bucket as any)?.[listName]) || [])) {
        const cents = Math.round(Number(it?.amount || 0) * 100);
        const key = _moneyKey(it?.patient);
        if (cents > 0 && key) keys.add(`${key}|${cents}`);
      }
    }
    if (keys.size) liveDeductKeysByLoc.set(String(locId), keys);
  }
  // SELF-HEAL (owner report Dec 18 2026, Lorne Edey 8.51 Bonnie Doon): a COD
  // removal reversal is only owed for a COD counted AT the true-up, because only
  // that charge is excluded from the live deduction math. An adjustment for any
  // other delivery credits money that clearing the COD already released, so it
  // is ignored here as well as in the two client computes.
  const _countedIds = new Set<string>(((config as any)?.trued_up_counted_ids || []).map((v: any) => String(v)));
  for (const a of (Array.isArray((config as any)?.card_adjustments) ? (config as any).card_adjustments : [])) {
    const locId = String(a?.location_id || '');
    if (!locId) continue;
    if (tuMs != null) {
      const at = a?.at ? new Date(a.at).getTime() : null;
      if (at == null || !Number.isFinite(at) || at < tuMs) continue;
    }
    const cents = Math.round(Number(a?.amount_cents || 0));
    if (!cents) continue;
    if (a?.delivery_id && !_countedIds.has(String(a.delivery_id))) continue;
    const liveKeys = liveDeductKeysByLoc.get(locId);
    if (liveKeys && liveKeys.has(`${_moneyKey(a?.patient_name)}|${cents}`)) continue;
    adjCentsByLoc.set(locId, (adjCentsByLoc.get(locId) || 0) + cents);
  }
  // MANUAL CARD TRANSFERS (owner report Dec 4 2026: the low-balance alert called
  // Londonderry's card negative while the Balances page showed it positive, and
  // the gap was exactly the owner's own +70.00 BD->LD move). The page has always
  // applied these; this compute did not, so anything reading it (the balance
  // watch workflow included) quoted a card short by its transfers. Same rule:
  // the source card loses it, the destination card gains it, folder moves are
  // the folder total's business.
  const transferCentsByLoc = new Map<string, number>();
  for (const t of (Array.isArray((config as any)?.manual_transfers) ? (config as any).manual_transfers : [])) {
    const cents = Math.round(Number(t?.amount_cents || 0));
    if (!(cents > 0)) continue;
    const from = String(t?.from || '');
    const to = String(t?.to || '');
    if (!from && !to) continue;
    if (tuMs != null) {
      const at = t?.at ? new Date(t.at).getTime() : null;
      if (at == null || !Number.isFinite(at) || at < tuMs) continue;
    }
    if (from) transferCentsByLoc.set(from, (transferCentsByLoc.get(from) || 0) - cents);
    if (to) transferCentsByLoc.set(to, (transferCentsByLoc.get(to) || 0) + cents);
  }
  // PENDING SWIPES (owner report Dec 19 2026: "Drivers are not getting the Pending
  // swipe totals calculated into their balances" — Bonnie Doon read 158.26 here
  // while the Balances page read 10.31, and the gap was the owner's own 147.95
  // logged swipe). A logged swipe that is still open is real money already off the
  // card and the page has always deducted it; this compute did not, so anything
  // reading it (the balance watch included) quoted the card high. Same rules as the
  // page: a swipe that already existed at the true-up is inside the typed balance,
  // and a swipe whose cents already deduct as a COD is the same money.
  const openSwipeRows = await b44.asServiceRole.entities.PendingCardSwipe
    .filter({ status: 'open' }, { sort: '-swiped_at', limit: 200 })
    .catch(() => []);
  // OWNER RULE (Dec 25 2026): "if a pending swipe is Dismissed even after a true
  // up the amount is returned to the card always." Dismissals are a CREDIT, not
  // just the absence of a deduction, because a swipe that predates the true-up
  // has its deduction baked into the typed balance and has nothing left to
  // release. Only dismissals from SWIPE_DISMISS_CREDIT_SINCE are credited, so
  // rows dismissed before this rule existed never move historical balances.
  const SWIPE_DISMISS_CREDIT_SINCE = '2026-12-25T19:00:00Z';
  const dismissedSwipeRows = await b44.asServiceRole.entities.PendingCardSwipe
    .filter({ status: 'dismissed' }, { sort: '-cleared_at', limit: 200 })
    .catch(() => []);
  const swipeStampOf = (row: any) => {
    const raw = row?.created_date || row?.created_at || row?.swiped_at || null;
    if (!raw) return NaN;
    const str = String(raw).trim();
    const hasZone = /(?:z|[+-]\d{2}:?\d{2})$/i.test(str);
    const t = new Date(hasZone ? str : `${str}Z`).getTime();
    return Number.isFinite(t) ? t : NaN;
  };
  for (const loc of (config.locations || [])) {
    const _dc = deliveryCredits.get?.(loc.location_id) || {};
    const credits = Number(_dc.credits || 0);
    const loan = Number(_dc.loan || 0);
    const withdrawn = (payoutCentsByLoc.get?.(loc.location_id) || []).reduce((sum, c) => sum + (Number(c) || 0), 0) / 100;
    const outstandingItems = [
      ...((codOutstandingDetailed?.[loc.location_id]?.items) || []),
      ...((codOutstandingDetailed?.[loc.location_id]?.deductItems) || []),
      ...(refundKeptByLoc.get(String(loc.location_id)) || []),
    ];
    // computePendingCodDeduction port
    let pendingDeductCents = 0; let pendingDeductCount = 0;
    const deductedCents = new Set<number>();
    const tuCutoffDate = tuMs != null ? new Date(tuMs - 6 * 3600000).toISOString().slice(0, 10) : null;
    for (const it of outstandingItems) {
      if (!['pending', 'in_transit', 'en_route', 'failed', 'completed'].includes(String(it?.status || ''))) continue;
      const id = it?.delivery_id ? String(it.delivery_id) : null;
      const cents = Math.round(Number(it?.amount || 0) * 100);
      if (!(cents > 0)) continue;
      deductedCents.add(cents);
      const mark = id ? marksMap[id] : null;
      // CLICK BEATS SNAPSHOT (owner report Dec 21 2026, James Grant / Bonnie
      // Doon: "I just marked a Not swiped Bonnie Doon COD to Card Spend ... it
      // did not deduct the amount from the Card balance"). The client has always
      // let an explicit badge click outrank the true-up snapshot's neutral set
      // (`countedIds.has(id) && !clickedNow`); this compute skipped every counted
      // id outright, so the shared snapshot, the sidebar badge and the low
      // balance alerts kept reading the card exactly one COD high after the
      // click. Same escape here.
      const clickedT = mark?.touchedAt ? new Date(mark.touchedAt).getTime() : null;
      const clickedNow = clickedT != null && Number.isFinite(clickedT) && (tuMs == null || clickedT >= tuMs);
      // SWITCHED TO CARD SPEND TODAY (owner spec Dec 21 2026): a COD switched
      // from Not Swiped to Card Spend today deducts today, whatever the
      // snapshot says; the rule expires with the business day.
      const switchedToCardToday = mark?.mode === 'card' && clickedT != null && Number.isFinite(clickedT) &&
        edmontonBusinessDayKey(new Date(clickedT)) === edmontonBusinessDayKey(new Date());
      if (id && countedSnapshot.has(id) && !clickedNow) continue;
      const createdT = it?.created_date ? new Date(it.created_date).getTime() : null;
      const isNewSinceTrueUp = tuMs != null && createdT != null && createdT >= tuMs;
      const inScopeAtTrueUp = tuCutoffDate != null && String(it?.date || '') >= tuCutoffDate;
      const amountAddedSinceTrueUp = !isNewSinceTrueUp && inScopeAtTrueUp;
      const touchedT = mark?.touchedAt ? new Date(mark.touchedAt).getTime() : null;
      const isTouchedSinceTrueUp = touchedT != null && Number.isFinite(touchedT) && (tuMs == null || touchedT >= tuMs);
      // CARD CHARGED SINCE TRUE-UP (client parity, fixed there Nov 1 2026):
      // a card-spend stamp after the true-up is NEW card activity, so its
      // charge deducts even when the delivery itself predates the true-up.
      const spendT = it?.spend_at ? new Date(it.spend_at).getTime() : null;
      const isChargedSinceTrueUp = tuMs != null && spendT != null && Number.isFinite(spendT) && spendT >= tuMs;
      if (switchedToCardToday) {pendingDeductCents += cents;pendingDeductCount += 1;continue;}
      if (!isNewSinceTrueUp && !amountAddedSinceTrueUp && !isTouchedSinceTrueUp && !isChargedSinceTrueUp) continue;
      // NOT TAPPED — UNLESS THE CARD WAS CHARGED AFTERWARDS (owner report
      // Nov 3 2026, the $97.97 Callingwood/Scona COD): the mark claims the COD
      // was never swiped, so it stops suppressing the deduction once the
      // delivery carries a card-spend stamp newer than the mark. A stale mark
      // left the credit on the card and the charge off it, so Callingwood read
      // exactly one COD high ($191.19 vs $93.22). Client parity.
      const markAt = mark?.touchedAt ? new Date(mark.touchedAt).getTime() : null;
      const spendMs = spendT != null && Number.isFinite(spendT) ? spendT : null;
      const markSupersededBySpend = spendMs != null && (markAt == null || !Number.isFinite(markAt) || spendMs >= markAt);
      if (mark?.notTapped === true && !markSupersededBySpend) continue;
      pendingDeductCents += cents; pendingDeductCount += 1;
    }
    let swipeCents = 0;
    for (const row of (openSwipeRows || [])) {
      if (String(row?.location_id || '') !== String(loc.location_id)) continue;
      const c = Math.round(Number(row?.amount_cents || 0));
      if (!(c > 0)) continue;
      if (deductedCents.has(c)) continue; // same money as a COD already deducting
      const stamp = swipeStampOf(row);
      if (tuMs != null && Number.isFinite(stamp) && stamp <= tuMs) continue; // inside the typed balance
      swipeCents += c;
    }
    const adjCents = adjCentsByLoc.get(String(loc.location_id)) || 0;
    const transferCents = transferCentsByLoc.get(String(loc.location_id)) || 0;
    // Dismissed swipes hand their amount back to the card (owner rule Dec 25 2026).
    const _dismissFrom = new Date(SWIPE_DISMISS_CREDIT_SINCE).getTime();
    const dismissedSwipeCreditCents = (dismissedSwipeRows || [])
      .filter((r: any) => String(r?.location_id || '') === String(loc.location_id))
      .filter((r: any) => {
        const at = new Date(String(r?.cleared_at || '')).getTime();
        if (!Number.isFinite(at) || !Number.isFinite(_dismissFrom) || at < _dismissFrom) return false;
        // TRUE-UP CUTOFF (owner report Dec 28 2026 — the $150.79 vs $41.13 bug):
        // a true-up types the real Square balance, so a dismissal that happened
        // BEFORE it is already inside the typed balance and crediting it again
        // double-counts. Londonderry's $103.57 and Callingwood's $6.09 both
        // predated the 19:58:05Z true-up and inflated the cards by $109.66.
        if (Number.isFinite(tuMs) && at < (tuMs as number)) return false;
        return true;
      })
      .filter((r: any) => {
        const c = Math.round(Number(r?.amount_cents || 0));
        if (!(c > 0)) return false;
        // Same money still deducting as a COD here: never hand it back twice.
        return !deductedCents.has(c);
      })
      .reduce((sum: number, r: any) => sum + Math.round(Number(r.amount_cents || 0)), 0);
    const cardEstimate = (Math.round(Number(loc.card_start || 0) * 100) + Math.round(credits * 100) - Math.round(withdrawn * 100) - pendingDeductCents - swipeCents + dismissedSwipeCreditCents + adjCents + transferCents) / 100;
    const codAvg = Math.round(Number(weeklyAvgByLoc?.[loc.location_id] || 0) * 100) / 100;
    byLocId.set(loc.location_id, {
      name: loc.name || loc.location_id,
      cardEstimate,
      pendingSwipeCents: Math.round(swipeCents) / 100,
      dismissedSwipeCredit: Math.round(dismissedSwipeCreditCents) / 100,
      loanRemaining: Math.round(Math.max(0, Number(loc.loan_start || 0) - loan) * 100) / 100,
      codAvg,
      sweptOut: Math.round(withdrawn * 100) / 100,
      chargedToCard: 0,
      chargedCount: 0,
      pendingDeducted: Math.round(pendingDeductCents) / 100,
      pendingDeductCount,
      storeCardSpend: 0,
      level: getBalanceLevel(cardEstimate, codAvg),
    });
  }

  // ── PAYMENT DISCREPANCIES (owner spec Oct 9 2026 night): flag every COD
  // whose RECORDED collection type in the app disagrees with what Square
  // actually saw, over the last 60 days — NO auto-updates of the in-app
  // collection type (the previous auto tender-fix cross-check is retired).
  // The owner reviews the flags in the Payment discrepancies viewer and
  // CONFIRMS each one there; the confirm applies the type fix + normal
  // fee/loan/folder math client-side. Flag kinds:
  //   cash_swiped     — recorded Cash, but Square shows a Debit/Credit swipe
  //   type_mismatch   — recorded Debit but Square shows Credit (or reverse)
  //   mixed_tenders   — delivery carries BOTH Debit and Credit entries vs one Square brand
  //   missing_payment — recorded Debit/Credit but no Square payment found
  //                     (only flagged once 3 days old, past ledger-sync lag)
  // Matching: ledger cod_collection rows linked by delivery_id (squareLedgerSync
  // stamps the split rows of grouped rings too), else an exact
  // amount+location+day match among UNLINKED rows. Records live in the
  // CodBadgeChangeLog entity (action='discrepancy'): open rows are upserted,
  // rows whose mismatch heals are auto-marked 'resolved', and confirmed /
  // dismissed rows are never touched or recreated.
  {
    const nowIso = new Date().toISOString();
    const sixtyDaysAgo = new Date(Date.now() - 60 * 86400000).toISOString().slice(0, 10);
    const tenderSince = new Date(Date.now() - 60 * 86400000).toISOString();
    // 60-day completed COD deliveries (filter narrowed by $gt; fallback
    // fetches the bare date window and narrows in code if $gt unsupported).
    let codDeliveries = [];
    try {
      codDeliveries = await pagedFilter(b44, 'Delivery', { status: 'completed', delivery_date: { $gte: sixtyDaysAgo }, cod_total_amount_required: { $gt: 0 } }, '-delivery_date', 40);
    } catch (_) {
      const rawRows = await pagedFilter(b44, 'Delivery', { status: 'completed', delivery_date: { $gte: sixtyDaysAgo } }, '-delivery_date', 40).catch(() => []);
      codDeliveries = (rawRows || []).filter((d) => Number(d?.cod_total_amount_required || 0) > 0);
    }
    // Ledger cod_collection rows (60d): linked index by delivery_id + an
    // unlinked index by amount|location|Edmonton-day for fallback matching.
    const codRows = await pagedFilter(b44, 'SquareLedgerEntry', { sale_class: 'cod_collection', occurred_at: { $gte: tenderSince } }, '-occurred_at', 40).catch(() => []);
    const brandByDelivery = new Map(); // delivery_id -> { brands:Set, squareIds:[], tender: 'debit'|'credit' }
    const unlinkedIdx = new Map(); // `${loc}|${day}|${cents}` -> [entry,...]
    for (const r of codRows || []) {
      if (String(r?.status || '').toUpperCase() !== 'COMPLETED') continue;
      const brand = String(r?.card_brand || '').toUpperCase();
      const day = r?.occurred_at ? String(edmontonWallString(new Date(r.occurred_at))).slice(0, 10) : null;
      const cents = Math.round(Number(r?.amount_cents || 0));
      const tender = brand === 'INTERAC' ? 'debit' : (brand ? 'credit' : null);
      if (r?.delivery_id) {
        const id = String(r.delivery_id);
        const rec = brandByDelivery.get(id) || { brands: new Set(), squareIds: [], tender: null, cents: 0 };
        if (brand) rec.brands.add(brand);
        if (tender) rec.tender = tender;
        if (r?.square_id) rec.squareIds.push(r.square_id);
        // Square's OWN recorded amount for this delivery (owner spec Nov 5 2026:
        // the discrepancies list must only show rows where the in-app amount
        // differs from what Square recorded).
        rec.cents = Number(rec.cents || 0) + cents;
        brandByDelivery.set(id, rec);
      } else if (day && cents > 0 && tender) {
        const k = `${r?.location_id || ''}|${day}|${cents}`;
        if (!unlinkedIdx.has(k)) unlinkedIdx.set(k, []);
        unlinkedIdx.get(k).push({ tender, square_id: r?.square_id || null, occurred_at: r?.occurred_at || null });
      }
    }
    const todayKey = edmontonBusinessDayKey(new Date());
    const lagCutoffMs = Date.now() - 3 * 86400000;
    const detected = new Map(); // delivery_id -> {kind, actual, detail, square_id}
    for (const d of codDeliveries || []) {
      if (!d?.id) continue;
      const payments = Array.isArray(d?.cod_payments) ? d.cod_payments.filter(Boolean) : [];
      if (!payments.length) continue; // nothing recorded — no recorded type to compare
      const cardEntries = payments.filter((p) => ['debit', 'credit'].includes(String(p?.type || '').toLowerCase()));
      const recordedIsCash = !cardEntries.length;
      const recCardTypes = [...new Set(cardEntries.map((p) => String(p?.type || '').toLowerCase()))];
      const recordedLabel = recordedIsCash ? 'Cash' : (recCardTypes.length > 1 ? 'mixed Debit+Credit' : (recCardTypes[0] === 'debit' ? 'Debit' : 'Credit'));
      // actual Square tender: linked rows first, else exact unlinked match
      let actual = null; let squareId = null; let squareCents = null;
      const linked = brandByDelivery.get(String(d.id));
      if (linked?.tender) {
        actual = linked.tender;
        squareId = linked.squareIds[0] || null;
        squareCents = Number(linked.cents || 0) || null;
      }
      if (!actual) {
        const locId = storeToLoc.get(String(d?.store_id || '')) || '';
        const day = String(d?.delivery_date || '').slice(0, 10);
        const tryCents = [...new Set([Math.round(Number(d?.cod_total_amount_required || 0) * 100), ...cardEntries.map((p) => Math.round(Number(p?.amount || 0) * 100))])].filter((c) => c > 0);
        for (const c of tryCents) {
          const hit = (unlinkedIdx.get(`${locId}|${day}|${c}`) || [])[0];
          if (hit) { actual = hit.tender; squareId = hit.square_id; squareCents = c; break; }
        }
      }
      const appCents = Math.round(Number(d?.cod_total_amount_required || 0) * 100);
      const amountDiffers = Number.isFinite(squareCents) && squareCents > 0 && squareCents !== appCents;
      const actualLabel = actual === 'debit' ? 'Debit' : (actual === 'credit' ? 'Credit' : null);
      if (recordedIsCash && actual) {
        detected.set(String(d.id), { kind: 'cash_swiped', recorded: 'cash', actual, detail: `Recorded Cash · Square shows ${actualLabel}${amountDiffers ? ` · app $${(appCents / 100).toFixed(2)} vs Square $${(squareCents / 100).toFixed(2)}` : ''}`, square_id: squareId, squareCents });
      } else if (!recordedIsCash && actual) {
        // OWNER SPEC (Nov 5 2026): a card-label swap (app says Debit, Square says
        // Credit) with the SAME money is not a discrepancy — it only showed up
        // because the driver's POS reports the brand differently. Those rows now
        // need a real money difference to be flagged. Cash-vs-card and
        // no-payment-on-Square still always flag: the money itself moved wrong.
        const _moneyDiff = amountDiffers;
        const _amountNote = _moneyDiff ? ` · app $${(appCents / 100).toFixed(2)} vs Square $${(squareCents / 100).toFixed(2)}` : '';
        if (recCardTypes.length > 1 && _moneyDiff) {
          detected.set(String(d.id), { kind: 'mixed_tenders', recorded: 'mixed', actual, detail: `Recorded ${recordedLabel} · Square shows ${actualLabel}${_amountNote}`, square_id: squareId, squareCents });
        } else if (recCardTypes.length === 1 && recCardTypes[0] !== actual && _moneyDiff) {
          detected.set(String(d.id), { kind: 'type_mismatch', recorded: recCardTypes[0], actual, detail: `Recorded ${recordedLabel} · Square shows ${actualLabel}${_amountNote}`, square_id: squareId, squareCents });
        }
      } else if (!recordedIsCash && !actual) {
        // no Square payment found — only flag once past the ledger-sync lag
        const delivMs = d?.delivery_date ? new Date(`${String(d.delivery_date).slice(0, 10)}T12:00:00Z`).getTime() : 0;
        if (delivMs && delivMs < lagCutoffMs) {
          detected.set(String(d.id), { kind: 'missing_payment', recorded: recCardTypes.length > 1 ? 'mixed' : recCardTypes[0], actual: null, detail: `Recorded ${recordedLabel} · no payment found on Square`, square_id: null });
        }
      }
      void todayKey;
    }
    // Upsert into CodBadgeChangeLog (action='discrepancy').
    const existingRows = await pagedFilter(b44, 'CodBadgeChangeLog', { action: 'discrepancy' }, '-changed_at', 40).catch(() => []);
    const byDelivRec = new Map(); // delivery_id -> newest record
    for (const r of existingRows || []) {
      if (!r?.delivery_id) continue;
      const prev = byDelivRec.get(String(r.delivery_id));
      if (!prev || String(r?.changed_at || '') > String(prev?.changed_at || '')) byDelivRec.set(String(r.delivery_id), r);
    }
    const patientIds = (codDeliveries || []).map((d) => d?.patient_id).filter(Boolean);
    const discPatientNames = await fetchPatientNames(b44, patientIds);
    for (const d of codDeliveries || []) {
      const id = String(d?.id);
      const det = detected.get(id);
      const prev = byDelivRec.get(id);
      const prevStatus = prev ? String(prev?.status || 'open') : null;
      const cents = Math.round(Number(d?.cod_total_amount_required || 0) * 100);
      const storeName = storeNames.get(String(d?.store_id || '')) || null;
      const si = storeInfoById.get(String(d?.store_id || '')) || null;
      const patientName = d?.patient_id ? discPatientNames[String(d.patient_id)] || null : null;
      if (!det) {
        // mismatch healed (e.g. confirm already applied) — resolve open rows
        if (prev && (prevStatus === 'open' || prevStatus === 'resolved')) {
          if (prevStatus === 'open') await b44.entities.CodBadgeChangeLog.update(prev.id, { status: 'resolved' }).catch(() => {});
        }
        continue;
      }
      if (prev && (prevStatus === 'confirmed' || prevStatus === 'dismissed')) continue; // owner already handled — never recreate
      const row = {
        changed_at: nowIso,
        action: 'discrepancy',
        detail: det.detail,
        delivery_id: id,
        delivery_ids: [id],
        delivery_date: String(d?.delivery_date || '') || null,
        actual_delivery_time: d?.actual_delivery_time ? String(d.actual_delivery_time) : null,
        patient_names: patientName,
        store_name: storeName,
        store_abbrev: si?.abbreviation || null,
        store_color: si?.color || null,
        amount_cents: cents,
        square_amount_cents: Number.isFinite(det.squareCents) ? det.squareCents : null,
        discrepancy_kind: det.kind,
        recorded_type: det.recorded || null,
        actual_type: det.actual,
        square_id: det.square_id,
        status: 'open',
        changed_by_name: 'Square sync (auto)',
      };
      if (prev) {
        const same = String(prev?.detail || '') === det.detail && String(prev?.discrepancy_kind || '') === det.kind && Math.round(Number(prev?.amount_cents || 0)) === cents;
        if (!same) {
          await b44.entities.CodBadgeChangeLog.update(prev.id, row).catch(() => {});
        } else {
          // Backfill the display-only fields onto legacy rows (created before
          // these fields existed) without resetting changed_at — one-time patch.
          const backfill = {};
          if (prev.store_abbrev == null && row.store_abbrev) backfill.store_abbrev = row.store_abbrev;
          if (prev.store_color == null && row.store_color) backfill.store_color = row.store_color;
          if (prev.delivery_date == null && row.delivery_date) backfill.delivery_date = row.delivery_date;
          if (prev.actual_delivery_time == null && row.actual_delivery_time) backfill.actual_delivery_time = row.actual_delivery_time;
          if (Object.keys(backfill).length > 0) await b44.entities.CodBadgeChangeLog.update(prev.id, backfill).catch(() => {});
        }
      } else {
        await b44.entities.CodBadgeChangeLog.create(row).catch(() => {});
      }
    }
    // CONCURRENT-RUN HEAL (owner report Oct 10 2026, 221 records with
    // per-delivery duplicates on the first scan): two computes racing (two
    // devices' page loads within the same seconds) both see "no existing
    // record" and double-create the same delivery's flag. Sweep the open
    // rows once more and delete older duplicates per delivery_id (sorted
    // -changed_at, first hit is the newest) — self-heals on every compute.
    const after = await pagedFilter(b44, 'CodBadgeChangeLog', { action: 'discrepancy', status: 'open' }, '-changed_at', 40).catch(() => []);
    const seenOpen = new Set();
    const dupIds = [];
    for (const r of after || []) {
      const k = String(r?.delivery_id || '');
      if (!k) continue;
      if (seenOpen.has(k)) dupIds.push(r.id);
      else seenOpen.add(k);
    }
    for (const id of dupIds) await b44.entities.CodBadgeChangeLog.delete(id).catch(() => {});
  }

  const payload = {
    byLocId: [...byLocId],
    payoutsByLoc: [...payoutsByLocMap],
    storeToLoc: [...storeToLoc],
    weeklyByStore: [...weeklyByStore],
    storeNames: [...storeNames],
    dailyRemainingByStore: [...dailyRemainingByStore],
    codOutstandingDetailed,
    config,
    configRecordId: cfgRecordId,
    deliveryCredits: [...deliveryCredits],
    sales: [],
    payouts: payouts || [],
    savedAt: new Date().toISOString(),
  };
  return { payload, autoRefundedFailed };
}

// ── PAYLOAD SHARDS (owner spec Nov 3 2026) ────────────────────────────────
// The summary is tens of KB and the realtime transport slims any field over
// 10 KB, which turned every publish into "Realtime broadcast for
// SquareBalancesSnapshot#… was oversize and got slimmed for transport" errors
// on all 8 store PCs. The record therefore stores NO big field: the summary
// JSON is sliced into 8000-character shards p1..p16 and readers rejoin them.
// The wire now carries a tiny CHANGE MARKER; each device pulls the record by
// id and hydrates its own offline copy.
// PARTS AS SEPARATE RECORDS (owner report Nov 4 2026: "still getting so many
// rate limits"). Shards inside ONE record kept the record ~30 KB, so every
// write still broadcast an OVERSIZE payload, the platform stubbed it, and each
// of the 8+ devices answered with a 30 KB .get(). Payload text now lives in its
// own small records (part_of -> anchor id): nothing on the wire is > ~8 KB.
const PART_SIZE = 8000;
const MAX_PARTS = 24;

const splitPayload = (payload) => {
  let json = '';
  try { json = JSON.stringify(payload || null); } catch { json = 'null'; }
  if (!json) json = 'null';
  const chunks: string[] = [];
  for (let i = 0; i < json.length; i += PART_SIZE) chunks.push(json.slice(i, i + PART_SIZE));
  if (chunks.length === 0) chunks.push('null');
  if (chunks.length > MAX_PARTS) {
    console.log('[balances] payload larger than the part budget — truncating to one part', json.length);
    return [json.slice(0, PART_SIZE)];
  }
  return chunks;
};

const loadParts = async (db, anchorId) => {
  if (!anchorId) return [] as any[];
  try {
    // snapshot_id is the anchor link (already a schema field; a brand-new
    // filter field is rejected by the API as unknown_filter_field).
    const rows = await db.entities.SquareBalancesSnapshot.filter({ snapshot_id: anchorId }, 'part_index', 32, 0);
    return (rows || []).filter((r: any) => r && r.part_text != null)
      .sort((a: any, b: any) => Number(a.part_index || 0) - Number(b.part_index || 0));
  } catch { return []; }
};

const writeParts = async (db, anchorId, payload, version) => {
  const chunks = splitPayload(payload);
  const existing = await loadParts(db, anchorId);
  const byIndex = new Map<number, any>(existing.map((r: any) => [Number(r.part_index || 0), r]));
  for (let i = 0; i < chunks.length; i++) {
    const row = { snapshot_id: anchorId, part_index: i, part_text: chunks[i], version, ping: false, anchor: false };
    const found = byIndex.get(i);
    try {
      if (found?.id) await db.entities.SquareBalancesSnapshot.update(found.id, row);
      else await db.entities.SquareBalancesSnapshot.create(row);
    } catch { /* next publish rewrites the missing part */ }
    byIndex.delete(i);
  }
  for (const stale of byIndex.values()) {
    try { await db.entities.SquareBalancesSnapshot.delete(stale.id); } catch { /* best effort */ }
  }
};

// Rejoin a record into the summary object. Handles every shape ever written:
// legacy inline `payload`, legacy in-record shards p1..pN, and part records.
const hydratePayload = async (db, rec) => {
  if (!rec || typeof rec !== 'object') return rec;
  if (rec.payload) return rec;
  if (rec.anchor || rec.part_text != null || Number(rec.parts_count || 0) > 0) {
    const anchorId = rec.part_text != null ? rec.snapshot_id : rec.id;
    const parts = await loadParts(db, anchorId);
    if (!parts.length) return rec;
    const json = parts.map((r: any) => String(r.part_text || '')).join('');
    try { return { ...rec, id: anchorId, payload: JSON.parse(json) }; } catch { return rec; }
  }
  if (rec.p1 != null) {
    const n = Number(rec.parts_count || 0);
    let json = '';
    for (let i = 1; i <= n; i++) json += String(rec[`p${i}`] ?? '');
    try { return { ...rec, payload: JSON.parse(json) }; } catch { return rec; }
  }
  return rec;
};

Deno.serve(async (req) => {
  try {
    const b44 = createClientFromRequest(req);
    const body = await req.json().catch(() => ({}));
    // SOFTENED AUTH (Nov 3 2026): the night COD briefing (and automations)
    // invoke this server-side, and cross-function invoke does not forward a
    // user token. Fall back to the service-role client instead of 401-ing, so
    // the briefing can reuse this ONE balance math rather than its own tally.
    const user = await b44.auth.me().catch(() => null);
    const db = user ? b44 : b44.asServiceRole;
    const force = !!body?.force;
    const userId = user?.id || null;

    // SILENT SNAPSHOT PUBLISH (owner report Nov 3 2026: "Realtime broadcast for
    // SquareBalancesSnapshot#… was oversize and got slimmed for transport.
    // Fields >10 KB are empty and the rest of the record may be a stub").
    // The shared snapshot payload is tens of KB, so a CLIENT write of it
    // broadcast to every device and the platform stubbed it. Writes now happen
    // here with the service-role client: no WS broadcast, no oversize warning.
    // The publishing device follows up with a tiny ping record (id + version)
    // and every other device pulls this record by id.
    if (body?.publish_payload) {
      const ver = Number(body?.publish_version || Date.now());
      const chunks = splitPayload(body.publish_payload);
      const rec = {
        // ANCHOR ONLY — no payload text in this record, so it is tiny on the wire.
        anchor: true,
        parts_count: chunks.length,
        payload: null,
        version: ver,
        computed_at: new Date().toISOString(),
        computed_by: body?.computed_by || null,
        computed_by_name: body?.computed_by_name || null,
        computed_by_device: body?.computed_by_device || null,
        ping: false,
      };
      // CLEAR the legacy in-record shards, or the anchor keeps carrying ~30 KB
      // and every write still broadcasts an oversize payload.
      for (let i = 1; i <= 16; i++) (rec as any)[`p${i}`] = '';
      try {
        const rows = await b44.asServiceRole.entities.SquareBalancesSnapshot.list('-version', 5, 0);
        const sorted = (rows || []).filter(Boolean).sort((a, b) => Number(b?.version || 0) - Number(a?.version || 0));
        // Match the existing payload record even when its summary now lives in
        // shards (p1..pN) — a shard-only record has no `payload` field, and
        // missing it here would create a fresh record on every publish.
        const existing = sorted.find((r: any) => r?.ping !== true && r?.part_text == null) || null;
        let snapshot_id = null;
        if (existing?.id) {
          await b44.asServiceRole.entities.SquareBalancesSnapshot.update(existing.id, rec);
          snapshot_id = existing.id;
        } else {
          const created = await b44.asServiceRole.entities.SquareBalancesSnapshot.create(rec);
          snapshot_id = created?.id || null;
        }
        if (snapshot_id) await writeParts(b44.asServiceRole, snapshot_id, body.publish_payload, ver);
        // Opportunistic dupe cleanup (silent, capped) — the old client-side
        // path could leave strays behind after a 429.
        const stale = sorted.filter((r: any) => r?.id && r.id !== snapshot_id && r?.ping !== true && r?.part_text == null && Number(r?.version || 0) < ver).slice(0, 3);
        for (const dup of stale) { try { await b44.asServiceRole.entities.SquareBalancesSnapshot.delete(dup.id); } catch { /* best effort */ } }
        return Response.json({ published: ver, snapshot_id });
      } catch (e) {
        console.log('[balances] silent snapshot write failed:', e?.message || e);
        return Response.json({ published: null, error: e?.message || 'write failed' });
      }
    }

    // SERVER-SIDE DEBOUNCE: unless forced, a compute fresher than 90s is
    // returned as-is (page load + Refresh pass force=true; debounced COD
    // delivery events ride the cache) — one compute per change at most.
    //
    // PREFER THE PAGE'S OWN NUMBER (owner report Dec 11 2026: "that last Square
    // balances you just sent is a bit off of what is actually on the Square
    // Balances page"). The stored snapshot is PUBLISHED BY THE PAGE
    // (publish_payload), so it is exactly the figure the owner is looking at,
    // while this function's own recompute is a second implementation that can
    // drift from it. The balance watch quoted the recompute (it forces a
    // compute), so its message disagreed with the page by $87.38 on Callingwood
    // at 4:46pm while the page and the stored snapshot both read 37.88. With
    // preferPublished the caller gets the page's published payload while it is
    // fresh, and only falls back to a recompute once it goes stale.
    const preferPublished = body?.preferPublished === true;
    const maxAgeMs = preferPublished
      ? Math.max(DEBOUNCE_MS, Math.round(Number(body?.maxAgeMinutes || 45) * 60_000))
      : DEBOUNCE_MS;
    if (!force || preferPublished) {
      try {
        const rows = await db.entities.SquareBalancesSnapshot.list('-version', 10, 0);
        const newestRow = (rows || []).filter(Boolean)
          .filter((r: any) => r?.ping !== true && r?.part_text == null)
          .sort((a: any, b: any) => Number(b?.version || 0) - Number(a?.version || 0))[0];
        const latest = newestRow ? await hydratePayload(db, newestRow) : null;
        if (latest?.computed_at && Date.now() - new Date(latest.computed_at).getTime() < maxAgeMs && latest?.payload) {
          return Response.json({ debounced: true, source: 'published', version: Number(latest.version), computed_at: latest.computed_at, computed_by: latest.computed_by || null, payload: latest.payload });
        }
      } catch { /* no snapshot yet / transient — compute */ }
    }

    const { payload, autoRefundedFailed } = await computeSummary(db, userId);
    const version = Date.now();
    const computed_at = new Date().toISOString();
    return Response.json({
      debounced: false,
      version,
      computed_at,
      computed_by: userId,
      autoRefundedFailed: autoRefundedFailed || [],
      payload,
    });
  } catch (error) {
    const status = error?.status || 500;
    return Response.json({ error: error?.message || 'Internal Server Error' }, { status });
  }
});