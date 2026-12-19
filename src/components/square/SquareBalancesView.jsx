import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { beginSquareSync, setSquareSyncStage, useSquareSyncState } from "@/components/utils/squareSyncBus";
import { getAppSettingRows, getFreshAppSettingRows } from '@/components/utils/appSettingsCache';
import { base44 } from "@/api/base44Client";
import { isCashLikeType } from "@/components/utils/codPaymentTypes";
import { offlineDB } from '@/components/utils/offlineDatabase';
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { RefreshCw, Wallet, Landmark, PiggyBank, Receipt, ArrowLeftRight, CreditCard, Loader2, BarChart3, ChevronDown, PenLine, StickyNote, Plus } from "lucide-react";
import StoreFeesByDay from "./StoreFeesByDay";
import { toast } from "sonner";
import { isAppOwner, userHasRole } from "@/components/utils/userRoles";
import { sortUsers } from "@/components/utils/sorting";
import { edmontonBusinessDayKey, edmontonWallString, parseAnyTimestamp } from "@/components/utils/albertaTime";
import { changeCodTender, refundCodDelivery } from "./codTenderActions";
import { isCodRefundRequested, isCodRefunded } from './codRefundState';
import { readTxKeyCache, writeTxKeyCache, rememberTxKeys, txKeyForRow, seedTxKeysFromRows } from './squareTxKeyCache';
import { sumAdjustmentsByLoc, liveDeductKeysByLoc } from '@/components/utils/cardBalanceAdjustments';
import { addManualTransfer, deleteManualTransfer, manualTransfersSince, sumManualTransfersByLoc, FOLDER_KEY } from '@/components/utils/cardTransfers';
import { buildStoreToLocMap, computeWeeklyCodTotalsByStore, weeklyAvgByLocFromStores, getBalanceLevel, safeBalanceLevel, BALANCE_LEVELS, computeCodOutstandingDetailed, loadCardPayouts, loadCardTopups, loadDeliveryCardCredits, computeNetCollected, DEFAULT_FOLDER_RATE, payoutsByLocation, computePendingCodDeduction, estimateCardFeeCents, folderCentsFor, markFailedCodRefunded, invalidateIdbReadCache, invalidateServerOverlay, sendFailedRefundAlerts, getAllDeliveriesIdb, publishFromBalancesPage, healDeliveryMirror } from "./useSquareBalancesSummary";
import { getSummarySnapshot, deserializeSummary, mergeRowsIntoSummarySnapshot } from "./squareBalancesOfflineManager";
import { setRowsSnapshot, rowsSignature } from "./squareBalancesRowsSnapshot";
import { fetchLatestSharedSnapshot, subscribeSharedSnapshot } from "./squareBalancesSharedSnapshot";
import { invalidateLedgerWindows } from "./useSquareBalancesSummary";
import { EDITOR_HOST_DEVICE_NAME, getCurrentDevice } from "@/components/utils/deviceManager";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { StoreAbbrevBadge, DriverBadge, registerDriverColors } from "./CodCardBadges";
import useManualSwipes from "./useManualSwipes";
import LogSwipeDialog from "./LogSwipeDialog";

/**
 * SquareBalancesView — owner-only estimated balance tracker (Oct 2026). Per Square
 * location it derives the card estimate (start + finished deliveries' Debit/Credit
 * cod_payments − fee − loan% − folder 2% − bank sweeps − pending COD deductions),
 * loan remaining and folder total from AppSettings 'square_balances' and
 * Delivery.cod_payments (the single authority for what was collected and how).
 * SquareLedgerEntry only caches batch bank sweeps and card topups — no Square API
 * sync happens on this page. Loan and folder shares are computed from owner rates;
 * the true-up form resets the starting points from real Square dashboard numbers.
 */

const SETTING_KEY = 'square_balances';
// Owner-requested manual Card Spend marks (Oct 6 2026): Square's card-activity
// feed (negative spends at the pharmacy, e.g. -$49.98 Shoppers Drug Mart
// "Inventory") has NO public API — the entry never reaches the Payments/
// Orders/Payouts endpoints the sync pulls, so an auto badge can't fire until
// it settles into a real Square payment. This record stores owner-marked
// confirmations: { [delivery_id]: { at: ISO, by: user_id } }.
// OWNER RULE (Nov 26 2026): only a TRUE Not Tapped mark sticks around past its
// collection day. A Driver Tapped mark is a settled tap — its collected row
// clears with the rest of the day's collected items, so it must never be
// carried over just because the stored mark also carries notTapped:true.
const isTrueNotTappedMark = (mark) => !!mark && mark.notTapped === true && mark.mode !== 'driver_tapped';

const SPEND_MARKS_KEY = 'square_card_spend_marks';
// DEFAULT_FOLDER_RATE + fee-sheet math now come from useSquareBalancesSummary.

// OWNER REQUEST (Dec 9 2026): a negative pending swipe is money back onto the
// card, so it has to read -$5.00, not $-5.00.
const fmtMoney = (n) => {
  const v = Math.round((Number(n) || 0) * 100) / 100;
  return v < 0 ? `-$${Math.abs(v).toFixed(2)}` : `$${v.toFixed(2)}`;
};


function daysSince(iso) {
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return null;
  return Math.max(0, Math.floor((Date.now() - t) / 86400000));
}

// ── ACTIVE CATALOG SWEEP CACHE (owner report Nov 6 2026) ────────────────────
// computeCatalogUncollected pages SquareCatalogItems 500 at a time (up to 40
// pages) and then pulls Store.list() + Patient.list() uncached, and it re-ran
// on app load, on every balances compute and on every catalog/delivery
// websocket echo — a rate-limit volley that could fire several times a minute
// while nothing had actually changed. The sweep is now reused for 90s and
// invalidated by the catalog subscription.
const CATALOG_SWEEP_TTL_MS = 90 * 1000;
let _catalogSweep = { at: 0, rows: null };
const invalidateCatalogSweep = () => {_catalogSweep = { at: 0, rows: null };};

// Fallback when a SquareCatalogItems row has no patient_id (older rows created
// by a path that didn't persist it — Oct 2 2026 report: name shows briefly
// then flips to "COD" once the catalog list loads and replaces the
// delivery-derived rows that DID have a resolvable name). The name is always
// baked into description at creation time ("COD for <name> | Delivery <id>"),
// so extract it from there instead of returning null.
function extractNameFromCatalogDescription(description) {
  const m = /^COD for (.+?) \| Delivery/.exec(String(description || ''));
  return m ? m[1].trim() : null;
}

// Square catalog item_name follows "MM/DD(ABBREV)-Patient Name" (see
// formatItemName in squareCodHelpers). The store abbreviation in parentheses and
// the leading Month/Day are the source of truth for the store badge and the
// today-vs-past bucketing when a catalog row has no resolvable store_id or
// delivery_date (owner report Oct 8 2026: Past uncollected rows lost their
// store badge and landed in the wrong section).
function parseCatalogItemName(raw) {
  const m = String(raw || '').match(/^\s*(\d{1,2})\/(\d{1,2})\s*\(([^)]+)\)\s*-\s*(.+)$/);
  if (!m) return null;
  return { month: m[1], day: m[2], abbrev: m[3].trim(), patientName: m[4].trim() };
}
function catalogDateFromName(parsed, todayStr) {
  if (!parsed) return null;
  const year = Number(todayStr.slice(0, 4));
  const mm = String(parsed.month).padStart(2, '0');
  const dd = String(parsed.day).padStart(2, '0');
  const todayMd = todayStr.slice(5);
  // A month/day later than today's is almost certainly last year's uncollected
  // COD carrying over — roll it back a year so it sorts into Past uncollected
  // instead of reading as a future date.
  return `${mm}-${dd}` > todayMd ? `${year - 1}-${mm}-${dd}` : `${year}-${mm}-${dd}`;
}

// Delivery only stores patient_id (no patient_name field) — resolve the real
// name from the Patient entity, same dual-key lookup used across the app
// Ledger rows are keyed on square_id upstream, but a mid-storm sync once
// left duplicate rows (each copy re-counting amount AND fee). Every ledger
// read on this page goes through this guard: one row per square_id.
function dedupeLedgerById(rows) {
  const seen = new Set();
  const out = [];
  for (const r of rows || []) {
    const key = r?.square_id || r?.id || null;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

// (patient_id can match either Patient.id or Patient.patient_id).
function buildPatientResolver(patientsRaw) {
  const byId = new Map();
  const byPid = new Map();
  (patientsRaw || []).forEach((p) => {
    if (p?.id) byId.set(String(p.id), p);
    if (p?.patient_id) byPid.set(String(p.patient_id), p);
  });
  return (patientId) => {
    if (!patientId) return null;
    const key = String(patientId);
    return byId.get(key) || byPid.get(key) || null;
  };
}

// Owner-only COD list at the bottom of each card. Rows use the SAME format as
// the Square catalog items list (name + subtext, bold amount, Collected/Pending
// pill). Three levels, top to bottom: collected today, uncollected (today +
// future-dated pending CODs), past uncollected.
// Two stacked pills per row (owner, Oct 2 2026): the TOP "Card Spend" pill
// appears only when the delivery has a real CARD swipe in the Square
// transaction data — the store actually paid it onto the app card — and the
// BOTTOM pill is the collection status (Collected / Pending / Awaiting
// Pickup). pendingPickup rows previously used the sky "Card Spend" pill as a
// status; that wording now belongs to the transaction-evidence pill, so
// their status pill reads "Awaiting Pickup".
// COMBINED-SWIPE SUPPORT (owner rule Oct 9 2026): proportional largest-remainder split of one swipe's fee/loan/folder cents across the combined items so the parts sum EXACTLY to the whole (same pattern as the ledger ring split in squareLedgerSync).
// OWNER REQUEST (Dec 5 2026): count the items a Square sale covered from the joined ledger label ('12/03(CW)-Name, 12/03(LD)-Name, …') so a multi-item card row can read '[Store] - X2 Items'. Module scope: used by CardCodList and SquareBalancesView.
const ledgerItemCount = (label) => {const s = String(label || '').trim();if (!s) return 0;const stamped = s.match(/\d{2}\/\d{2}\([^)]*\)-/g);if (stamped && stamped.length) return stamped.length;return s.split(/,\s*/).filter(Boolean).length;};
function splitSwipeCents(total, weights) {
  const w = weights.map((x) => Math.max(0, Number(x) || 0));
  const sum = w.reduce((a, b) => a + b, 0);
  const totalC = Math.round(Number(total) || 0);
  if (sum <= 0 || totalC === 0) return w.map(() => 0);
  const raw = w.map((x) => totalC * x / sum);
  const base = raw.map(Math.floor);
  let left = totalC - base.reduce((a, b) => a + b, 0);
  const order = raw.map((v, i) => [v - Math.floor(v), i]).sort((a, b) => b[0] - a[0]);
  for (const [, i] of order) {if (left <= 0) break;base[i] += 1;left -= 1;}
  return base;
}

function CardCodList({ sections, canMarkSpend, onMarkSpend, onSetSpendMode, onMarkRefunded, onCashToCard, onRefundCod, loading, isOwner = true, combineCandidates = null, locationOrder = [], cardLocId = null, onDismissSwipeKey = null,
  // ADMIN NOTES (owner request Nov 3 2026): a pen on every delivery item card
  // opens a note dialog that saves to that balance item, and a note-paper icon
  // appears when the DRIVER left a note on the delivery (tapping shows it).
  canEditNotes = false, balanceNotesById = {}, driverNotesById = {}, onEditNote = null, onViewDriverNote = null,
  // PENDING SWIPES SECTION (owner request Nov 23 2026): sits directly above
  // Collected with the same header + card styling as the other sections.
  pendingSwipes = null, onDismissSwipe = null,
  // UNCOLLECTED BY DRIVER (owner request Dec 17 2026): the per-driver cards reuse
  // these exact rows, and the card header already names the driver, so the row
  // badge is suppressed there ("all the same card layouts minus the Driver
  // badges"). Rows also carry their own locId on that screen because one driver
  // can owe money on more than one store card.
  hideDriverBadge = false }) {
  // OWNER REQUEST (Nov 26 2026): a card whose delivery is NOT today shows its
  // delivery date under the time, on the fee row, left justified — and only
  // when the row is not today's delivery.
  const todayKey = edmontonBusinessDayKey(new Date());
  const dayOfRow = (r) => {
    const raw = String(r?.date || '');
    if (raw) return raw.slice(0, 10);
    const sub = String(r?.sub || '');
    return /^\d{4}-\d{2}-\d{2}/.test(sub) ? sub.slice(0, 10) : '';
  };
  const pastDayLabel = (r) => {
    // OWNER (Dec 5 2026): "the processing date for the items in the image should
    // be Dec 5 not Dec 3." A card row is dated by when Square TOOK the money, not
    // by the delivery date of the first item it covers (the 3:00 AM Callingwood
    // sale carries Maureen's 12/03 delivery, so the card read 12/03 while Square
    // processed it on Dec 5). sortMs is that moment, so read the day from it.
    const ms = Number(r?.sortMs);
    const d = Number.isFinite(ms) && ms > 0 ? edmontonBusinessDayKey(new Date(ms)) : dayOfRow(r);
    if (!d || d === todayKey) return '';
    return `${d.slice(5, 7)}/${d.slice(8, 10)}`;
  };
  // OWNER SPEC (Oct 8 2026, night): a 'Cash' badge on a COLLECTED row OR an
  // uncollected cash-awaiting-square row is clickable — the owner can
  // correct the recorded tender to Debit or Credit (which re-does the
  // fee/settled math and appends the "Paid Via Drivers [Debit/Credit]
  // card." note).
  const [cashPick, setCashPick] = useState(null); // { row, x, y, anchorBottom }
  // SPEND PICK (owner spec Nov 22 2026): the Card Spend badge opens a dropdown
  // with the three states instead of cycling through them on each tap.
  const [spendPick, setSpendPick] = useState(null); // { row, x, y, anchorBottom }
  const [cashPickBusy, setCashPickBusy] = useState(false);
  // A row may name its own card (Uncollected By Driver groups a driver across
  // every store card), so the tender conversion targets that row's card first.
  const locFor = (row) => row?.locId || cardLocId;
  const swipeRows = pendingSwipes?.rows || [];
  const hasRows = swipeRows.length > 0 || !!(sections && sections.some((s) => s.rows.length > 0));
  // Loading placeholder: show the three section headers (Collected today /
  // Uncollected / Past uncollected) with a spinner while the delivery + COD
  // data is still being fetched, so the user knows more data is coming shortly.
  if (!hasRows && loading) {
    return (
      <div className="pt-2 mt-2 border-t border-slate-100 dark:border-slate-800 space-y-2">
        <div className="flex items-center gap-2 text-slate-400 dark:text-slate-500 text-[13px] py-1">
          <Loader2 className="w-3.5 h-3.5 animate-spin" /> Loading COD data…
        </div>
        {(sections || []).map((sec) =>
        <div key={sec.label} className="space-y-1">
            <div className="flex items-center justify-between font-medium text-[13px]">
              <span style={{ color: sec.color }}>{sec.label}</span>
              <span className="text-slate-400 dark:text-slate-500 tabular-nums">…</span>
            </div>
            <div className="text-slate-300 dark:text-slate-600 text-[13px]">Loading…</div>
          </div>
        )}
      </div>);
  }
  if (!hasRows) return null;
  return (
    <div className="pt-2 mt-2 border-t border-slate-100 dark:border-slate-800 space-y-2">
      {swipeRows.length > 0 &&
      <div className="space-y-0.5">
          <div className="flex items-center justify-between gap-2 font-medium text-[13px]">
            <span className="shrink-0" style={{ color: '#0284c7' }}>Pending Swipes</span>
            <span className="text-slate-400 tabular-nums shrink-0">{pendingSwipes.count ?? swipeRows.length} · {fmtMoney(pendingSwipes.total)}</span>
          </div>
          {swipeRows.map((r) =>
        <div key={r.key} className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1.5 my-1">
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0 flex-1">
                  {r.matched ?
              <div className="flex items-center gap-1.5 min-w-0">
                      <span className="shrink-0 text-[9px] font-bold leading-none px-1.5 py-0.5 rounded-full text-white" style={{ backgroundColor: r.storeColor || '#64748b' }}>{r.storeName || 'Store ?'}</span>
                      <span className="text-[13px] font-medium text-slate-800 dark:text-slate-100 truncate">{r.note || 'Matched'}</span>
                    </div> :
              <div className="text-[13px] font-medium text-slate-800 dark:text-slate-100 truncate">
                    {r.storeName || 'Store ?'}
                  </div>}
                  <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                    {r.dateLabel}{!r.matched && r.note ? ` · ${r.note}` : ''}
                  </div>
                </div>
                <div className="shrink-0 flex flex-col items-end gap-1">
                  <div className="text-[13px] font-bold tabular-nums text-slate-900 dark:text-slate-50">{fmtMoney(r.amount)}</div>
                  {r.matched ?
              <div className="flex items-center gap-1">
                      <span className="rounded-full bg-emerald-100 dark:bg-emerald-900/30 border border-emerald-300 dark:border-emerald-700 px-2 py-1 text-[11px] font-medium text-emerald-700 dark:text-emerald-300 w-[76px] text-center">
                        Matched
                      </span>
                      {onDismissSwipe && r.manualId ?
                <span
                  onClick={(e) => {e.stopPropagation();onDismissSwipe(r.manualId);}}
                  title="Remove this swipe"
                  className="cursor-pointer flex items-center justify-center w-[18px] h-[22px] rounded-full bg-slate-100 dark:bg-slate-800 border border-slate-300 dark:border-slate-600 text-[11px] leading-none text-slate-500 dark:text-slate-400">
                          ✕
                        </span> :
                null}
                    </div> :
              r.manualId && onDismissSwipe ?
              <span
                onClick={(e) => {e.stopPropagation();onDismissSwipe(r.manualId);}}
                title="Remove this logged swipe"
                className="cursor-pointer rounded-full bg-slate-100 dark:bg-slate-800 border border-slate-300 dark:border-slate-600 px-2 py-1 text-[11px] font-medium text-slate-600 dark:text-slate-300 w-[96px] text-center">
                      Dismiss
                    </span> :
              onDismissSwipeKey && r.key ?
              <span
                onClick={(e) => {e.stopPropagation();onDismissSwipeKey(r.key);}}
                title="Remove this pending swipe"
                className="cursor-pointer rounded-full bg-slate-100 dark:bg-slate-800 border border-slate-300 dark:border-slate-600 px-2 py-1 text-[11px] font-medium text-slate-600 dark:text-slate-300 w-[96px] text-center">
                      Dismiss
                    </span> :
              <span className="rounded-full bg-sky-100 dark:bg-sky-900/30 border border-sky-300 dark:border-sky-700 px-2 py-1 text-[11px] font-medium text-sky-700 dark:text-sky-300 w-[96px] text-center">
                      Swiped
                    </span>}
                </div>
              </div>
            </div>
        )}
        </div>
      }
      {sections.map((sec) => {
        // DAY FEES (owner spec Nov 10 2026): the section header carries the
        // day's total fees, centred between the section label and the
        // "count · amount" summary. Only rows that actually store fee parts
        // (card tenders) contribute.
        const feeTotal = isOwner ? (sec.rows || []).reduce((acc, fr) => {
          if (!fr?.feeParts) return acc;
          acc.fee += Number(fr.feeParts.fee) || 0;
          acc.folder += Number(fr.feeParts.folder) || 0;
          acc.loan += Number(fr.feeParts.loan) || 0;
          return acc;
        }, { fee: 0, folder: 0, loan: 0 }) : null;
        const hasFeeTotal = !!feeTotal && (feeTotal.fee > 0 || feeTotal.folder > 0 || feeTotal.loan > 0);
        return (
          <div key={sec.label} className="space-y-0.5">
          <div className="flex items-center justify-between gap-2 font-medium text-[13px]">
            <span className="shrink-0" style={{ color: sec.color }}>{sec.label}</span>
            {hasFeeTotal &&
              <span className="flex-1 min-w-0 text-center tabular-nums text-[11px] text-slate-500 dark:text-slate-400 truncate">
              S: {feeTotal.fee.toFixed(2)} · F: {feeTotal.folder.toFixed(2)} · L: {feeTotal.loan.toFixed(2)}
            </span>}
            <span className="text-slate-400 tabular-nums shrink-0">{sec.rows.length} · {fmtMoney(sec.total)}</span>
          </div>
          {sec.rows.length === 0 && <div className="text-slate-400 text-[13px]">none</div>}
          {sec.rows.map((r) => {
              // OWNER LAYOUT (Dec 5 2026, second pass) for the card activity rows in
              // Collected, drawn in the same card shell as a collected COD.
              // TRANSFER: $ badge, arrow + store name, then bullet-separated time and
              // amount on the same line, with the Transfer badge far right.
              // TOP UP row 1: $ badge, Card Top Up, then the actual top up amount and
              // the Debit or Credit badge far right (same size as every other tender
              // badge). Row 2: the settled amount far right, just the number, then a
              // Top Up badge the size of a Card Spend badge. Row 3: the fees, centred,
              // exactly like a collected COD's S / F / L line.
              if (r.isCardActivity && r.kind === 'transfer') {
                const inPill = 'bg-emerald-100 dark:bg-emerald-900/30 border-emerald-300 dark:border-emerald-700 text-emerald-700 dark:text-emerald-300';
                const outPill = 'bg-rose-100 dark:bg-rose-900/30 border-rose-300 dark:border-rose-700 text-rose-700 dark:text-rose-300';
                return (
                  <div key={r.key} className="flex flex-col gap-1 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 px-2.5 py-1">
                    <div className="flex items-center justify-between gap-1">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <StoreAbbrevBadge abbrev="$" color={r.direction === 'in' ? '#059669' : '#e11d48'} />
                        <p className="font-semibold leading-4 text-slate-900 dark:text-slate-50 text-[13px] truncate">{r.patientName}</p>
                        <span className="shrink-0 text-[11px] tabular-nums text-slate-500 dark:text-slate-400">• {r.timeLabel || ''}</span>
                      </div>
                      <div className="shrink-0 flex items-center gap-1.5">
                        {/* OWNER (Dec 5 2026): "move the transfer amounts next to the
                             badges like the money amounts for the other cards." */}
                        <span className={`text-sm font-bold tabular-nums ${r.direction === 'in' ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}>{fmtMoney(r.amount)}</span>
                        <span className={`rounded-full border px-2 font-medium text-[11px] text-center leading-none min-w-[96px] py-1 ${r.direction === 'in' ? inPill : outPill}`}>Transfer</span>
                      </div>
                    </div>
                  </div>);

              }
              if (r.isCardActivity) {
                return (
                  <div key={r.key} className="flex flex-col gap-1 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 px-2.5 py-1">
                    {/* ROW 1 - $ badge, Card Top Up, actual top up amount, Debit / Credit */}
                    <div className="flex items-center justify-between gap-1">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <StoreAbbrevBadge abbrev="$" color="#0284c7" />
                        <p className="font-semibold leading-4 text-slate-900 dark:text-slate-50 text-[13px] truncate">{r.patientName}</p>
                      </div>
                      <div className="shrink-0 flex items-center gap-1.5">
                        <span className="text-sm font-bold tabular-nums text-emerald-600 dark:text-emerald-400">{fmtMoney(r.amount)}</span>
                        {/* OWNER (Dec 5 2026): the Top Up badge sits on row 1 and the
                             Debit / Credit badge moves down to row 2. */}
                        <span className="rounded-full bg-sky-100 dark:bg-sky-900/30 border border-sky-300 dark:border-sky-700 px-2 py-1 text-[11px] font-medium text-sky-700 dark:text-sky-300 text-center leading-none min-w-[96px]">Top Up</span>
                      </div>
                    </div>
                    {/* ROW 2 - settled amount, then the Top Up badge */}
                    <div className="flex items-center justify-end gap-1.5">
                      <span className="text-sm font-bold tabular-nums text-slate-700 dark:text-slate-200">{r.settle != null ? fmtMoney(r.settle) : '—'}</span>
                      <span className="rounded-full border px-2 font-medium text-[11px] text-center leading-none min-w-[96px] py-1 bg-violet-100 dark:bg-violet-900/30 border-violet-300 dark:border-violet-700 text-violet-700 dark:text-violet-300">{r.tenderLabel || 'Card'}</span>
                    </div>
                    {/* ROW 3 - fees, centred, same as a collected COD */}
                    {r.feeParts ?
                    <div className="relative flex items-center justify-center gap-2 text-[12px] tabular-nums text-slate-500 dark:text-slate-400">
                        <span>S: {Number(r.feeParts.fee || 0).toFixed(2)}</span>
                        <span className="text-slate-300 dark:text-slate-600">·</span>
                        <span>F: {Number(r.feeParts.folder || 0).toFixed(2)}</span>
                        <span className="text-slate-300 dark:text-slate-600">·</span>
                        <span>L: {Number(r.feeParts.loan || 0).toFixed(2)}</span>
                      </div> :
                    null}
                  </div>);

              }
              // Owner spec (Oct 5 2026): left side is identity (name+store on
              // top, date/time below); right side is a 2x2 value/badge grid so
              // every number and pill stays lined up on the far right —
              // row 1 = amount to collect + Card Spend flag, row 2 = (once
              // collected) the net amount returned to the card + the status
              // badge, whose word itself names the real tender (Cash / Debit /
              // Credit). Cash never shows a net amount — no card fees applied.
              // Cash-already-collected rows (owner spec, Oct 6 2026): the
              // catalog item deliberately stays alive after a cash collection
              // until the deposit is processed back to the Square card — so the
              // row stays in Uncollected / Past uncollected, but its status
              // pill reads 'Cash' (emerald, same as a collected Cash row) so it
              // looks visibly different from a COD nobody has collected yet
              // (amber 'Pending'). Card Spend pills still render on these rows.
              // OWNER SPEC (Oct 8 2026): pending-status rows read 'Awaiting Pickup';
              // in_transit rows read 'In Transit'; FAILED deliveries read a red
              // 'Failed' badge — the COD stays in Uncollected and stays deducted off
              // the card until a Square refund is registered (owner rule: a failed
              // delivery must NOT put the amount back on the card); everything else
              // uncollected stays 'Pending' (e.g., en_route, catalog rows without
              // status).
              // REFUNDING SITS IN UNCOLLECTED NOW (owner rule Dec 19 2026): a COD
              // whose refund is only requested reads 'Refunding' in orange while it
              // is still money to collect, and reads 'Refunded' once the owner marks
              // it on this page (which also returns the amount to the card balance
              // and deletes its Square catalogue item).
              const statusLabel = r.collected ?
              r.collectedLabel || 'Collected' :
              r.refunding ? 'Refunding' : r.cashAwaitingSquare ? 'Cash' : r.failed ? 'Failed' : r.pendingPickup ? 'Awaiting Pickup' : r.inTransit ? 'In Transit' : 'Pending';
              const emeraldCls = 'bg-emerald-100 dark:bg-emerald-900/30 border-emerald-300 dark:border-emerald-700 text-emerald-700 dark:text-emerald-300';
              const redCls = 'bg-red-100 dark:bg-red-900/30 border-red-300 dark:border-red-700 text-red-700 dark:text-red-300';
              // OWNER REQUEST (Dec 18 2026): a refund that is only REQUESTED reads
              // 'Refunding' in ORANGE — it is still the card's money until the
              // refund is actually marked on this page.
              const orangeCls = 'bg-orange-100 dark:bg-orange-900/30 border-orange-300 dark:border-orange-700 text-orange-700 dark:text-orange-300';
              // OWNER REQUEST (Dec 18 2026): the refund badge on the assigned
              // store's dashboard is RED, exactly like the Failed badge, so a
              // refund reads at a glance the same way a failure does.
              const statusColorCls = r.collected ?
              statusLabel === 'Refunding' ? orangeCls :
              statusLabel === 'Refunded' || statusLabel === 'Refund' ? redCls : emeraldCls :
              statusLabel === 'Refunding' ? orangeCls :
              r.cashAwaitingSquare ? emeraldCls : r.failed ? redCls : 'bg-amber-100 dark:bg-amber-900/30 border-amber-300 dark:border-amber-700 text-amber-700 dark:text-amber-300';
              const showNetAmount = r.collected && statusLabel !== 'Cash' && statusLabel !== 'Refunded' && r.netAmount != null;
              // OWNER LAYOUT (Oct 22 2026): ONE ROW PER COD ITEM — store badge,
              // patient name, amount, Card Spend badge per row, exactly like the
              // original layout; a combined swipe simply adds one row per included
              // COD. ONE final footer row per transaction: time | S/F/L fees |
              // settled net | tender badge (combined cards carry the transaction's
              // true summed fees). No x2·1-swipe chip (owner: "without the new
              // purple badge").
              const combinedList = Array.isArray(r.combinedItems) && r.combinedItems.length > 1;
              const rowItems = combinedList ?
              r.combinedItems :
              [{ storeAbbrev: r.storeAbbrev, storeColor: r.storeColor, patientName: r.patientName, amount: r.amount, sub: r.sub }];
              const spendPill =
              r.collected ? (r.hasCardSpend || r.manualCardSpend || r.notTapped) && canMarkSpend && !!r.delivery_id && onMarkSpend ?
              // COLLECTED rows toggle exactly like uncollected ones (owner
              // rule Nov 3 2026: "I need to still be able to click the Card
              // Spend badges for Collected Today items to change them to
              // Not Tapped"). No role="button" - same 44px min-height trap.
              <span
                onClick={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  const below = window.innerHeight - rect.bottom > 170;
                  setSpendPick({ row: r, x: rect.left, y: below ? rect.bottom + 6 : rect.top, anchorBottom: !below });
                }}
                title="Tap to cycle: Card Spend > Not Tapped > Driver Tapped"
                className={r.driverTapped ?
                "cursor-pointer rounded-full bg-amber-100 dark:bg-amber-900/30 border border-amber-300 dark:border-amber-700 px-2 py-1 text-[11px] font-medium text-amber-700 dark:text-amber-300 text-center leading-none min-w-[96px]" :
                r.notTapped ?
                "cursor-pointer rounded-full bg-violet-100 dark:bg-violet-900/30 border border-violet-300 dark:border-violet-700 px-2 py-1 text-[11px] font-medium text-violet-700 dark:text-violet-300 text-center leading-none min-w-[96px]" :
                "cursor-pointer rounded-full bg-sky-100 dark:bg-sky-900/30 border border-sky-300 dark:border-sky-700 px-2 py-1 text-[11px] font-medium text-sky-700 dark:text-sky-300 text-center leading-none min-w-[96px]"}>
                    {r.driverTapped ? 'Driver Tapped' : r.notTapped ? 'Not Tapped' : 'Card Spend'}</span> :
              r.hasCardSpend ?
              // OWNER REPORT (Nov 26 2026: "there seems to be a gate or lock on
              // the finished deliveries with COD's — needs to be ungated"). A
              // collected Debit/Credit COD with no mark yet rendered a STATIC
              // Card Spend pill, so it could never be toggled to Not Tapped or
              // Driver Tapped. Same toggle as every other row now.
              canMarkSpend && !!r.delivery_id && onMarkSpend ?
              <span
                onClick={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  const below = window.innerHeight - rect.bottom > 170;
                  setSpendPick({ row: r, x: rect.left, y: below ? rect.bottom + 6 : rect.top, anchorBottom: !below });
                }}
                title="Tap to cycle: Card Spend > Not Tapped > Driver Tapped"
                className="cursor-pointer rounded-full bg-sky-100 dark:bg-sky-900/30 border border-sky-300 dark:border-sky-700 px-2 py-1 text-[11px] font-medium text-sky-700 dark:text-sky-300 text-center leading-none min-w-[96px]">Card Spend</span> :
              <span className="rounded-full bg-sky-100 dark:bg-sky-900/30 border border-sky-300 dark:border-sky-700 px-2 py-1 text-[11px] font-medium text-sky-700 dark:text-sky-300 text-center leading-none min-w-[96px]">Card Spend</span> :
              r.manualCardSpend ?
              <span className="rounded-full bg-violet-100 dark:bg-violet-900/30 border border-violet-300 dark:border-violet-700 px-2 py-1 text-[11px] font-medium text-violet-700 dark:text-violet-300 text-center leading-none min-w-[96px]">Card Spend</span> :
              canMarkSpend && !!r.delivery_id && !(r.collected && statusLabel === 'Cash') && onMarkSpend ?
              <span
                onClick={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  const below = window.innerHeight - rect.bottom > 170;
                  setSpendPick({ row: r, x: rect.left, y: below ? rect.bottom + 6 : rect.top, anchorBottom: !below });
                }}
                title="Mark this COD as having a Card Spend in your Square app"
                // NOTE (Oct 6 2026): deliberately NO role="button" here —
                // src/index.css has a global accessibility rule,
                // [role="button"] { min-height: 44px }, that forced this
                // pill to a tap-target height far taller than every other
                // badge on the row. Plain onClick on a bare span keeps it
                // visually identical to the Pending/Collected/Card Spend
                // pills (same classes), just clickable.
                className="cursor-pointer rounded-full bg-slate-100 dark:bg-slate-800 border border-slate-300 dark:border-slate-600 px-2 py-0.5 text-[11px] font-medium text-slate-600 dark:text-slate-300 text-center leading-none min-w-[96px]">
                    Mark Spend</span> :
              null :
              // UNCOLLECTED rows (owner spec Oct 6 2026): the pill is a
              // toggle — every COD defaults to "Card Spend"; tapping it
              // flips to "Not Tapped" (the COD is added back to the card
              // balance), tapping again flips back. Owner-only tappable;
              // drivers see the static state.
              canMarkSpend && !!r.delivery_id && onMarkSpend ?
              <span
                onClick={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  const below = window.innerHeight - rect.bottom > 170;
                  setSpendPick({ row: r, x: rect.left, y: below ? rect.bottom + 6 : rect.top, anchorBottom: !below });
                }}
                className={r.driverTapped ?
                "cursor-pointer rounded-full bg-amber-100 dark:bg-amber-900/30 border border-amber-300 dark:border-amber-700 text-[11px] font-medium text-amber-700 dark:text-amber-300 text-center leading-none px-2 py-1 min-w-[96px]" :
                r.notTapped ?
                "cursor-pointer rounded-full bg-violet-100 dark:bg-violet-900/30 border border-violet-300 dark:border-violet-700 text-[11px] font-medium text-violet-700 dark:text-violet-300 text-center leading-none px-2 py-1 min-w-[96px]" :
                "cursor-pointer rounded-full bg-sky-100 dark:bg-sky-900/30 border border-sky-300 dark:border-sky-700 text-[11px] font-medium text-sky-700 dark:text-sky-300 text-center leading-none px-2 py-1 min-w-[96px]"}>
                    {r.driverTapped ? 'Driver Tapped' : r.notTapped ? 'Not Tapped' : 'Card Spend'}</span> :

              <span className={r.driverTapped ?
              'rounded-full bg-amber-100 dark:bg-amber-900/30 border border-amber-300 dark:border-amber-700 px-2 py-1 text-[11px] font-medium text-amber-700 dark:text-amber-300 text-center leading-none min-w-[96px]' :
              r.notTapped ?
              'rounded-full bg-violet-100 dark:bg-violet-900/30 border border-violet-300 dark:border-violet-700 px-2 py-1 text-[11px] font-medium text-violet-700 dark:text-violet-300 text-center leading-none min-w-[96px]' :
              'rounded-full bg-sky-100 dark:bg-sky-900/30 border border-sky-300 dark:border-sky-700 px-2 py-1 text-[11px] font-medium text-sky-700 dark:text-sky-300 text-center leading-none min-w-[96px]'}>
                    {r.driverTapped ? 'Driver Tapped' : r.notTapped ? 'Not Tapped' : 'Card Spend'}</span>;
              const statusBadge =
              r.failed && !r.collected && canMarkSpend && !!r.delivery_id && onMarkRefunded ?
              <span
                onClick={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  const below = window.innerHeight - rect.bottom > 150;
                  // OWNER SPEC (Nov 10 2026): a failed delivery's badge opens
                  // the same Set tender menu so it can become Debit, Credit or
                  // Refunded — it no longer jumps straight to the refund mark.
                  setCashPick({ row: r, label: 'Failed', kind: 'failed', cashRows: [], tappedLocId: locFor(r), sel: {}, x: rect.left, y: below ? rect.bottom + 6 : rect.top, anchorBottom: !below });
                }}
                title="Tap to set this failed COD to Debit, Credit or Refunded"
                // No role="button" (same min-height CSS trap as the pills).
                className={`cursor-pointer rounded-full border px-2 font-medium text-[11px] text-center leading-none min-w-[96px] py-1 ${statusColorCls} ring-1 ring-red-400/60 dark:ring-red-500/50`}>{statusLabel}</span> :
              // REFUNDING IS CLICKABLE TOO (owner request Dec 18 2026): "i need
              // the Refunding badge to be clickable. When clicked It should have
              // all the same options as the regular collection type badge does."
              // It opens the same Set tender menu; picking Cash / Debit / Credit
              // / E-Trans / Cheque converts the Refund row in place and cancels
              // the request, and Refunded runs the refund mark.
              // A refund-pending row is UNCOLLECTED now (owner rule Dec 19 2026), so
              // r.refunding joins the clickable set: the orange Refunding badge keeps
              // opening the same tender menu, where picking Cash / Debit / Credit /
              // E-Trans / Cheque cancels the request and Refunded processes it.
              (r.collected || r.cashAwaitingSquare || r.refunding) && ['Cash', 'E-Transfer', 'E-Trans', 'Debit', 'Credit', 'Cheque', 'Refunding'].includes(statusLabel) && canMarkSpend && !!r.delivery_id && onCashToCard ?
              <span
                onClick={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  const below = window.innerHeight - rect.bottom > 150;
                  // COMBINE INTO ONE SWIPE (owner rule Oct 9 2026): other
                  // same-store, same-day cash-collected items can join
                  // this conversion as ONE swipe — fees/loan/folder are
                  // computed on the swipe TOTAL (owner report: marking
                  // $1.18 and $28.36 separately charged the flat $0.07
                  // twice and left the settled amount off by $0.05).
                  // COMBINE CANDIDATES (owner rule Oct 9 2026): the
                  // checkbox list is every UNCOLLECTED item on the card —
                  // but ONE swipe runs on ONE physical card, so candidates
                  // are limited to the TAPPED card (owner correction Oct 9
                  // 23:44: combining across different cards is impossible
                  // at the POS anyway).
                  const candSrc = Array.isArray(combineCandidates) && combineCandidates.length ?
                  combineCandidates :
                  (sections || []).flatMap((sec) => (sec?.rows || []).filter((x) => x && x.cashAwaitingSquare && !x.pendingPickup && !x.inTransit));
                  const cashRows = statusLabel === 'Cash' ?
                  candSrc.filter((x) => x && !!x.delivery_id && String(x.delivery_id) !== String(r.delivery_id) && String(x.locId || locFor(r) || '') === String(locFor(r) || '')) : [];
                  setCashPick({ row: r, label: statusLabel, kind: 'cash', cashRows, tappedLocId: locFor(r), sel: {}, x: rect.left, y: below ? rect.bottom + 6 : rect.top, anchorBottom: !below });
                }}
                title="Tap to change this tender (Debit / Credit / Cash)"
                // No role="button" (same min-height CSS trap as the pills).
                className={`cursor-pointer rounded-full border px-2 font-medium text-[11px] text-center leading-none min-w-[96px] py-1 ${statusColorCls} ring-1 ${statusLabel === 'Cash' ? 'ring-emerald-400/60 dark:ring-emerald-500/50' : 'ring-sky-400/60 dark:ring-sky-500/50'}`}>{statusLabel}</span> :

              <span className={`rounded-full border px-2 font-medium text-[11px] text-center leading-none min-w-[96px] py-1 ${statusColorCls}`}>{statusLabel}</span>;
              return (
                <div key={r.key} className="flex flex-col gap-1 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 px-2.5 py-1">
              {rowItems.map((it, iIdx) =>
                  <div key={iIdx} className="flex items-center justify-between gap-1">
                <div className="flex items-center gap-1.5 min-w-0">
                  <StoreAbbrevBadge abbrev={it.storeAbbrev} color={it.storeColor} />
                  <p className="font-semibold leading-4 text-slate-900 dark:text-slate-50 text-[13px] truncate flex-1 min-w-0">{it.patientName || 'COD'}</p>
                </div>
                <div className="shrink-0 flex items-center gap-1.5">
                  {r.delivery_id && driverNotesById?.[String(r.delivery_id)] &&
                      <button
                        type="button"
                        onClick={(e) => {e.stopPropagation();onViewDriverNote?.(r, driverNotesById[String(r.delivery_id)]);}}
                        title="Driver note on this delivery"
                        className="shrink-0 w-6 h-6 !min-h-6 rounded-md border border-sky-300 dark:border-sky-700 bg-sky-50 dark:bg-sky-900/30 text-sky-600 dark:text-sky-400 flex items-center justify-center">
                    <StickyNote className="w-3.5 h-3.5" />
                  </button>
                      }
                  {canEditNotes && r.delivery_id &&
                      <button
                        type="button"
                        onClick={(e) => {e.stopPropagation();onEditNote?.(r);}}
                        title={balanceNotesById?.[String(r.delivery_id)]?.note ? `Note: ${balanceNotesById[String(r.delivery_id)].note}` : 'Add a note to this COD'}
                        className={`shrink-0 w-6 h-6 !min-h-6 rounded-md border flex items-center justify-center transition-colors ${balanceNotesById?.[String(r.delivery_id)]?.note ? 'border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/30 text-amber-600 dark:text-amber-400' : 'border-transparent text-slate-400 dark:text-slate-500 hover:border-slate-300 dark:hover:border-slate-600 hover:text-slate-700 dark:hover:text-slate-200'}`}>
                    <PenLine className="w-3.5 h-3.5" />
                  </button>
                      }
                  <span className="text-sm font-bold tabular-nums text-emerald-600 dark:text-emerald-400">{fmtMoney(it.amount)}</span>
                  {combinedList ?
                      <span className="rounded-full bg-sky-100 dark:bg-sky-900/30 border border-sky-300 dark:border-sky-700 px-2 py-1 text-[11px] font-medium text-sky-700 dark:text-sky-300 text-center leading-none min-w-[96px]">Card Spend</span> :
                      spendPill}
                </div>
              </div>
                  )}
              {/* FINAL ROW — one per transaction: time, combined fee breakdown, settled net, tender badge */}
              <div className="flex items-center justify-between text-lg gap-1.5">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="text-[13px] text-slate-500 dark:text-slate-400 tabular-nums shrink-0">{r.sub}</span>
                  {/* ASSIGNED DRIVER (owner request Nov 1 2026): the empty space
                                     between the date and the status pill now names the driver
                                     this COD is assigned to. Truncates on narrow cards so the
                                     status pill keeps its place. */}
                  {r.driverName && !hideDriverBadge &&
                      <DriverBadge name={r.driverName} driverId={r.driver_id} />}
                </div>
                <div className="flex items-center gap-1.5">
                  {showNetAmount &&
                      <span className="font-semibold tabular-nums text-emerald-700 dark:text-emerald-400 text-[13px]">{fmtMoney(r.netAmount)}</span>}
                  {statusBadge}
                </div>
              </div>
              {/* FEE BREAKDOWN (owner spec Nov 10 2026): the Square fee / folder
                                 / loan split is now its OWN last row on the card, spaced out
                                 instead of being squeezed between the date and the net amount. */}
              {showNetAmount && isOwner && r.feeParts &&
                  <div className="relative flex items-center justify-center gap-2 text-[12px] tabular-nums text-slate-500 dark:text-slate-400">
                  {/* OWNER REQUEST (Nov 26 2026): delivery date, left justified under
                         the time and on the fee row, absolutely placed so the S/F/L split
                         stays exactly centred. Past deliveries only. */}
                  {!!pastDayLabel(r) &&
                    <span className="absolute left-0 text-[11px] tabular-nums text-slate-500 dark:text-slate-400">{pastDayLabel(r)}</span>}
                  <span>S: {r.feeParts.fee.toFixed(2)}</span>
                  <span className="text-slate-300 dark:text-slate-600">·</span>
                  <span>F: {r.feeParts.folder.toFixed(2)}</span>
                  <span className="text-slate-300 dark:text-slate-600">·</span>
                  <span>L: {r.feeParts.loan.toFixed(2)}</span>
                </div>}
            </div>);

            })}
        </div>);

      })}
      {/* Quick anchored popup (owner spec, Oct 8 2026 late): tapping a
                Cash badge opens the Debit / Credit choice as a small button menu
                right at the badge — below it when there's room, above when it sits
                near the bottom of the screen. Tap anywhere else to dismiss. */}
      {/* SPEND PICK (owner spec Nov 22 2026): same anchored popup as Set tender,
           but listing the three spend states so the badge is a dropdown instead of
           a cycle. Current state is disabled/highlighted. */}
      {spendPick &&
      <>
        <div className="fixed inset-0 z-40" onClick={() => setSpendPick(null)} />
        <div
          className="fixed z-50 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-2xl p-2 space-y-1 w-[190px]"
          style={{
            left: Math.max(8, Math.min(spendPick.x, window.innerWidth - 198)),
            top: spendPick.anchorBottom ? undefined : spendPick.y,
            bottom: spendPick.anchorBottom ? Math.max(8, window.innerHeight - spendPick.y + 6) : undefined
          }}>
          <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400 text-center">Set spend</div>
          {[
          { mode: 'card', label: 'Card Spend', cls: 'bg-sky-600 hover:bg-sky-700 text-white' },
          { mode: 'not_tapped', label: 'Not Tapped', cls: 'bg-violet-600 hover:bg-violet-700 text-white' },
          { mode: 'driver_tapped', label: 'Driver Tapped', cls: 'bg-amber-500 hover:bg-amber-600 text-white' }].
          map((opt) => {
            const current = spendPick.row?.driverTapped ? 'driver_tapped' : spendPick.row?.notTapped ? 'not_tapped' : 'card';
            return (
              <Button
                key={opt.mode}
                size="sm"
                className={`w-full h-9 px-0 ${opt.cls}`}
                variant="default"
                disabled={current === opt.mode || !onSetSpendMode}
                onClick={async () => {
                  const id = spendPick.row?.delivery_id;
                  setSpendPick(null);
                  if (id) await onSetSpendMode(id, opt.mode);
                }}>
                {opt.label}
              </Button>);
          })}
        </div>
      </>}
      {cashPick &&
      <>
        <div className="fixed inset-0 z-40" onClick={() => !cashPickBusy && setCashPick(null)} />
        <div
        // OWNER REQUEST (Dec 7 2026): "i need the buttons on this Failed Set
        // Tender panel to be the same sizes as the Set Tender panel for
        // completed deliveries." The failed panel sized itself to w-48 when it
        // had no cash rows to combine, so its Debit / Credit / Refunded cells
        // came out narrower than the completed panel's. One width for the popup
        // now, so every tender button is the same size whatever the state.
        className="fixed z-50 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-2xl p-2 space-y-1 w-60"
        style={{
          left: Math.max(8, Math.min(cashPick.x, window.innerWidth - 250)),
          top: cashPick.anchorBottom ? undefined : cashPick.y,
          bottom: cashPick.anchorBottom ? Math.max(8, window.innerHeight - cashPick.y + 6) : undefined
        }}>
          <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400 text-center">Set tender</div>
          {/* OWNER SPEC (Dec 5 2026): the full collection-type set, two rows of
               three — Cash, Debit / Credit, E-Trans / Cheque, Refunded. E-Trans
               and Cheque are NOT card tenders: they convert the money back to
               drawer/direct money exactly like Cash, so they carry no card fee,
               loan or folder slice and clear the card collection stamps. */}
          <div className="grid grid-cols-3 gap-1.5">
            {cashPick.kind !== 'failed' &&
            <Button size="sm" className="h-9 px-0" variant="outline" disabled={cashPickBusy || cashPick.label === 'Cash'} onClick={async () => {setCashPickBusy(true);try {await onCashToCard?.(cashPick.row.delivery_id, 'Cash');setCashPick(null);} finally {setCashPickBusy(false);}}}>Cash</Button>}
            <Button size="sm" className="h-9 px-0 bg-blue-600 hover:bg-blue-700 text-white" disabled={cashPickBusy || cashPick.label === 'Debit'} onClick={async () => {setCashPickBusy(true);try {const ids = Object.keys(cashPick.sel || {}).filter((k) => cashPick.sel[k]);await onCashToCard?.(cashPick.row.delivery_id, 'Debit', ids);setCashPick(null);} finally {setCashPickBusy(false);}}}>Debit</Button>
            <Button size="sm" className="h-9 px-0 bg-blue-600 hover:bg-blue-700 text-white" disabled={cashPickBusy || cashPick.label === 'Credit'} onClick={async () => {setCashPickBusy(true);try {const ids = Object.keys(cashPick.sel || {}).filter((k) => cashPick.sel[k]);await onCashToCard?.(cashPick.row.delivery_id, 'Credit', ids);setCashPick(null);} finally {setCashPickBusy(false);}}}>Credit</Button>
            {cashPick.kind !== 'failed' &&
            <Button size="sm" className="h-9 px-0" variant="outline" disabled={cashPickBusy || cashPick.label === 'E-Trans' || cashPick.label === 'E-Transfer'} onClick={async () => {setCashPickBusy(true);try {await onCashToCard?.(cashPick.row.delivery_id, 'E-Transfer');setCashPick(null);} finally {setCashPickBusy(false);}}}>E-Trans</Button>}
            {cashPick.kind !== 'failed' &&
            <Button size="sm" className="h-9 px-0" variant="outline" disabled={cashPickBusy || cashPick.label === 'Cheque'} onClick={async () => {setCashPickBusy(true);try {await onCashToCard?.(cashPick.row.delivery_id, 'Cheque');setCashPick(null);} finally {setCashPickBusy(false);}}}>Cheque</Button>}
            {/* Refunded — ONLY for a completed-as-cash COD or a failed delivery
                   (owner spec Nov 10 2026). A failed COD uses the failed-refund
                   mark (amount returns to the card balance); a cash COD uses the
                   full refund (amount + payments + stamps cleared). */}
            {(cashPick.kind === 'cash' || cashPick.kind === 'failed') &&
            <Button size="sm" className="h-9 px-0" variant="outline" disabled={cashPickBusy || (cashPick.kind === 'failed' ? !onMarkRefunded : !onRefundCod)} onClick={async () => {setCashPickBusy(true);try {
                if (cashPick.kind === 'failed') {await onMarkRefunded?.(cashPick.row.delivery_id);setCashPick(null);} else
                {const ok = await onRefundCod?.(cashPick.row.delivery_id);if (ok !== false) setCashPick(null);}
              } finally {setCashPickBusy(false);}}}>Refunded</Button>}
          </div>
          {cashPick.label === 'Cash' && (cashPick.cashRows || []).length > 0 &&
          <div className="pt-1 border-t border-slate-100 dark:border-slate-700 space-y-0.5">
            <div className="text-[10px] font-medium text-slate-400 text-center leading-tight">Combine into one swipe</div>
            {(() => {
              // GROUP BY CARD (owner request Oct 9 2026 night): one section per
              // Square card (Bonnie Doon / Callingwood / Londonderry ...) with
              // a divider + card-name header between sections. Section order
              // follows the page's card order; items without a known card go
              // last under 'Other'.
              const rows = cashPick.cashRows || [];
              const order = Array.isArray(locationOrder) ? locationOrder : [];
              const groups = new Map();
              rows.forEach((c) => {
                const k = c.locId || '__other';
                if (!groups.has(k)) groups.set(k, { name: c.locName || 'Other', items: [] });
                groups.get(k).items.push(c);
              });
              // TAPPED CARD FIRST (owner request Oct 9 23:38): the card whose
              // Cash badge was tapped lists first (tap a Callingwood row →
              // Callingwood deliveries on top), then the other cards in page
              // order.
              const tapped = cashPick.tappedLocId || null;
              const keys = [...groups.keys()].sort((a, b) => {
                if (tapped) {
                  if (a === tapped && b !== tapped) return -1;
                  if (b === tapped && a !== tapped) return 1;
                }
                const ia = order.indexOf(a),ib = order.indexOf(b);
                return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
              });
              return keys.map((k, gi) =>
              <div key={k} className={gi > 0 ? 'mt-1 pt-1 border-t border-slate-200 dark:border-slate-700' : ''}>
                  <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-400 dark:text-slate-500 px-1">{groups.get(k).name}</div>
                  {groups.get(k).items.map((c) =>
                <div key={c.delivery_id}
                onClick={(e) => {e.stopPropagation();if (cashPickBusy) return;setCashPick((p) => p ? { ...p, sel: { ...(p.sel || {}), [c.delivery_id]: !(p.sel || {})[c.delivery_id] } } : p);}}
                className="flex items-center gap-1.5 px-1 py-0.5 rounded cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800">
                    <input type="checkbox" className="accent-emerald-600" readOnly checked={!!(cashPick.sel || {})[c.delivery_id]} />
                    {c.storeAbbrev && <span className="text-[9px] font-bold leading-none px-1 py-0.5 rounded-full text-white flex-shrink-0" style={{ backgroundColor: c.storeColor || '#64748b' }}>{c.storeAbbrev}</span>}
                    <span className="truncate flex-1 text-[11px] text-slate-600 dark:text-slate-300">{c.patientName || c.sub || 'COD'}</span>
                    <span className="tabular-nums text-[11px] font-medium text-slate-600 dark:text-slate-300">${Number(c.amount || 0).toFixed(2)}</span>
                  </div>
                )}
                </div>
              );
            })()}
            {(() => {
              const selRows = (cashPick.cashRows || []).filter((c) => (cashPick.sel || {})[c.delivery_id]);
              const total = [cashPick.row, ...selRows].reduce((sm, x) => sm + Number(x?.amount || 0), 0);
              return <div className="text-[10px] text-center text-slate-500 dark:text-slate-400 tabular-nums">Swipe total ${total.toFixed(2)}</div>;
            })()}
          </div>
          }
          <div className="text-center">
            <span className="text-[11px] text-slate-400 cursor-pointer select-none" onClick={() => !cashPickBusy && setCashPick(null)}>Cancel</span>
          </div>
        </div>
      </>
      }
    </div>);

}

/**
 * usePendingSwipes — OWNER REQUEST (Nov 22 2026): "a store has swiped the card
 * but not entered the delivery into the app yet". Those swipes live only on
 * Square (a payment still APPROVED, or a cart still OPEN), so nothing in the
 * delivery data can explain the pending card spend. This hook asks the
 * squarePendingSwipes function for the live list and re-asks every 2 minutes;
 * an unentered swipe therefore shows up on its own and clears itself once the
 * delivery is entered or the payment captures.
 */
function usePendingSwipes(locationIds, enabled) {
  const [byLocation, setByLocation] = useState({});
  const [loading, setLoading] = useState(false);
  const idsKey = (locationIds || []).join(',');
  const load = useCallback(async () => {
    if (!enabled || !idsKey) return;
    setLoading(true);
    const doneSwipes = beginSquareSync('Swipes…');
    try {
      const res = await base44.functions.invoke('squarePendingSwipes', {
        hours: 18,
        location_ids: idsKey.split(',')
      });
      const data = res?.data || res || {};
      setByLocation(data?.by_location || {});
    } catch (e) {
      // A failed probe must never break the balance page.
      console.warn('[PendingSwipes] probe failed:', e?.message || e);
    } finally {
      doneSwipes();
      setLoading(false);
    }
  }, [enabled, idsKey]);
  useEffect(() => {
    if (!enabled || !idsKey) return;
    load();
    const t = setInterval(load, 120000);
    return () => clearInterval(t);
  }, [enabled, idsKey, load]);
  return { byLocation, loading, reload: load };
}

/**
 * SQUARE CARD-SALE STATUS (owner report Dec 3 2026, Scona + Bonnie Doon).
 * A Square card payment sits at APPROVED (authorized, money already taken off
 * the card) before it settles to COMPLETED, and some card-present sales stay
 * APPROVED in the API for good. useSquareBalancesSummary has treated APPROVED
 * as a real card sale since Oct 6 2026 (the Card Spend evidence read), so the
 * balances page must classify the same way: requiring COMPLETED here left
 * CODs that were genuinely swiped on the card sitting in Uncollected forever
 * and missing from Collected (Diana Watamaniuk + Ksenia Arontz on the
 * Callingwood card, Dawn Mccoy + Theresa Driscoll on Bonnie Doon — all four
 * ledger rows were APPROVED with card_brand MASTERCARD 7759).
 */
const isCollectedLedgerStatus = (status) => {
  const s = String(status || '').toUpperCase();
  return s === 'COMPLETED' || s === 'APPROVED';
};

export default function SquareBalancesView({ currentUser, visibleLocationIds = null }) {
  const [config, setConfig] = useState(null);
  const [configRecordId, setConfigRecordId] = useState(null);
  // OWNER REQUEST (Dec 5 2026): "We also need a way for me to remove the pending
  // swipes." A logged swipe has its own record and already dismisses; a swipe read
  // from Square's open tabs has no record of ours, so the owner's removal is kept
  // in the balances config as dismissed_swipes and those keys never list again.
  const [dismissedSwipeKeys, setDismissedSwipeKeys] = useState(() => new Set());
  useEffect(() => {
    const list = Array.isArray(config?.dismissed_swipes) ? config.dismissed_swipes : [];
    setDismissedSwipeKeys(new Set(list.map((d) => String(d?.key || d)).filter(Boolean)));
  }, [config]);
  const dismissSquareSwipe = useCallback(async (key) => {
    const k = String(key || '');
    if (!k) return;
    try {
      const recs = await base44.entities.AppSettings.filter({ setting_key: SETTING_KEY }).catch(() => []);
      const rec = recs && recs[0];
      if (!rec?.id || !rec.setting_value) {toast.error('Could not remove that swipe');return;}
      const cfg = rec.setting_value;
      const list = Array.isArray(cfg.dismissed_swipes) ? cfg.dismissed_swipes : [];
      if (list.some((d) => String(d?.key || d) === k)) return;
      const newConfig = { ...cfg, dismissed_swipes: [...list, { key: k, at: new Date().toISOString() }].slice(-500) };
      await base44.entities.AppSettings.update(rec.id, { setting_value: newConfig });
      setConfig(newConfig);
      setDismissedSwipeKeys((prev) => new Set([...prev, k]));
      toast.success('Pending swipe removed');
    } catch (err) {
      console.error('dismiss swipe failed:', err);
      toast.error('Could not remove that swipe');
    }
  }, []);
  // OWNER SPEC (Oct 7 2026): card credits are computed STRICTLY from
  // finished deliveries' recorded Debit/Credit cod_payments (net of the fee
  // rate sheet + loan% + folder%) — the Square-ledger sale scan is retired
  // (it only ever held half the collections). Map(location_id →
  // { gross, fees, loan, folder, credits, count, lastAt }).
  const [deliveryCredits, setDeliveryCredits] = useState(new Map());
  const [payouts, setPayouts] = useState([]); // BATCH bank sweeps since true-up
  const [topups, setTopups] = useState([]); // card_topup transfers onto the Square Cards since true-up
  // Transfer-row labels (owner spec Nov 16 2026): patient name + coloured store
  // badge instead of the card name. { [delivery_id|patient_id]: {name, abbrev, color} }
  const autoApplyDetectedTopUpsRef = useRef(null);
  const [transferLabels, setTransferLabels] = useState({});
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const needed = (topups || []).filter((t) => t.sale_class !== 'top_up' && (t.patient_id || t.delivery_id));
      if (needed.length === 0) {if (!cancelled) setTransferLabels({});return;}
      try {
        const [storesRaw, patientsRaw] = await Promise.all([
        offlineDB.getAll(offlineDB.STORES.STORES).then((r) => r && r.length ? r : base44.entities.Store.list().catch(() => [])).catch(() => []),
        offlineDB.getAll(offlineDB.STORES.PATIENTS).then((r) => r && r.length ? r : base44.entities.Patient.list().catch(() => [])).catch(() => [])]
        );
        const resolve = buildPatientResolver(patientsRaw);
        const byAbbrev = new Map((storesRaw || []).filter((x) => x?.abbreviation).map((x) => [String(x.abbreviation).toUpperCase(), x]));
        const byId = new Map((storesRaw || []).filter((x) => x?.id).map((x) => [String(x.id), x]));
        const next = {};
        for (const t of needed) {
          const pat = resolve(t.patient_id);
          const parsed = parseCatalogItemName(t.cod_item_name);
          const abbrev = pat?.store_id ? byId.get(String(pat.store_id))?.abbreviation : parsed?.abbrev || null;
          const st = abbrev ? byAbbrev.get(String(abbrev).toUpperCase()) : null;
          next[t.square_id] = {
            name: pat?.full_name || pat?.name || parsed?.patientName || null,
            abbrev: st?.abbreviation || abbrev || null,
            color: st?.color || null
          };
        }
        if (!cancelled) setTransferLabels(next);
      } catch (_) {/* labels are cosmetic */}
    })();
    return () => {cancelled = true;};
  }, [topups]);
  const [codOutstandingByLoc, setCodOutstandingByLoc] = useState({});
  const [localOutstanding, setLocalOutstanding] = useState(null); // client-side compute — freshest source
  // ADMIN NOTES on COD delivery items (owner request Nov 3 2026). Notes live in
  // their own entity (SquareBalanceNote) keyed by delivery_id — never on the
  // Delivery record, which would fire the COD refresh chain on every device.
  const [balanceNotesById, setBalanceNotesById] = useState({});
  const [noteTarget, setNoteTarget] = useState(null);
  const [noteDraft, setNoteDraft] = useState('');
  const [noteSaving, setNoteSaving] = useState(false);
  const [driverNoteView, setDriverNoteView] = useState(null);
  const [codCollectedTodayByLoc, setCodCollectedTodayByLoc] = useState({}); // owner-only: today's collected CODs per card
  // LOGGED-SWIPE MATCH INDEX (owner request Dec 4 2026): every COD delivery per
  // card, built from the local delivery mirror, so a logged swipe can be retired
  // by an exact COD that arrives days later (the collected-today window cannot).
  const [codSwipeMatchByLoc, setCodSwipeMatchByLoc] = useState({});
  const [catalogUncollectedByLoc, setCatalogUncollectedByLoc] = useState(undefined); // owner-only: ACTIVE SquareCatalogItems = uncollected, all dates
  // ROW SNAPSHOT (owner request Nov 18 2026): the four row sections used to be
  // rebuilt from live reads on every load, so cards painted instantly and the
  // rows trickled in. The computed rows are now held in the same snapshot the
  // cards use (squareBalancesRowsSnapshot) and merged into this device's offline
  // summary, so the next load paints the whole page from IDB.
  const codCollectedTodayRef = useRef({});
  const rowsPersistSigRef = useRef('');
  // TRANSACTION KEY CACHE (owner report Dec 19 2026): "when the page loads the
  // grouped transactions are being split up into individual cards until the page
  // syncs again later." A combined card can only be formed from the live
  // SquareLedgerEntry read, and the pass that runs right after a page load is the
  // one most likely to be rate-limited — so it painted every COD of one swipe as
  // its own card until the background sync re-ran the compute. This device now
  // remembers delivery -> payment key (localStorage, a week, card rows only) and
  // the grouping falls back to it whenever the live read has nothing for a row.
  const txKeyCacheRef = useRef(readTxKeyCache());
  const persistRowsToSnapshot = useCallback((collected, catalog) => {
    try {
      const snap = setRowsSnapshot({ codCollectedToday: collected, catalogUncollected: catalog });
      const sig = rowsSignature(snap);
      if (sig === rowsPersistSigRef.current) return; // unchanged — no write
      rowsPersistSigRef.current = sig;
      mergeRowsIntoSummarySnapshot(currentUser?.id || null, snap).catch?.(() => {});
    } catch {/* snapshot is best-effort */}
  }, [currentUser?.id]);
  // RACE GUARD (Oct 6 2026, owner report: "Past Uncollected shows up then
  // disappears"). computeCatalogUncollected is triggered from several
  // places — initial mount, manual sync, Delivery WS (8s debounce), and
  // SquareCatalogItems WS (5s debounce) — and can run concurrently. If an
  // OLDER call (slower network, or a retry delay) resolves AFTER a NEWER
  // call, its stale/incomplete result stomps the fresh one. This sequence
  // counter ensures only the most-recently-STARTED call's result is ever
  // committed to state.
  const catalogUncollectedSeqRef = useRef(0);
  // FLICKER GUARD (Oct 6 2026, owner report persists after the sequence
  // guard fix: Past uncollected rows appear then disappear). The
  // SquareCatalogItems data itself can blip, a backend dedup/reconcile pass
  // can momentarily delete-then-recreate an item for the same delivery
  // (new row id, brief window where neither row matches status active), so
  // even a perfectly-ordered, non-racing recompute can legitimately fetch an
  // empty or missing row for a delivery that is still truly uncollected.
  // Track consecutive misses per delivery_id; only drop a row from the list
  // after it is missing on TWO CONSECUTIVE successful fetches (a real
  // collection or removal stays missing both times; a blip self-heals
  // within one cycle).
  const catalogMissStreakRef = useRef(new Map());
  // CARD-PAID FILTER (owner report Oct 26 2026: flipping Valerie Collins'
  // $15.11 Bonnie Doon COD from Cash to Debit moved the delivery into
  // Collected today but left its still-active Square register item merged
  // into Uncollected past with a 'Pending' badge). A delivery whose own
  // cod_payments carry a Debit/Credit entry is COLLECTED ON THE CARD — its
  // register item must not render as uncollected, no matter how long the
  // Square-side reconcile takes to retire it. Refreshed by the background
  // delivery pass in computeCatalogUncollected; consumed at list-build time
  // so a re-added active item can't flicker back in on later passes.
  // DRIVER NAMES THE OFFLINE CACHE DOES NOT HOLD (owner question Dec 3 2026:
  // "why do these two items for the Bonnie Doon card not have a driver label
  // next to them?"). The badge was resolved ONLY from the device's IDB delivery
  // chunk, so a COD whose delivery is not cached locally (older rows, another
  // device's writes) rendered with no driver at all even though the server row
  // has one. This caches id -> {name, driverId} filled from the server.
  const driverNameCacheRef = useRef(new Map());
  const cardPaidDeliveryIdsRef = useRef(new Set());
  const catalogUncollectedByLocRef = useRef({});
  // Patient names already accounted for by a whole-payment card (one Square sale
  // covering several COD items). Those items are INSIDE that card, so they must
  // not also appear as their own Collected or Uncollected rows (owner report
  // Dec 5 2026: 'now you've duplicated the same 4 items and their card spend and
  // settlements, and Catherine Hudson is duplicated as uncollected and
  // collected').
  const wholePayCoveredRef = useRef({});
  const [weeklyCodAvgByLoc, setWeeklyCodAvgByLoc] = useState({}); // 7-day avg daily CODs per card (excl. today)
  const [isLoading, setIsLoading] = useState(true);
  const [isSyncing, setIsSyncing] = useState(false);
  // Live background-sync state from the shared bus. MUST be declared here, above
  // every early return, or the hook order changes between the loading render and
  // the loaded render and React throws (owner report Dec 3 2026: an error on
  // loading the Square Balances page).
  const busSync = useSquareSyncState();
  // DRIVER SORT ORDER (owner request Dec 17 2026, fixed Dec 18 2026): the
  // Uncollected By Driver cards follow the app's DRIVER ORDER, never alphabetical
  // — the same rule as the Route Metrics filters (AppUser.sort_order, then name).
  // The index is keyed by BOTH AppUser.id AND AppUser.user_id because a delivery's
  // driver_id holds the USER id (Mathew's rows carry 6afa2c37…, his AppUser row's
  // user_id, while the AppUser record itself is 6afa2cb4…). Keying on id alone made
  // every lookup miss, so every card fell to the tie-break and the list came out
  // alphabetical — exactly what the owner reported. The name map is keyed the same
  // way so a row that lost its driver_name stamp still lands under its driver.
  // Filled by the AppUser list this page already loads for the badge colours, so it
  // costs no extra read and can never disagree with them.
  const [driverOrderIndex, setDriverOrderIndex] = useState(() => new Map());
  const [driverNameById, setDriverNameById] = useState(() => new Map());
  const applyDriverOrder = useCallback((users) => {
    const index = new Map();
    const names = new Map();
    sortUsers(users || []).forEach((u, i) => {
      if (!u) return;
      const keys = [u.user_id, u.id].filter(Boolean).map(String);
      if (!keys.length) return;
      const nm = u.full_name || u.user_name || [u.first_name, u.last_name].filter(Boolean).join(' ') || null;
      for (const k of keys) {
        if (!index.has(k)) index.set(k, i);
        if (nm && !names.has(k)) names.set(k, nm);
      }
    });
    setDriverOrderIndex(index);
    setDriverNameById(names);
  }, []);

  // DASHBOARD DRIVER COLOURS (owner request Dec 3 2026): register the AppUser
  // list so every DriverBadge paints the SAME colour the driver has on the map
  // legend (getDriverColor uses sort_order, not a name hash).
  const [, setDriverColorTick] = useState(0);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const users = await base44.entities.AppUser.list('user_name', 500).catch(() => []);
        if (cancelled || !users) return;
        registerDriverColors(users);
        // Same list drives the Uncollected By Driver card order (owner report
        // Dec 18 2026: those cards must follow the driver sort order).
        applyDriverOrder(users);
        // Re-render so badges painted before the list landed pick up the colour.
        setDriverColorTick((n) => n + 1);
      } catch (e) {
        console.warn('[SquareBalances] driver colour registry load failed:', e?.message || e);
      }
    })();
    return () => {cancelled = true;};
  }, []);
  // SNAPSHOT PROVENANCE (owner report Nov 20 2026: three devices, three different
  // balances). The page shows WHERE the numbers on screen were computed, so a
  // divergent device is visible instead of silently trusted.
  const [snapshotMeta, setSnapshotMeta] = useState(null);
  // Timestamp of this device's own last local compute. A shared snapshot older
  // than this must never repaint over fresher local math.
  const lastLocalComputeAtRef = useRef(0);
  // SYNC STATUS (owner request Oct 9 2026 night): live text shown just left of
  // the Refresh Square button — "Syncing Catalog Items. (Adding/Deleting
  // [name - $amount])" then "Syncing Square Balances."
  const [syncStatusText, setSyncStatusText] = useState('');
  // BUTTON STATE (owner request Dec 3 2026): "I want the spinner on the button to
  // spin while it's syncing and I want the text on the button to be replaced with
  // one or two words describing what is being synced or what path in the sync is
  // being processed at the time. And then returning back to the words Refresh
  // Square once the cycles complete. Make the button green when the sync is
  // complete and blue while syncing."
  // syncStage is the 1-2 word label painted INSIDE the button while it runs;
  // syncCompleted flips the button green once a whole cycle finishes cleanly.
  const [syncStage, setSyncStage] = useState('');
  const [syncCompleted, setSyncCompleted] = useState(false);
  // The page-load sync runs detached from the button's own isSyncing flag, so it
  // gets its own busy flag; the button reads the OR of the two (owner request
  // Dec 3 2026: the button must show the live stage when the page refreshes on
  // load, not just when it is tapped).
  const [isBootSyncing, setIsBootSyncing] = useState(false);
  const [showTrueUp, setShowTrueUp] = useState(false);
  const [trueUpDraft, setTrueUpDraft] = useState({});
  const [showTopUp, setShowTopUp] = useState(false);
  const [topUpDraft, setTopUpDraft] = useState({});
  // Funds transfer: move money from ONE card to another (owner-only).
  // transferFromLoc = full location object the button was clicked on.
  const [transferFromLoc, setTransferFromLoc] = useState(null);
  const [transferAmount, setTransferAmount] = useState('');
  const [transferToLocId, setTransferToLocId] = useState('');
  // Folder → card transfer (owner request, Oct 4 2026). One direction only:
  // money moves OUT of the shared folder ONTO a card — never card → folder.
  const [folderTransferOpen, setFolderTransferOpen] = useState(false);
  const [folderTransferAmount, setFolderTransferAmount] = useState('');
  const [folderTransferToLocId, setFolderTransferToLocId] = useState('');
  const trueUpPanelRef = useRef(null);
  const [isSaving, setIsSaving] = useState(false);
  const loadSeq = useRef(0);
  // Guards loadConfig() specifically: multiple call sites (mount, Refresh,
  // True-Up/Top-Up save, the AppSettings WS debounce) can all resolve out of
  // order on a slow connection. Without this, an OLDER in-flight fetch that
  // happens to finish LAST clobbers the page with the stale "base" true-up
  // snapshot it started with, undoing a fresher update that already landed
  // (Oct 1 2026 "replaced with the base True-Up data" report).
  const configLoadSeq = useRef(0);
  // Latest-handler refs for the WebSocket subscriptions (mounted once)
  const loadSalesRef = useRef(null);
  const syncRef = useRef(null);
  const configRef = useRef(null);
  const computeLocalOutstandingRef = useRef(null);
  const ownerCanEditRef = useRef(false);
  const loadDailyCodRef = useRef(null);
  const computeCodCollectedTodayRef = useRef(null);
  const computeCatalogUncollectedRef = useRef(null);

  const ownerCanEdit = !!(currentUser && isAppOwner(currentUser));
  // Notes are an ADMIN tool (owner request: "for Admin's"): app owner or an
  // AppUser carrying the admin role.
  const canEditBalanceNotes = !!(currentUser && (isAppOwner(currentUser) || userHasRole(currentUser, 'admin')));

  // Load every admin note once, then keep it fresh on other admins' saves.
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const rows = await base44.entities.SquareBalanceNote.list('-updated_date', 1000, 0);
        if (cancelled) return;
        const map = {};
        for (const r of rows || []) {if (r?.delivery_id) map[String(r.delivery_id)] = r;}
        setBalanceNotesById(map);
      } catch {/* notes are best-effort — the page works without them */}
    };
    void load();
    let unsub = null;
    try {
      unsub = base44.entities.SquareBalanceNote.subscribe(() => {void load();});
    } catch {/* subscription is optional */}
    return () => {cancelled = true;try {unsub?.();} catch {/* noop */}};
  }, []);

  // Driver notes come straight off the COD items (delivery_notes), so no extra
  // delivery read is needed to know which rows wear the note-paper icon.
  const driverNotesById = useMemo(() => {
    const map = {};
    const scan = (locMap) => {
      for (const locId of Object.keys(locMap || {})) {
        const bucket = locMap[locId] || {};
        for (const arr of [bucket.items, bucket.cashItems, bucket.deductItems, bucket.legacyDeductItems]) {
          for (const it of arr || []) {
            const id = it?.delivery_id ? String(it.delivery_id) : null;
            if (id && it?.delivery_notes && !map[id]) map[id] = String(it.delivery_notes);
          }
        }
      }
    };
    scan(localOutstanding);
    scan(codOutstandingByLoc);
    return map;
  }, [localOutstanding, codOutstandingByLoc]);

  const saveBalanceNote = useCallback(async (target, text) => {
    const deliveryId = String(target?.delivery_id || '');
    if (!deliveryId) return;
    const existing = balanceNotesById[deliveryId] || null;
    const clean = String(text || '').trim();
    setNoteSaving(true);
    try {
      // Empty note + existing record = delete it (an empty note is no note).
      if (!clean && existing?.id) {
        await base44.entities.SquareBalanceNote.delete(existing.id);
        setBalanceNotesById((prev) => {const next = { ...prev };delete next[deliveryId];return next;});
        toast.success('Note removed');
        return true;
      }
      if (!clean) {return true;}
      const payload = {
        delivery_id: deliveryId,
        location_id: target?.cardLocId || null,
        patient_name: target?.patientName || null,
        note: clean,
        author_id: currentUser?.id || null,
        author_name: currentUser?.full_name || currentUser?.email || null
      };
      const saved = existing?.id ?
      await base44.entities.SquareBalanceNote.update(existing.id, payload) :
      await base44.entities.SquareBalanceNote.create(payload);
      setBalanceNotesById((prev) => ({ ...prev, [deliveryId]: { ...(existing || {}), ...payload, ...(saved || {}) } }));
      toast.success('Note saved');
      return true;
    } catch (e) {
      console.error('saveBalanceNote failed:', e);
      toast.error('Could not save the note');
      return false;
    } finally {
      setNoteSaving(false);
    }
  }, [balanceNotesById, currentUser]);
  // DRIVER SCOPE (owner rule Oct 9 2026): a driver only sees the delivery
  // items assigned to them — balance/card math stays global (it is the
  // store's real card money), only the row lists are scoped.
  const driverScopeId = !ownerCanEdit && currentUser?.id && userHasRole(currentUser, 'driver') ? String(currentUser.id) : null;
  // null = show every card (admins/owner); array = only these cards (drivers see the
  // cards assigned to their stores for the current date).
  const restricted = Array.isArray(visibleLocationIds);

  // PAYMENT DISCREPANCIES SECTION REMOVED (owner request Dec 17 2026): "lets
  // remove the Payment discrepancies section". The backend updater still flags
  // disagreements, but the page no longer lists them; the Uncollected By Driver
  // section now sits in its place above the badge guide.
  // OWNER FEATURE (Oct 27 2026): per-card Fees-by-day panel toggle - one card open at a time.
  const [feesByDayLoc, setFeesByDayLoc] = useState(null);
  // 'month' = single-month day table, 'year' = full-year month-by-month graph
  // (owner spec Oct 28 2026) — toggle sits in the dialog header top-right.
  const [feesViewMode, setFeesViewMode] = useState('month');
  const loadConfig = useCallback(async (fresh = false) => {
    // OWNER REPORT (Nov 26 2026: "2 different sets of store card balances on
    // two instances, even after Refresh"). The cached read can serve an OLD
    // config (card_start from a previous true-up), and once the shared-snapshot
    // paint seeded that stale copy into state, refresh() skipped loadConfig
    // because a config already existed. A manual/mount load now reads the
    // server row directly so every instance converges on the same baseline.
    const rows = fresh ? await getFreshAppSettingRows(SETTING_KEY).catch(() => []) : await getAppSettingRows(SETTING_KEY);
    if (fresh && (!rows || !rows.length)) {
      // Fresh read failed — fall back to the cached copy rather than blanking.
      const cached = await getAppSettingRows(SETTING_KEY).catch(() => []);
      if (cached && cached.length) return applyConfigRows(cached);
    }
    return applyConfigRows(rows);
  }, []);
  const applyConfigRows = useCallback((rows) => {
    const seq = ++configLoadSeq.current;
    const rec = (rows || [])[0];
    const value = rec?.setting_value?.locations?.length ? rec.setting_value : null;
    // A newer loadConfig() call already started (and will apply its own,
    // fresher result) — discard this older one instead of overwriting state.
    if (seq !== configLoadSeq.current) return value;
    if (value) {
      setConfig(value);
      setConfigRecordId(rec.id);
      return value;
    }
    setConfig(null);
    setConfigRecordId(rec?.id || null);
    return null;
  }, []);

  // ── Manual Card Spend marks (owner spec Oct 6 2026) ──
  const [manualSpendMarks, setManualSpendMarks] = useState({});
  const manualSpendMarksRef = useRef({});
  // A REFUND STILL TO BE PROCESSED IS UNCOLLECTED MONEY (owner rule Dec 19 2026):
  // "any COD deliveries that are awaiting a refund should be staying in the
  // Uncollected sections and not the collected section of the Square Balances
  // page. Once it has been marked refunded, then it moves to the collected
  // section, it's amount to collect is then returned to the card balance and it
  // is removed from the square Catalogue items list." A refund request never
  // touches Square, so the COD's register item stays ACTIVE and the catalogue
  // pass keeps painting it as money still owed — which is now exactly right. The
  // set below is the REQUESTED-not-yet-refunded ids, used only to give those
  // Uncollected rows the orange 'Refunding' badge. (This replaced the Dec 18
  // 'refund holds the row off Uncollected' rule, which the owner reversed.)
  const refundPendingIdsRef = useRef(new Set());
  // COLLECTION TYPE STICKINESS (owner report Dec 17 2026: "every time the balances
  // page does a background refresh some of the Collection Type badges flicker
  // between different payment types"). A collected row's badge word comes from two
  // sources that land at different moments — the delivery's own cod_payments and the
  // Square ledger row proving a cash-recorded COD really settled on a card (a live
  // 500-row read that other devices' shared snapshots also repaint). When a refresh
  // lands the weaker source first the word flips (Debit -> Credit -> Debit) although
  // nothing about the delivery changed. The first word painted for a delivery is
  // remembered with a fingerprint of that delivery's own tender state; while the
  // fingerprint holds, the remembered word wins, and a real correction (tender edit,
  // new spend stamp, refund) changes the fingerprint and takes over immediately.
  const collectionLabelRef = useRef(new Map()); // delivery_id -> { label, fp }
  const spendMarksRecordIdRef = useRef(null);
  const spendMarksSeq = useRef(0);
  const loadSpendMarks = useCallback(async () => {
    const seq = ++spendMarksSeq.current;
    // FRESH read (bypasses the 60s app-settings cache): a cached read here
    // served the PRE-toggle value when the write's WS echo reloaded the marks,
    // reverting the owner's badge flip (Oct 6 2026 "2 clicks" bug).
    const rows = await getFreshAppSettingRows(SPEND_MARKS_KEY);
    if (seq !== spendMarksSeq.current) return;
    // Defensive: duplicate records with this setting_key have existed —
    // always read the most recently updated one.
    const rec = (rows || []).filter(Boolean).sort((a, b) => String(b?.updated_date || '').localeCompare(String(a?.updated_date || '')))[0];
    const raw = rec?.setting_value && typeof rec.setting_value === 'object' ? rec.setting_value : {};
    // A THROTTLED OR EMPTY READ IS NEVER "NO MARKS" (owner report Nov 26 2026:
    // a collected COD's Card Spend toggle did nothing, and the log showed
    // `429 on appSettingsCache:square_card_spend_marks` every few seconds).
    // Wiping the marks here silently reverted every badge to Card Spend, so
    // the deduction came straight back and the card balance never moved.
    // Keep what we already have until a real read lands.
    if (!rec || Object.keys(raw).length === 0) return;
    // Oct 7 2026: normalize to { [deliveryId]: { notTapped, touchedAt, by } }.
    // touchedAt is kept even when the owner clicks BACK to Card Spend — the
    // deduction rule needs to know an item was explicitly clicked since
    // True-Up, not just its current state. Legacy {notTappedAt} entries
    // (pre-touch-tracking) normalize to notTapped:true.
    const value = {};
    for (const [k, v] of Object.entries(raw)) {
      if (!v || typeof v !== 'object') continue;
      // Nov 22 2026: three-way spend state, mode = card | not_tapped |
      // driver_tapped. notTapped stays the derived "never deducts" flag so
      // every existing balance rule keeps working; Driver Tapped sets it true
      // too (no deduction) but is labelled and coloured apart.
      const mode = v.mode || (v.notTapped === true ? 'not_tapped' : 'card');
      if (v.notTappedAt) value[k] = { mode: 'not_tapped', notTapped: true, touchedAt: v.notTappedAt, by: v.by };else
      if (v.touchedAt || v.mode) value[k] = { mode, notTapped: mode !== 'card', touchedAt: v.touchedAt, by: v.by };
    }
    spendMarksRecordIdRef.current = rec?.id || null;
    setManualSpendMarks(value);
    manualSpendMarksRef.current = value;
    // Collected-today rows embed manualCardSpend at COMPUTE time (unlike the
    // inline-built uncollected rows which read the ref at render) — rerun the
    // compute so a fresh mark (local tap or WS from another device) shows on
    // those rows immediately.
    computeCodCollectedTodayRef.current?.();
  }, []);
  // OWNER SPEC (Oct 6 2026): the Card Spend pill is now a TOGGLE. Every
  // uncollected COD defaults to "Card Spend" (we assume the store's card gets
  // charged — Square's card-activity feed was too unreliable to auto-detect).
  // Tapping flips it to "Not Tapped"; tapping again flips back to "Card
  // Spend". Balance rule: a pending/in-transit COD deducts from the card
  // estimate, a "Not Tapped" one is added back (never deducts).
  // OWNER SPEC (Oct 8 2026, night): correct a cash-collected completed COD to
  // Debit or Credit. Rewrites the delivery's cod_payments (cash → chosen
  // type), appends "Paid Via Drivers [Debit/Credit] card." to the delivery
  // note, and lets the existing fee/settled math take over — a Debit/Credit
  // payment automatically accrues Square fee + loan% + folder% in Collected
  // today, loadDeliveryCardCredits (card estimate), loan remaining and the
  // folder total.
  // REFUNDED TENDER (owner spec Nov 8 2026): 4th option in the Set tender popup.
  // The customer's COD money was handed back, so the delivery no longer owes or
  // holds a COD: clear the amount to collect, the collected payments (amount +
  // Type) and every collection stamp, add the audit note, then refresh the page.
  // Distinct from markFailedCodRefunded (failed COD returned to the card balance).
  // OWNER SPEC (Oct 8 2026, night): correct a cash-collected completed COD to
  // Debit or Credit. OWNER SPEC (Nov 8 2026): Refunded is a 4th tender in the
  // Set tender popup. Both writes now live in the shared codTenderActions module
  // so the Square COD page's Deliveries tab runs the exact same math.
  const refundCod = useCallback(async (deliveryId) => {
    const res = await refundCodDelivery({ deliveryId });
    if (!res.ok) {toast.error(res.message);return false;}
    toast.success(res.message);
    await syncRef.current?.();
    return true;
  }, []);

  const cashToCardSyncTimerRef = useRef(null);
  const cashToCard = useCallback(async (deliveryId, newType, combineIds = []) => {
    const res = await changeCodTender({ deliveryId, toType: newType, combineIds, config });
    if (!res.ok) {toast.error(res.message);return false;}
    toast.success(res.message);
    // Recompute the collected rows, balance estimate (fees/net) and the
    // outstanding lists from the updated delivery.
    computeCodCollectedTodayRef.current?.();
    refreshDeliveryCreditsRef.current?.();
    computeLocalOutstandingRef.current?.();
    computeCatalogUncollectedRef.current?.();
    // Square sync runs on the same 20s debounce as a card-collected WS event;
    // the local recomputes above already refresh the fees immediately.
    clearTimeout(cashToCardSyncTimerRef.current);
    cashToCardSyncTimerRef.current = setTimeout(() => {syncRef.current?.();}, 20000);
    return true;
  }, [config]);

  // PAYMENT DISCREPANCY CONFIRM (owner spec Oct 9 2026 night): applies the
  // recorded→actual tender fix with the normal fee/loan/folder math.
  //   cash_swiped   → the standard Cash→Debit/Credit conversion (cashToCard)
  //   type_mismatch → retype the card payment + recompute its stored cents
  //   mixed_tenders / missing_payment → not confirmable (review + Dismiss)
  const fixTenderType = useCallback(async (deliveryId, actualType) => {
    const toType = String(actualType || '').toLowerCase() === 'debit' ? 'Debit' : 'Credit';
    try {
      const rows = await base44.entities.Delivery.filter({ id: String(deliveryId) }, undefined, 1, 0).catch(() => []);
      const d = (rows || [])[0];
      if (!d) {toast.error('Could not find that delivery');return false;}
      const payments = Array.isArray(d.cod_payments) ? d.cod_payments : [];
      const storeToLoc = await buildStoreToLocMap().catch(() => new Map());
      const loanRateByLoc = new Map((config?.locations || []).map((l) => [String(l.location_id), Number(l.loan_rate) || 0]));
      const folderRateNow = Number.isFinite(Number(config?.folder_rate)) ? Number(config.folder_rate) : 0.02;
      const locId = storeToLoc.get(String(d.store_id || '')) || null;
      const loanRate = locId ? loanRateByLoc.get(String(locId)) || 0 : 0;
      let changed = false;
      const nextPayments = payments.map((p) => {
        if (!p || !['debit', 'credit'].includes(String(p?.type || '').toLowerCase())) return p;
        if (String(p?.type || '') === toType) return p;
        changed = true;
        const grossC = Math.round(Number(p.amount || 0) * 100);
        const feeC = estimateCardFeeCents(grossC, toType);
        const loanC = Math.round(grossC * loanRate);
        const folderC = folderCentsFor(grossC, folderRateNow);
        return { ...p, type: toType, fee_c: feeC, loan_c: loanC, folder_c: folderC, settled_c: Math.max(0, grossC - feeC - loanC - folderC) };
      });
      if (!changed) {toast.error(`Payment is already ${toType}`);return false;}
      const noteSuffix = `Tender corrected to ${toType} (payment discrepancy confirm).`;
      const existingNote = String(d.delivery_notes || '');
      const updatePayload = { cod_payments: nextPayments, delivery_notes: existingNote ? `${existingNote} ${noteSuffix}` : noteSuffix };
      await base44.entities.Delivery.update(String(d.id), updatePayload);
      await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, [{ ...d, ...updatePayload }]).catch(() => {});
      invalidateIdbReadCache('deliveries');
      toast.success(`Tender corrected to ${toType} — fee/loan/folder recalculated`);
      computeCodCollectedTodayRef.current?.();
      refreshDeliveryCreditsRef.current?.();
      computeLocalOutstandingRef.current?.();
      computeCatalogUncollectedRef.current?.();
      return true;
    } catch (e) {
      console.error('fixTenderType failed:', e);
      toast.error('Could not correct the tender');
      return false;
    }
  }, [config]);

  // Explicit setter used by the dropdown (owner spec Nov 22 2026). Kept next to
  // markCardSpend so both share one persistence path and one rollback.
  const setCardSpendMode = useCallback(async (deliveryId, mode) => {
    if (!currentUser || !deliveryId) return;
    const prev = manualSpendMarksRef.current || {};
    const key = String(deliveryId);
    const nextMode = ['card', 'not_tapped', 'driver_tapped'].includes(mode) ? mode : 'card';
    const nowIso = new Date().toISOString();
    const next = { ...prev, [key]: { mode: nextMode, notTapped: nextMode !== 'card', touchedAt: nowIso, by: currentUser?.id || null } };
    setManualSpendMarks(next);
    manualSpendMarksRef.current = next;
    computeCodCollectedTodayRef.current?.();
    try {
      if (spendMarksRecordIdRef.current) {
        await base44.entities.AppSettings.update(spendMarksRecordIdRef.current, { setting_value: next });
      } else {
        const created = await base44.entities.AppSettings.create({ setting_key: SPEND_MARKS_KEY, setting_value: next, description: 'Card Spend toggle state — {mode, notTapped, touchedAt, by}' });
        spendMarksRecordIdRef.current = created?.id || null;
      }
      toast.success(nextMode === 'driver_tapped' ? 'Driver Tapped' : nextMode === 'not_tapped' ? 'Not Tapped' : 'Card Spend');
      // OWNER REPORT (Nov 26 2026): the card balance did not move on a toggle.
      // The shared summary caches for 60s, so the marks write must force it.
      // The AppSettings cache is refreshed too: the summary reads this key
      // through it, and a cached copy would hand the compute the PRE-click
      // marks, leaving the COD deducted (the "not added back" report).
      getFreshAppSettingRows(SPEND_MARKS_KEY).catch(() => {});
      try {window.dispatchEvent(new CustomEvent('squareBalancesRefreshed'));} catch {/* no window */}
    } catch (e) {
      console.error('setCardSpendMode failed:', e);
      toast.error('Could not save the spend state');
      setManualSpendMarks(prev);
      manualSpendMarksRef.current = prev;
    }
  }, [currentUser]);

  const markCardSpend = useCallback(async (deliveryId) => {
    if (!currentUser || !deliveryId) return;
    const prev = manualSpendMarksRef.current || {};
    const key = String(deliveryId);
    const nowIso = new Date().toISOString();
    // THREE-WAY CYCLE (owner spec Nov 22 2026): Card Spend -> Not Tapped ->
    // Driver Tapped -> Card Spend. Driver Tapped never deducts from the card
    // (like Not Tapped) but settles like a real tap once collected, and its
    // collected row clears once the collected date has passed, so it gets its
    // own colour instead of borrowing violet.
    const SPEND_MODES = ['card', 'not_tapped', 'driver_tapped'];
    const currentMode = prev?.[key]?.mode || (prev?.[key]?.notTapped ? 'not_tapped' : 'card');
    const nextMode = SPEND_MODES[(SPEND_MODES.indexOf(currentMode) + 1) % SPEND_MODES.length];
    const togglingBack = nextMode === 'card';
    // Oct 7 2026: ALWAYS keep a record with the fresh touchedAt — never
    // delete the key when toggling back to Card Spend. The deduction rule
    // treats a pre-True-Up COD as neutral until it has been explicitly
    // clicked since True-Up; deleting the key on toggle-back would erase
    // that "I clicked this" evidence and silently revert it to neutral.
    const next = { ...prev, [key]: { mode: nextMode, notTapped: nextMode !== 'card', touchedAt: nowIso, by: currentUser?.id || null } };
    // Optimistic: flip the badge instantly.
    setManualSpendMarks(next);
    manualSpendMarksRef.current = next;
    computeCodCollectedTodayRef.current?.();
    try {
      if (spendMarksRecordIdRef.current) {
        await base44.entities.AppSettings.update(spendMarksRecordIdRef.current, { setting_value: next });
      } else {
        const created = await base44.entities.AppSettings.create({ setting_key: SPEND_MARKS_KEY, setting_value: next, description: 'Card Spend toggle state — {notTapped, touchedAt} per delivery; touchedAt proves an explicit owner click since the last True-Up' });
        spendMarksRecordIdRef.current = created?.id || null;
      }
      toast.success(nextMode === 'driver_tapped' ? 'Driver Tapped' : nextMode === 'not_tapped' ? 'Not Tapped' : 'Card Spend');
      // OWNER REPORT (Nov 26 2026): the card balance did not move on a toggle.
      // The shared summary caches for 60s, so the marks write must force it.
      // The AppSettings cache is refreshed too: the summary reads this key
      // through it, and a cached copy would hand the compute the PRE-click
      // marks, leaving the COD deducted (the "not added back" report).
      getFreshAppSettingRows(SPEND_MARKS_KEY).catch(() => {});
      try {window.dispatchEvent(new CustomEvent('squareBalancesRefreshed'));} catch {/* no window */}
    } catch (e) {
      console.error('markCardSpend failed:', e);
      toast.error('Could not save the toggle');
      setManualSpendMarks(prev);
      manualSpendMarksRef.current = prev;
    }
  }, [currentUser]);

  // OWNER SPEC (Oct 8 2026): manual "mark refunded" — the red Failed badge
  // is clickable (owner only) as the backup when auto refund detection misses
  // a refund in the Square ledger (broken link chains). Marking removes the
  // failed delivery from the Uncollected lists and releases its amount back
  // onto the card estimate. Idempotent server-side; local recompute follows.
  const markFailedRefunded = useCallback(async (deliveryId) => {
    if (!currentUser || !deliveryId) return;
    try {
      await markFailedCodRefunded(deliveryId, currentUser?.id || null);
      toast.success('Marked refunded — amount returned to the card balance');
      computeLocalOutstandingRef.current?.();
      computeCodCollectedTodayRef.current?.();} catch (e) {
      console.error('markFailedRefunded failed:', e);
      toast.error('Could not mark the COD as refunded');
    }
  }, [currentUser]);

  // OWNER SPEC (Oct 7 2026) — STRICTLY DELIVERY DATA: this page no longer
  // syncs through the Square API at all. "Loading the numbers" now means:
  //   - card credits from FINISHED deliveries' recorded Debit/Credit
  //     cod_payments (net of fee rate sheet + loan% + folder%) — complete by
  //     construction, versus the ledger's half-coverage (broken link chains,
  //     pending entries, unlinked manual rings);
  //   - bank sweeps (BATCH payouts) + card topups from the existing ledger
  //     rows (DB reads served by the 10-min IDB windows cache — no API call).
  const loadSales = useCallback(async (cfg) => {
    if (!cfg?.trued_up_at) {setDeliveryCredits(new Map());setPayouts([]);return;}
    const seq = ++loadSeq.current;
    const creditsMap = await loadDeliveryCardCredits(cfg, currentUser?.id || null).catch(() => new Map());
    const payoutRows = await loadCardPayouts(cfg, currentUser?.id || null).catch(() => []);
    const topupRows = await loadCardTopups(cfg, currentUser?.id || null).catch(() => []);
    if (seq === loadSeq.current) {setDeliveryCredits(creditsMap);setPayouts(payoutRows);setTopups(topupRows);}
    if (seq === loadSeq.current) void autoApplyDetectedTopUpsRef.current?.(topupRows);
  }, [currentUser?.id]);

  // Client-side COD outstanding — same rules as the backend pass, computed fresh
  // from the entities so COD add/remove on any delivery shows up in seconds
  // (no Square API round-trip needed). Local result wins over the sync response.
  // CODs-outstanding now comes from the ONE shared implementation in
  // useSquareBalancesSummary.js (computeCodOutstandingDetailed) — the sidebar
  // badge and this page can no longer drift apart (Oct 2 2026 badge-vs-page
  // mismatch: the badge's private copy swallowed a fetch failure and showed
  // $0 outstanding while this page computed $18.14 correctly).
  const computeLocalOutstanding = useCallback(async (cfgArg) => {
    try {
      const out = await computeCodOutstandingDetailed(cfgArg || configRef.current, currentUser?.id || null);
      setLocalOutstanding(out);
      // REFUND-POSTED ALERT (owner spec Oct 9 2026): owner devices notify the
      // owner + the assigned driver when a failed COD's Square refund is
      // auto-detected (idempotent per delivery; drivers never send).
      if (ownerCanEdit && Array.isArray(out?.autoRefundedFailed) && out.autoRefundedFailed.length) {
        void sendFailedRefundAlerts(cfgArg || configRef.current, out.autoRefundedFailed, currentUser?.id || null);
      }
    } catch (e) {
      console.error('local COD outstanding failed:', e);
    }
  }, [currentUser?.id, ownerCanEdit]);

  // Owner-only: UNCOLLECTED CODs taken from the SquareCatalogItems database.
  // An ACTIVE catalog item = the COD is still sitting in the Square register,
  // regardless of delivery date — this catches old ones (e.g. 100 days back)
  // that the true-up-window delivery queries exclude. Statuses 'completed' and
  // 'deleted' mean the item was rung/removed = collected, so they're skipped.
  const computeCatalogUncollected = useCallback(async () => {
    // MERGE ROLE (owner spec, Oct 7 2026 follow-up): the catalog list is
    // MERGED into the Uncollected / Past uncollected sections alongside the
    // delivery-derived rows, exactly like the old system — ACTIVE catalog
    // items catch CODs whose delivery rows fall outside the delivery-derived
    // window (e.g. week-old CODs). Drivers see the same merged lists.
    const mySeq = ++catalogUncollectedSeqRef.current;
    const isLatest = () => mySeq === catalogUncollectedSeqRef.current;
    try {
      // DISAPPEARING-ROWS GUARD (Oct 6 2026, owner report: Past uncollected
      // rows "show up then disappear"). A failed/empty fetch page MUST NOT
      // wipe the visible list — each failed page retries once, and if the
      // overall fetch still came back empty-with-errors we keep the previous
      // state instead of overwriting it with an empty map (an entity fetch
      // hiccup — e.g. a rate-limit volley from another Square load — would
      // previously blank the section until the next successful recompute).
      const fetchPage = async (skip, attempt) => {
        try {
          const rows = await base44.entities.SquareCatalogItems.filter({ status: 'active' }, undefined, 500, skip);
          return { rows: rows || [], failed: false };
        } catch (e) {
          if (attempt < 2) {
            await new Promise((res) => setTimeout(res, 2500));
            return fetchPage(skip, attempt + 1);
          }
          return { rows: [], failed: true };
        }
      };
      // DRIVER SCOPE (owner rule Oct 9 2026): stamp each catalog row with
      // the linked delivery's driver so drivers only see their own items.
      // Rows with no delivery link get no driver and stay owner-only.
      const scopeId = !isAppOwner(currentUser) && currentUser?.id && userHasRole(currentUser, 'driver') ? String(currentUser.id) : null;
      const driverByDelivery = new Map();
      // ASSIGNED DRIVER (owner request Nov 1 2026): the store cards must name
      // the driver on every COD row, so the same pass also records the
      // delivery's driver_name (ids alone are unreadable on screen).
      const driverNameByDelivery = new Map();
      const refundedDeliveryIds = new Set();
      const refundPendingIds = new Set();
      try {
        // Month-at-a-time (owner directive Dec 1 2026): the COD map only needs
        // id -> driver stamps, and a year of rows read in one go timed out.
        const allDel = await offlineDB.getDeliveriesChunkedByMonth(12);
        (allDel || []).forEach((dd) => {
          // A refunded COD's register item must not resurface as a Pending row.
          if (dd?.id && isCodRefunded(dd)) refundedDeliveryIds.add(String(dd.id));
          // A REQUESTED refund that has NOT been processed yet is money still to
          // collect (owner rule Dec 19 2026), so its Uncollected row stays and
          // only carries the orange 'Refunding' badge. Once cod_refunded_at is
          // stamped it leaves through refundedDeliveryIds above.
          if (dd?.id && isCodRefundRequested(dd)) {
            refundPendingIds.add(String(dd.id));
          }
          if (dd?.id && dd?.driver_id) driverByDelivery.set(String(dd.id), String(dd.driver_id));
          if (dd?.id && dd?.driver_name) driverNameByDelivery.set(String(dd.id), String(dd.driver_name));
        });
        // Published for the list builder below (a failed read keeps the last good set).
        refundPendingIdsRef.current = refundPendingIds;
      } catch {/* fall through — unstamped catalog rows are driver-hidden */}
      const _cacheWarm = _catalogSweep.rows && Date.now() - _catalogSweep.at < CATALOG_SWEEP_TTL_MS;
      let itemsRaw;
      let anyFetchFailed = false;
      if (_cacheWarm) {
        itemsRaw = _catalogSweep.rows;
        console.log(`⚡ [SquareBalances] active catalog sweep reused (${itemsRaw.length} items, ${Math.round((Date.now() - _catalogSweep.at) / 1000)}s old)`);
      } else {
        const itemsPages = [];
        // HARD PAGE CAP: 12 pages (6000 active items) is far beyond any real
        // register backlog and stops an unbounded sweep eating the rate budget.
        for (let page = 0; page < 12; page++) {
          const { rows: list, failed } = await fetchPage(page * 500, 1);
          anyFetchFailed = anyFetchFailed || failed;
          itemsPages.push(...list);
          if (list.length < 500) break;
        }
        itemsRaw = itemsPages;
        if (!anyFetchFailed) _catalogSweep = { at: Date.now(), rows: itemsPages };
      }
      const totalItemsFetched = itemsRaw.length;
      // OFFLINE FIRST (owner report Nov 6 2026): both lists live in the offline
      // DB; they were re-pulled from the server on every balances compute.
      const [storesRaw, patientsRaw] = await Promise.all([
      offlineDB.getAll(offlineDB.STORES.STORES).then((r) => r && r.length ? r : base44.entities.Store.list().catch(() => [])).catch(() => base44.entities.Store.list().catch(() => [])),
      offlineDB.getAll(offlineDB.STORES.PATIENTS).then((r) => r && r.length ? r : base44.entities.Patient.list().catch(() => [])).catch(() => base44.entities.Patient.list().catch(() => []))]
      );
      const resolvePatientName = buildPatientResolver(patientsRaw);
      const storeById = new Map();
      const storeByAbbrev = new Map();
      (storesRaw || []).forEach((s) => {
        if (s?.id) storeById.set(String(s.id), s);
        if (s?.abbreviation) storeByAbbrev.set(String(s.abbreviation).toUpperCase(), s);
      });
      const todayStrForParsing = edmontonBusinessDayKey(new Date());
      const byLoc = new Map();
      for (const it of itemsRaw || []) {
        if (!it?.location_id) continue;
        if (!byLoc.has(it.location_id)) byLoc.set(it.location_id, []);
        const sInfo = storeById.get(String(it.store_id || ''));
        const parsed = parseCatalogItemName(it.item_name);
        const parsedDate = catalogDateFromName(parsed, todayStrForParsing);
        const date = parsedDate || String(it.delivery_date || '').slice(0, 10) || null;
        const abbrev = sInfo?.abbreviation || parsed?.abbrev || null;
        const sInfoByAbbrev = abbrev ? storeByAbbrev.get(String(abbrev).toUpperCase()) : null;
        // CATALOGUE IS THE AUTHORITY (owner Robert, Dec 5 2026). An ACTIVE Square
        // catalogue item means the COD is still uncollected, so ledger or
        // transaction evidence must NOT remove the row here. That removal is what
        // kept dropping Shirley Solderer's active Bonnie Doon item off the card:
        // a 21:25 CARD row for her 26.09 sits in the 100.00 ring at Londonderry
        // while her delivery itself records Cash. If Square really did collect the
        // money, the sync deletes her catalogue item and she leaves by that route.
        if (it.delivery_id && refundedDeliveryIds.has(String(it.delivery_id))) continue;
        // A refund the owner has REQUESTED but not yet processed reads 'Refunding'
        // in the Uncollected list (owner rule Dec 19 2026) — the register item is
        // still live because the request never touches Square.
        const refundPending = !!it.delivery_id && refundPendingIds.has(String(it.delivery_id));
        byLoc.get(it.location_id).push({
          key: `cat-${it.id || it.square_catalog_object_id}`,
          objectId: it.square_catalog_object_id || null,
          delivery_id: it.delivery_id || null,
          driver_id: driverByDelivery.get(String(it.delivery_id || '')) || null,
          driverName: driverNameByDelivery.get(String(it.delivery_id || '')) || null,
          patientName: resolvePatientName(it.patient_id)?.full_name || parsed?.patientName || extractNameFromCatalogDescription(it.description) || null,
          storeAbbrev: abbrev,
          storeColor: sInfo?.color || sInfoByAbbrev?.color || null,
          amount: Number(it.amount || 0),
          date: date || null,
          cashAwaitingSquare: false,
          refunding: refundPending
        });
      }
      // DRIVER-NAME BACKFILL (owner question Dec 3 2026): fill any row whose
      // delivery is missing from the local IDB cache from the SERVER, so every
      // COD row names its driver instead of silently dropping the badge.
      try {
        const missing = new Set();
        for (const rowsRaw of byLoc.values()) {
          for (const r of rowsRaw) {
            if (r.driverName || !r.delivery_id) continue;
            const cached = driverNameCacheRef.current.get(String(r.delivery_id));
            if (cached) continue;
            missing.add(String(r.delivery_id));
          }
        }
        if (missing.size) {
          const ids = Array.from(missing).slice(0, 300);
          const found = await base44.entities.Delivery.filter({ id: { $in: ids } }, undefined, ids.length).catch(() => []);
          (found || []).forEach((d) => {
            if (!d?.id) return;
            driverNameCacheRef.current.set(String(d.id), { name: d.driver_name || null, driverId: d.driver_id || null });
          });
          // Mark the misses so a genuinely driverless delivery is not re-fetched
          // on every compute.
          ids.forEach((id) => {
            if (!driverNameCacheRef.current.has(id)) driverNameCacheRef.current.set(id, { name: null, driverId: null });
          });
        }
      } catch (e) {
        console.warn('[SquareBalances] driver-name backfill failed:', e?.message || e);
      }
      for (const rowsRaw of byLoc.values()) {
        for (const r of rowsRaw) {
          if (!r.delivery_id || r.driverName) continue;
          const cached = driverNameCacheRef.current.get(String(r.delivery_id));
          if (!cached) continue;
          if (cached.name) r.driverName = cached.name;
          if (!r.driver_id && cached.driverId) r.driver_id = cached.driverId;
        }
      }
      // DEFENSIVE DEDUP (Oct 6 2026, owner report: Emilen Brochu COD shown
      // twice in Uncollected). The backend has a duplicate-guard against ever
      // creating two live Square catalog items for the same delivery, but
      // this frontend list must never show a repeat even if a stale/duplicate
      // row briefly exists in SquareCatalogItems (e.g. mid-cleanup, racing
      // sync). Collapse by delivery_id, keeping the most recently created row.
      const freshOut = {};
      for (const [locId, rowsRaw] of byLoc) {
        const byDelivery = new Map();
        const noDeliveryId = [];
        for (const r of rowsRaw) {
          if (!r.delivery_id) {noDeliveryId.push(r);continue;}
          const existing = byDelivery.get(r.delivery_id);
          if (!existing || String(r.key) > String(existing.key)) byDelivery.set(r.delivery_id, r);
        }
        // DUPLICATE-ROW GUARD (Dec 3 2026, owner: "I saw up to 2 copies as the
        // page was syncing"). A racing create + mirror can write TWO
        // SquareCatalogItems rows for the SAME square_catalog_object_id, one with
        // delivery_id and one without. The delivery_id collapse above kept both,
        // so one COD listed twice. Collapse on the Square object id as well and
        // drop an orphan row whose object already has a delivery-linked twin.
        const linkedObjectIds = new Set();
        for (const r of byDelivery.values()) if (r.objectId) linkedObjectIds.add(String(r.objectId));
        const keptNoDelivery = [];
        const seenOrphanObjects = new Set();
        for (const r of noDeliveryId) {
          const objId = r.objectId ? String(r.objectId) : null;
          if (objId && linkedObjectIds.has(objId)) continue;
          if (objId && seenOrphanObjects.has(objId)) continue;
          if (objId) seenOrphanObjects.add(objId);
          keptNoDelivery.push(r);
        }
        freshOut[locId] = [...byDelivery.values(), ...keptNoDelivery];
      }
      // Carry-forward merge: a delivery_id present in the PREVIOUS rendered
      // state but missing from this fresh fetch is kept for up to one extra
      // cycle (a transient backend blip), then dropped once it has missed
      // twice in a row (a real collection/removal).
      const freshIdsByLoc = new Map();
      for (const [locId, rows] of Object.entries(freshOut)) {
        freshIdsByLoc.set(locId, new Set(rows.map((r) => r.delivery_id).filter(Boolean)));
      }
      const streak = catalogMissStreakRef.current;
      const seenThisPass = new Set();
      const out = { ...freshOut };
      for (const [locId, prevRows] of Object.entries(catalogUncollectedByLocRef.current || {})) {
        const freshIds = freshIdsByLoc.get(locId) || new Set();
        for (const r of prevRows || []) {
          if (!r.delivery_id) continue;
          seenThisPass.add(r.delivery_id);
          if (freshIds.has(r.delivery_id)) {streak.delete(r.delivery_id);continue;}
          const misses = (streak.get(r.delivery_id) || 0) + 1;
          if (misses >= 2) {streak.delete(r.delivery_id);continue;} // confirmed gone
          streak.set(r.delivery_id, misses);
          if (!out[locId]) out[locId] = [];
          out[locId] = [...out[locId], r]; // carry forward one more cycle
        }
      }
      // Any delivery_id that was present fresh resets its streak (handled
      // above via streak.delete when found); prune streak entries for ids no
      // longer seen anywhere to avoid an unbounded map.
      for (const id of Array.from(streak.keys())) {
        if (!seenThisPass.has(id)) streak.delete(id);
      }
      // Render the full list immediately — never let the list wait on, or be
      // wiped by, the slower cash-check below (Oct 6 2026 regression: an
      // earlier version computed cashAwaitingSquare inline before this
      // setState, and any failure/slowness in that step risked the whole
      // Uncollected/Past-uncollected catalog list going stale or empty).
      // If the fetch itself failed AND produced nothing, keep the previous
      // rows on screen rather than blanking the section.
      if (totalItemsFetched === 0 && anyFetchFailed) {
        return; // keep previous state; a later successful recompute replaces it
      }
      if (!isLatest()) return; // a newer call already started — don't stomp its result
      catalogUncollectedByLocRef.current = out;
      setCatalogUncollectedByLoc(out);
      persistRowsToSnapshot(codCollectedTodayRef.current || {}, out);

      // CASH-ALREADY-COLLECTED tag (Oct 6 2026, owner report: Emilen Brochu
      // looked like a plain duplicate between Collected Today and
      // Uncollected). By design (squareCodSync.jsx desired-state table):
      // "completed + cash -> item stays until squareReconcile matches the
      // driver's deposit" — the catalog item deliberately survives a cash
      // collection so the bank deposit can later be matched. Runs AFTER the
      // list is already on screen, as a non-blocking background refinement;
      // merges into existing state via functional setState so it can never
      // regress rows that were already rendered.
      const deliveryIdsForCashCheck = Array.from(new Set((itemsRaw || []).map((it) => it?.delivery_id).filter(Boolean)));
      if (deliveryIdsForCashCheck.length) {
        const cashCollectedDeliveryIds = new Set();
        const cardPaidDeliveryIds = new Set();
        const resolvedIds = new Set();
        const isCashCompleted = (d) => String(d?.status) === 'completed' && (d?.cod_payments || []).some((p) => isCashLikeType(p?.type));
        // ANY Debit/Credit payment on the delivery = collected on the card
        // (covers completed flips AND the pending-item-in-a-combined-swipe
        // path in cashToCard, which creates card payments on uncollected
        // pending CODs).
        // OWNER REPORT (Nov 17 2026): a COD recorded as Cash that a card swipe
        // collected keeps the amber 'Cash' badge forever, because only the
        // delivery's own cod_payments were consulted. A COMPLETED cod_collection
        // ledger row with a card brand IS the card evidence, so ledger rows are
        // collected below and cleared here.
        const ledgerCardPaidIds = new Set();
        try {
          for (let i = 0; i < deliveryIdsForCashCheck.length; i += 200) {
            const chunk = deliveryIdsForCashCheck.slice(i, i + 200);
            const ledgerRows = await base44.entities.SquareLedgerEntry.filter(
              { delivery_id: { $in: chunk }, sale_class: 'cod_collection' }, '-occurred_at', 500, 0
            ).catch(() => null);
            for (const e of ledgerRows || []) {
              if (!e?.delivery_id || !String(e?.card_brand || '')) continue;
              if (!isCollectedLedgerStatus(e?.status)) continue;
              ledgerCardPaidIds.add(String(e.delivery_id));
            }
          }
        } catch {/* ledger read failed — badges stay as they are this pass */}
        // SECOND CARD EVIDENCE (owner report Dec 3 2026): a delivery whose
        // SquareTransaction row is COMPLETED with a real Square payment id has
        // been rung on the card, even when the ledger row for it is missing or
        // still pending. Without this, a COD matched by the COD sync but not yet
        // mirrored into the ledger stayed amber 'Cash' in Uncollected.
        const txCardPaidIds = new Set();
        try {
          for (let i = 0; i < deliveryIdsForCashCheck.length; i += 200) {
            const chunk = deliveryIdsForCashCheck.slice(i, i + 200);
            const txRows = await base44.entities.SquareTransaction.filter(
              { delivery_id: { $in: chunk }, status: 'completed' }, '-created_date', 500, 0
            ).catch(() => null);
            for (const t of txRows || []) {
              if (!t?.delivery_id || !String(t?.square_transaction_id || '')) continue;
              txCardPaidIds.add(String(t.delivery_id));
            }
          }
        } catch {/* transaction read failed — ledger + cod_payments still decide */}
        const isCardPaid = (d) => txCardPaidIds.has(String(d?.id)) || ledgerCardPaidIds.has(String(d?.id)) || (Array.isArray(d?.cod_payments) ? d.cod_payments : []).some((p) => ['debit', 'credit'].includes(String(p?.type || '').toLowerCase()));
        for (let i = 0; i < deliveryIdsForCashCheck.length; i += 400) {
          const chunk = deliveryIdsForCashCheck.slice(i, i + 400);
          const rows = await base44.entities.Delivery.filter({ id: { $in: chunk } }, undefined, 400).catch(() => []);
          for (const d of rows || []) {
            resolvedIds.add(String(d.id));
            if (isCashCompleted(d)) cashCollectedDeliveryIds.add(String(d.id));
            if (isCardPaid(d)) cardPaidDeliveryIds.add(String(d.id));
          }
        }
        // LOCAL-IDB FALLBACK (owner report Oct 24 2026: Bonnie Doon's
        // cash-collected rows kept showing the amber 'Pending' pill): when
        // the server read fails or comes back short on a hot/rate-limited
        // pool, finish the check from the local delivery mirror so the
        // emerald 'Cash' tag never depends on a fragile API call.
        const unresolvedIds = deliveryIdsForCashCheck.filter((id) => !resolvedIds.has(String(id)));
        if (unresolvedIds.length) {
          try {
            const idbRows = (await getAllDeliveriesIdb()) || [];
            const byId = new Map(idbRows.map((d) => [String(d?.id), d]));
            for (const id of unresolvedIds) {
              const d = byId.get(String(id));
              if (d && isCashCompleted(d)) cashCollectedDeliveryIds.add(String(id));
              if (d && isCardPaid(d)) cardPaidDeliveryIds.add(String(id));
            }
          } catch {/* IDB read failed — rows stay untagged until the next pass */}
        }
        // Refresh the build-time filter (full recompute each pass — a badge
        // flipped BACK to Cash re-shows the register row on the next pass).
        cardPaidDeliveryIdsRef.current = cardPaidDeliveryIds;
        // The card-paid filter that used to run here REMOVED active catalogue
        // items from the Uncollected lists (owner report Dec 5 2026: "there is
        // still one delivery for Shirley Solderer @ BD Dec 4 not showing up on the
        // Bonnie Doon balances card as uncollected today"). Under the owner's
        // architecture the catalogue decides what is uncollected and the
        // transactions decide what is collected, so a card ledger row may never
        // strike an item that still exists. cardPaidDeliveryIds is kept only for
        // the badge work below, never for removal.
        // OWNER SPEC (Oct 8 2026, REVISED same day): cash-completed rows
        // STAY in Uncollected / Past uncollected with the emerald 'Cash'
        // badge — the delivery is done but the money is not back on the
        // Square card yet, so it is still technically uncollected (and NOT
        // in Collected today — see computeCodCollectedToday). Since the
        // PAYMENT DISCREPANCIES spec (owner, Oct 9 2026 night) there is NO
        // ledger-match auto-collect here either: a cash COD that Square
        // shows as swiped is flagged in the Payment discrepancies viewer
        // (backend squareBalancesCompute) and stays listed until the owner
        // CONFIRMS the fix there — no in-app auto updates.
        if (cashCollectedDeliveryIds.size > 0 && isLatest()) {
          setCatalogUncollectedByLoc((prev) => {
            if (!prev) return prev;
            const next = {};
            for (const [locId, rows] of Object.entries(prev)) {
              next[locId] = rows.
              map((r) =>
              r.delivery_id && cashCollectedDeliveryIds.has(r.delivery_id) ? { ...r, cashAwaitingSquare: true } : r
              );
            }
            catalogUncollectedByLocRef.current = next;
            return next;
          });
        }
      }
    } catch (e) {
      console.error('catalog uncollected compute failed:', e);
    }
  }, [currentUser]);
  // Owner-only: today's COLLECTED CODs per card.
  //   a) Square-confirmed cash collections (ledger cod_collection entries whose
  //      occurred_at lands on today's Edmonton date)
  //   b) non-cash payments (debit/credit/cheque) collected today — recorded on
  //      the delivery itself, no Square transaction
  // Uncollected lists are derived from localOutstanding at render time.
  // OWNER SPEC (Oct 7 2026) — STRICTLY DELIVERY DATA: "Collected today" is
  // every delivery FINISHED today with a COD, badged by its recorded payment
  // type (Debit / Credit / Cheque / Cash). Debit & Credit rows show the net
  // money back on the Square card (gross − fee rate sheet − loan% − folder%);
  // Cash and Cheque never touch the card (no net shown). The Square-ledger
  // sections and the fuzzy swipe-evidence matching (fingerprints, declines,
  // near-time combos) are retired — the delivery's own cod_payments are the
  // single authority.
  const computeCodCollectedToday = useCallback(async () => {
    try {
      const [storesRaw, cfgsRaw, patientsRaw] = await Promise.all([
      base44.entities.Store.list().catch(() => null),
      base44.entities.SquareLocationConfig.list().catch(() => null),
      base44.entities.Patient.list().catch(() => [])]
      );
      // FAILED-READ GUARD (owner report Oct 9 23:00: rows show up, then after
      // the sync they disappear): the sync's Square volley (ledger pull +
      // catalog reconcile + backend compute) eats the API budget, and the
      // recompute right after it hits 429s. A failed Store/config read used
      // to look like "no stores" → every row failed the locId lookup → an
      // EMPTY set overwrote the Collected-today lists. Failed reads now keep
      // the previous rows instead of wiping them.
      if (!Array.isArray(storesRaw) || !Array.isArray(cfgsRaw)) {
        console.warn('[SquareBalances] collected-today store/config read failed — keeping previous rows');
        return;
      }
      const resolvePatientName = buildPatientResolver(patientsRaw);
      const cfgNow = configRef.current || {};
      const folderRateNow = Number(cfgNow.folder_rate ?? DEFAULT_FOLDER_RATE);
      const loanRateByLoc = new Map();
      (cfgNow.locations || []).forEach((l) => {if (l?.location_id) loanRateByLoc.set(l.location_id, Number(l.loan_rate || 0));});
      const cfgLoc = new Map();
      (cfgsRaw || []).forEach((c) => {if (c?.id && c?.square_location_id) cfgLoc.set(c.id, c.square_location_id);});
      const storeToLoc = new Map();
      const storeById = new Map();
      (storesRaw || []).forEach((st) => {
        const loc = st?.square_location_config_id ? cfgLoc.get(st.square_location_config_id) : null;
        if (st?.id && loc) storeToLoc.set(String(st.id), loc);
        if (st?.id) storeById.set(String(st.id), st);
      });
      const today = edmontonBusinessDayKey(new Date());
      const centsOf = (n) => Math.round(Number(n || 0) * 100);
      const byLoc = new Map();
      const aggFor = (locId) => {
        if (!byLoc.has(locId)) byLoc.set(locId, []);
        return byLoc.get(locId);
      };

      // Deliveries relevant to TODAY's collections ONLY (owner report Oct 24
      // 2026, 01:42 MDT: the old 30-day created-window paged scan burned 4-8+
      // requests per compute on the account pool, so every refresh tripped the
      // 140 req/min rate limit and the Refresh button could NEVER land fresh
      // data — it looked dead. Two narrow reads replace the scan: (1)
      // today's + yesterday's deliveries by date (yesterday covers
      // post-midnight completions of the previous route), (2) any past-dated
      // delivery whose COD was swiped/collected today (cod_card_spend_at —
      // the Oct 19 rule for late/off-day card collections like Beverly+
      // Burton). One 2.5s retry rides transient 429s; ANY final failure keeps
      // the previous rows (a failure must never wipe or partially overwrite
      // the lists).
      const readDeliveries = async (query, tag) => {
        for (let attempt = 0; attempt < 2; attempt++) {
          const rows = await base44.entities.Delivery.filter(query, '-created_date', 500).catch(() => null);
          if (rows !== null) return rows;
          if (attempt === 0) await new Promise((r) => setTimeout(r, 2500));
        }
        console.warn(`[SquareBalances] collected-today delivery read failed (${tag}) — keeping previous rows`);
        return null;
      };
      const yesterdayEdm = edmontonBusinessDayKey(new Date(Date.now() - 24 * 3600000));
      const seenDelIds = new Set();
      const deliveryList = [];
      const collect = (rows) => {
        for (const d of rows || []) {
          if (!d?.id || seenDelIds.has(d.id)) continue;
          seenDelIds.add(d.id);
          deliveryList.push(d);
        }
      };
      // IDB-FIRST (owner directive Oct 24 2026 02:02 MDT: this Editor is the
      // ONLY device that initiates Square sync/balance compute, and its IDB
      // is kept current by the same WS delivery broadcasts — so the date-based
      // set comes from the LOCAL mirror at zero API cost. Server fallback only
      // when IDB itself is unavailable.
      let idbAll = null;
      try {idbAll = (await getAllDeliveriesIdb()) || null;} catch {idbAll = null;}
      if (idbAll) {
        collect(idbAll.filter((d) => [today, yesterdayEdm].includes(String(d?.delivery_date || ''))));
      } else {
        const todayRows = await readDeliveries({ delivery_date: { $in: [today, yesterdayEdm] } }, 'today');
        if (todayRows === null) return; // keep previous rows
        collect(todayRows);
      }
      // SPEND-STAMPED SET — SERVER-FIRST (owner report Oct 24 2026: backend
      // sync writes cod_card_spend_at / confirm stamps silently with NO WS
      // broadcast, so the server list is ahead of the local mirror right
      // after a sync): one narrow read with the 2.5s retry; IDB fallback when
      // the pool rate-limits it.
      const spentRows = await readDeliveries({ cod_card_spend_at: { $gte: `${yesterdayEdm}T00:00:00Z` } }, 'spend-today');
      if (spentRows !== null) {
        collect(spentRows);
      } else if (idbAll) {
        const spendFloor = `${yesterdayEdm}T00:00:00Z`;
        collect(idbAll.filter((d) => {const sp = String(d?.cod_card_spend_at || '');return sp && sp >= spendFloor;}));
        console.log('[SquareBalances] collected-today spend set from IDB (server read rate-limited)');
      } else {
        return; // both sources failed — keep previous rows
      }

      // ── CASH-SWIPED COLLECTIONS (owner report Nov 5 2026, Bonnie Doon card) ──
      // "There is at least 1 multi swipe collection today for $44.83 that
      // includes 3 Cash collected CODs from yesterday and today. These should be
      // getting shown on the Collected section of the Bonnie Doon card as a
      // single collection."
      // The Oct 8 rule drops every non-card row from Collected today, so a COD
      // recorded Cash whose money was actually taken on ONE card swipe showed
      // NOWHERE on the card. A COMPLETED cod_collection ledger entry with a card
      // brand that landed TODAY is proof the cash was collected on the card: the
      // row joins Collected today, carries the swipe's REAL fee/folder/loan and
      // settled cents, and the existing transaction grouping (same square_id
      // prefix) merges the whole swipe into ONE collection card.
      const swipedTodayByDelivery = new Map(); // delivery_id -> ledger entry
      // COLLECTIONS WHOSE DELIVERY IS GONE (owner report Dec 19 2026): "now Susie
      // Johnston is missing from the Collected items. She is item #7 in the most
      // recent collection on Callingwood card." The money is real — a completed
      // cod_collection CARD entry for that swipe — but the row is driven by its
      // delivery, and her delivery no longer exists in the app (her $35 line was
      // unlinked from Susan McKay's refund-pending COD), so nothing rendered. An
      // unlinked completed CARD collection from today becomes its own Collected
      // row: name and store come from the item name, the swipe's own fee/folder/
      // loan and settled cents carry the money story. Display only — the card's
      // credit side still comes from deliveries (a card_adjustments entry holds
      // this money).
      const unlinkedCardToday = new Map(); // transaction key -> ledger entry
      try {
        const swStartIso = `${yesterdayEdm}T00:00:00Z`;
        for (let attempt = 0; attempt < 2; attempt++) {
          let rows = await base44.entities.SquareLedgerEntry.filter(
            { sale_class: 'cod_collection', occurred_at: { $gte: swStartIso } },
            '-occurred_at', 500, 0
          ).catch(() => null);
          if (rows === null) {
            if (attempt === 0) {await new Promise((r) => setTimeout(r, 2500));continue;}
            console.warn('[SquareBalances] cash-swiped ledger read failed — Collected today keeps card rows only this pass');
            break;
          }
          for (const e of rows || []) {
            if (!e?.delivery_id) {
              if (!String(e?.card_brand || '')) continue;
              if (!isCollectedLedgerStatus(e?.status)) continue;
              if (edmontonBusinessDayKey(parseAnyTimestamp(e.occurred_at)) !== today) continue;
              const _uk = String(e.square_id || e.id);
              if (!unlinkedCardToday.has(_uk)) unlinkedCardToday.set(_uk, e);
              continue;
            }
            if (!String(e?.card_brand || '')) continue;
            if (!isCollectedLedgerStatus(e?.status)) continue;
            if (edmontonBusinessDayKey(parseAnyTimestamp(e.occurred_at)) !== today) continue;
            const k = String(e.delivery_id);
            const prevPick = swipedTodayByDelivery.get(k);
            if (!prevPick) {swipedTodayByDelivery.set(k, e);continue;}
            // DETERMINISTIC PICK (owner report Dec 17 2026 flicker): the badge word
            // is this row's card brand, and a delivery CAN be named by more than one
            // collection row (a re-swipe, a corrected tender), so keeping whichever
            // row the 500-row page happened to return first flipped the badge between
            // Debit and Credit as the page order shifted. Earliest row wins, tie-broken
            // by square_id, so the same row is chosen on every refresh.
            const prevAt = Number(parseAnyTimestamp(prevPick.occurred_at)) || 0;
            const nextAt = Number(parseAnyTimestamp(e.occurred_at)) || 0;
            const prevKey = `${prevAt}|${String(prevPick.square_id || '')}`;
            const nextKey = `${nextAt}|${String(e.square_id || '')}`;
            if (nextKey < prevKey) swipedTodayByDelivery.set(k, e);
          }
          break;
        }
      } catch (e) {console.warn('[SquareBalances] cash-swiped ledger pass skipped:', e?.message || e);}

      // OWNER REPORT (Nov 17 2026, Londonderry / Angie Young): one swipe paid off
      // a Nov 12 COD and a Nov 16 COD. The older delivery is outside the
      // today+yesterday delivery window and carries no cod_card_spend_at, so it
      // never reached this list — its COD vanished instead of joining the
      // combined card. Any delivery named by a card swipe collected TODAY is
      // collected-today evidence, so pull those rows in explicitly.
      if (swipedTodayByDelivery.size > 0) {
        const missingSwipedIds = Array.from(swipedTodayByDelivery.keys()).
        filter((id) => !seenDelIds.has(String(id)));
        if (missingSwipedIds.length) {
          const extraRows = await readDeliveries({ id: { $in: missingSwipedIds.slice(0, 200) } }, 'swiped-extra');
          if (extraRows !== null) collect(extraRows);
        }
      }
      // OWNER SPEC (Nov 17 2026): a COD marked NOT TAPPED must stay on the card
      // until it is switched back to Card Spend, even once its collection day
      // has passed. Look back a hard 7 days for marked rows and never further.
      const weekAgoEdm = edmontonBusinessDayKey(new Date(Date.now() - 7 * 86400000));
      const notTappedIds = Object.entries(manualSpendMarksRef.current || {}).
      filter(([, v]) => isTrueNotTappedMark(v)).
      map(([k]) => String(k)).
      filter((id) => !seenDelIds.has(id));
      if (notTappedIds.length) {
        const ntRows = await readDeliveries({ id: { $in: notTappedIds.slice(0, 200) } }, 'not-tapped');
        if (ntRows !== null) collect(ntRows || []);
      }
      // ONE REFUNDED CARD PER REFUNDED COD (owner report Nov 27 2026: Paul's
      // $50.75 Bonnie Doon COD showed TWO Refunded cards after it was marked
      // refunded twice — once on the failed original and once on its retry).
      // Same patient + same amount + same store renders ONCE, earliest created.
      const refundTwinEarliest = new Map();
      // The REFUNDED amount is the twin key, not the amount still to collect:
      // retrying a failed COD clears the original's cod_total_amount_required to
      // 0 (w558), so keying on it put the original and its retry in different
      // buckets and Paul Zyimans kept TWO $50.75 Refunded cards on Bonnie Doon
      // (owner report Nov 27 2026).
      const refundKeyCents = (dd) => Math.round(Number(dd?.cod_refunded_amount || dd?.cod_total_amount_required || 0) * 100);
      for (const d of deliveryList) {
        if (d?.status !== 'failed' || !String(d?.cod_refunded_at || '')) continue;
        const req0 = refundKeyCents(d);
        if (req0 <= 0) continue;
        const k0 = `${d?.patient_id || ''}|${req0}|${d?.store_id || ''}`;
        const t0 = d?.created_date ? new Date(d.created_date).getTime() : 0;
        const prev = refundTwinEarliest.get(k0);
        if (!prev || t0 < prev.t) refundTwinEarliest.set(k0, { t: t0, id: String(d.id) });
      }
      for (const d of deliveryList) {
        // OWNER REPORT (Nov 24 2026, Scona Nov 23 $112.51): a FAILED COD that was swiped
        // and then refunded belongs in Collected with a Refunded badge. It was excluded
        // here by the completed-only gate, so the row showed nowhere at all.
        const earlyRefundAt = String(d?.cod_refunded_at || '');
        if (d?.status !== 'completed' && !(d?.status === 'failed' && earlyRefundAt)) continue;
        if (d?.status === 'failed' && earlyRefundAt) {
          const req0 = refundKeyCents(d);
          const twin = refundTwinEarliest.get(`${d?.patient_id || ''}|${req0}|${d?.store_id || ''}`);
          if (twin && twin.id !== String(d.id)) continue;
        }
        const doneAt = String(d.actual_delivery_time || '');
        // OWNER SPEC (Oct 19 2026): a PAST-dated delivery whose COD was
        // collected TODAY still belongs in "Collected today" — retro/backdated
        // completions and old uncollected CODs whose tender was recorded or
        // converted to Debit/Credit today (cod_card_spend_at is stamped at
        // that moment). The collection moment shown is the card-spend stamp
        // when it falls today, otherwise the completion time.
        // TIMEZONE FIX (owner report Oct 24 2026 02:11 MDT, Burton Demeriez
        // missing while Beverly Dickie showed): the old check sliced the
        // spend stamp's RAW UTC DATE and compared it to the Edmonton
        // business-day key — a 00:09 AM swipe carries a UTC date one day
        // ahead, so inside the overnight business-day window (before 05:00
        // Edmonton, still 'yesterday's' day) the row was dropped. Both the
        // spend stamp AND the naive completion time now resolve through
        // edmontonBusinessDayKey(parseAnyTimestamp(...)) so they land on the
        // same business day the rest of the card uses.
        const spendAt = String(d.cod_card_spend_at || '');
        const spendDay = spendAt ? edmontonBusinessDayKey(parseAnyTimestamp(spendAt)) : null;
        const doneDay = doneAt ? edmontonBusinessDayKey(parseAnyTimestamp(doneAt)) : null;
        const spentToday = spendDay === today;
        const markedNotTapped = isTrueNotTappedMark(manualSpendMarksRef.current?.[String(d.id)]);
        const inKeepWindow = String(d.delivery_date || '') >= weekAgoEdm ||
        spendDay && spendDay >= weekAgoEdm ||
        doneDay && doneDay >= weekAgoEdm;
        // A REFUNDED row stays for the week that follows the refund, even when the
        // delivery itself was another day (owner report Nov 24 2026).
        const refundDay = earlyRefundAt ? edmontonBusinessDayKey(parseAnyTimestamp(earlyRefundAt)) : null;
        // OWNER RULE (Dec 18 2026): "this delivery will remain on the Balances
        // page till the end of the day on which it was marked as Refunded." A
        // delivery that went through the new Refund request therefore keeps its
        // row only on the business day it was marked Refunded; the older
        // failed-COD refunds keep their week (owner report Nov 24 2026).
        const refundRequestFlow = d?.cod_refund_requested === true ||
        (Array.isArray(d?.cod_payments) && d.cod_payments.some((pm) => String(pm?.type || '').toLowerCase().startsWith('refund')));
        const refundKeepOk = refundDay
          ? (refundRequestFlow ? refundDay === today : refundDay >= weekAgoEdm)
          : false;
        // OWNER RULE (Dec 11 2026): "it is the square transactions that decide if
        // a cash collected has finally been settled to the square and made final
        // as a reconciled collection." A COD whose own tender still says Cash but
        // whose money really came through Square on a card belongs on this list —
        // Bonnie Doon, Oritesr Uwawah 9.68 and Dennal Koleric 36.76: both stamped
        // Cash, both paid by ONE MASTERCARD contactless swipe at 8:37 PM, and the
        // 36.70 sweep from it was already banked. A card-brand ledger row for the
        // delivery on this business day is that proof.
        const swipedEntry = swipedTodayByDelivery.get(String(d.id)) || null;
        const settledOnSquare = !!(swipedEntry && String(swipedEntry.card_brand || ''));
        const settledToday = settledOnSquare &&
        edmontonBusinessDayKey(parseAnyTimestamp(swipedEntry.occurred_at)) === today;
        const ledgerSettledC = settledOnSquare ? Math.round(Number(swipedEntry.settled_cents) || 0) : 0;
        if (!spentToday && doneDay !== today && !settledToday && !(markedNotTapped && inKeepWindow) && !refundKeepOk) continue;
        const collectionMoment = spentToday ? spendAt :
        settledOnSquare && swipedEntry?.occurred_at ? swipedEntry.occurred_at : doneAt;
        const required = centsOf(d?.cod_total_amount_required);
        const payments = Array.isArray(d?.cod_payments) ? d.cod_payments : [];
        const paidSum = payments.reduce((s, pm) => s + centsOf(pm?.amount), 0);
        // REFUNDED CODS STAY VISIBLE (owner spec Nov 8 2026): no amount left and
        // no payments, but it still belongs in Collected today with a Refunded
        // badge so the day's story stays complete.
        const refundedAt = String(d?.cod_refunded_at || '');
        // OWNER RULE (Dec 19 2026): "any COD deliveries that are awaiting a refund
        // should be staying in the Uncollected sections and not the collected
        // section of the Square Balances page. Once it has been marked refunded,
        // then it moves to the collected section." A REQUESTED refund is therefore
        // not a collection at all: its row lives in Uncollected (its Square
        // catalogue item is still active, because a request never touches Square)
        // and it enters Collected only when cod_refunded_at is stamped — which is
        // also the moment its amount returns to the card balance and its register
        // item is deleted.
        if (isCodRefundRequested(d)) continue;
        if (required <= 0 && paidSum <= 0 && !refundedAt) continue;
        const locId = storeToLoc.get(String(d?.store_id || ''));
        if (!locId) continue;
        const sInfo = storeById.get(String(d?.store_id || ''));

        // Badge word from the recorded payment types (owner spec: "marking
        // accordingly the debit cash and credit… badges"). Debit wins over
        // Credit when both were recorded; Cheque shows as Cheque; anything
        // else (or no payment rows) reads as Cash.
        const types = payments.map((pm) => String(pm?.type || '').toLowerCase());
        const isCard = types.includes('debit') || types.includes('credit');
        // REFUND collection type (owner request Dec 18 2026): the driver can pick
        // Refund on a stop card, which stores a cod_payments row of type
        // 'Refund'. That delivery belongs on the assigned store's card with a
        // RED Refund badge, the same way a failed delivery reads red — it is a
        // refund, not money the store collected.
        const isRefundRow = types.some((t) => t.startsWith('refund'));
        // OWNER RULE (Dec 19 2026, reversing the Dec 18 one): a REQUESTED refund no
        // longer appears in Collected at all (see the refundPending skip above), so
        // the only refund state that reaches this builder is the PROCESSED one,
        // which reads 'Refunded' through effLabelRaw below.
        const label = isRefundRow ? 'Refund' : types.includes('debit') ? 'Debit' :
        types.includes('credit') ? 'Credit' :
        types.includes('cheque') ? 'Cheque' :
        types.some((t) => t.startsWith('e-transfer') || t.startsWith('etransfer') || t.startsWith('e_transfer') || t.startsWith('e transfer')) ? 'E-Trans' :
        'Cash';
        // OWNER RULE (Oct 8 2026, late): a CASH (or cheque) collection is
        // UNCOLLECTED, period — it never appears in "Collected today", even
        // when cod_confirmed_collected is stamped (the Londonderry report:
        // ledger-confirmed cash rows must NOT surface as Collected). Only a
        // Debit/Credit tender is collected: cash rows read in the Uncollected
        // lists with their CLICKABLE 'Cash' badge (CardCodList) until the
        // tender is corrected to Debit/Credit, which moves the row here with
        // real fee math.
        // swipedEntry / settledOnSquare were resolved above, before the day gate.
        // OWNER RULE (Dec 5 2026): the ledger may only prove this COD was
        // collected on a card while the delivery's own tender still says card.
        // Correcting Debit/Credit to Cash, E-Trans or Cheque stamps the delivery
        // AFTER the old Square row, and that row must stop dragging the COD back
        // into Collected ("the page refuses to update when the delivery changed").
        // ONE RULE (owner rule Dec 5 2026): the delivery decides. A COD is on
        // this Collected card only when its own record says Debit or Credit; a
        // Square row annotates the money on that row and never adds or removes a
        // delivery from the list. Every marker/timestamp guard that used to sit
        // here is gone, so the page cannot disagree with the delivery again.
        if (!isCard && !refundedAt && !settledOnSquare && !isRefundRow) continue;
        const effLabelRaw = refundedAt ? 'Refunded' : settledOnSquare && !isCard ? /interac/i.test(String(swipedEntry?.card_brand || '')) ? 'Debit' : 'Credit' : label;
        // Keep the painted word while the delivery's own tender state is unchanged
        // (see collectionLabelRef): a refresh that lands the weaker source first can
        // no longer repaint the badge.
        const labelFp = [
        String(d?.cod_card_spend_at || ''),
        String(d?.updated_date || ''),
        refundedAt,
        String(d?.cod_refund_requested || ''),
        types.join(','),
        String(paidSum)].
        join('|');
        const labelMemo = collectionLabelRef.current.get(String(d.id));
        let effLabel = effLabelRaw;
        if (labelMemo && labelMemo.fp === labelFp && labelMemo.label) {
          effLabel = labelMemo.label;
        } else {
          if (collectionLabelRef.current.size > 4000) collectionLabelRef.current.clear();
          collectionLabelRef.current.set(String(d.id), { label: effLabelRaw, fp: labelFp });
        }

        const gross = refundedAt ? Number(d?.cod_refunded_amount || 0) : (required > 0 ? required : paidSum) / 100;
        const mark = manualSpendMarksRef.current?.[String(d.id)];
        const rowObj = {
          key: `d-${d.id}`,
          delivery_id: String(d.id),
          // driver scoping (owner rule Oct 9 2026): drivers only see rows
          // for deliveries assigned to them.
          driver_id: String(d.driver_id || '') || null,
          driverName: d.driver_name || null,
          patientName: resolvePatientName(d.patient_id)?.full_name || null,
          storeAbbrev: sInfo?.abbreviation || null,
          storeColor: sInfo?.color || null,
          amount: gross,
          // OWNER REQUEST (Nov 26 2026): carry the DELIVERY's date so a card for
          // a past delivery can print its date under the time. Falls back to the
          // collection day when the record has no delivery_date.
          date: String(d?.delivery_date || '').slice(0, 10) || doneDay || spendDay || '',
          // OWNER REPORT (Nov 17 2026): collection times read in UTC. Always
          // format the moment in Edmonton local time.
          // OWNER REQUEST (Dec 5 2026): every Collected item sorts by its time
          // stamp, so each row carries the real moment (ms) of its collection.
          sortMs: (() => {const ms = parseAnyTimestamp(collectionMoment);return ms ? Number(ms) : null;})(),
          sub: (() => {
            const ms = parseAnyTimestamp(collectionMoment);
            if (!ms) return String(collectionMoment || '').slice(11, 16);
            try {
              return new Date(ms).toLocaleTimeString('en-US', { timeZone: 'America/Edmonton', hour: 'numeric', minute: '2-digit' });
            } catch {return String(collectionMoment || '').slice(11, 16);}
          })(),
          collected: true,
          refunded: !!refundedAt,
          // Debit/Credit payments ARE card money by definition in the
          // delivery-data model — the sky "Card Spend" pill marks them.
          // A REFUNDED COD WAS ON THE CARD (owner report Nov 27 2026): the row
          // lost its spend badge and fell through to "Mark Spend", which is not
          // a state a refunded row can be in. It keeps the Card Spend pill (and
          // the Not Tapped / Driver Tapped mark when one is set) and stays
          // tappable.
          // REFUND REQUESTED KEEPS ITS CARD SPEND STATUS (owner report Dec 18
          // 2026): "when I mark a COD delivery as Request Refund the system is
          // removing the Card Spend status." The Refund row replaces the card
          // tender in cod_payments, so isCard goes false and the row fell through
          // to 'Mark Spend'. A request leaves the swipe standing, so the row keeps
          // the Card Spend pill (and its toggle) until it is marked Refunded,
          // exactly like a refunded row keeps it.
          hasCardSpend: isCard || !!refundedAt || settledOnSquare,
          manualCardSpend: !!(mark?.touchedAt || mark?.at),
          // OWNER RULE (Nov 3 2026): the Card Spend pill on a COLLECTED row is
          // a toggle again (tap => Not Tapped) and a Not Tapped mark NEVER
          // removes the row from Collected Today - the money really was
          // collected, only the POS-tap claim is disputed. A mark is stale
          // (ignored) when the card was charged AFTER it was made, the same
          // superseded test the balance math uses.
          driverTapped: mark?.mode === 'driver_tapped',
          notTapped: (() => {
            if (mark?.notTapped !== true) return false;
            const markAt = mark?.touchedAt ? new Date(mark.touchedAt).getTime() : null;
            const spendAt = d?.cod_card_spend_at ? new Date(d.cod_card_spend_at).getTime() : null;
            if (spendAt != null && Number.isFinite(spendAt) && (
            markAt == null || !Number.isFinite(markAt) || spendAt >= markAt)) return false;
            return true;
          })(),
          collectedLabel: effLabel,
          // Cash / Cheque never touch the card — no fee/loan/folder math.
          // COMBINED-SWIPE (Oct 9 2026): conversions store the per-item
          // fee/folder/loan/settled cents on the payment (fee_c etc.) —
          // those are splits of ONE swipe's fees and are authoritative.
          storedCardP: (() => payments.find((pm) =>
          ['debit', 'credit'].includes(String(pm?.type || '').toLowerCase()) &&
          Number.isFinite(pm?.fee_c) && Number.isFinite(pm?.folder_c) && Number.isFinite(pm?.loan_c)) || null)(),
          netAmount: ledgerSettledC > 0 ?
          ledgerSettledC / 100 :
          isCard ?
          payments.some((pm) => ['debit', 'credit'].includes(String(pm?.type || '').toLowerCase()) && Number.isFinite(pm?.settled_c)) ?
          Math.max(0, payments.filter((pm) => ['debit', 'credit'].includes(String(pm?.type || '').toLowerCase()) && Number.isFinite(pm?.settled_c)).reduce((sum2, pm) => sum2 + Math.round(Number(pm.settled_c)), 0)) / 100 :
          computeNetCollected(gross, { cardType: effLabel, loanRate: loanRateByLoc.get(locId), folderRate: folderRateNow }) :
          null,
          // FEE BREAKDOWN (owner spec Oct 7 2026): second row shows
          // "HH:MM | S:fee F:folder L:loan | net Type" for card payments —
          // the settled story of the collection in one line. Cash / Cheque
          // rows have no card fees, so no breakdown.
          feeParts: isCard || settledOnSquare ? function () {
            if (ledgerSettledC > 0) {
              return {
                fee: Math.round(Number(swipedEntry.fee_cents) || 0) / 100,
                folder: Math.round(Number(swipedEntry.folder_cents) || 0) / 100,
                loan: Math.round(Number(swipedEntry.loan_cents) || 0) / 100
              };
            }
            const sp = payments.find((pm) =>
            ['debit', 'credit'].includes(String(pm?.type || '').toLowerCase()) &&
            Number.isFinite(pm?.fee_c) && Number.isFinite(pm?.folder_c) && Number.isFinite(pm?.loan_c));
            if (sp) return { fee: Math.round(Number(sp.fee_c)) / 100, folder: Math.round(Number(sp.folder_c)) / 100, loan: Math.round(Number(sp.loan_c)) / 100 };
            // Cents-rounded components (owner spec Oct 7 2026) — same values
            // that feed the settled net, so the S/F/L line always sums to
            // gross − net exactly.
            const grossC = Math.round(gross * 100);
            return {
              fee: estimateCardFeeCents(grossC, effLabel) / 100,
              folder: folderCentsFor(grossC, folderRateNow) / 100,
              loan: Math.round(grossC * Number(loanRateByLoc.get(locId) || 0)) / 100
            };
          }() : null
        };
        // SWIPED-CASH OVERRIDE (owner report Nov 5 2026): the swipe's own ledger
        // entry owns the money story — real brand, real fee/folder/loan split and
        // the authoritative settled cents. The moment shown is the SWIPE time, so
        // a yesterday-dated COD reads as collected today.
        if (!isCard && swipedEntry) {
          rowObj.collected = true;
          rowObj.hasCardSpend = true;
          rowObj.swipedCash = true;
          const swCents = Math.round(Number(swipedEntry.amount_cents || 0));
          if (swCents > 0) rowObj.amount = swCents / 100;
          const swFee = Number(swipedEntry.fee_cents);
          const swFolder = Number(swipedEntry.folder_cents);
          const swLoan = Number(swipedEntry.loan_cents);
          const swSettled = Number(swipedEntry.settled_cents);
          // OWNER REPORT (Dec 11 2026): "the service fee is wrong on that one, it
          // is showing $0.00". A cod_collection row can be written with the folder
          // and loan split but fee_cents 0 (Bonnie Doon's 9.68 and 36.76 rows) and
          // its settled cents were then computed as if the swipe were free, so the
          // card showed nothing for Square. The sweep for the same money carries
          // the real split (fee 1.16, folder 0.92, loan 7.66 on a 46.44 gross), so
          // when the fee is zero but the other parts are not, the fee comes from
          // the rate sheet and the net is rebuilt in whole cents: 46.44 - 1.16 -
          // 0.92 - 7.66 = 36.70, exactly the sweep the store was paid.
          const swFeeC = Math.round(Number(swFee) || 0);
          const swFolderC = Math.round(Number(swFolder) || 0);
          const swLoanC = Math.round(Number(swLoan) || 0);
          const feeWasMissing = swFeeC === 0 && (swFolderC > 0 || swLoanC > 0);
          const brandIsInterac = /interac/i.test(String(swipedEntry.card_brand || ''));
          const swFeeEffC = feeWasMissing ? estimateCardFeeCents(swCents, brandIsInterac ? 'debit' : 'credit') : swFeeC;
          const swSettledEffC = feeWasMissing ?
          Math.max(0, swCents - swFeeEffC - swFolderC - swLoanC) :
          Number(swSettled);
          const sumSplit = swFeeEffC + swFolderC + swLoanC;
          rowObj.netAmount = Number.isFinite(swSettledEffC) && swSettledEffC > 0 ?
          swSettledEffC / 100 :
          Math.max(0, Math.round(rowObj.amount * 100) - sumSplit) / 100;
          rowObj.feeParts = swFeeEffC > 0 || swFolderC > 0 || swLoanC > 0 ?
          { fee: swFeeEffC / 100, folder: swFolderC / 100, loan: swLoanC / 100 } :
          estimateCardFeeCents(Math.round(rowObj.amount * 100), effLabel) != null ?
          { fee: estimateCardFeeCents(Math.round(rowObj.amount * 100), effLabel) / 100, folder: folderCentsFor(Math.round(rowObj.amount * 100), folderRateNow) / 100, loan: Math.round(rowObj.amount * 100 * Number(loanRateByLoc.get(locId) || 0)) / 100 } :
          null;
          try {
            const swMoment = edmontonWallString(parseAnyTimestamp(swipedEntry.occurred_at));
            if (swMoment) rowObj.sub = String(swMoment).slice(11, 16);
          } catch (_) {/* keep the completion time */}
        }
        aggFor(locId).push(rowObj);
      }

      // ── UNLINKED CARD COLLECTIONS (owner report Dec 19 2026) ────────────────
      // Render a Collected row for a completed CARD collection from today whose
      // delivery is gone. Susie Johnston's $35 was item #7 of the 7-item
      // Callingwood swipe but had no delivery left to draw it, so the money was
      // on the card with nothing in Collected. The row carries the swipe's REAL
      // fee/folder/loan and settled cents and is display-only (no pencil, no
      // badge clicks) because there is no delivery behind it to edit.
      for (const e of unlinkedCardToday.values()) {
        const locId = String(e?.location_id || '');
        if (!locId) continue;
        const grossC = Math.round(Number(e?.amount_cents || 0));
        if (!(grossC > 0)) continue;
        const parsed = parseCatalogItemName(String(e?.cod_item_name || ''));
        const sInfo = parsed?.abbrev ?
          [...storeById.values()].find((st) => String(st?.abbreviation || '').toUpperCase() === String(parsed.abbrev).toUpperCase()) || null :
          null;
        const brandIsInterac = /interac/i.test(String(e?.card_brand || ''));
        const feeC = Math.round(Number(e?.fee_cents) || 0);
        const folderC = Math.round(Number(e?.folder_cents) || 0);
        const loanC = Math.round(Number(e?.loan_cents) || 0);
        const settledRaw = Number(e?.settled_cents);
        const settledC = Number.isFinite(settledRaw) && settledRaw > 0 ?
          Math.round(settledRaw) :
          Math.max(0, grossC - feeC - folderC - loanC);
        const ms = parseAnyTimestamp(e?.occurred_at);
        aggFor(locId).push({
          key: `lg-${String(e.square_id || e.id)}`,
          delivery_id: null,
          driver_id: null,
          driverName: null,
          patientName: parsed?.patientName || String(e?.cod_item_name || '') || null,
          storeAbbrev: sInfo?.abbreviation || parsed?.abbrev || null,
          storeColor: sInfo?.color || null,
          amount: grossC / 100,
          date: catalogDateFromName(parsed, today) || today,
          sortMs: ms ? Number(ms) : null,
          sub: (() => {
            if (!ms) return '';
            try {return new Date(ms).toLocaleTimeString('en-US', { timeZone: 'America/Edmonton', hour: 'numeric', minute: '2-digit' });}
            catch {return '';}
          })(),
          collected: true,
          refunded: false,
          hasCardSpend: true,
          manualCardSpend: false,
          driverTapped: false,
          notTapped: false,
          collectedLabel: brandIsInterac ? 'Debit' : 'Credit',
          storedCardP: null,
          netAmount: settledC / 100,
          feeParts: { fee: feeC / 100, folder: folderC / 100, loan: loanC / 100 },
          // OWNER REPORT (Dec 19 2026): "Suzie Johnston is supposed to be part
          // of the multi collected transaction not as a single." The row has no
          // delivery, so it carries the swipe's transaction key itself and the
          // combining pass below groups it with the sibling COD items.
          __txKey: String(e.square_id || '').replace(/:[^:]*$/, '') || null,
          ledgerOnly: true,
        });
      }

      // ─── COMBINED TRANSACTION DETECTION (owner feature, Oct 22 2026) ─────────
      // Multiple COD items paid in ONE Square transaction appear as separate
      // delivery rows. Group the Collected-today rows by their shared
      // transaction (SquareLedgerEntry square_id): 2+ rows on the same swipe
      // merge into ONE combined card — summed amounts and the transaction's
      // TRUE Square/Folder/Loan fees (per-entry split cents sum exactly to the
      // swipe's fees; estimates never double-charge the flat fee).
      // SAFEGUARDS: rows only merge when they share the SAME driver_id (owner
      // rule Oct 9 2026: drivers only see their own rows — a swipe covering
      // another driver's COD never merges across the scope); a ledger read
      // failure leaves rows separate (no data loss, just no combining).
      try {
        const since2d = new Date(Date.now() - 2 * 86400000).toISOString();
        const ledgerRaw = [];
        // BOUNDED RETRY (owner report Oct 24 2026, 01:53 MDT: the grouped card
        // 'still not showing' after every fix — this read 429'd ONCE on the
        // flapping pool, silently broke out of the loop, and combining was
        // skipped with NO warn — the page looked healthy with separate cards.
        // Same 2.5s single retry as the collected-today delivery read; a final
        // failure now LOGS instead of vanishing.
        let ledgerReadFailed = false;
        for (let page = 0; page < 20; page++) {
          let rows = null;
          for (let attempt = 0; attempt < 2; attempt++) {
            rows = await base44.entities.SquareLedgerEntry.filter(
              { sale_class: 'cod_collection', occurred_at: { $gte: since2d } },
              'occurred_at', 500, page * 500
            ).catch(() => null);
            if (rows !== null) break;
            if (attempt === 0) await new Promise((r) => setTimeout(r, 2500));
          }
          if (rows === null) {
            console.warn('[SquareBalances] combining ledger read failed — skipped combining this pass');
            ledgerReadFailed = true;
            break;
          }
          const list = rows || [];
          ledgerRaw.push(...list);
          if (list.length < 500) break;
        }
        // WHOLE-PAYMENT ROWS (owner report Dec 5 2026, LD $127.73 sale). When
        // Square books several COD items as ONE sale, squareLedgerSync stores a
        // single row with sale_class 'other_sale', no delivery_id and every item
        // named in cod_item_name. The read above filters sale_class
        // 'cod_collection', so that row was invisible to this page and the money
        // could only appear as separate per-delivery rows with estimated fees.
        // Robert's own Square receipt for it: $127.73 sale, fee $1.03, deposit
        // $126.70. Read those rows separately; the set is tiny (unlinked
        // collected rows in the last two days).
        for (let page = 0; page < 5; page++) {
          const orphanRows = await base44.entities.SquareLedgerEntry.filter(
            { entry_kind: 'collected', delivery_id: null, occurred_at: { $gte: since2d } },
            'occurred_at', 200, page * 200
          ).catch(() => null);
          if (!orphanRows) break;
          ledgerRaw.push(...orphanRows);
          if (orphanRows.length < 200) break;
        }
        if (ledgerReadFailed) {
          // A failed read no longer splits the page (owner report Dec 19 2026): the
          // grouping below falls back to the remembered payment keys, so cards that
          // were combined on an earlier pass stay combined. A row the cache has
          // never seen still renders on its own — never invent a grouping.
          console.warn('[SquareBalances] ledger read failed — grouping from the remembered transaction keys');
        } else if (ledgerRaw.length) {
          // LEARN THE GROUPING (owner report Dec 19 2026): every clean read teaches
          // this device which payment took each delivery's money, so the next load
          // can paint the combined cards before any ledger read comes back.
          try {
            const learned = rememberTxKeys(txKeyCacheRef.current, ledgerRaw);
            if (learned.changed) txKeyCacheRef.current = writeTxKeyCache(learned.cache);
          } catch { /* cache is best-effort — the live entries still group this pass */ }
        }
        const entryByDelivery = new Map(); // delivery_id -> first matching entry
        const entriesBySquare = new Map(); // TRANSACTION key -> [entries]
        const seenEntryId = new Set();
        // TRANSACTION KEY (owner report Oct 22, Londonderry Angie+Marjorie):
        // squareLedgerSync's MULTI-COD SPLIT writes one entry per COD item with
        // a SUFFIXED square_id — `${payment.id}:${delivery_id}` (its upsert is
        // keyed on square_id, so identical ids would overwrite each other).
        // Grouping by the EXACT square_id therefore never matched the split
        // siblings. The transaction id is the prefix BEFORE the last colon
        // (plain single-COD entries have no suffix and pass through unchanged).
        const txKeyOf = (raw) => String(raw).replace(/:[^:]*$/, '');
        for (const e of ledgerRaw) {
          if (!e?.id || seenEntryId.has(e.id)) continue;
          seenEntryId.add(e.id);
          if (!isCollectedLedgerStatus(e?.status)) continue;
          // An entry with NO delivery is still part of its transaction (owner
          // report Dec 19 2026): it is indexed so a combined card can sum the
          // swipe's real split cents, including a collection whose delivery is
          // gone. entryByDelivery below stays delivery-only.
          if (!e?.square_id) continue;
          // OWNER REPORT (Nov 17 2026): a five-COD ring swiped on Nov 16 showed
          // as five separate cards. The rows were split correctly (one child per
          // delivery, same transaction prefix), but this pass only combined
          // entries dated TODAY, so yesterday's ring could never merge. The read
          // window is already limited to the last 2 days and a transaction is a
          // single instant, so grouping per transaction is safe on any day.
          if (edmontonBusinessDayKey(new Date(e.occurred_at)) < edmontonBusinessDayKey(new Date(Date.now() - 2 * 86400000))) continue;
          const sq = txKeyOf(e.square_id);
          if (!entriesBySquare.has(sq)) entriesBySquare.set(sq, []);
          entriesBySquare.get(sq).push(e);
          // NEWEST WINS (owner report Dec 5 2026, the 3:00 AM $13.13 sale).
          // A delivery that was charged in two payments has a ledger row for
          // each, and keeping the FIRST one left two items pinned to yesterday's
          // ring while the third moved to today's payment, so one swipe rendered
          // as TWO transactions. The latest collection is the one that took the
          // money, so it is the one the row belongs to.
          if (!e?.delivery_id) continue;
          const _prevEntry = entryByDelivery.get(String(e.delivery_id));
          if (!_prevEntry || String(e.occurred_at || '') >= String(_prevEntry.occurred_at || '')) {
            entryByDelivery.set(String(e.delivery_id), e);
          }
        }
        const sumCents = (arr, f) => arr.reduce((s, e) => s + (Number.isFinite(e?.[f]) ? Math.round(Number(e[f])) : 0), 0);
        // GLOBAL TX GROUPING (owner report Oct 26 2026, Somia Siffledeen KW +
        // James Grant BD — ONE swipe on the BD card): the merge used to run
        // INSIDE each store-location bucket, but rows bucket by their
        // DELIVERY's store — a swipe covering CODs from two stores puts each
        // row in a different bucket and the combined card can never form.
        // Group by transaction ACROSS buckets; a multi-row group's combined
        // card lands in the bucket of the swipe's OWN ledger location (the
        // card the money actually went through), falling back to the first
        // row's bucket.
        const allRows = [];
        for (const [locId, rows] of byLoc) for (const r of rows) allRows.push({ ...r, __locId: locId });
        const groupsBySquare = new Map();
        const ungrouped = [];
        for (const r of allRows) {
          // LIVE ENTRY FIRST, REMEMBERED KEY SECOND (owner report Dec 19 2026): a
          // rate-limited or timed-out ledger read used to leave every row ungrouped
          // (the combined swipe painted as one card per COD) until the next sync.
          const rowTx = txKeyForRow({ row: r, entryByDelivery, cache: txKeyCacheRef.current });
          if (rowTx) {
            // OWNER RULE (Dec 5 2026): one Square payment can cover COD items
            // from several stores (the 9:25 PM $100 ring: 3 LD, 1 CW, 1 HS,
            // 2 BD). Each store's share must stay on ITS OWN card, so the
            // group key carries the row's own bucket — a swipe still merges
            // into one combined card per store, never across stores.
            const sq = `${rowTx}::${r.__locId}`;
            if (!groupsBySquare.has(sq)) groupsBySquare.set(sq, []);
            groupsBySquare.get(sq).push(r);
          } else {
            ungrouped.push(r);
          }
        }
        for (const locId of byLoc.keys()) byLoc.set(locId, []);
        for (const r of ungrouped) {const { __locId, ...rest } = r;byLoc.get(__locId)?.push(rest);}
        for (const [sq, group] of groupsBySquare) {
          // Every row in this group shares one bucket by construction, so the
          // combined card lands on the card the STORE's money belongs to.
          const locId = group[0].__locId;
          // Same-driver check (driver scoping rule) — enforced ONLY for
          // driver viewers (scopeId set): their rows are already filtered to
          // their own deliveries, so mixed groups can't form for them anyway.
          // OWNER REPORT (Oct 24 2026, Beverly Dickie + Burton Demeriez —
          // one swipe, two drivers, two dates): for unscoped viewers
          // (owner/dispatcher, driverScopeId null) a mixed-driver group is
          // the REAL transaction and MUST merge into one combined card.
          // HOTFIX (01:26 MDT): v1.9.70 referenced a scopeId variable that
          // does NOT exist in this closure — the ReferenceError was caught
          // by the surrounding try and DISABLED combining entirely (12
          // 'scopeId is not defined' warns). Component-level driverScopeId
          // is the correct viewer-scoping source.
          const scopeIds = [...new Set(group.map((r) => String(r.driver_id || 'null')))];
          if (driverScopeId && scopeIds.length > 1) {for (const r of group) {const { __locId, ...rest } = r;byLoc.get(__locId)?.push(rest);}continue;}
          if (group.length <= 1) {const { __locId, ...rest } = group[0];byLoc.get(__locId)?.push(rest);continue;}
          // Per-item ledger entries for THIS group's deliveries only —
          // sibling items collected on another day keep their own share.
          const groupDelIds = new Set(group.map((r) => String(r.delivery_id)));
          // OWNER REPORT (Dec 5 2026, LD 3:25 PM three-COD swipe): entriesBySquare is
          // keyed by the TRANSACTION key alone, but this loop's key carries the store
          // bucket (txKey::locId), so the lookup never matched and every grouped card
          // fell back to ESTIMATING the fee/folder/loan instead of using Square's own
          // cents. Square charged 0.22 fee on the 26.75 swipe while the card printed a
          // guessed 0.41 and shaved the settled net from 21.40 to 21.21. Look the
          // entries up by the bare transaction key.
          const groupEntries = (entriesBySquare.get(String(sq).split('::')[0]) || []).filter((e) =>
            groupDelIds.has(String(e.delivery_id)) ||
            (!e.delivery_id && String(e.location_id || '') === String(locId)));
          const grossC = Math.round(group.reduce((s, r) => s + r.amount, 0) * 100);
          const label = group.find((r) => r.collectedLabel === 'Debit')?.collectedLabel || group[0].collectedLabel || 'Debit';
          const feeC0 = sumCents(groupEntries, 'fee_cents');
          const folderC = sumCents(groupEntries, 'folder_cents');
          const loanC = sumCents(groupEntries, 'loan_cents');
          const settledC0 = sumCents(groupEntries, 'settled_cents');
          // OWNER REPORT (Dec 11 2026, still S: $0.00 after the row fix): the
          // combined card does its OWN split from the raw ledger rows, so a row
          // written with fee_cents 0 but a folder/loan split still printed a free
          // swipe here. Bonnie Doon's 9.68 + 36.76 pair summed to fee 0, folder 92,
          // loan 766 and settled 3786 against a 4644 gross — which balances, so the
          // fee was never derived. When the fee is zero while folder or loan is not,
          // take it from the rate sheet and settle the difference, giving fee 116,
          // folder 92, loan 766 and net 3670, exactly the sweep the store was paid.
          const brandIsInterac = groupEntries.some((e) => /interac/i.test(String(e?.card_brand || '')));
          const feeWasMissing = feeC0 === 0 && (folderC > 0 || loanC > 0);
          const feeC = feeWasMissing ? estimateCardFeeCents(grossC, brandIsInterac ? 'debit' : 'credit') : feeC0;
          const settledC = feeWasMissing ? Math.max(0, grossC - feeC - folderC - loanC) : settledC0;
          const hasLedgerCents = groupEntries.length > 0 && (feeC > 0 || folderC > 0 || loanC > 0 || settledC > 0);
          // Square's cents are authoritative, and the S/F/L line must always sum to
          // gross minus net. If a split left the four components off by a cent or two
          // against the gross, trust Square's settled figure and derive the fee, so a
          // grouped card can never print a fee that disagrees with its own settle.
          const feeShownC = hasLedgerCents && feeC + folderC + loanC + settledC !== grossC ?
          Math.max(0, grossC - loanC - folderC - settledC) : feeC;
          const names = [...new Set(group.map((r) => r.patientName).filter(Boolean))];
          const mergedRow = {
            key: `tx-${sq}`,
            date: group.find((r) => r.date)?.date || null,
            delivery_id: null, // combined card — per-delivery actions don't apply
            combinedCount: group.length,
            // delivery_id rides each item so a snapshot painted on another device (or
            // after a reload) can rebuild the delivery -> payment map with
            // seedTxKeysFromRows and keep the card combined before any ledger read.
            combinedItems: group.map((r) => ({ delivery_id: r.delivery_id || null, storeAbbrev: r.storeAbbrev || null, storeColor: r.storeColor || null, patientName: r.patientName || null, amount: r.amount, sub: r.sub || null })),
            driver_id: group.find((r) => r.driver_id)?.driver_id || null,
            driverName: group.find((r) => r.driverName)?.driverName || null,
            patientName: names.join(' + ') || 'COD',
            storeAbbrev: group[0].storeAbbrev || null,
            storeColor: group[0].storeColor || null,
            amount: grossC / 100,
            sub: group.map((r) => r.sub).filter(Boolean).sort()[0] || group[0].sub || '',
            collected: true,
            hasCardSpend: true,
            manualCardSpend: group.some((r) => r.manualCardSpend),
            collectedLabel: label,
            // A grouped/combined payment card sorts by its latest item's moment.
            sortMs: (() => {
              const ms = group.map((r) => Number(r.sortMs)).filter((x) => Number.isFinite(x) && x > 0);
              return ms.length ? Math.max(...ms) : null;
            })(),
            netAmount: hasLedgerCents && settledC > 0 ?
            settledC / 100 :
            group.reduce((s, r) => s + (Number(r.netAmount) || 0), 0),
            feeParts: hasLedgerCents ?
            { fee: feeShownC / 100, folder: folderC / 100, loan: loanC / 100 } :
            group[0].feeParts ?
            { // no ledger cents — sum the stored per-item splits
              fee: group.reduce((s, r) => s + (r.feeParts?.fee || 0), 0),
              folder: group.reduce((s, r) => s + (r.feeParts?.folder || 0), 0),
              loan: group.reduce((s, r) => s + (r.feeParts?.loan || 0), 0) } :
            { // last resort: estimate fees ONCE on the combined total
              fee: estimateCardFeeCents(grossC, label) / 100,
              folder: folderCentsFor(grossC, folderRateNow) / 100,
              loan: Math.round(grossC * Number(loanRateByLoc.get(locId) || 0)) / 100 }
          };
          byLoc.get(locId)?.push(mergedRow);
        }
        // WHOLE-PAYMENT CARD (owner report Dec 5 2026): render the single-row
        // payment above as ONE collected card on its own location, carrying
        // Square's exact fee / folder / loan / settle cents and listing every
        // COD item it covered. Additive by design: it never hides another row,
        // because if Square charged the same item in two payments that double
        // charge is real and must stay visible until it is refunded.
        const nameOfItem = (raw) => String(raw || '').replace(/^\s*\d+\/\d+\s*(\([^)]*\))?\s*-\s*/, '').trim();
        // Index by patient name, and ALSO index every item INSIDE an existing
        // combined group. Without the second pass the lookup only knew the joined
        // label ('Marta Marguc + Beverly Peitzsche + Melanie Brigden'), so a
        // payment's item could not find its own amount or store badge and the card
        // printed $0.00 with no badge for three of the four items (owner report
        // Dec 5 2026).
        const rowsByLocName = new Map();
        const indexName = (locId, nm, row) => {
          const key = `${locId}|${String(nm || '').trim().toLowerCase()}`;
          if (!String(nm || '').trim()) return;
          if (!rowsByLocName.has(key)) rowsByLocName.set(key, []);
          rowsByLocName.get(key).push(row);
        };
        for (const [locId, rows] of byLoc.entries()) {
          for (const r of rows || []) {
            indexName(locId, r?.patientName, r);
            for (const it of Array.isArray(r?.combinedItems) ? r.combinedItems : []) {
              indexName(locId, it?.patientName, {
                patientName: it?.patientName || null,
                amount: it?.amount,
                storeAbbrev: it?.storeAbbrev || null,
                storeColor: it?.storeColor || null,
                sub: it?.sub || null
              });
            }
          }
        }
        const coveredByLoc = {};
        for (const e of ledgerRaw) {
          if (!e?.id || e?.delivery_id) continue;
          const namesRaw = String(e?.cod_item_name || '').split(',').map((s) => s.trim()).filter(Boolean);
          if (namesRaw.length < 2) continue;
          const locId = String(e?.location_id || '');
          if (!locId || !byLoc.has(locId)) continue;
          const amountC = Math.round(Number(e?.amount_cents || 0));
          if (!(amountC > 0)) continue;
          const items = namesRaw.map((raw) => {
            const label = nameOfItem(raw);
            const match = (rowsByLocName.get(`${locId}|${label.toLowerCase()}`) || []).find((r) => r && !r.combinedCount);
            return {
              storeAbbrev: match?.storeAbbrev || null,
              storeColor: match?.storeColor || null,
              patientName: label,
              amount: match ? match.amount : null,
              sub: match?.sub || null
            };
          });
          const first = (rowsByLocName.get(`${locId}|${nameOfItem(namesRaw[0]).toLowerCase()}`) || [])[0] || null;
          // THE CARD OWNS ITS ITEMS. Drop every Collected row for these patients
          // at this location — their own single rows and any older combined card
          // whose items are all covered here — so the money is shown once, by the
          // payment that actually took it.
          const coveredNames = new Set(items.map((i) => String(i.patientName || '').trim().toLowerCase()).filter(Boolean));
          byLoc.set(locId, (byLoc.get(locId) || []).filter((r) => {
            const nm = String(r?.patientName || '').trim().toLowerCase();
            if (nm && coveredNames.has(nm)) return false;
            if (Array.isArray(r?.combinedItems) && r.combinedItems.length) {
              const all = r.combinedItems.every((it) => coveredNames.has(String(it?.patientName || '').trim().toLowerCase()));
              if (all) return false;
            }
            return true;
          }));
          if (!coveredByLoc[locId]) coveredByLoc[locId] = new Set();
          for (const nm of coveredNames) coveredByLoc[locId].add(nm);
          let wall = null;
          try {wall = edmontonWallString(parseAnyTimestamp(e.occurred_at));} catch (_) {/* no wall clock */}
          const feeC = Math.round(Number(e.fee_cents) || 0);
          const folderC = Math.round(Number(e.folder_cents) || 0);
          const loanC = Math.round(Number(e.loan_cents) || 0);
          const settledC = Math.round(Number(e.settled_cents) || 0);
          byLoc.get(locId).push({
            key: `tx-${e.id}`,
            date: wall ? String(wall).slice(0, 10) : null,
            delivery_id: null,
            combinedCount: items.length,
            combinedItems: items,
            driver_id: first?.driver_id || null,
            driverName: first?.driverName || null,
            patientName: items.map((i) => i.patientName).filter(Boolean).join(' + ') || 'COD',
            storeAbbrev: first?.storeAbbrev || null,
            storeColor: first?.storeColor || null,
            amount: amountC / 100,
            sortMs: (() => {const ms = parseAnyTimestamp(e.occurred_at);return ms ? Number(ms) : null;})(),
            sub: wall ? String(wall).slice(11, 16) : '',
            collected: true,
            hasCardSpend: true,
            manualCardSpend: false,
            collectedLabel: 'Debit',
            netAmount: settledC > 0 ? settledC / 100 : Math.max(0, amountC - feeC - folderC - loanC) / 100,
            feeParts: { fee: feeC / 100, folder: folderC / 100, loan: loanC / 100 }
          });
        }
        wholePayCoveredRef.current = coveredByLoc;
      } catch (e) {
        console.warn('[SquareBalances] combined-transaction grouping skipped:', e?.message || e);
      }

      // ── LOGGED SWIPE ↔ COD DELIVERY INDEX (owner request Dec 4 2026) ──────
      // "there is a $5.82 swipe on the BD card that is not showing up on the
      // deliveries yet ... if an exact COD delivery arrives that matches the
      // Pending swipes I add in I would like the Pending swipe to be either
      // marked as matched or just removed." A logged swipe is real money off the
      // card with no delivery behind it, so it deducts; the moment a COD
      // delivery with the SAME exact cents lands on that card, the delivery's own
      // COD deduction takes over and the swipe must stop deducting. Built from
      // the LOCAL delivery mirror (zero API cost) rather than the today/yesterday
      // collected window, because the delivery can arrive days after the swipe.
      const swipeMatch = {};
      const matchSource = Array.isArray(idbAll) && idbAll.length ? idbAll : deliveryList;
      for (const d of matchSource || []) {
        const cents = centsOf(d?.cod_total_amount_required);
        if (!(cents > 0)) continue;
        const loc = storeToLoc.get(String(d?.store_id || ''));
        if (!loc) continue;
        const st = String(d?.status || '').toLowerCase();
        // A cancelled/returned COD never deducts, so it can never retire a swipe.
        if (st === 'cancelled' || st === 'returned') continue;
        const createdMs = new Date(d?.created_date || d?.updated_date || 0).getTime();
        // The delivery's own identity travels with the match: the owner wants a
        // matched swipe's note to read the patient name and its badge the store
        // (owner request Dec 4 2026).
        const sInfo = storeById.get(String(d?.store_id || ''));
        if (!swipeMatch[loc]) swipeMatch[loc] = [];
        swipeMatch[loc].push({
          delivery_id: String(d.id),
          cents,
          createdMs: Number.isFinite(createdMs) ? createdMs : 0,
          patientName: resolvePatientName(d?.patient_id)?.full_name || null,
          storeAbbrev: sInfo?.abbreviation || null,
          storeId: String(d?.store_id || '') || null
        });
      }
      setCodSwipeMatchByLoc(swipeMatch);

      const out = {};
      for (const [locId, rows] of byLoc) out[locId] = rows;
      codCollectedTodayRef.current = out;
      setCodCollectedTodayByLoc(out);
      persistRowsToSnapshot(out, catalogUncollectedByLocRef.current || {});
    } catch (e) {
      console.error('cod collected-today compute failed:', e);
    }
  }, []);

  // OWNER REPORT (Oct 25 2026, 23:47): phone page values went stale — the
  // sidebar/bottom-nav live-updated but the PAGE kept old numbers and even the
  // Refresh button repainted the same stale values; only a full app restart
  // fixed it. Root cause: on NON-Editor devices the page's local chain
  // (loadConfig + loadSales) recomputes from this device's own in-memory/IDB
  // ledger mirrors, which lag behind the Editor's authoritative compute that
  // the shared snapshot already carries. Fix: after the local chain (which
  // still fills Collected-today and other locally-derived bits), non-host
  // devices repaint from the latest SHARED SNAPSHOT so the Editor's numbers
  // win. The Editor host keeps its local result (it IS the source of the
  // snapshot — painting its own last publish could be staler than its fresh
  // local chain).
  const isEditorHostRef = useRef(null);
  const resolveIsEditorHost = useCallback(async () => {
    if (isEditorHostRef.current !== null) return isEditorHostRef.current;
    try {
      const rec = await getCurrentDevice(currentUser?.id);
      isEditorHostRef.current = rec?.device_name === EDITOR_HOST_DEVICE_NAME;
    } catch {isEditorHostRef.current = false;}
    return isEditorHostRef.current;
  }, [currentUser?.id]);

  // ROW SECTIONS FROM A SNAPSHOT (owner request Nov 18 2026). The four lists
  // (Collected / Uncollected Today / Uncollected Past / Awaiting Pickup) now ride
  // in the snapshot payload, so the page paints them immediately instead of
  // waiting for the live catalog sweep + collected-today reads. The rows are also
  // merged into THIS device's offline summary, which is how a websocket-delivered
  // snapshot refreshes another device's IDB in the background for a fast next load.
  // STALE COLLECTED ROWS (owner report Dec 13 2026): "Susan Gillie was processed
  // through Square at 16:43 Dec 11 so her COD card should not be showing anymore.
  // Collected items are supposed to clear around 4 or 5 am the following day."
  // A fresh compute already drops her (its gate keeps a row only when it was
  // spent, completed or settled on THIS business day), but every other path
  // repainted a STORED copy of the rows (shared snapshot, offline summary, rows
  // holder) with no day test at all, so a row computed on Dec 11 stayed on the
  // card until some later compute overwrote it, and a recompute that returned
  // nothing kept the previous rows. The collection moment is the row's sortMs
  // (when Square took the money); the day rolls at 05:00 Edmonton like the rest
  // of the page. Rows that carry their own keep rule (a Not Tapped mark, a
  // refund inside its week, card activity rows) are never dropped here.
  const dropStaleCollectedRows = useCallback((byLoc) => {
    if (!byLoc || typeof byLoc !== 'object') return byLoc;
    const todayBiz = edmontonBusinessDayKey(new Date());
    const out = {};
    for (const [loc, rows] of Object.entries(byLoc)) {
      out[loc] = (Array.isArray(rows) ? rows : []).filter((r) => {
        if (!r) return false;
        if (r.notTapped || r.carriedOver || r.refunded || r.isCardActivity || r.nonCounted) return true;
        const ms = Number(r.sortMs);
        if (!Number.isFinite(ms) || ms <= 0) return true; // no moment on record: leave it to the compute
        return edmontonBusinessDayKey(new Date(ms)) === todayBiz;
      });
    }
    return out;
  }, []);

  const applyRowsFromSnapshot = useCallback((data) => {
    if (!data) return;
    try {
      if (data.codCollectedToday && Object.keys(data.codCollectedToday).length) {
        const freshRows = dropStaleCollectedRows(data.codCollectedToday);
        codCollectedTodayRef.current = freshRows;
        setCodCollectedTodayByLoc(freshRows);
      }
      if (data.catalogUncollected) {
        catalogUncollectedByLocRef.current = data.catalogUncollected;
        setCatalogUncollectedByLoc(data.catalogUncollected);
      }
      // SEED THE GROUPING FROM THE PAINTED ROWS (owner report Dec 19 2026): the
      // snapshot's combined cards already know which delivery rode which payment,
      // so the compute that follows can keep them combined even if its ledger read
      // fails on this load.
      try {
        const seeded = seedTxKeysFromRows(txKeyCacheRef.current, data.codCollectedToday || {});
        if (seeded.changed) txKeyCacheRef.current = writeTxKeyCache(seeded.cache);
      } catch { /* cache is best-effort */ }
      // Seed the holder too: this device's own next publish then carries the rows
      // it just received, so the chain keeps converging instead of dropping them.
      if (data.codCollectedToday !== undefined || data.catalogUncollected !== undefined) {
        setRowsSnapshot({
          codCollectedToday: dropStaleCollectedRows(data.codCollectedToday || {}),
          catalogUncollected: data.catalogUncollected || {}
        });
      }
      mergeRowsIntoSummarySnapshot(currentUser?.id || null, {
        codCollectedToday: dropStaleCollectedRows(data.codCollectedToday || {}),
        catalogUncollected: data.catalogUncollected || {}
      }).catch?.(() => {});
    } catch {/* rows are best-effort — the live compute below still lands */}
  }, [currentUser?.id, dropStaleCollectedRows]);

  const paintLatestSharedSnapshot = useCallback(async (opts = {}) => {
    try {
      const rec = await fetchLatestSharedSnapshot().catch(() => null);
      // NEVER paint an older publish over this device's own fresher compute.
      const minVersion = Number(opts.minVersion || 0);
      if (minVersion && Number(rec?.version || 0) <= minVersion) return false;
      if (rec?.payload) {
        const data = deserializeSummary(rec.payload);
        if (!data) return false;
        setSnapshotMeta({
          at: rec?.computed_at || rec?.savedAt || null,
          device: rec?.computed_by_device || null,
          by: rec?.computed_by_name || null,
          version: Number(rec?.version || 0) || null
        });
        // CONFIG IS NEVER TAKEN FROM THE CACHE WHEN A REAL ONE IS LOADED
        // (owner report Oct 28 2026: Bonnie Doon loan fees stayed at 17.25%
        // after the rate was corrected to 16.5% in AppSettings). The shared
        // snapshot carries a COPY of whatever config the publishing device
        // had in memory — a device that published before a rate change keeps
        // re-seeding the old rate into every other device's page on load.
        // AppSettings is the source of truth; the snapshot copy only fills in
        // when nothing local has loaded yet.
        if (data.config) setConfig((prev) => prev || data.config);
        if (data.configRecordId) setConfigRecordId(data.configRecordId);
        setDeliveryCredits(data.deliveryCredits instanceof Map ? data.deliveryCredits : new Map(Array.isArray(data.deliveryCredits) ? data.deliveryCredits : []));
        setPayouts(data.payouts || []);
        if (data.codOutstandingDetailed && Object.keys(data.codOutstandingDetailed).length) setLocalOutstanding(data.codOutstandingDetailed);
        applyRowsFromSnapshot(data);
        // The snapshot IS the page — stop the section spinner now instead of
        // waiting for the local compute chain (that is the whole point of the
        // row payload). The chain below still overwrites with fresh data.
        setIsLoading(false);
        return true;
      }
    } catch {/* snapshot is best-effort */}
    return false;
  }, []);

  const refresh = useCallback(async (opts = {}) => {
    setIsLoading(true);
    try {
      let cfg = config;
      // OWNER REPORT (Nov 26 2026: Editor showed Bonnie Doon true-up $33.88,
      // the PWA $123.88, and Refresh fixed neither). A config already in state
      // was treated as good enough, but that copy can come from a shared
      // snapshot published before the last true-up. Every manual/mount refresh
      // now re-reads the AppSettings row itself.
      if (opts.reloadConfig || opts.fresh || !cfg) cfg = await loadConfig(true);
      await loadSales(cfg);
      lastLocalComputeAtRef.current = Date.now();
      // EVERY device repaints the NEWEST publish, host included (owner report
      // Nov 20 2026: the desktop kept its own math while a phone's publish owned
      // the shared snapshot, so the three devices never converged). The
      // minVersion gate keeps this from ever showing numbers older than the
      // local compute that just ran.
      await paintLatestSharedSnapshot({ minVersion: lastLocalComputeAtRef.current });
    } finally {
      setIsLoading(false);
    }
  }, [config, loadConfig, loadSales, resolveIsEditorHost, paintLatestSharedSnapshot]);

  // LIVE PAGE UPDATES (non-host devices): while this page is open, repaint
  // whenever the Editor publishes a fresh shared snapshot — same WS feed the
  // sidebar/bottom-nav already listen on, so the page finally tracks the
  // desktop in real time instead of waiting for a restart.
  useEffect(() => {
    if (!currentUser?.id) return;
    let unsub = null;
    let pending = null;
    let cancelled = false;
    (async () => {
      // HOST INCLUDED (owner report Nov 20 2026): the desktop used to ignore
      // every remote publish ("host computes locally"), so a corrected publish
      // from another device never reached it and the devices stayed split.
      // paintLatestSharedSnapshot() refuses anything older than the local
      // compute, so this can never roll the host backwards.
      unsub = subscribeSharedSnapshot(() => {
        clearTimeout(pending);
        pending = setTimeout(() => {if (!cancelled) void paintLatestSharedSnapshot({ minVersion: lastLocalComputeAtRef.current });}, 2000);
      });
    })();
    return () => {cancelled = true;clearTimeout(pending);unsub?.();};
  }, [currentUser?.id, resolveIsEditorHost, paintLatestSharedSnapshot]);

  // Fresh numbers every visit: load config, pull new Square sales since the
  // true-up, then read the ledger. The 9pm briefing also freshens the ledger,
  // and the Refresh button does it on demand.
  useEffect(() => {
    let pageBootCancelled = false;
    const applySnapshotData = (data) => {
      if (!data || pageBootCancelled) return false;
      // Same rule as paintLatestSharedSnapshot: the snapshot's config copy is
      // whatever the publisher had in memory and must never beat the real
      // AppSettings config already loaded on this device (Oct 28 2026 rate fix).
      if (data.config) setConfig((prev) => prev || data.config);
      if (data.configRecordId) setConfigRecordId(data.configRecordId);
      setDeliveryCredits(data.deliveryCredits instanceof Map ? data.deliveryCredits : new Map(Array.isArray(data.deliveryCredits) ? data.deliveryCredits : []));
      setPayouts(data.payouts || []);
      if (data.codOutstandingDetailed && Object.keys(data.codOutstandingDetailed).length) setLocalOutstanding(data.codOutstandingDetailed);
      applyRowsFromSnapshot(data);
      setIsLoading(false);
      return true;
    };
    (async () => {
      // PAINT ORDER (owner report Oct 9 2026: page showed a sync state for
      // 10-30s before store cards appeared, and uncollected rows showed
      // 'Pending' for 1-2 min before flipping to 'Cash'):
      // 1. SHARED ONLINE SNAPSHOT (SquareBalancesSnapshot entity) — one
      //    small entity read, no IDB involvement. The boot write-storm holds
      //    IDB reads in a write-drain gate for tens of seconds, but the
      //    shared record paints the full page (cards + rows + cash badges,
      //    cashAwaitingSquare is baked into the items) in ~1-2s.
      // 2. IDB snapshot — offline fallback when the entity read fails.
      // 3. Local compute chain below — still authoritative, it overwrites
      //    everything once done.
      // Driver row-scoping stays at render (driverScopeId filters), so the
      // shared payload is safe on driver devices too.
      let painted = false;
      try {
        const rec = await fetchLatestSharedSnapshot().catch(() => null);
        if (rec?.payload) painted = applySnapshotData(deserializeSummary(rec.payload));
      } catch {/* fall through to IDB */}
      // OFFLINE-FIRST (Oct 2 2026): paint the last IDB snapshot instantly so
      // the page opens with real numbers even before the network round-trips
      // (config + sales + payouts + CODs outstanding all live in the snapshot
      // the sidebar hook writes after every successful load). User-scoped:
      // never render another account's balances. Server loads below then
      // overwrite everything with fresh data.
      if (!painted) {
        try {
          // Pass the CURRENT config once it is loaded: a snapshot computed
          // under a different loan/folder rate sheet is discarded so the card
          // balance can never render pre-fix money math (Oct 28 2026).
          const snap = await getSummarySnapshot(configRef.current || null).catch(() => null);
          if (snap?.payload && (!snap.user_id || snap.user_id === currentUser?.id)) {
            applySnapshotData(deserializeSummary(snap.payload));
          }
        } catch (e) {/* snapshot is best-effort — server load below is authoritative */}
      }
      // PAGE LOAD INITIATES THE SERVER-SIDE SYNC (owner spec Oct 9 2026):
      // the paint above is already showing — this forces the
      // squareBalancesCompute backend function to run once on page open (the
      // initiating device receives the fresh payload and publishes the
      // shared record, broadcasting every other device to convergence).
      // OWNER REQUEST (Oct 9 2026 night): SYNC THE SQUARE CODs BEFORE the
      // balance compute reads the ledger — but NON-BLOCKING (owner report
      // 22:50: awaiting the 40s+ squareLedgerSync here froze the boot chain
      // BEFORE computeCodCollectedToday ran, and since the shared snapshot
      // paint carries no Collected-today data, every store showed an EMPTY
      // Collected-today list for the whole sync). The ledger pull rides in
      // the background; the compute chain below fills Collected-today
      // immediately; when the background sync lands, the ledger cache drops
      // and a second 'squareBalancesRefreshed' re-runs the backend compute on
      // fresh ledger rows (swiped-cash credits + discrepancies). The heavy
      // catalog reconcile stays on the Sync button.
      if (ownerCanEditRef.current && !pageBootCancelled) {
        void (async () => {
          let bootDoneSync = null;
          try {
            // OWNER DIRECTIVE (Oct 27 2026): no cash-collection gate — the
            // sync runs on page load too (a driver's card swipe for a
            // cash-collected COD can land after the last collection event).
            // Throttled by the SHARED 90s marker so the pre-compute path and
            // this boot path never double-run.
            const _nowMs = Date.now();
            const _lastSyncMs = Math.max(
              Number(localStorage.getItem(LS_BAL_COD_SYNC) || 0),
              Number(localStorage.getItem(LS_CODPAGE_SYNC) || 0));
            if (_nowMs - _lastSyncMs < 90_000) {
              console.log('[SquareBalances] page-load COD sync skipped — synced within the last 90s');
              return;
            }
            const tu = configRef.current?.trued_up_at || new Date(Date.now() - 3 * 86400000).toISOString();
            // Paint the button with the live stage for the boot sync too.
            setSyncCompleted(false);
            setIsBootSyncing(true);
            bootDoneSync = beginSquareSync('Payments…');
            setSyncStage('Payments…');
            setSyncStatusText('Syncing Square payments…');
            await base44.functions.invoke('squareLedgerSync', { startDate: tu, includeCodOutstanding: true });
            if (pageBootCancelled) return;
            setSyncStage('Catalog…');
            setSquareSyncStage('Catalog…');
            setSyncStatusText('Verifying Catalog Items.');
            if (pageBootCancelled) return;
            localStorage.setItem(LS_BAL_COD_SYNC, String(_nowMs));
            invalidateLedgerWindows();
            window.dispatchEvent(new CustomEvent('squareBalancesRefreshed'));
            // Catalog verification (owner spec Oct 27 2026): recheck the
            // current active Square Catalog items for collected transactions
            // across their own full age window — collected items clear.
            await base44.functions.invoke('squareVerifyCatalog', {}).catch((e) => {
              console.warn('[SquareBalances] page-load catalog verify failed:', e?.message || e);
            });
            // FRESH DELIVERY MIRROR (owner report Oct 27 2026 night): the
            // sync just stamped collections server-side — heal the IDB mirror
            // and recompute the page lists so rows updated to Collected LEAVE
            // the Uncollected sections immediately (no WS echo arrives for
            // service-role writes).
            setSyncStage('Deliveries…');
            setSquareSyncStage('Deliveries…');
            invalidateServerOverlay();
            invalidateIdbReadCache('deliveries');
            await healDeliveryMirror().catch(() => {});
            setSyncStage('Balances…');
            setSquareSyncStage('Balances…');
            setSyncStatusText('Syncing Square Balances.');
            computeCodCollectedTodayRef.current?.();
            computeLocalOutstandingRef.current?.();
            computeCatalogUncollectedRef.current?.();
          } catch (e) {
            console.warn('[SquareBalances] page-load COD sync failed (compute keeps cached ledger):', e?.message || e);
          } finally {
            bootDoneSync?.();
            setIsBootSyncing(false);
            setSyncStage('');
            setSyncCompleted(true);
            setTimeout(() => setSyncStatusText(''), 4000);
          }
        })();
      }
      window.dispatchEvent(new CustomEvent('squareBalancesRefreshed'));
      try {
        // OWNER SPEC (Oct 7 2026): NO Square API sync on this page anymore —
        // mount computes strictly from delivery data (credits, outstanding,
        // collected-today) plus cached ledger payout/topup rows.
        const cfg = await loadConfig(true);
        await loadSales(cfg);
        computeLocalOutstanding();
        computeCodCollectedToday();
        computeCatalogUncollected();
        loadDailyCod();
      } catch (e) {
        console.error('balances load failed:', e);
      } finally {
        setIsLoading(false);
        setIsSyncing(false);
      }
    })();
    return () => {pageBootCancelled = true;};
    /* eslint-disable-next-line */
  }, []);

  // OWNER SPEC (Oct 7 2026) — STRICTLY DELIVERY DATA: the Sync button no
  // longer calls the Square API (squareLedgerSync / squareGetCodData2 are
  // retired on this page). It re-reads fresh DELIVERY data — credits from
  // finished deliveries' cod_payments, outstanding from active deliveries,
  // collected-today — plus cached ledger payout rows. The Square COD page and
  // the Audit page keep their own syncs.
  // ── SQUARE COD SYNC COOLDOWN (owner request Oct 9 23:32) ──────────────
  // The COD sync (squareLedgerSync + catalog reconcile) only needs to re-run
  // when a CASH COD has been collected since the last sync — that's the
  // only event that adds something new for Square to register. The marker
  // also credits the Square COD page's own full sync
  // (squareCod_lastOrderFetchAt) so the two pages never double-run.
  const LS_BAL_COD_SYNC = 'squareBalances_lastCodSyncAt';
  const LS_CODPAGE_SYNC = 'squareCod_lastOrderFetchAt';
  const lastCodSyncAtMs = () => Math.max(
    Number(localStorage.getItem(LS_BAL_COD_SYNC) || 0),
    Number(localStorage.getItem(LS_CODPAGE_SYNC) || 0)
  );

  // Pending-swipe refreshers register here so Refresh Square can re-check them
  // (owner request Nov 22 2026: the swipe strip has no refresh button of its own).
  const swipeRefreshRef = useRef(null);

  const syncFromSquare = useCallback(async () => {
    setIsSyncing(true);
    const doneSync = beginSquareSync('Payments…');
    setSyncStage('');
    setSyncCompleted(false);
    let cycleOk = true;
    try {
      try {await swipeRefreshRef.current?.();} catch {/* a failed swipe probe never blocks the sync */}
      // OWNER REPORT (Nov 26 2026): Refresh Square must re-read the true-up
      // baseline from AppSettings, never trust the copy already in state — two
      // instances otherwise keep showing two different card balances.
      let cfg = (await readFreshBalanceConfig().catch(() => ({ value: null })))?.value || config;
      if (!cfg?.trued_up_at) cfg = await loadConfig(true);

      // ── OWNER REQUEST (Oct 9 2026 night): SYNC THE SQUARE CODs FIRST.
      // The balances math reads the LEDGER (swiped-cash settled credits +
      // payment discrepancies), so the SquareLedgerEntry rows must be fresh
      // BEFORE the balance compute runs. Same two-step order as the Square
      // COD page (Oct 7 spec): squareLedgerSync FIRST (pulls real Square
      // payments, splits grouped rings, stamps cod_confirmed_collected),
      // THEN squareGetCodData2 catalog reconcile (sees the confirmations and
      // clears the matched catalog items). Owner-only — drivers keep the
      // local-only refresh.
      let codSyncNote = '';
      // OWNER DIRECTIVE (Oct 27 2026): the Square sync runs on EVERY balances
      // refresh (no cash-collection gate — a driver's card swipe for a
      // cash-collected COD can land after the last collection event, and the
      // gate was skipping those).
      if (ownerCanEdit) {
        const startDate = cfg?.trued_up_at || new Date(Date.now() - 3 * 86400000).toISOString();
        setSyncStage('Payments…');
        setSquareSyncStage('Payments…');
        setSyncStatusText('Syncing Square payments…');
        try {
          const res = await base44.functions.invoke('squareLedgerSync', { startDate, includeCodOutstanding: true });
          const out = res?.codOutstanding || [];
          const byLoc = {};out.forEach((o) => {byLoc[o.location_id] = o;});
          setCodOutstandingByLoc(byLoc);
          // The sync wrote NEW ledger rows service-side (no WS echo reaches
          // us) — drop the windows cache before the computes below re-read.
          invalidateLedgerWindows();
          codSyncNote = 'Square CODs synced';
          localStorage.setItem(LS_BAL_COD_SYNC, String(Date.now()));
        } catch (err) {
          console.warn('[SquareBalances] squareLedgerSync failed (continuing with cached ledger):', err?.message || err);
          codSyncNote = 'COD sync failed — used cached ledger';
        }
        // STEP 2 — CATALOG VERIFICATION (owner spec Oct 27 2026): instead of the
        // old 90-day squareGetCodData2 reconcile, recheck the CURRENT active
        // Square Catalog items for collected transactions across their OWN
        // full age window (some past items are older than any fixed lookback).
        // Collected items clear; uncollected items are never touched. Shares
        // the Square COD page's localStorage lease so the two syncs never run
        // concurrently (shared Square rate-limit budget).
        setSyncStage('Catalog…');
        setSquareSyncStage('Catalog…');
        setSyncStatusText('Verifying Catalog Items.');
        try {
          const LS_INFLIGHT = 'squareCodSync_inFlightUntil';
          const nowMs = Date.now();
          if (Number(localStorage.getItem(LS_INFLIGHT) || 0) > nowMs) {
            console.log('[SquareBalances] catalog verify skipped — Square COD page sync already running');
          } else {
            localStorage.setItem(LS_INFLIGHT, String(nowMs + 240000));
            try {
              const codRes = await base44.functions.invoke('squareVerifyCatalog', {});
              // Sync status detail (owner spec): show the catalog adds/deletes
              // this reconcile performed — "Adding/Deleting [name - amount]".
              const fmt = (arr, verb) => (arr || []).map((c) => `${verb} ${c.name} - $${(Math.round(Number(c.amount_cents || 0)) / 100).toFixed(2)}`);
              const detail = [
              ...fmt(codRes?.catalogCreated, 'Adding'),
              ...fmt(codRes?.catalogDeleted, 'Deleting')];

              setSyncStatusText(detail.length ?
              `Syncing Catalog Items. (${detail.join(', ')})` :
              'Syncing Catalog Items. (no changes)');
            } finally {
              localStorage.removeItem(LS_INFLIGHT);
            }
          }
        } catch (err) {
          console.warn('[SquareBalances] COD catalog sync after ledger sync failed:', err);
        }
      }
      // FRESH DELIVERY MIRROR (owner report Oct 27 2026 night): the sync
      // steps above stamp collections SERVER-SIDE (cod_confirmed_collected /
      // tender confirmations — service-role writes, no WS echo). Without a
      // mirror heal the recomputes below still read the STALE IDB copy and a
      // COD updated to Collected kept showing in the Uncollected sections.
      // Pull the recently-updated deliveries into IDB first, then recompute.
      setSyncStage('Deliveries…');
      setSquareSyncStage('Deliveries…');
      try {
        invalidateServerOverlay();
        invalidateIdbReadCache('deliveries');
        await healDeliveryMirror();
      } catch (e) {
        console.warn('[SquareBalances] delivery mirror heal failed (recomputes may be stale):', e?.message || e);
      }
      setSyncStage('Balances…');
      setSquareSyncStage('Balances…');
      setSyncStatusText('Syncing Square Balances.');
      await loadSales(cfg);
      await computeLocalOutstanding(cfg);
      await computeCodCollectedToday();
      computeCatalogUncollected();
      loadDailyCod();
      // SIDEBAR BADGE SYNC (owner report Oct 8 2026: Refresh Square updated
      // the page cards but the sidebar badge kept a stale total): this refresh
      // is strictly local re-reads — no server write, so no WS broadcast ever
      // reaches the badge hook. Drop the shared ledger-windows cache (same
      // cache the badge computes from, up to 10 min stale) and broadcast a
      // local event so the sidebar badge force-reloads with fresh numbers on
      // the SAME device that clicked Refresh.
      invalidateLedgerWindows();
      lastLocalComputeAtRef.current = Date.now();
      window.dispatchEvent(new CustomEvent('squareBalancesRefreshed'));
      toast.success(codSyncNote ? `${codSyncNote}, delivery data refreshed` : 'Delivery data refreshed');
    } catch (err) {
      cycleOk = false;
      console.error('delivery-data refresh failed:', err);
      toast.error('Refresh failed');
    } finally {
      // Keep the final status line up briefly so the owner can read what the
      // catalog reconcile did before it fades.
      setTimeout(() => setSyncStatusText(''), 4000);
      setSyncStage('');
      setSyncCompleted(cycleOk);
      doneSync();
      setIsSyncing(false);
    }
  }, [config, loadConfig, loadSales, computeLocalOutstanding, computeCodCollectedToday, ownerCanEdit]);

  loadSalesRef.current = loadSales;
  syncRef.current = syncFromSquare;
  configRef.current = config;
  computeLocalOutstandingRef.current = computeLocalOutstanding;
  computeCodCollectedTodayRef.current = computeCodCollectedToday;
  computeCatalogUncollectedRef.current = computeCatalogUncollected;
  ownerCanEditRef.current = ownerCanEdit;

  // ── WebSocket live updates ──
  // AppSettings broadcasts (user-scoped true-up writes) → live config/sales reload
  // so a true-up on another device shows immediately.
  // Delivery broadcasts (driver COD activity: created/completed/collected) →
  // debounced 45s full re-sync so "CODs out" stays live while the page is open.
  // SquareLedgerEntry broadcasts (user-scoped writes only; backend service-role
  // syncs do NOT broadcast) → debounced 5s sales re-read.
  // Manual Card Spend marks: load on mount, keep fresh on AppSettings
  // broadcasts (marking on one device instantly shows the violet pill on
  // every open device).
  useEffect(() => {loadSpendMarks();}, [loadSpendMarks]);

  useEffect(() => {
    const unsubs = [];
    let cfgTimer = null,ledgerTimer = null,deliveryTimer = null,codTimer = null,catalogTimer = null,cardCollectedTimer = null;
    // Fast path: COD add/remove on any delivery → recompute outstanding locally (8s debounce).
    const scheduleCodRecompute = () => {
      clearTimeout(codTimer);
      codTimer = setTimeout(() => {computeLocalOutstandingRef.current?.();computeCodCollectedTodayRef.current?.();computeCatalogUncollectedRef.current?.();loadDailyCodRef.current?.();refreshDeliveryCreditsRef.current?.();}, 8000);
    };
    try {
      unsubs.push(base44.entities.AppSettings.subscribe((event) => {
        if (event?.data?.setting_key === SPEND_MARKS_KEY) {
          // Apply the broadcast record DIRECTLY (Oct 6 2026 "2 clicks" fix):
          // re-reading (even freshly) can race the just-written value, and a
          // cached read serves the pre-toggle state — either reverts the
          // optimistic flip. The broadcast carries the authoritative record.
          const seq = ++spendMarksSeq.current;
          const raw = event?.data?.setting_value && typeof event.data.setting_value === 'object' ? event.data.setting_value : {};
          const value = {};
          for (const [k, v] of Object.entries(raw)) {
            if (!v || typeof v !== 'object') continue;
            // Nov 22 2026: three-way spend state, mode = card | not_tapped |
            // driver_tapped. notTapped stays the derived "never deducts" flag so
            // every existing balance rule keeps working; Driver Tapped sets it true
            // too (no deduction) but is labelled and coloured apart.
            const mode = v.mode || (v.notTapped === true ? 'not_tapped' : 'card');
            if (v.notTappedAt) value[k] = { mode: 'not_tapped', notTapped: true, touchedAt: v.notTappedAt, by: v.by };else
            if (v.touchedAt || v.mode) value[k] = { mode, notTapped: mode !== 'card', touchedAt: v.touchedAt, by: v.by };
          }
          if (event?.data?.id) spendMarksRecordIdRef.current = event.data.id;
          if (seq !== spendMarksSeq.current) return;
          setManualSpendMarks(value);
          manualSpendMarksRef.current = value;
          computeCodCollectedTodayRef.current?.();
          return;
        }
        // Backend ledger-sync stamp (Oct 7 2026): squareLedgerSync changed
        // links/splits/confirmations server-side. Its entity writes are
        // service-role — no SquareLedgerEntry WS echo ever reaches this
        // page — so drop the ledger cache and reload sales from this stamp.
        if (event?.data?.setting_key === 'square_ledger_sync') {
          invalidateLedgerWindows();
          clearTimeout(ledgerTimer);
          ledgerTimer = setTimeout(() => {
            loadSalesRef.current?.(configRef.current);
            computeLocalOutstandingRef.current?.();
            computeCodCollectedTodayRef.current?.();
            computeCatalogUncollectedRef.current?.();
          }, 5000);
          return;
        }
        if (event?.data?.setting_key !== SETTING_KEY) return;
        clearTimeout(cfgTimer);
        cfgTimer = setTimeout(async () => {
          const cfg = await loadConfig().catch(() => null);
          if (cfg) await loadSalesRef.current?.(cfg);
        }, 2000);
      }));
    } catch (e) {console.error('AppSettings subscribe failed:', e);}
    try {
      unsubs.push(base44.entities.SquareLedgerEntry.subscribe(() => {
        invalidateLedgerWindows(); // windows cache is stale — force refetch inside loadSales
        clearTimeout(ledgerTimer);
        ledgerTimer = setTimeout(() => loadSalesRef.current?.(configRef.current), 5000);
      }));
    } catch (e) {console.error('Ledger subscribe failed:', e);}
    try {
      unsubs.push(base44.entities.SquareCatalogItems.subscribe(() => {
        invalidateCatalogSweep();
        clearTimeout(catalogTimer);
        catalogTimer = setTimeout(() => {computeCatalogUncollectedRef.current?.();}, 5000);
      }));
    } catch (e) {console.error('Catalog subscribe failed:', e);}
    try {
      unsubs.push(base44.entities.Delivery.subscribe((event) => {
        scheduleCodRecompute();
        // OWNER RULE (Oct 6 2026): the moment a delivery is marked Collected
        // with a Debit or Credit payment, refresh the card balances with the
        // real settled values — a short-debounce Square sync (owner tab only).
        const ed = event?.data;
        if (
        ownerCanEditRef.current &&
        String(ed?.status || '') === 'completed' &&
        Array.isArray(ed?.cod_payments) &&
        ed.cod_payments.some((pm) => ['debit', 'credit'].includes(String(pm?.type || '').toLowerCase())))
        {
          clearTimeout(cardCollectedTimer);
          cardCollectedTimer = setTimeout(() => {syncRef.current?.();}, 20000);
        }
        // Full Square re-sync on sustained activity only (protects Square API rate limits)
        // — owner-only: a driver's open tab must never fire Square API syncs.
        clearTimeout(deliveryTimer);
        deliveryTimer = setTimeout(() => {if (ownerCanEditRef.current) syncRef.current?.();}, 300000);
      }));
    } catch (e) {console.error('Delivery subscribe failed:', e);}
    // Same-device delivery edits (DeliveryForm/StopCard dispatch these) — WS echo
    // suppression blocks our own writes for 5 min, so also listen to the app events.
    const onDeliveriesUpdated = () => scheduleCodRecompute();
    const onRouteReordered = () => scheduleCodRecompute();
    window.addEventListener('deliveriesUpdated', onDeliveriesUpdated);
    window.addEventListener('routeReordered', onRouteReordered);
    return () => {
      clearTimeout(cfgTimer);clearTimeout(ledgerTimer);clearTimeout(deliveryTimer);clearTimeout(codTimer);clearTimeout(catalogTimer);clearTimeout(cardCollectedTimer);
      unsubs.forEach((u) => {try {u?.();} catch {}});
      window.removeEventListener('deliveriesUpdated', onDeliveriesUpdated);
      window.removeEventListener('routeReordered', onRouteReordered);
    };
  }, []);

  // 7-day (excluding today) required-COD average per card (drives the green/yellow/red levels)
  const loadDailyCod = useCallback(async () => {
    try {
      const [stl, weekly] = await Promise.all([
      buildStoreToLocMap(),
      computeWeeklyCodTotalsByStore()]
      );
      setWeeklyCodAvgByLoc(weeklyAvgByLocFromStores(stl, weekly));
    } catch (e) {
      console.error('weekly COD average load failed:', e);
    }
  }, []);
  loadDailyCodRef.current = loadDailyCod;

  // FEE CONSISTENCY (owner report Oct 8 2026: folder/loan fees "not constantly
  // added/subtracted" to the corresponding balances): loan remaining, folder
  // total and the card estimate all derive from `deliveryCredits`, which only
  // refreshed inside loadSales — and the WS delivery full re-sync is 5 minutes.
  // Collected-today rows (the S/F/L fee parts) updated on the 8s fast path, so
  // fees visibly appeared while the balances sat stale. The 8s COD recompute
  // now ALSO reloads delivery credits so folder/loan/card totals move with
  // every card collection.
  const creditsSeqRef = useRef(0);
  const refreshDeliveryCredits = useCallback(async () => {
    const cfg = configRef.current;
    if (!cfg?.trued_up_at) return;
    const seq = ++creditsSeqRef.current;
    const creditsMap = await loadDeliveryCardCredits(cfg, currentUser?.id || null).catch(() => null);
    if (!creditsMap || seq !== creditsSeqRef.current) return;
    setDeliveryCredits(creditsMap);
  }, [currentUser?.id]);
  const refreshDeliveryCreditsRef = useRef(refreshDeliveryCredits);
  refreshDeliveryCreditsRef.current = refreshDeliveryCredits;

  // Bank-sweep totals per location since true-up
  const payoutByLoc = useMemo(() => payoutsByLocation(payouts), [payouts]);

  // Pre-True-Up CODs flagged "already counted" (Oct 8 2026): the snapshot of
  // delivery IDs that existed at true-up time is neutralized via excludeIds so
  // the trued-up starting balance isn't re-deducted. Only CODs created or
  // collected AFTER the true-up (absent from the snapshot) keep deducting.
  const countedIdsSet = useMemo(() => new Set((config?.trued_up_counted_ids || []).map(String)), [config?.trued_up_counted_ids]);
  // Money identities counted at the last true-up (store|patient|cents). See the
  // Londonderry $29.03 report in computePendingCodDeduction: a device-local
  // duplicate of a counted COD can carry a different id, so the id snapshot
  // alone cannot keep it out of the deduction.
  const countedKeysSet = useMemo(() => new Set((config?.trued_up_counted_keys || []).map(String)), [config?.trued_up_counted_keys]);

  // Per-location math from the sale records
  const perLocationBase = useMemo(() => {
    if (!config) return [];
    // Real card withdrawals per location since true-up (loadCardPayouts
    // returns 'store_withdraw' rows with amount_cents).
    const payoutCentsByLoc = new Map();
    for (const pw of payouts || []) {
      if (!pw?.location_id) continue;
      if (!payoutCentsByLoc.has(pw.location_id)) payoutCentsByLoc.set(pw.location_id, []);
      payoutCentsByLoc.get(pw.location_id).push(Math.round(Number(pw.amount_cents || 0)));
    }
    // CARD ADJUSTMENTS (owner rule Nov 18 2026): a COD that was deducted from
    // the card estimate and then removed (COD cleared, or its delivery
    // deleted) is added back here so the balance stops reading short by that
    // exact amount. Scope mirrors credits/withdrawals: since the last true-up.
    // A reversal is only owed when the money no longer deducts anywhere: the
    // same patient + cents still sitting in a deduction list means the charge
    // is still on the card once, so crediting it back would read HIGH (owner
    // report Dec 3 2026, Diana Watamaniuk $36.63 Callingwood).
    const liveDeductKeys = liveDeductKeysByLoc(localOutstanding || codOutstandingByLoc || null);
    const adjustmentCentsByLoc = sumAdjustmentsByLoc(config, config?.trued_up_at || null, liveDeductKeys);
    // MANUAL CARD TRANSFERS (owner report Dec 2 2026): money the owner moved
    // between the cards or out of the folder. Square never exposes these, so
    // they are recorded on the config and applied here — the source card loses
    // it, the destination card gains it. Folder moves are handled in
    // folderTotal, not on a card.
    const transferCentsByLoc = sumManualTransfersByLoc(config, config?.trued_up_at || null);
    return (config.locations || []).map((loc) => {
      const adjCents = adjustmentCentsByLoc.get(String(loc.location_id)) || 0;
      const transferCents = transferCentsByLoc.get(String(loc.location_id)) || 0;
      // OWNER SPEC (Oct 7 2026) — STRICTLY DELIVERY DATA: gross/fees/loan/
      // folder/credits come from FINISHED deliveries' recorded Debit/Credit
      // cod_payments (loadDeliveryCardCredits), net of the fee rate sheet.
      // The Square-ledger sale scan (and its store-card fingerprint
      // exclusions) is retired on this page.
      const dc = deliveryCredits.get(loc.location_id) || {};
      const gross = Number(dc.gross || 0);
      const fees = Number(dc.fees || 0);
      const loan = Number(dc.loan || 0);
      const folder = Number(dc.folder || 0);
      const credits = Number(dc.credits || 0);
      const storeCardSpend = 0;
      const r2 = (x) => Math.round(x * 100) / 100;
      const codOut = localOutstanding?.[loc.location_id] || codOutstandingByLoc[loc.location_id] || null;
      // ESTIMATE-SIDE COD LIST = active uncollected items + collected-charge
      // deduction items (owner report Oct 7 2026, $53.05 Londonderry case): a
      // deducted COD KEEPS its deduction after completion — the order's goods
      // were already charged to the Square card. Only the collected net
      // (credits) comes back on top.
      // + legacyDeductItems (owner report Oct 31 2026): uncollected CODs from
      // before the current window are hidden from the lists and the Charged to
      // Card total, but they still hold their charge off the card — dropping
      // them made this estimate read too high.
      const estimateItems = [...(codOut?.items || []), ...(codOut?.deductItems || []), ...(codOut?.legacyDeductItems || [])];
      // REAL card withdrawals only (owner report Oct 7 2026): a card sale's
      // settled/net cents auto-sweep FROM the store location ONTO the card
      // ('store_topup' rows) — they ARRIVE, they never leave. Subtracting
      // them while also crediting the collection netted each sale to ~zero
      // while the real cards grew (the "way off since true-up" report). Only
      // 'store_withdraw' payouts subtract now.
      const withdrawn = (payoutCentsByLoc.get(loc.location_id) || []).reduce((sum, c) => sum + (Number(c) || 0), 0) / 100;
      // Owner rule (Oct 6-7 2026): a pre-True-Up COD stays neutral until the
      // owner explicitly clicks its badge since that True-Up; a brand-new
      // (post-True-Up) COD deducts by default and STAYS deducted after
      // collection. See computePendingCodDeduction.
      const { deductCents: pendingDeductCents, count: pendingDeductCount } = computePendingCodDeduction(estimateItems, manualSpendMarks || {}, countedIdsSet, config?.trued_up_at || null, countedKeysSet);
      // DISPLAY figure (owner report Oct 31 2026: balances correct, but "CODs
      // charged to card" read −$444 against lists that only show the current
      // window). The card estimate above keeps the FULL balance scope; this
      // line shows only the charges still listed on the page, so the number
      // matches the rows the owner can see and tap.
      // Mirrors the ROWS on this card (owner report Oct 31 2026): uncollected
      // rows wear a Card Spend pill unless marked Not Tapped, completed
      // card-collected CODs wear one too, completed cash CODs only once marked.
      const isChargedRow = (it) => {
        const id = it?.delivery_id ? String(it.delivery_id) : null;
        const mark = id ? (manualSpendMarks || {})[id] : null;
        // Same rule as the balance math: a Not Tapped mark is stale once the
        // card was actually charged after the mark (see computePendingCod
        // Deduction — Anastasia/Callingwood $97.97 report).
        const _markAt = mark?.touchedAt ? new Date(mark.touchedAt).getTime() : null;
        const _spendAt = it?.spend_at ? new Date(it.spend_at).getTime() : null;
        const _superseded = _spendAt != null && Number.isFinite(_spendAt) && (_markAt == null || !Number.isFinite(_markAt) || _spendAt >= _markAt);
        if (mark?.notTapped === true && !_superseded) return false;
        if (String(it?.status || '') === 'completed') {
          if (it?.reason === 'collected_charge') return true;
          return !!mark;
        }
        return true;
      };
      const displayItems = [...(codOut?.items || []), ...(codOut?.deductItems || []).filter((it) => it?.in_window !== false)].filter(isChargedRow);
      let displayDeductCents = 0;let displayDeductCount = 0;
      for (const it of displayItems) {
        const c = Math.round(Number(it?.amount || 0) * 100);
        if (!(c > 0)) continue;
        displayDeductCents += c;displayDeductCount += 1;
      }
      return {
        ...loc,
        saleCount: Number(dc.count || 0),
        gross: r2(gross), fees: r2(fees), loanPaid: r2(loan), folderContrib: r2(folder), netCredits: r2(credits),
        sweptOut: r2(withdrawn), // real withdrawals since true-up
        chargedToCard: 0, // payout-matching retired Oct 7: sale nets ARRIVE on the card
        chargedCount: 0,
        storeCardSpend: r2(storeCardSpend),
        // UN-SWIPED CODs DO NOT REDUCE THE BALANCE (owner rule, Oct 2 2026,
        // Londonderry $528.17 report): a COD only counts as money removed from
        // the card once its real card spend exists in the Square records (the
        // spend lands as a card sale credit and confirms the delivery).
        // Outstanding CODs stay visible as "owed, not yet swiped" and drive
        // the low-balance forecast, but do NOT subtract from the estimate.
        // BATCH bank sweeps since true-up leave the real card too (Oct 2 2026 fix)
        // Full integer-cent estimate (owner spec Oct 7 2026, "CW $10.64 vs
        // $10.65"): float dollar addition can land a cent off — sum cents,
        // divide once.
        cardEstimate: (Math.round(Number(loc.card_start || 0) * 100) + Math.round(credits * 100) - Math.round(withdrawn * 100) - pendingDeductCents + adjCents + transferCents) / 100,
        // Breakdown parts (owner report Nov 20 2026: "the cards don't match the
        // true-up values"). Exposed so the card can show its own arithmetic
        // instead of asking the owner to trust a single number.
        cardBase: r2(Number(loc.card_start || 0)),
        cardTransfers: r2(transferCents / 100),
        cardCredits: r2(credits),
        cardWithdrawn: r2(withdrawn),
        cardCodCharges: r2(pendingDeductCents / 100),
        cardAdjustments: r2(adjCents / 100),
        loanRemaining: r2(Math.max(0, Number(loc.loan_start || 0) - loan)),
        weeklyCodAvg: r2(Number(weeklyCodAvgByLoc[loc.location_id] || 0)),
        level: safeBalanceLevel((Math.round(Number(loc.card_start || 0) * 100) + Math.round(credits * 100) - Math.round(withdrawn * 100) - pendingDeductCents + adjCents) / 100, Number(weeklyCodAvgByLoc[loc.location_id] || 0)),
        pendingDeducted: r2(displayDeductCents / 100),
        pendingDeductCount: displayDeductCount,
        balanceDeduction: r2(pendingDeductCents / 100),
        codOutstanding: codOut,
        lastSaleAt: dc.lastAt || null
      };
    });
  }, [config, deliveryCredits, payoutByLoc, payouts, codOutstandingByLoc, localOutstanding, weeklyCodAvgByLoc, manualSpendMarks, countedIdsSet, countedKeysSet]);

  // OWNER REQUEST (Nov 22 2026): swipes that are live on Square but have no
  // delivery yet (Square's own pending rows + manually logged ones). Read-only probe.
  const pendingSwipeLocIds = useMemo(() => (perLocationBase || []).map((l) => l.location_id).filter(Boolean), [perLocationBase]);
  const { byLocation: pendingSwipesByLoc, loading: pendingSwipesLoading, reload: reloadPendingSwipes } =
  usePendingSwipes(pendingSwipeLocIds, ownerCanEdit);
  // Manual fallback: a store logs a swipe Square cannot see yet.
  const manualSwipes = useManualSwipes(ownerCanEdit);
  const [logSwipeCard, setLogSwipeCard] = useState(null);
  swipeRefreshRef.current = async () => {await Promise.all([reloadPendingSwipes(), manualSwipes.reload()]);};

  // PENDING SWIPES REDUCE THE CARD (owner request Nov 22 2026): a swipe that is
  // on the card but has no delivery yet is real money already gone, so the
  // card balance, its colour level and every downstream consumer (sidebar
  // badge, forecast) subtract it. It is dropped the moment a collected delivery
  // matches it (auto-clear) or it is dismissed, so it can never double-count
  // with the delivery's own COD charge.
  // DUPLICATE-SWIPE KEYS (owner report Dec 2 2026: "I have attempted to true up
  // the Londonderry card to $100.88 on three different devices multiple times
  // and every single time the balance keeps going to $29.03"). w11 stopped the
  // ROW double-showing but the balance still subtracted the swipe: $100.88 minus
  // Barb Ostashek's $71.85 pending swipe = $29.03 on every device, every
  // true-up. A pending swipe whose "MM/DD(XX)-Patient" item resolves to a COD
  // that is already listed as uncollected IS that COD — the same money — so it
  // must be dropped from the card math exactly like it is dropped from the rows.
  // DOUBLE-COUNT GUARD (owner report Dec 11 2026, Londonderry $45.42): a logged
  // swipe and the COD it belongs to must never both come off the card. Guy
  // Gravel's 45.42 was swiped on the card on Dec 8 (spend stamp 23:09) and the
  // same 45.42 was ALSO logged as an open pending swipe the next day, so the
  // card was charged twice for one collection. A logged swipe whose cents match
  // a COD already sitting in that location's deduction list is the same money:
  // it is skipped here instead of subtracting again.
  const deductedCentsByLoc = useMemo(() => {
    const out = {};
    const src = localOutstanding || codOutstandingByLoc || {};
    for (const [locId, agg] of Object.entries(src)) {
      const set = new Set();
      for (const it of [...(agg?.items || []), ...(agg?.deductItems || []), ...(agg?.legacyDeductItems || [])]) {
        const cents = Math.round(Number(it?.amount || 0) * 100);
        if (cents > 0) set.add(cents);
      }
      if (set.size) out[locId] = set;
    }
    return out;
  }, [localOutstanding, codOutstandingByLoc]);

  const listedCodKeysByLoc = useMemo(() => {
    const norm = (name, amount) => {
      const n = String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      return n ? `${n}|${Math.round(Number(amount || 0) * 100)}` : '';
    };
    const out = {};
    const src = localOutstanding || codOutstandingByLoc || {};
    for (const [locId, agg] of Object.entries(src)) {
      const set = new Set();
      for (const it of [...(agg?.items || []), ...(agg?.deductItems || []), ...(agg?.cashItems || []), ...(agg?.legacyDeductItems || [])]) {
        const k = norm(it?.patient, it?.amount);
        if (k) set.add(k);
      }
      if (set.size) out[locId] = set;
    }
    return out;
  }, [localOutstanding, codOutstandingByLoc]);

  // STORE → LOCATION MAP + COUNTED-AT-TRUE-UP MONEY IDENTITY
  // OWNER REPORT (Dec 3 2026): "there is still a stale Pending Swipe for Barb
  // Ostashek for 71.85 that should be gone but that just came back after I did a
  // true up". w11/w15 suppress a pending swipe only while its COD is still LISTED
  // as uncollected. A true-up bakes that COD into card_start and drops it from the
  // lists, so the abandoned open tab resurfaced and was deducted a SECOND time.
  // config.trued_up_counted_keys already records each counted COD's
  // store_id|patient_id|cents, so the same money can be recognised after the
  // true-up: map those cents onto the location and drop any pending swipe that
  // carries them and already existed when the true-up was taken.
  const [storeLocMap, setStoreLocMap] = useState(null);
  useEffect(() => {
    let alive = true;
    buildStoreToLocMap().then((m) => {if (alive) setStoreLocMap(m);}).catch(() => {});
    return () => {alive = false;};
  }, []);
  const countedCodCentsByLoc = useMemo(() => {
    const out = {};
    for (const k of config?.trued_up_counted_keys || []) {
      const parts = String(k || '').split('|');
      const storeId = parts[0];
      const cents = Number(parts[2]);
      if (!storeId || !Number.isFinite(cents) || !cents) continue;
      const locId = storeLocMap?.get?.(String(storeId)) || null;
      if (!locId) continue;
      (out[locId] = out[locId] || new Set()).add(Math.round(cents));
    }
    return out;
  }, [config?.trued_up_counted_keys, storeLocMap]);
  const swipeAlreadyReconciled = useCallback((locId, row) => {
    const tuRaw = config?.trued_up_at || null;
    const tu = tuRaw ? new Date(tuRaw).getTime() : null;
    // OWNER REPORT (Dec 11 2026): "when I true up the balances I need to make
    // sure the trued up balances do not rededuct the pending swipes again, they
    // were already included." They DID rededuct: this read row.created_at, but
    // PendingCardSwipe has no created_at field — Base44 stamps created_date (plus
    // the owner's own swiped_at) — so the timestamp was always NaN, branch (1)
    // never fired, and the money-identity fallback below cannot recognise a
    // manual swipe because it carries no catalog item name. Every open swipe
    // therefore deducted again on top of the balance the owner had just typed.
    const at = (() => {
      const raw = row?.created_at || row?.created_date || row?.swiped_at || null;
      if (!raw) return NaN;
      // OWNER REPORT (Dec 11 2026, second round): "true up is true up and only
      // manually entered pending swipes AFTER the true up should count". The
      // filter was there but the comparison was 7 hours out: Base44 stamps
      // created_date as UTC with NO zone marker ("2026-12-11T04:53:53.428000"),
      // and JS reads a bare date-time as LOCAL time, so a swipe logged at 04:53
      // UTC looked like 11:53 UTC in Edmonton and every one logged today came out
      // newer than a true-up taken at 07:30 UTC. Stamp it as UTC unless the string
      // already carries a zone.
      const str = String(raw).trim();
      const hasZone = /(?:z|[+-]\d{2}:?\d{2})$/i.test(str);
      const t = new Date(hasZone ? str : `${str}Z`).getTime();
      return Number.isFinite(t) ? t : NaN;
    })();
    // (1) A swipe that ALREADY EXISTED when the true-up was taken is inside the
    // real card balance the owner typed: either its COD was counted at the
    // true-up (and is therefore already baked in) or it is an abandoned open tab
    // that will never capture. Either way, deducting it now counts it twice, and
    // that is exactly how Barb Ostashek's $71.85 came back after a true-up.
    if (tu != null && Number.isFinite(at)) return at <= tu;
    // (2) No timestamp: fall back to the money identity the true-up recorded
    // (store|patient|cents) so the same money is still recognised.
    const set = countedCodCentsByLoc[String(locId)];
    if (!set || !set.size) return false;
    if (!set.has(Math.round(Number(row?.amount_cents || 0)))) return false;
    if (tu == null) return true;
    const parsed = parseCatalogItemName(row?.item_name);
    const day = parsed ? catalogDateFromName(parsed, edmontonBusinessDayKey(new Date())) : null;
    return day ? day <= edmontonBusinessDayKey(new Date(tu)) : false;
  }, [countedCodCentsByLoc, config?.trued_up_at]);

  const perLocation = useMemo(() => {
    if (!perLocationBase) return perLocationBase;
    const normKey = (name, amount) => {
      const n = String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      return n ? `${n}|${Math.round(Number(amount || 0) * 100)}` : '';
    };
    return perLocationBase.map((loc) => {
      const listed = listedCodKeysByLoc[loc.location_id];
      const sqCents = (pendingSwipesByLoc?.[loc.location_id] || []).
      filter((r) => {
        // Money the last true-up already reconciled is never a pending swipe.
        if (swipeAlreadyReconciled(loc.location_id, r)) return false;
        if (!listed || !listed.size) return true;
        const parsed = parseCatalogItemName(r?.item_name);
        const k = normKey(parsed?.patientName || r?.item_name, Number(r?.amount_cents || 0) / 100);
        return !(k && listed.has(k));
      }).
      reduce((sum, r) => sum + Math.round(Number(r.amount_cents || 0)), 0);
      const deductedCents = deductedCentsByLoc[loc.location_id];
      const manCents = (manualSwipes.rows || []).
      filter((r) => String(r.location_id || '') === String(loc.location_id))
      // OWNER REPORT (Dec 11 2026, Londonderry saved 60.99 instead of 125.47):
      // the true-up guard above was wired to the auto-detected Square swipes
      // only, so the owner's own logged swipes were summed with no date test at
      // all and came off the balance he had just typed — 125.47 minus his two
      // open rows, 45.42 and 19.06, is exactly 60.99. Anything logged at or
      // before the true-up is already inside the typed balance.
      .filter((r) => !swipeAlreadyReconciled(loc.location_id, r)).
      filter((r) => {
        const cents = Math.round(Number(r.amount_cents || 0));
        // Same money as a COD already deducting here: never charge the card twice.
        if (cents > 0 && deductedCents && deductedCents.has(cents)) return false;
        return true;
      }).
      reduce((sum, r) => sum + Math.round(Number(r.amount_cents || 0)), 0);
      const cents = sqCents + manCents;
      if (!cents) return { ...loc, pendingSwipeCents: 0 };
      const next = Math.round(Number(loc.cardEstimate || 0) * 100) - cents;
      return {
        ...loc,
        pendingSwipeCents: cents,
        cardEstimate: next / 100,
        level: safeBalanceLevel(next / 100, Number(loc.weeklyCodAvg || 0))
      };
    });
  }, [perLocationBase, pendingSwipesByLoc, manualSwipes.rows, listedCodKeysByLoc, deductedCentsByLoc, swipeAlreadyReconciled]);

  // Auto-clear: a logged swipe disappears as soon as an EXACT COD delivery for
  // the same card exists, collected or not (owner rules Nov 22 2026 and
  // Dec 4 2026).
  useEffect(() => {
    if (!ownerCanEdit || !manualSwipes.rows.length) return;
    // OWNER REPORT (Nov 26 2026): "I add a second swipe log item and it appears
    // then disappears." Two logged swipes of the same amount were both cleared by
    // the SAME collected delivery, so the second one vanished the moment it was
    // saved. One collection can only satisfy one swipe: a delivery claimed by one
    // row is not offered to the next.
    // OWNER CORRECTION (Nov 26 2026): "the logs are there, they are just not
    // showing on the cards because they are getting set to cleared instead of
    // open." A logged swipe was being matched against collections that already
    // existed BEFORE it was logged, so it cleared the instant it saved. A swipe
    // may only be cleared by a collection that happened AFTER it was logged.
    const claimedDeliveryIds = new Set();
    const loggedMs = (swipe) => {
      const raw = swipe?.created_date || swipe?.swiped_at || null;
      const ms = raw ? new Date(raw).getTime() : NaN;
      return Number.isFinite(ms) ? ms : null;
    };
    const collectedMs = (row) => {
      const raw = row?.collected_at || row?.collectedAt || row?.actual_delivery_time ||
      row?.updated_date || row?.created_date || null;
      const ms = raw ? new Date(raw).getTime() : NaN;
      return Number.isFinite(ms) ? ms : null;
    };
    for (const swipe of manualSwipes.rows) {
      const collected = codCollectedTodayByLoc?.[swipe.location_id] || [];
      const cents = Math.round(Number(swipe.amount_cents || 0));
      const swipeMs = loggedMs(swipe);
      const hit = collected.find((r) => r?.delivery_id &&
      !claimedDeliveryIds.has(String(r.delivery_id)) &&
      Math.abs(Math.round(Number(r.amount || 0) * 100) - cents) <= 1
      // Only a collection newer than the log itself can satisfy it. With no
      // usable timestamps the log stays open (owner rule: it must be visible).
      && swipeMs != null && collectedMs(r) != null && collectedMs(r) > swipeMs);
      let matchId = hit?.delivery_id ? String(hit.delivery_id) : null;
      let matchMeta = hit ? { patientName: hit.patientName, storeAbbrev: hit.storeAbbrev } : null;
      // OWNER REQUEST (Dec 4 2026): an EXACT COD delivery arriving on that card
      // retires the logged swipe, even when nothing has been collected yet. The
      // delivery must be at least as new as the log (1 h of slack for clock
      // skew), because a delivery that already existed when the swipe was logged
      // is the Nov 26 instant-clear bug: it would flip the row to cleared the
      // second it saved and quietly raise the card.
      if (!matchId && swipeMs != null) {
        const floor = swipeMs - 3600000;
        const pool = codSwipeMatchByLoc?.[swipe.location_id] || [];
        const m = pool.find((r) => r?.delivery_id &&
        !claimedDeliveryIds.has(String(r.delivery_id)) &&
        r.cents === cents &&
        r.createdMs >= floor);
        if (m) {
          matchId = String(m.delivery_id);
          matchMeta = m;
        }
      }
      if (matchId) {
        claimedDeliveryIds.add(matchId);
        // The swipe stops being "missing": it now names the delivery that
        // answered it, so the row reads patient + store badge for the rest of
        // the business day (owner request Dec 4 2026).
        const patch = {};
        const patientName = String(matchMeta?.patientName || '').trim();
        const storeAbbrev = String(matchMeta?.storeAbbrev || '').trim();
        if (patientName) patch.note = patientName;
        if (storeAbbrev) patch.store_name = storeAbbrev;
        if (matchMeta?.storeId) patch.store_id = matchMeta.storeId;
        manualSwipes.close(swipe.id, 'matched', matchId, patch);
      }
    }
  }, [ownerCanEdit, manualSwipes.rows, manualSwipes.close, codCollectedTodayByLoc, codSwipeMatchByLoc]);


  // ── PAGE-TRUTH PUBLISH (owner fix Oct 20 2026) ───────────────────────────
  // The sidebar Card-Balances badge reads the shared snapshot, whose compute
  // pipeline is duty-gated (no computes at night / rate-limit degradation), so
  // the badge kept serving hours-old numbers ($9) while this page's fresh math
  // (evening collections baked into deliveryCredits) showed $280.36. This page
  // is the value the owner watches and trusts — publish its computed summary
  // into the shared pipeline: local store (badge updates instantly here),
  // IDB mirror, and the shared snapshot for every other device.
  // OWNER/ADMIN ONLY (drivers view their own cards; only the owner's page is
  // the trusted compute), throttled to one publish per 60s with a trailing
  // publish so the LAST state always lands.
  const pagePublishLastRef = useRef(0);
  const pagePublishTimerRef = useRef(null);
  const pagePublishDataRef = useRef(null);
  const runPagePublish = useCallback(() => {
    const snap = pagePublishDataRef.current;
    if (!snap || !snap.byLocId || snap.byLocId.size === 0) return;
    pagePublishLastRef.current = Date.now();
    publishFromBalancesPage(snap, { userId: currentUser?.id || null, userName: currentUser?.full_name || 'Square Balances page' }).catch(() => {});
  }, [currentUser?.id, currentUser?.full_name]);
  useEffect(() => {
    if (!ownerCanEdit || !config || !perLocation || perLocation.length === 0) return;
    const byLocId = new Map(perLocation.map((p) => [p.location_id, {
      name: p.name || p.location_id,
      cardEstimate: p.cardEstimate,
      loanRemaining: p.loanRemaining,
      codAvg: p.weeklyCodAvg || 0,
      sweptOut: p.sweptOut || 0,
      chargedToCard: 0, chargedCount: 0,
      pendingDeducted: p.pendingDeducted || 0,
      pendingDeductCount: p.pendingDeductCount || 0,
      storeCardSpend: p.storeCardSpend || 0,
      level: p.level
    }]));
    const codOutstandingDetailed = {};
    for (const loc of config.locations || []) {
      const out = localOutstanding?.[loc.location_id] || codOutstandingByLoc?.[loc.location_id] || null;
      if (out) codOutstandingDetailed[loc.location_id] = out;
    }
    pagePublishDataRef.current = {
      byLocId,
      deliveryCredits, payouts, codOutstandingDetailed,
      config, configRecordId,
      weeklyByLoc: weeklyCodAvgByLoc
    };
    const now = Date.now();
    const since = now - pagePublishLastRef.current;
    if (since >= 60_000) {runPagePublish();return;}
    if (pagePublishTimerRef.current) return;
    pagePublishTimerRef.current = setTimeout(() => {
      pagePublishTimerRef.current = null;
      if (Date.now() - pagePublishLastRef.current >= 60_000) runPagePublish();
    }, 60_000 - since + 250);
  }, [ownerCanEdit, config, perLocation, deliveryCredits, payouts, codOutstandingByLoc, localOutstanding, weeklyCodAvgByLoc, configRecordId, runPagePublish, codCollectedTodayByLoc, catalogUncollectedByLoc]);
  useEffect(() => () => {if (pagePublishTimerRef.current) clearTimeout(pagePublishTimerRef.current);}, []);

  // SINGLE folder total — the 2% flows from every card's sales into ONE folder
  const folderTotal = useMemo(() => {
    if (!config) return 0;
    // STRICTLY DELIVERY DATA (Oct 7 2026): the folder accrues from finished
    // deliveries' Debit/Credit card payments — loadDeliveryCardCredits already
    // applied folder% per payment. No ledger rows involved.
    let total = Number(config.folder_start || 0);
    for (const dc of deliveryCredits.values()) total += Number(dc.folder || 0);
    // Folder moves the owner made himself (Folder -> card, card -> Folder).
    const folderCents = sumManualTransfersByLoc(config, config?.trued_up_at || null).get(FOLDER_KEY) || 0;
    total += folderCents / 100;
    return Math.round(total * 100) / 100;
  }, [config, deliveryCredits]);

  // ── MANUAL CARD TRANSFERS (owner report Dec 2 2026) ───────────────────────
  // Square never exposes Square Card / folder moves, so the owner records them
  // here and they apply to the current true-up window (source card −, destination
  // card +, Folder either way). Without this the estimate threw his transfers
  // away on every settlement.
  const [transferDraft, setTransferDraft] = useState({ from: '', to: '', amount: '' });
  // OWNER SPEC (Dec 4 2026): the Card Transfers panel is a disclosure that starts
  // collapsed, so the page opens on the money and the ledger stays one tap away.
  const [transfersOpen, setTransfersOpen] = useState(false);
  // INACTIVE SQUARE LOCATIONS (owner request Dec 18 2026: "even though I deactivated
  // a few of the Square location cards, is there still a way to pull the data for
  // those cards(locations) for the Fees by day and Fees by Month"). A deactivated card
  // has no store card on this page, so its Square history would be invisible: the Fees
  // dialogs get these as extra, clearly-marked options in their store selector.
  const [inactiveFeeLocations, setInactiveFeeLocations] = useState([]);
  useEffect(() => {
    let alive = true;
    (async () => {
      const rows = await base44.entities.SquareLocationConfig.list('name', 200).catch(() => []);
      if (!alive) return;
      const activeIds = new Set((config?.locations || []).map((l) => String(l.location_id)));
      const seen = new Set();
      const extra = [];
      for (const c of rows || []) {
        const id = String(c?.square_location_id || '');
        if (!id || seen.has(id) || activeIds.has(id)) continue;
        if (String(c?.status || 'active') === 'active') continue;
        // Sharuks Card (L34HYW445DXY5) is a funding card, not a store: owner
        // request Dec 18 2026 ("we can remove the Sharuks Card ... don't need that
        // card here"), so it never gets a Fees checkbox.
        if (id === 'L34HYW445DXY5') continue;
        seen.add(id);
        extra.push({ location_id: id, name: c.name || id, inactive: true });
      }
      setInactiveFeeLocations(extra);
    })();
    return () => { alive = false; };
  }, [config]);
  const [savingTransfer, setSavingTransfer] = useState(false);
  const manualTransfers = useMemo(() => manualTransfersSince(config, config?.trued_up_at || null), [config]);
  // OWNER REQUEST (Dec 2 2026): no separate panel — the moves he makes are listed
  // in with the rest of the Card Transfers, in time order, so one list tells the
  // whole story of what moved since the true-up.
  const transferFeed = useMemo(() => {
    const rows = (topups || []).map((t) => ({ ...t, manual: false }));
    (manualTransfers || []).forEach((t) => rows.push({
      id: t.id,
      manual: true,
      occurred_at: t.at,
      amount: Number(t.amount_cents || 0) / 100,
      fromLoc: t.from,
      toLoc: t.to
    }));
    return rows.sort((a, b) => new Date(b.occurred_at || 0) - new Date(a.occurred_at || 0));
  }, [topups, manualTransfers]);
  const locationOptions = useMemo(() => [
  { id: FOLDER_KEY, name: 'Folder' },
  ...(config?.locations || []).map((l) => ({ id: String(l.location_id), name: l.name || l.location_id }))],
  [config]);
  const locNameOf = useCallback((id) => {
    if (String(id) === FOLDER_KEY) return 'Folder';
    return (config?.locations || []).find((l) => String(l.location_id) === String(id))?.name || String(id || '');
  }, [config]);
  const saveManualTransfer = useCallback(async () => {
    const amount = Number(String(transferDraft.amount || '').replace(/[^0-9.]/g, ''));
    if (!transferDraft.from || !transferDraft.to || transferDraft.from === transferDraft.to || !(amount > 0)) return;
    setSavingTransfer(true);
    try {
      const res = await addManualTransfer({
        from: transferDraft.from,
        to: transferDraft.to,
        amountCents: Math.round(amount * 100),
        byName: currentUser?.full_name || currentUser?.user_name || null
      });
      if (!res.ok) {toast.error('Could not record that transfer');return;}
      setTransferDraft({ from: '', to: '', amount: '' });
      await loadConfig(true);
      toast.success('Transfer recorded');
    } finally {
      setSavingTransfer(false);
    }
  }, [transferDraft, currentUser, loadConfig]);
  const removeManualTransfer = useCallback(async (id) => {
    const res = await deleteManualTransfer(id);
    if (!res.ok) {toast.error('Could not remove that transfer');return;}
    await loadConfig(true);
  }, [loadConfig]);

  // FRESH SERVER READ FOR TRUE-UP (owner report Nov 20 2026: "in the past if I
  // left a field blank it would update it to some older stale value"). The
  // dialog and the save both used this device's in-memory config as the base,
  // so a blank field wrote back whatever THIS device last loaded — an older
  // value than the server's (another device's true-up, or the 60s settings
  // cache). Read the AppSettings row fresh and use it as the base instead.
  const readFreshBalanceConfig = useCallback(async () => {
    try {
      const rows = await getFreshAppSettingRows(SETTING_KEY);
      const rec = (rows || []).filter(Boolean).
      sort((a, b) => String(b?.updated_date || '').localeCompare(String(a?.updated_date || '')))[0];
      const value = rec?.setting_value?.locations?.length ? rec.setting_value : null;
      return { value, recordId: rec?.id || null };
    } catch {
      return { value: null, recordId: null };
    }
  }, []);

  const startTrueUp = async () => {
    const fresh = await readFreshBalanceConfig();
    const base = fresh.value || config;
    if (fresh.value) {
      setConfig(fresh.value);
      if (fresh.recordId) setConfigRecordId(fresh.recordId);
    }
    const draft = {};
    (base?.locations || []).forEach((loc) => {
      // loan_rate stays blank in the dialog — the placeholder shows the
      // existing rate as a percent (17.25); blank keeps the stored fraction.
      draft[loc.location_id] = { card: '', loan: '', loan_rate: '' };
    });
    draft.__folder = '';
    setTrueUpDraft(draft);
    setShowTrueUp(true);
  };

  const startTopUp = () => {
    const draft = {};
    (config?.locations || []).forEach((loc) => {draft[loc.location_id] = '';});
    setTopUpDraft(draft);
    setShowTopUp(true);
  };

  // Funds transfer: subtract from the source card's start, add to the target
  // card's start. Same mechanism as Top-Up (adjusts card_start, does NOT reset
  // the tracking window) — it's money moving between cards, not a reconciliation.
  const openTransfer = (loc) => {
    setTransferFromLoc(loc);
    setTransferAmount('');
    setTransferToLocId('');
  };

  const saveTransfer = async () => {
    if (!config || !transferFromLoc) return;
    const amt = parseFloat(transferAmount);
    if (!Number.isFinite(amt) || amt <= 0) {toast.error('Enter a transfer amount greater than 0');return;}
    if (!transferToLocId) {toast.error('Pick a destination card');return;}
    if (transferToLocId === transferFromLoc.location_id) {toast.error('Destination must be a different card');return;}
    // FRESH BASE (owner report Nov 20 2026): a stale cached card_start must not
    // be written back when moving money between cards.
    const fresh = await readFreshBalanceConfig();
    const base = fresh.value || config;
    const targetRecordId = fresh.recordId || configRecordId;
    const locations = (base.locations || []).map((loc) => {
      if (loc.location_id === transferFromLoc.location_id) return { ...loc, card_start: Number(loc.card_start || 0) - amt };
      if (loc.location_id === transferToLocId) return { ...loc, card_start: Number(loc.card_start || 0) + amt };
      return loc;
    });
    setIsSaving(true);
    try {
      const newConfig = { ...base, locations };
      if (targetRecordId) {
        await base44.entities.AppSettings.update(targetRecordId, { setting_value: newConfig });
      } else {
        const created = await base44.entities.AppSettings.create({ setting_key: SETTING_KEY, setting_value: newConfig, description: 'Square card/loan/folder balance tracker config' });
        setConfigRecordId(created?.id || null);
      }
      setConfig(newConfig);
      const toName = (base.locations || []).find((l) => l.location_id === transferToLocId)?.name || transferToLocId;
      toast.success(`Transferred ${fmtMoney(amt)} from ${transferFromLoc.name || transferFromLoc.location_id} to ${toName}`);
      setTransferFromLoc(null);
    } catch (err) {
      console.error('funds transfer failed:', err);
      toast.error('Could not save the transfer');
    } finally {
      setIsSaving(false);
    }
  };

  // Folder transfer: subtract from the single shared folder total
  // (folder_start in the config), add onto the chosen card's card_start.
  // Same window-preserving mechanism as card-to-card. One-way only:
  // folder → card. There is no card → folder path and never will be.
  const saveFolderTransfer = async () => {
    if (!config) return;
    const amt = parseFloat(folderTransferAmount);
    if (!Number.isFinite(amt) || amt <= 0) {toast.error('Enter a transfer amount greater than 0');return;}
    if (!folderTransferToLocId) {toast.error('Pick a destination card');return;}
    if (amt > folderTotal + 0.001) {toast.error(`Amount exceeds the folder total (${fmtMoney(folderTotal)})`);return;}
    // FRESH BASE (owner report Nov 20 2026): same stale-cache rule as the other
    // money moves — only the two numbers this action touches change.
    const fresh = await readFreshBalanceConfig();
    const base = fresh.value || config;
    const targetRecordId = fresh.recordId || configRecordId;
    const locations = (base.locations || []).map((loc) =>
    loc.location_id === folderTransferToLocId ?
    { ...loc, card_start: Number(loc.card_start || 0) + amt } :
    loc
    );
    const newConfig = {
      ...base,
      folder_start: Number(base.folder_start || 0) - amt,
      locations
    };
    setIsSaving(true);
    try {
      if (targetRecordId) {
        await base44.entities.AppSettings.update(targetRecordId, { setting_value: newConfig });
      } else {
        const created = await base44.entities.AppSettings.create({ setting_key: SETTING_KEY, setting_value: newConfig, description: 'Square card/loan/folder balance tracker config' });
        setConfigRecordId(created?.id || null);
      }
      setConfig(newConfig);
      const toName = (base.locations || []).find((l) => l.location_id === folderTransferToLocId)?.name || folderTransferToLocId;
      toast.success(`Transferred ${fmtMoney(amt)} from Folder to ${toName}`);
      setFolderTransferOpen(false);
    } catch (err) {
      console.error('folder transfer failed:', err);
      toast.error('Could not save the folder transfer');
    } finally {
      setIsSaving(false);
    }
  };

  // Apply ONE detected Square top-up to the config exactly as the Top Up button
  // would (owner spec Nov 16 2026). Square already gives the REAL fee, loan and
  // folder amounts on the payout, so those win over the rate-sheet estimate.
  // Idempotent: the source payment id is recorded in config.applied_topups, and
  // the config is re-read from the server first so two devices cannot both apply.
  const autoApplyingRef = useRef(false);
  const autoApplyDetectedTopUps = useCallback(async (rows) => {
    if (!ownerCanEdit || autoApplyingRef.current) return;
    const candidates = (rows || []).filter((t) =>
    t.sale_class === 'top_up' && t.source_payment_id && t.card_location_id && Number(t.amount) > 0);
    if (candidates.length === 0) return;
    autoApplyingRef.current = true;
    try {
      const recs = await base44.entities.AppSettings.filter({ setting_key: SETTING_KEY }).catch(() => []);
      const rec = recs && recs[0];
      if (!rec?.id || !rec.setting_value) return;
      const cfg = rec.setting_value;
      const applied = new Set((cfg.applied_topups || []).map((a) => String(a.payment_id)));
      const trueUpMs = new Date(cfg.trued_up_at || 0).getTime();
      const fresh = candidates.filter((t) =>
      !applied.has(String(t.source_payment_id)) &&
      new Date(t.occurred_at || 0).getTime() >= trueUpMs);
      if (fresh.length === 0) return;
      const folderRate = Number.isFinite(Number(cfg.folder_rate)) ? Number(cfg.folder_rate) : DEFAULT_FOLDER_RATE;
      let folderAddC = 0;
      const appliedNow = [];
      const locations = (cfg.locations || []).map((loc) => ({ ...loc }));
      for (const t of fresh) {
        const loc = locations.find((l) => String(l.location_id) === String(t.card_location_id));
        if (!loc) continue;
        const grossC = Math.round(Number(t.gross || 0) * 100) || Math.round(Number(t.amount) * 100);
        const feeC = t.fee_cents != null ? Math.round(t.fee_cents) : estimateCardFeeCents(grossC, 'credit');
        const loanC = t.loan_cents != null ? Math.round(t.loan_cents) : Math.round(grossC * (Number(loc.loan_rate) || 0));
        const folderC = t.folder_cents != null ? Math.round(t.folder_cents) : folderCentsFor(grossC, folderRate);
        const netC = t.fee_cents != null || t.loan_cents != null || t.folder_cents != null ?
        Math.round(Number(t.amount) * 100) : Math.max(0, grossC - feeC - loanC - folderC);
        loc.card_start = (Math.round(Number(loc.card_start || 0) * 100) + netC) / 100;
        loc.loan_start = Math.max(0, Math.round(Number(loc.loan_start || 0) * 100) - loanC) / 100;
        folderAddC += folderC;
        appliedNow.push({ payment_id: String(t.source_payment_id), square_id: t.square_id, location_id: loc.location_id, gross: grossC / 100, net: netC / 100, fee: feeC / 100, loan: loanC / 100, folder: folderC / 100, applied_at: new Date().toISOString(), source: 'auto-sync' });
      }
      if (appliedNow.length === 0) return;
      const newConfig = {
        ...cfg,
        locations,
        folder_start: (Math.round(Number(cfg.folder_start || 0) * 100) + folderAddC) / 100,
        applied_topups: [...(cfg.applied_topups || []), ...appliedNow].slice(-200)
      };
      await base44.entities.AppSettings.update(rec.id, { setting_value: newConfig });
      setConfig(newConfig);
      const totalGross = appliedNow.reduce((a, x) => a + x.gross, 0);
      toast.success(`Top-up detected in Square: ${fmtMoney(totalGross)} applied (${appliedNow.map((x) => `+${fmtMoney(x.net)}`).join(', ')} to card)`);
    } catch (err) {
      console.error('auto top-up apply failed:', err);
    } finally {
      autoApplyingRef.current = false;
    }
  }, [ownerCanEdit]);
  autoApplyDetectedTopUpsRef.current = autoApplyDetectedTopUps;

  // ── TOP-UP = SQUARE COLLECTION (owner spec Nov 16 2026) ───────────────────
  // "the top up option acts like a square collection: if I top up one of the store
  // cards with $100 it registers that 100 was topped up but it ducks the fees, the
  // square loan and the folder fees from that $100 and deposits the rest as the top
  // up to that card, and also adjusts the square loan and folder savings."
  //
  // So a top-up is split exactly like a card sale:
  //   fee     = credit rate sheet on the gross (estimateCardFeeCents)
  //   loan    = loan_rate x gross, rounded to the cent
  //   folder  = folder_rate x gross, rounded DOWN to the cent (Square truncates)
  //   net     = gross - fee - loan - folder  -> card_start
  //   loan_start drops by the loan portion (the loan was repaid with this money)
  //   folder_start rises by the folder portion (savings set aside)
  // A NEGATIVE typed amount is still a plain manual deduction (no fee on money
  // leaving the card), so corrections behave as before. The tracking window is
  // NOT reset - this adds money, it is not a true-up.
  const saveTopUp = async () => {
    if (!config) return;
    // FRESH BASE (owner report Nov 20 2026): never add to this device's cached
    // copy — a stale card_start/loan_start rewound the balances.
    const fresh = await readFreshBalanceConfig();
    const base = fresh.value || config;
    const targetRecordId = fresh.recordId || configRecordId;
    const folderRate = Number.isFinite(Number(base.folder_rate)) ? Number(base.folder_rate) : DEFAULT_FOLDER_RATE;
    const totals = { grossC: 0, feeC: 0, loanC: 0, folderC: 0, netC: 0, deductedC: 0 };
    const locations = (base.locations || []).map((loc) => {
      const typed = signedCentsValue(topUpDraft[loc.location_id]);
      const amtC = Math.round((Number(typed) || 0) * 100);
      if (!Number.isFinite(amtC) || amtC === 0) return loc;
      if (amtC < 0) {
        totals.deductedC += amtC;
        return { ...loc, card_start: Number(loc.card_start || 0) + amtC / 100 };
      }
      const loanRate = Number(loc.loan_rate) || 0;
      const feeC = estimateCardFeeCents(amtC, 'credit');
      const loanC = Math.round(amtC * loanRate);
      const folderC = folderCentsFor(amtC, folderRate);
      const netC = Math.max(0, amtC - feeC - loanC - folderC);
      totals.grossC += amtC;
      totals.feeC += feeC;
      totals.loanC += loanC;
      totals.folderC += folderC;
      totals.netC += netC;
      const nextLoan = Math.max(0, Math.round(Number(loc.loan_start || 0) * 100) - loanC) / 100;
      return {
        ...loc,
        card_start: (Math.round(Number(loc.card_start || 0) * 100) + netC) / 100,
        loan_start: nextLoan
      };
    });
    const nextFolderStart = (Math.round(Number(base.folder_start || 0) * 100) + totals.folderC) / 100;
    setIsSaving(true);
    try {
      const newConfig = { ...base, folder_start: nextFolderStart, locations };
      if (targetRecordId) {
        await base44.entities.AppSettings.update(targetRecordId, { setting_value: newConfig });
      } else {
        const created = await base44.entities.AppSettings.create({ setting_key: SETTING_KEY, setting_value: newConfig, description: 'Square card/loan/folder balance tracking' });
        setConfigRecordId(created?.id || null);
      }
      setConfig(newConfig);
      setShowTopUp(false);
      const hasCollection = totals.grossC > 0;
      const hasDeduction = totals.deductedC < 0;
      if (!hasCollection && !hasDeduction) {
        toast.success('No amounts entered — nothing changed');
        return;
      }
      const parts = [];
      if (hasCollection) {
        parts.push(`+${fmtMoney(totals.netC / 100)} to cards`);
        parts.push(`fees ${fmtMoney(totals.feeC / 100)}`);
        if (totals.loanC > 0) parts.push(`loan ${fmtMoney(totals.loanC / 100)}`);
        parts.push(`folder ${fmtMoney(totals.folderC / 100)}`);
      }
      if (hasDeduction) parts.push(`${fmtMoney(totals.deductedC / 100)} deducted`);
      toast.success(
        hasCollection ?
        `Collected ${fmtMoney(totals.grossC / 100)}: ${parts.join(' · ')}` :
        `Deducted ${fmtMoney(Math.abs(totals.deductedC) / 100)} from cards`
      );
    } catch (err) {
      console.error('top-up save failed:', err);
      toast.error('Could not save the top-up');
    } finally {
      setIsSaving(false);
    }
  };

  // ── True-Up field formatting (owner spec Oct 8 2026) ──
  // Auto-decimal exactly like the COD amount-to-collect input: digits only,
  // typed digits are CENTS ("1234" → $12.34, "5" → 0.05 for a loan rate),
  // display always shows 2 decimals while typing. Clearing a field returns
  // it to blank (keeps the existing value on save).
  const trueUpCentsValue = (raw) => {
    const cleaned = String(raw).replace(/\D/g, '');
    if (!cleaned) return '';
    return (parseInt(cleaned, 10) || 0) / 100;
  };
  const fmtTrueUpField = (v) => {
    if (v === '' || v === undefined || v === null) return '';
    const n = Number(v);
    if (!Number.isFinite(n)) return '';
    return n.toFixed(2);
  };

  // ── Signed cents fields for Top Up / Adjust (owner request Oct 29 2026) ──
  // Same "typed digits are cents" convention as True-Up, but a leading minus is
  // KEPT so a card balance can be DEDUCTED (e.g. -5.93). The old path ran every
  // keystroke through trueUpCentsValue, whose String.replace(/\D/g, '') threw the
  // minus away, so negatives were impossible. Draft values are now the raw typed
  // string ('', '-', '-593'), so the '-' shows while typing and the number is only
  // computed on save.
  const parseSignedCentsRaw = (raw) => {
    const str = String(raw ?? '').trim();
    const negative = str.startsWith('-');
    const digits = str.replace(/\D/g, '');
    return { negative, digits };
  };
  const signedCentsRaw = (raw) => {
    const { negative, digits } = parseSignedCentsRaw(raw);
    if (!digits) return negative ? '-' : '';
    return (negative ? '-' : '') + digits;
  };
  const signedCentsValue = (raw) => {
    const { negative, digits } = parseSignedCentsRaw(raw);
    if (!digits) return null;
    const value = (parseInt(digits, 10) || 0) / 100;
    return negative ? -value : value;
  };
  const fmtSignedCentsField = (raw) => {
    const { negative, digits } = parseSignedCentsRaw(raw);
    if (!digits) return negative ? '-' : '';
    const value = (parseInt(digits, 10) || 0) / 100;
    return (negative ? -value : value).toFixed(2);
  };
  // True-Up edited-field highlight (owner spec Oct 21 2026): green border +
  // tint on any field carrying a NEW value (blank = keeps existing → no
  // highlight). 0 is a legitimate edit.
  const trueUpEdited = (v) => v !== '' && v !== undefined && v !== null && Number.isFinite(Number(v));
  const trueUpEditedCls = (v) => trueUpEdited(v) ? ' border-emerald-500 bg-emerald-50 dark:border-emerald-400 dark:bg-emerald-900/40' : '';
  const setTrueUpCentsField = (locId, field, raw) => {
    setTrueUpDraft((d) => ({ ...d, [locId]: { ...(d[locId] || {}), [field]: trueUpCentsValue(raw) } }));
  };

  // DIM PLACEHOLDERS = THE CURRENT TRACKED NUMBERS (owner report Nov 20 2026:
  // "the values that are dimmed aren't matching the current values ... they are
  // a lot of times stale"). They used to show the stored true-up BASELINE
  // (card_start / loan_start from the last true-up), which drifts away from the
  // live card estimate within a day. Now they show what the cards show.
  const trueUpCurrentValue = useCallback((locationId, field) => {
    const live = (perLocation || []).find((l) => l.location_id === locationId);
    const stored = (config?.locations || []).find((l) => l.location_id === locationId);
    if (field === 'card') return Number(live?.cardEstimate ?? stored?.card_start ?? 0);
    if (field === 'loan') return Number(live?.loanRemaining ?? stored?.loan_start ?? 0);
    return 0;
  }, [perLocation, config]);

  const saveTrueUp = async () => {
    if (!config) return;
    // ONLY ENTERED FIELDS CHANGE (owner rule Nov 20 2026): blank = keep the
    // CURRENT server value, never this device's cached copy.
    const fresh = await readFreshBalanceConfig();
    const base = fresh.value || config;
    const baseById = new Map((base?.locations || []).map((l) => [l.location_id, l]));
    (config.locations || []).forEach((l) => {if (!baseById.has(l.location_id)) baseById.set(l.location_id, l);});
    const locations = [...baseById.values()].map((loc) => {
      const d = trueUpDraft[loc.location_id] || {};
      const card = parseFloat(d.card);
      const loan = parseFloat(d.loan);
      const rate = parseFloat(d.loan_rate);
      // UNTOUCHED STORES HOLD THE NUMBER THE DIALOG SHOWED (owner report Dec 18
      // 2026: "if I only change 1 item on the True up dialogue there are still
      // times where the other totals change to some other value when I click the
      // Save True up button. Items without values entered should not get touched
      // or update on the True-Up: enter the CURRENT real numbers from each Square
      // dashboard"). trued_up_at is ONE window shared by every card, so saving
      // re-based every store's tracking window while an untouched store fell back
      // to its OLD card_start — its total snapped back to the previous true-up's
      // number and silently dropped everything that happened since. An untouched
      // store now takes the exact dimmed value the dialog displayed for it (the
      // live card estimate / loan remaining), so its total is identical before
      // and after the save and only the fields he typed can move.
      const live = (perLocation || []).find((l) => l.location_id === loc.location_id) || null;
      const liveCard = live && Number.isFinite(Number(live.cardEstimate)) ? Number(live.cardEstimate) : null;
      const liveLoan = live && Number.isFinite(Number(live.loanRemaining)) ? Number(live.loanRemaining) : null;
      // OWNER SPEC (Oct 8 2026): the dialog shows/accepts the loan rate as a
      // PERCENT with 2 decimals (e.g. 17.25) — storage stays a fraction (0.1725).
      return {
        ...loc,
        card_start: Number.isFinite(card) ? card : (liveCard != null ? liveCard : loc.card_start),
        loan_start: Number.isFinite(loan) ? loan : (liveLoan != null ? liveLoan : loc.loan_start),
        loan_rate: Number.isFinite(rate) ? rate / 100 : loc.loan_rate
      };
    });
    const folderVal = parseFloat(trueUpDraft.__folder);
    const baseFolderStart = Number(base?.folder_start ?? config.folder_start ?? 0);
    // Same rule for the Folder card: a blank field keeps the number the dialog
    // showed (the live folder total), never the previous baseline.
    const folderStart = Number.isFinite(folderVal) ? folderVal
      : (Number.isFinite(Number(folderTotal)) ? Number(folderTotal) : baseFolderStart);
    // FLAG PRE-EXISTING CODs AS "ALREADY COUNTED" (owner rule, Oct 8 2026): the
    // true-up value is the REAL card balance right now, so every COD already in
    // the system (pending / in_transit / en_route, plus completed charges still
    // deducting, plus anything collected today) is already baked into that
    // number — none of them should add to or subtract from the trued-up
    // starting point. We snapshot their delivery IDs here and store them on the
    // config; computePendingCodDeduction then treats every one of them as
    // neutral (excludeIds). Only CODs created (added as Pending) or collected
    // AFTER this true-up — which are NOT in this snapshot — keep affecting the
    // running estimate. A fresh true-up re-baselines the snapshot.
    const countedIds = new Set();
    const countedKeys = new Set();
    const addCountedKey = (it) => {
      const cents = Math.round(Number(it?.amount || 0) * 100);
      if (it?.store_id && it?.patient_id && cents > 0) countedKeys.add(`${it.store_id}|${it.patient_id}|${cents}`);
    };
    const outstandingNow = localOutstanding || codOutstandingByLoc || {};
    for (const loc of Object.values(outstandingNow)) {
      (loc?.items || []).forEach((it) => {if (it?.delivery_id) countedIds.add(String(it.delivery_id));addCountedKey(it);});
      (loc?.deductItems || []).forEach((it) => {if (it?.delivery_id) countedIds.add(String(it.delivery_id));addCountedKey(it);});
    }
    for (const rows of Object.values(codCollectedTodayByLoc || {})) {
      (rows || []).forEach((r) => {if (r?.delivery_id) countedIds.add(String(r.delivery_id));});
    }
    const newConfig = {
      ...base,
      locations,
      folder_start: folderStart,
      trued_up_at: new Date().toISOString(),
      trued_up_counted_ids: Array.from(countedIds),
      // Money identities counted at this true-up (store|patient|cents) — the
      // id snapshot alone cannot exclude a duplicate row that exists only in
      // one device's local mirror.
      trued_up_counted_keys: Array.from(countedKeys)
    };
    const targetRecordId = fresh.recordId || configRecordId;
    setIsSaving(true);
    try {
      if (targetRecordId) {
        await base44.entities.AppSettings.update(targetRecordId, { setting_value: newConfig });
      } else {
        const created = await base44.entities.AppSettings.create({ setting_key: SETTING_KEY, setting_value: newConfig, description: 'Square card/loan/folder balance tracker config' });
        setConfigRecordId(created?.id || null);
      }
      setConfig(newConfig);
      setShowTrueUp(false);
      toast.success('Balances trued-up from new starting points');
      await loadSales(newConfig);
      // OWNER REPORT (Dec 2 2026, Londonderry true-up $100.88 showed $29.03):
      // the true-up saved and the backend computed exactly 100.88, but this
      // page kept subtracting a $71.85 COD because its LOCAL delivery mirror
      // held a copy the server no longer has (a drifted/duplicate row the
      // snapshot ids cannot exclude). Refresh the mirror from the server BEFORE
      // recomputing outstanding, so the balance right after a true-up is the
      // number the owner just typed.
      try {await healDeliveryMirror();} catch {/* best-effort */}
      computeLocalOutstanding(newConfig);
    } catch (err) {
      console.error('true-up save failed:', err);
      toast.error('Could not save the new balances');
    } finally {
      setIsSaving(false);
    }
  };

  // PAGE-WIDE COMBINE CANDIDATES (owner rule Oct 9 2026): the Set-tender
  // popup's checkbox list covers every UNCOLLECTED item on the card — not
  // just cash-collected ones — and stores SHARE cards, so candidates are
  // gathered across ALL locations on the page (cross-store swipes). Deduped
  // by delivery_id with delivery-derived rows winning over catalog rows;
  // failed CODs are excluded (their path is a refund, not a swipe).
  // Driver scoping applies like the row lists: drivers only get candidates
  // for deliveries assigned to them.
  const combineCandidates = (() => {
    const byId = new Map();
    // OWNER RULE (Nov 19 2026): the Set tender popup must never list an item that has not
    // been collected yet. Awaiting Pickup (pending), Pending and In Transit stops are still
    // out on the road, so they cannot be part of a swipe — only collected / cash-awaiting
    // items qualify. Failed CODs keep their own refund path.
    const NOT_COLLECTED_STATUSES = new Set(['pending', 'in_transit', 'en_route']);
    const push = (it, locId = null) => {
      if (!it?.delivery_id) return;
      const statusKey = String(it.status || '').toLowerCase();
      if (NOT_COLLECTED_STATUSES.has(statusKey)) return;
      if (it.pendingPickup || it.inTransit) return;
      const key = String(it.delivery_id);
      if (byId.has(key)) return;
      const locCfg = (config?.locations || []).find((l) => l.location_id === locId);
      byId.set(key, {
        // Card section the popup groups under (owner request Oct 9 2026
        // night: split the multi-select list per card with dividers).
        locId: locId || null,
        locName: locCfg?.name || null,
        delivery_id: it.delivery_id,
        patientName: it.patient || it.patientName || null,
        storeAbbrev: it.storeAbbrev || null,
        storeColor: it.storeColor || null,
        amount: Number(it.amount || 0),
        driver_id: it.driver_id || null
      });
    };
    const locIds = new Set([...Object.keys(localOutstanding || {}), ...Object.keys(codOutstandingByLoc || {})]);
    locIds.forEach((locId) => {
      const agg = localOutstanding && localOutstanding[locId] || codOutstandingByLoc[locId] || {};
      (agg.items || []).forEach((it) => {if (it?.reason !== 'failed_uncollected') push(it, locId);});
      (agg.cashItems || []).forEach((it) => push(it, locId));
    });
    Object.keys(catalogUncollectedByLoc || {}).forEach((locId) =>
    (catalogUncollectedByLoc[locId] || []).forEach((it) => push(it, locId)));
    const all = [...byId.values()];
    return driverScopeId ? all.filter((it) => String(it.driver_id || '') === driverScopeId) : all;
  })();

  // All-card + all-loan totals (owner request Dec 5 2026). Hooks stay ABOVE the early returns.
  const allCardsTotal = useMemo(() => (perLocation || []).reduce((s, l) => s + Number(l.cardEstimate || 0), 0), [perLocation]);
  const allLoansTotal = useMemo(() => (perLocation || []).reduce((s, l) => s + Number(l.loanRemaining || 0), 0), [perLocation]);

  if (isLoading && !config || visibleLocationIds === undefined) {
    return <div className="text-sm text-slate-500 p-4">Loading balances…</div>;
  }

  if (restricted && visibleLocationIds.length === 0) {
    return (
      <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
        <div className="text-sm font-medium mb-1">No cards assigned to your stores today</div>
        <div className="text-xs text-slate-500">The Square card balance badge in the sidebar will update once you have stops from a Square-linked store.</div>
      </div>);

  }

  if (!config) {
    return (
      <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
        <div className="text-sm font-medium mb-1">No balance config yet</div>
        <div className="text-xs text-slate-500">Ask the agent to seed the AppSettings 'square_balances' record (locations, starting balances, loan rates), then reload this tab.</div>
      </div>);

  }

  // Only a From store narrows the feed to that store's moves; a To store means a transfer is being entered.
  const activeTransferFilter = transferDraft.from && !transferDraft.to ? transferDraft.from : '';
  const visibleTransfers = activeTransferFilter ?
  transferFeed.filter((t) => t.manual ?
  t.fromLoc === activeTransferFilter || t.toLoc === activeTransferFilter :
  t.attributed_location_id === activeTransferFilter) :
  transferFeed;

  // ── UNCOLLECTED BY DRIVER (owner request Dec 17 2026) ──────────────────────
  // "give a new card per driver showing all of the uncollected COD's with all the
  // same card layouts minus the Driver badges. Order the cards via the driver
  // sort orders too." Filled by each location card below from the exact rows its
  // own Uncollected sections just built, so the two views can never disagree;
  // read back by the section that sits above the badge guide.
  const uncollectedByDriver = new Map();

  const trueUpDays = daysSince(config.trued_up_at);
  // One busy flag for the button: a tap sync, the page-load sync, or any background sync on the shared bus.
  const buttonBusy = isSyncing || isBootSyncing || busSync.busy;
  const buttonStage = syncStage || busSync.stage;

  return (
    <div className="space-y-3">
      {/* Header row — TWO TIGHT LABEL LINES BESIDE ONE ROW OF BUTTONS (owner
           request Dec 19 2026): "make these 2 lable rows tighter so that the buttons
           fill 2 rows next to these 2 lable rows" then, on seeing it, "Those 3
           buttons are now split on to 2 rows instead of one like they were before."
           So the LABELS are tight (both lines in one leading-tight column, no gap)
           while the three buttons stay on ONE row, centred against the two label
           lines — the single row the owner had before w399. */}
      <div className="flex flex-wrap items-center gap-2 sm:gap-3">
        <div className="min-w-0 flex flex-col justify-center leading-tight">
          {ownerCanEdit &&
          <p className="text-sm text-slate-500 dark:text-slate-400 leading-tight">Card, loan and folder estimates — true-up from real Square numbers</p>
          }
          <div className="text-sm text-slate-500 dark:text-slate-400 leading-tight">
            Estimates since true-up {new Date(config.trued_up_at).toLocaleString()} ({trueUpDays}d ago)
          </div>
        </div>
        {/* OWNER SPEC (Dec 4 2026): Top Up and True-Up are the same width on desktop
             as on mobile, and on a phone all three buttons fill the row like the
             Folder card does. One 140px basis at sm and up does both. */}
        {/* OWNER REQUEST (Dec 5 2026): "On mobile I need the Refresh Square, Top Up
             & True-Up buttons on a single row." Three columns on a phone instead of
             three stacked rows; tighter padding and text so the labels fit. */}
        <div className="w-full sm:ml-auto sm:w-auto grid grid-cols-3 sm:flex gap-1.5 sm:gap-2 items-stretch">
          {/* SYNC STATUS TEXT RETIRED (owner request Dec 3 2026): "we need to
               remove this syncing text to the left of the button since we don't
               need it anymore". The stage now lives INSIDE the button, and the
               long detail stays available as the button's tooltip. */}
          {ownerCanEdit &&
          <Button
            size="sm"
            variant="outline"
            onClick={syncFromSquare}
            disabled={buttonBusy || isLoading}
            data-square-sync-button
            /* Owner spec Dec 3 2026: blue while syncing, green when the cycle is
               complete, words back to "Refresh Square". min-w keeps the header row
               from shifting as the label changes length. */
            className={`w-full min-w-0 px-1 sm:px-3 text-[11px] sm:text-sm sm:w-[140px] ${buttonBusy ?
            'bg-blue-600 hover:bg-blue-600 text-white border-blue-600 font-semibold disabled:!opacity-100' :
            syncCompleted ?
            'bg-green-600 hover:bg-green-700 text-white border-green-600 font-semibold' :
            ''}`}
            title={buttonBusy ? syncStatusText || 'Syncing…' : 'Refresh Square'}>
            <RefreshCw className={`w-4 h-4 mr-1 ${buttonBusy ? 'animate-spin' : ''}`} />
            {buttonBusy ? buttonStage || 'Syncing…' : 'Refresh Square'}
          </Button>
          }
          {ownerCanEdit &&
          <Button size="sm" variant="outline" className="w-full min-w-0 px-1 sm:px-3 text-[11px] sm:text-sm sm:w-[140px]" onClick={startTopUp} disabled={isSaving || isLoading}>
              Top Up
            </Button>
          }
          {ownerCanEdit &&
          <Button size="sm" className='w-full min-w-0 px-1 sm:px-3 text-[11px] sm:text-sm sm:w-[140px] bg-blue-600 hover:bg-blue-700 text-white' onClick={startTrueUp} disabled={isSaving}>
              True-Up
            </Button>
          }
        </div>
      </div>

      {/* PROVENANCE (owner report Nov 20 2026: three devices, three balances).
           Says which device's compute is on screen and when it ran, so a device
           showing different money is identifiable instead of invisible. */}
      {snapshotMeta?.at &&
      <div data-square-snapshot-provenance className="text-[11px] text-slate-500 dark:text-slate-400 -mt-1">
          Balances computed {new Date(snapshotMeta.at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}
          {snapshotMeta.device ? ` on ${snapshotMeta.device}` : ''}
          {snapshotMeta.by ? ` by ${snapshotMeta.by}` : ''}
        </div>
      }

      {/* Card transfers (owner request, Oct 3 2026): fund moves ONTO the
                                      Square Cards, pulled from the card (MOBILE) locations the per-store
                                      sync never saw before. Attributed = fed by that store's sale
                                      (SQUARE_STORED_BALANCE payout wrapping the sale's charge);
                                      unattributed = folder / manual transfer with no sale link yet.
                                      APP OWNER ONLY (owner request Dec 18 2026: "The Card Transfers
                                      (Since True-Up) section should only be accessible and visible to
                                      the App Owner"). It used to paint for anyone once the feed had a
                                      row; ownerCanEdit is isAppOwner, so store owners, admins and
                                      dispatchers no longer see the panel or its rows at all. */}
      {ownerCanEdit &&
      <div className="rounded-xl border border-slate-200 dark:border-slate-700/60 bg-white dark:bg-slate-800/60 overflow-hidden">
          <button
          type="button"
          onClick={() => setTransfersOpen((v) => !v)}
          aria-expanded={transfersOpen}
          className="w-full flex items-center justify-between gap-2 p-3 text-left transition-colors hover:bg-slate-50 dark:hover:bg-slate-700/40">
            <div className="flex items-center gap-1.5 text-sm font-semibold text-slate-700 dark:text-slate-200">
              <ArrowLeftRight className="w-4 h-4 text-emerald-600 dark:text-emerald-400" /> Card Transfers (since true-up)
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <span className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                {activeTransferFilter ?
              `${visibleTransfers.length} of ${transferFeed.length}` :
              `${transferFeed.length} transfer${transferFeed.length === 1 ? '' : 's'}`}
              </span>
              <ChevronDown className={`w-4 h-4 text-slate-400 transition-transform ${transfersOpen ? 'rotate-180' : ''}`} />
            </div>
          </button>
          {transfersOpen &&
        <div className="px-3 pb-3">
              {activeTransferFilter &&
          <div className="mb-1.5 flex items-center gap-1.5 text-[10px] text-slate-500 dark:text-slate-400">
                  <span>Showing only {locNameOf(activeTransferFilter)}</span>
                  <button type="button" onClick={() => setTransferDraft((d) => ({ ...d, from: '' }))} className="underline decoration-dotted hover:text-slate-700 dark:hover:text-slate-200">clear</button>
                </div>
          }
              {ownerCanEdit &&
          <div className="mb-2 grid grid-cols-4 gap-1.5 items-end">
              <label className="text-[10px] text-slate-500 dark:text-slate-400">From
                <select value={transferDraft.from} onChange={(e) => setTransferDraft((d) => ({ ...d, from: e.target.value }))} className="mt-0.5 w-full h-8 px-1 text-xs rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200">
                  <option value="">Select</option>
                  {locationOptions.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
                </select>
              </label>
              <label className="text-[10px] text-slate-500 dark:text-slate-400">To
                <select value={transferDraft.to} onChange={(e) => setTransferDraft((d) => ({ ...d, to: e.target.value }))} className="mt-0.5 w-full h-8 px-1 text-xs rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200">
                  <option value="">Select</option>
                  {locationOptions.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
                </select>
              </label>
              <label className="text-[10px] text-slate-500 dark:text-slate-400">Amount
                <Input type="text" inputMode="decimal" value={transferDraft.amount} onFocus={(e) => e.target.select()} onChange={(e) => setTransferDraft((d) => ({ ...d, amount: e.target.value }))} placeholder="0.00" className="mt-0.5 h-8 px-2 text-xs" />
              </label>
              <Button type="button" size="sm" aria-label="Add card transfer" title="Add card transfer"
            className="h-8 w-8 p-0 shrink-0 border border-emerald-600 bg-emerald-600 text-white hover:bg-emerald-700 dark:border-emerald-500 dark:bg-emerald-600 dark:text-white dark:hover:bg-emerald-500 disabled:opacity-50"
            disabled={savingTransfer || !transferDraft.from || !transferDraft.to || transferDraft.from === transferDraft.to || !(Number(String(transferDraft.amount).replace(/[^0-9.]/g, '')) > 0)} onClick={saveManualTransfer}>
                {savingTransfer ? <Loader2 className="w-3 h-3 animate-spin" /> : <Plus className="w-4 h-4" />}
              </Button>
            </div>
          }
          <div className="space-y-1 max-h-56 overflow-y-auto">
            {visibleTransfers.length === 0 &&
            <div className="text-[11px] text-slate-400 px-1 py-1">{activeTransferFilter ? 'No transfers for this store since the last true-up.' : 'No transfers since the last true-up.'}</div>
            }
            {visibleTransfers.map((t) => {
              if (t.manual) {
                return (
                  <div key={t.id} className="flex items-center justify-between gap-2 text-xs px-2 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900/40">
                    <div className="min-w-0 flex-1">
                      <div className="font-medium text-slate-700 dark:text-slate-200 truncate">
                        {locNameOf(t.fromLoc)} <span className="text-slate-400">→</span> {locNameOf(t.toLoc)}
                      </div>
                      <div className="text-[10px] text-slate-400 dark:text-slate-500">{new Date(t.occurred_at || Date.now()).toLocaleString()}</div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300">Card Transfer</span>
                      <span className="font-semibold tabular-nums text-slate-700 dark:text-slate-200">{fmtMoney(Number(t.amount) || 0)}</span>

                    </div>
                  </div>);
              }
              const storeName = config?.locations?.find((l) => l.location_id === t.attributed_location_id)?.name || null;
              const isFolder = !storeName && !/CHARGE/.test(String(t.reason || ''));
              const isTopUp = t.sale_class === 'top_up';
              const isCardSale = t.sale_class === 'card_sale';
              const lbl = transferLabels[t.square_id] || null;
              const cardLabel = t.card_name || 'Square Card';
              // No patient label means the sale covered more than one COD item (or
              // the patient is not on this device), so name the store and say how
              // many items the sale carried instead of repeating the card name.
              const itemCount = lbl?.name ? 0 : ledgerItemCount(t.cod_item_name);
              const saleLabel = itemCount >= 1
              // Keep the name the row already shows (the Square card name, e.g.
              // 'Callingwood Shoppers') and only add the count.
              ? `${cardLabel || storeName} - ${itemCount} ${itemCount === 1 ? 'Item' : 'Items'}` :
              null;
              return (
                <div key={t.id || t.square_id} className="flex items-center justify-between gap-2 text-xs px-2 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900/40">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 min-w-0">
                      {isTopUp ?
                      <span className="font-medium text-slate-700 dark:text-slate-200 truncate">{cardLabel}</span> :
                      <>
                          {lbl?.abbrev && <StoreAbbrevBadge abbrev={lbl.abbrev} color={lbl.color} />}
                          <span className="font-medium text-slate-700 dark:text-slate-200 truncate">{saleLabel || lbl?.name || cardLabel}</span>
                        </>
                      }
                    </div>
                    <div className="text-[10px] text-slate-400 dark:text-slate-500">{new Date(t.occurred_at || Date.now()).toLocaleString()}</div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <span className={"px-1.5 py-0.5 rounded text-[10px] font-semibold " + (
                    isTopUp ? "bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300" :
                    isCardSale ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300" :
                    "bg-slate-200/70 dark:bg-slate-700/70 text-slate-600 dark:text-slate-300")}>
                      {isTopUp ? 'Top Up' : isCardSale ? 'Card Sale' : storeName ? `from ${storeName}` : isFolder ? 'folder / manual' : 'card transfer'}
                    </span>
                    <span className="font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">+{fmtMoney(Number(t.amount) || 0)}</span>
                  </div>
                </div>);

            })}
          </div>
            </div>
        }
        </div>
      }

      {/* Owner/admin view only. COMPACT (owner request Dec 5 2026): "conserve even
           more space by having each card side by side and all each card will show is
           first card card balances with the balance on the second row second card
           which will folder with just the folder percent in brackets with the balance
           on the second row third card will show loan balances with the balance on the
           second row no other texts or Fields." Three across at every width, label on
           row 1 and the money on row 2, nothing else. Order stays Card, Folder, Loan.
           CENTRED ON A PHONE (owner: "Now on mobile devices Center the items inside
           each card"): text-center below sm, left aligned from sm up. */}
      {!restricted &&
      <div className="grid grid-cols-3 gap-1.5 sm:gap-3">
        <div className="rounded-xl border border-emerald-200 dark:border-emerald-800 bg-white dark:bg-slate-900 px-2 py-2 sm:px-3 sm:py-3 min-w-0 text-center sm:text-left">
          <div className="text-[10px] sm:text-xs font-medium text-slate-600 dark:text-slate-300 truncate">Card balances</div>
          <div className="mt-0.5 text-sm sm:text-lg font-bold tabular-nums text-emerald-600 dark:text-emerald-400 truncate">{fmtMoney(allCardsTotal)}</div>
        </div>
        <div className="rounded-xl border border-blue-200 dark:border-blue-800 bg-white dark:bg-slate-900 px-2 py-2 sm:px-3 sm:py-3 min-w-0 text-center sm:text-left">
          <div className="text-[10px] sm:text-xs font-medium text-slate-600 dark:text-slate-300 truncate">Folder (2%)</div>
          <div className="mt-0.5 text-sm sm:text-lg font-bold tabular-nums text-blue-600 dark:text-blue-400 truncate">{fmtMoney(folderTotal)}</div>
        </div>
        <div className="rounded-xl border border-amber-200 dark:border-amber-800 bg-white dark:bg-slate-900 px-2 py-2 sm:px-3 sm:py-3 min-w-0 text-center sm:text-left">
          <div className="text-[10px] sm:text-xs font-medium text-slate-600 dark:text-slate-300 truncate">Loan balances</div>
          <div className="mt-0.5 text-sm sm:text-lg font-bold tabular-nums text-amber-600 dark:text-amber-400 truncate">{fmtMoney(allLoansTotal)}</div>
        </div>
      </div>
      }

      {/* Color legend */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-slate-500 dark:text-slate-400">
        <span className="font-medium text-slate-600 dark:text-slate-300">Card colors:</span>
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-block w-3 h-3 rounded-[4px]" style={{ background: BALANCE_LEVELS.green.border }} />
          green — balance more than $20 above the store's average CODs/day
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-block w-3 h-3 rounded-[4px]" style={{ background: BALANCE_LEVELS.yellow.border }} />
          yellow — within $20 of the average
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-block w-3 h-3 rounded-[4px]" style={{ background: BALANCE_LEVELS.red.border }} />
          red — more than $20 below the average
        </span>
        <span className="text-slate-400">(average = total CODs to collect over the last 7 days, excluding today, ÷ 7)</span>
      </div>

      {ownerCanEdit &&
      <LogSwipeDialog
        open={!!logSwipeCard}
        card={logSwipeCard}
        currentUserName={currentUser?.full_name || null}
        onClose={() => setLogSwipeCard(null)}
        onSave={async (data) => {await manualSwipes.add(data);toast.success('Swipe logged');}} />

      }

      {/* Location cards — CENTERED per row (owner request Oct 9 2026):
              no matter how many store cards exist, each row's cards are
              horizontally centered (flex-wrap + justify-center so a lone last
              card sits mid-row instead of hugging the left edge).
              WIDTH BAND (owner request Oct 9 2026): each card is 320px min /
              380px max (basis 340px) — a slight spread so cards flex a little
              to fill a row, but never squeeze the data (names truncating to
              'Joanne ...'). When three can't fit at 320px+ the row wraps and
              the extra card drops to a new centered row. Phones: full width. */}
      <div className="flex flex-wrap justify-center gap-3">
        {(restricted ? perLocation.filter((l) => visibleLocationIds.includes(l.location_id)) : perLocation).map((loc) => {
          const lvl = BALANCE_LEVELS[loc.level] || null;
          // ROWS-TRUTH for "CODs charged to card" (owner report Nov 3 2026:
          // "Bonnie Doon says (1) but I see 6 delivery cards"). The count now
          // comes from the SAME rows this card renders — the delivery-derived
          // uncollected rows, the cash-collected rows and the catalog
          // leftovers — and only the ones that still hold their charge (a
          // Not Tapped row does not, unless the card was charged after the
          // mark). Each row is listed under the line, so the count always
          // accounts for itself. The CARD BALANCE math is untouched (that still
          // uses the full balance scope in summaryByLoc).
          const chargedDetail = (() => {
            const src = localOutstanding?.[loc.location_id] || codOutstandingByLoc[loc.location_id] || {};
            const marks = manualSpendMarksRef.current || {};
            const rows = [];
            const seen = new Set();
            const addRow = (it, kind) => {
              const id = it?.delivery_id ? String(it.delivery_id) : null;
              const amount = Number(it?.amount || 0);
              if (!(amount > 0)) return;
              if (id && seen.has(id)) return;
              const mark = id ? marks[id] : null;
              // A Not Tapped mark is STALE once the delivery carries a card
              // spend newer than the mark (Anastasia/Callingwood $97.97 case).
              const markAt = mark?.touchedAt ? new Date(mark.touchedAt).getTime() : null;
              const spendAt = it?.spend_at ? new Date(it.spend_at).getTime() : null;
              const superseded = spendAt != null && Number.isFinite(spendAt) && (markAt == null || !Number.isFinite(markAt) || spendAt >= markAt);
              if (mark?.notTapped === true && !superseded) return;
              if (id) seen.add(id);
              const day = String(it?.date || '').slice(0, 10);
              rows.push({
                key: `${kind}-${id || rows.length}`,
                patientName: it?.patient || it?.patientName || null,
                amount,
                sub: day ? `${day.slice(5, 7)}/${day.slice(8, 10)}` : '',
                driverName: it?.driver_name || it?.driverName || null
              });
            };
            for (const it of src.items || []) addRow(it, 'o');
            for (const it of src.cashItems || []) addRow(it, 'c');
            // COMPLETED charges are NOT listed (owner report Nov 3 2026, second
            // pass: "it is still showing completed items in the lists").
            // Collected/settled CODs have no live row on the card, so listing
            // them under a line the owner reads as "what is still holding
            // money" was noise. This list is ONLY the rows the card shows.
            for (const it of catalogUncollectedByLoc?.[loc.location_id] || []) addRow(it, 'cat');
            rows.sort((x, y) => (y.sub || '').localeCompare(x.sub || ''));
            const cents = rows.reduce((sum, r) => sum + Math.round(r.amount * 100), 0);
            return { rows, cents };
          })();
          return (
            <div key={loc.location_id}
            className="rounded-xl border-2 bg-white dark:bg-slate-900 overflow-hidden w-full min-w-0 sm:w-[360px] sm:min-w-[320px] sm:max-w-[380px] sm:flex-1 sm:basis-[340px]"
            style={lvl ? { borderColor: lvl.border, backgroundImage: `linear-gradient(0deg, ${lvl.tint}, ${lvl.tint})` } : { borderColor: 'var(--border-slate-200, #e2e8f0)' }}>
            <div className="px-4 pt-3 pb-2 border-b border-slate-100 dark:border-slate-800">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-sm font-semibold text-slate-900 dark:text-slate-50">{loc.name || loc.location_id}</div>
                  <div className="text-slate-400 text-[13px]">{loc.saleCount} card sale{loc.saleCount === 1 ? '' : 's'} since true-up{loc.lastSaleAt ? ` · last ${new Date(loc.lastSaleAt).toLocaleTimeString()}` : ''}</div>
                </div>
                {ownerCanEdit && <div className="shrink-0 flex items-center gap-1">
                  <button
                      type="button"
                      title="Fees by day"
                      aria-label={`Fees by day for ${loc.name || loc.location_id}`}
                      className={`shrink-0 w-7 h-7 rounded-md border flex items-center justify-center transition-colors ${feesByDayLoc === loc.location_id ? 'border-teal-500 text-teal-600 dark:text-teal-400 bg-teal-500/10' : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-50 hover:border-slate-400 dark:hover:border-slate-500'}`}
                      onClick={(e) => {e.stopPropagation();setFeesByDayLoc((prev) => prev === loc.location_id ? null : loc.location_id);}}>
                    <BarChart3 className="w-3.5 h-3.5" />
                  </button>
                </div>
                  }
              </div>
            </div>
            <div className="py-2 px-2 space-y-0">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400"><Wallet className="w-3.5 h-3.5" /> Card</div>
                <div className="flex items-center gap-2">
                  {ownerCanEdit &&
                    <span
                      title="Log a card swipe that has no delivery yet"
                      onClick={(e) => {e.stopPropagation();setLogSwipeCard({ location_id: loc.location_id, label: loc.name || loc.location_id });}}
                      className="cursor-pointer shrink-0 rounded-full bg-slate-100 dark:bg-slate-800 border border-slate-300 dark:border-slate-600 px-2 py-1 text-[11px] font-medium text-slate-600 dark:text-slate-300 w-[96px] text-center">
                    + Log
                  </span>
                    }
                  <div className="text-lg font-bold tabular-nums text-emerald-600 dark:text-emerald-400">{fmtMoney(loc.cardEstimate)}</div>
                </div>
              </div>
              {ownerCanEdit &&
                <details className="text-[11px] text-slate-500 dark:text-slate-400">
                  <summary className="cursor-pointer list-none select-none inline-flex items-center gap-1 opacity-80">
                    <ChevronDown className="w-3 h-3 opacity-50 group-open:rotate-180" />
                    true-up {fmtMoney(loc.cardBase)} + collected {fmtMoney(loc.cardCredits)} − withdrawn {fmtMoney(loc.cardWithdrawn)} − COD charges {fmtMoney(loc.cardCodCharges)}{Number(loc.cardAdjustments || 0) !== 0 ? ` + adj ${fmtMoney(loc.cardAdjustments)}` : ''}
                  </summary>
                  <div className="pt-1 pl-4">
                    The card is the last true-up number plus card collections, minus withdrawals from the card, minus COD charges still on the card. It only equals the true-up number when nothing has happened since.
                  </div>
                </details>
                }
              {ownerCanEdit &&
                <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400"><Landmark className="w-3.5 h-3.5" /> Loan left</div>
                <div className="text-lg font-bold tabular-nums text-slate-900 dark:text-slate-50">{fmtMoney(loc.loanRemaining)}</div>
              </div>
                }
              {loc.weeklyCodAvg > 0 &&
                <div className="flex items-center justify-between text-xs">
                  <div className="flex items-center gap-1.5 text-slate-500 dark:text-slate-400"><Receipt className="w-3.5 h-3.5" /> CODs/day (7-day avg)</div>
                  <div className="font-semibold tabular-nums text-slate-900 dark:text-slate-50 text-lg">{fmtMoney(loc.weeklyCodAvg)}</div>
                </div>
                }
              {loc.sweptOut > 0 &&
                <div className="flex items-center justify-between text-xs">
                  <div className="flex items-center gap-1.5 text-slate-500 dark:text-slate-400"><Landmark className="w-3.5 h-3.5" /> Withdrawn from card</div>
                  <div className="font-semibold tabular-nums text-rose-600 dark:text-rose-400">−{fmtMoney(loc.sweptOut)}</div>
                </div>
                }
              {(() => {
                  // ROWS-TRUTH (owner report Nov 3 2026): the count and the
                  // amount are the rows listed right here, so "charged to
                  // card (3)" always has 3 items underneath it. Tapping the
                  // line opens the list.
                  const rows = chargedDetail.rows;
                  const total = chargedDetail.cents / 100;
                  if (!rows.length && !(Number(loc.pendingDeducted) > 0)) return null;
                  const shownTotal = rows.length ? total : Number(loc.pendingDeducted);
                  return (
                    <details className="text-xs group">
                      <summary className="flex items-center justify-between cursor-pointer list-none select-none">
                        <div className="flex items-center gap-1.5 text-slate-500 dark:text-slate-400">
                          <Receipt className="w-3.5 h-3.5" /> CODs charged to card{rows.length ? ` (${rows.length})` : ''}
                          <ChevronDown className="w-3 h-3 opacity-50 group-open:rotate-180 transition-transform" />
                        </div>
                        <div className="font-semibold tabular-nums text-rose-600 dark:text-rose-400">−{fmtMoney(shownTotal)}</div>
                      </summary>
                      {rows.length === 0 &&
                      <div className="mt-1 pl-5 text-[11px] text-slate-400">settled earlier — no open rows</div>
                      }
                      {rows.length > 0 &&
                      <div className="mt-1 space-y-0.5 pl-5 pr-1">
                          {rows.map((r) =>
                        <div key={r.key} className="flex items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400">
                              <span className="truncate">
                                {r.patientName || 'COD'}{r.sub ? ` · ${r.sub}` : ''}{r.driverName ? ` · ${r.driverName}` : ''}
                              </span>
                              <span className="tabular-nums shrink-0">{fmtMoney(r.amount)}</span>
                            </div>
                        )}
                        </div>
                      }
                    </details>);

                })()}
              {loc.storeCardSpend > 0 &&
                <div className="flex items-center justify-between text-xs">
                  <div className="flex items-center gap-1.5 text-slate-500 dark:text-slate-400"><CreditCard className="w-3.5 h-3.5" /> Store-card spends (excluded)</div>
                  <div className="font-semibold tabular-nums text-slate-400">{fmtMoney(loc.storeCardSpend)}</div>
                </div>
                }
              



                
              {/* Fees by day now opens as a larger popout dialog (owner
                           spec Oct 27 2026 night) — no longer crammed inside the card. */}
              {(() => {
                  // Collected/Uncollected/Past uncollected list — owner request
                  // Oct 4 2026: drivers see this full section too (same as the
                  // App Owner), just without the Loan left row and the net
                  // credits/gross/fees/loan/folder breakdown line above, which
                  // stay ownerCanEdit-gated.
                  const todayStr = edmontonBusinessDayKey(new Date());
                  // OWNER SPEC (Oct 7 2026) — STRICTLY DELIVERY DATA: the
                  // uncollected rows come from the delivery-derived outstanding
                  // list (pending / in_transit / en_route CODs). The
                  // SquareCatalogItems source is retired on this page — the
                  // catalog was only ever a partial mirror of the same
                  // deliveries. Pending-status rows (not yet picked up) are
                  // tagged pendingPickup for the "Awaiting Pickup" badge;
                  // everything else reads as Pending (out with a driver).
                  // Every row defaults to the Card Spend pill (owner rule) —
                  // tapping toggles it to "Not Tapped".
                  // OWNER REPORT (Dec 5 2026, "they appear then disappear on page
                  // load"): the local compute and the server payload were an either/or,
                  // so whichever landed second replaced the other and any row only one
                  // of them knew about blinked out. Both feeds are now UNIONED by
                  // delivery_id, local first, so a row can only ever be added, never
                  // dropped by a feed that has not caught up.
                  const _unionById = (a, b) => {
                    const seen = new Set((a || []).map((r) => String(r?.delivery_id || '')));
                    return [...(a || []), ...(b || []).filter((r) => !seen.has(String(r?.delivery_id || '')))];
                  };
                  const _localLoc = localOutstanding?.[loc.location_id] || null;
                  const _serverLoc = codOutstandingByLoc[loc.location_id] || null;
                  // An item inside a whole-payment card is not uncollected money any
                  // more: the card shows it as collected by that payment. Filter both
                  // feeds by the names the ledger pass recorded for this location.
                  const _coveredNames = wholePayCoveredRef.current?.[loc.location_id];
                  const _notCovered = (r) => !(_coveredNames && _coveredNames.has(String(r?.patient || r?.patientName || '').trim().toLowerCase()));
                  const outItems = _unionById(_localLoc?.items, _serverLoc?.items).filter(_notCovered);
                  // OWNER ARCHITECTURE (Dec 5 2026): "The uncollected sections are
                  // derived from the actual items on the Square Catalog API.
                  // Collected items are from the Square Transactions API." A COD
                  // lives in the catalogue until the sync removes its item, so a
                  // delivery-derived cash row proves nothing about what is still
                  // owed and kept listing items Square had already collected
                  // (Melinda Martin and Sharon Yamkovy after the 3:00 AM payment).
                  // The delivery cash feed is no longer a source for these lists.
                  const cashItems = [];
                  // EARLIEST-DATE RULE (Oct 27 2026): kept failed items carry
                  // covers_retry_ids — the ACTIVE retry deliveries whose
                  // charge they already represent. Those retries' catalog
                  // rows must be suppressed too or the pair double-shows.
                  const coveredRetryIds = new Set();
                  for (const it of outItems) (it?.covers_retry_ids || []).forEach((cid) => coveredRetryIds.add(String(cid)));
                  // RETRY COVER IS ONLY VALID WHILE THE RETRY REALLY COLLECTED ON
                  // THIS CARD (owner report Dec 5 2026, Maureen Mcdannold's 5.19
                  // redelivery): the pair logic hides the failed original because
                  // "a completed delivery later for the same amount collected the
                  // money", and covers_retry_ids then suppresses the retry's own
                  // catalogue row. When the owner corrects that retry to Cash the
                  // money is still owed, yet both sides stayed hidden and she
                  // vanished from the page entirely. A card-collected COD has no
                  // live catalogue item (the reconcile deletes it) and does appear
                  // in this card's Collected rows, so the cover only applies when
                  // the covered delivery is actually in Collected here.
                  const collectedIdsHere = new Set((codCollectedTodayByLoc?.[loc.location_id] || []).map((r) => String(r?.delivery_id || '')));
                  const retryCoverHides = (id) => coveredRetryIds.has(String(id)) && collectedIdsHere.has(String(id));
                  const notTapped = (id) => !!id && !!manualSpendMarksRef.current?.[String(id)]?.notTapped;
                  const driverTappedMark = (id) => manualSpendMarksRef.current?.[String(id)]?.mode === 'driver_tapped';
                  const manualMark = (id) => !!id && !!manualSpendMarksRef.current?.[String(id)];
                  // Delivery-derived active CODs (pendingPickup flag for
                  // pending status)…
                  // …plus CASH-COLLECTED completed CODs (owner rule Oct 8
                  // 2026 night): every cash collection stays listed under
                  // Uncollected until the tender is actually set as collected
                  // (Debit/Credit via the clickable 'Cash' badge, or ledger
                  // confirmation) — these rows render with the emerald 'Cash'
                  // badge and take dedup precedence over catalog rows.

                  const deliveryRows = [...outItems.map((it) => ({
                    key: `o-${it.delivery_id}`,
                    delivery_id: it.delivery_id,
                    driver_id: it.driver_id || null,
                    driverName: it.driver_name || null,
                    patientName: it.patient || null,
                    storeAbbrev: it.storeAbbrev || null,
                    storeColor: it.storeColor || null,
                    amount: it.amount,
                    date: it.date || null,
                    pendingPickup: it.status === 'pending',
                    inTransit: it.status === 'in_transit',
                    failed: it.status === 'failed',
                    notTapped: notTapped(it.delivery_id),
                    driverTapped: driverTappedMark(it.delivery_id)
                  })), ...cashItems.map((it) => ({
                    key: `c-${it.delivery_id}`,
                    delivery_id: it.delivery_id,
                    driver_id: it.driver_id || null,
                    driverName: it.driver_name || null,
                    patientName: it.patient || null,
                    storeAbbrev: it.storeAbbrev || null,
                    storeColor: it.storeColor || null,
                    amount: it.amount,
                    date: it.date || null,
                    pendingPickup: false,
                    inTransit: false,
                    failed: false,
                    notTapped: notTapped(it.delivery_id),
                    driverTapped: driverTappedMark(it.delivery_id),
                    cashAwaitingSquare: true
                  }))];
                  // …MERGED with the SquareCatalogItems still ACTIVE in the
                  // register (owner spec, Oct 7 2026 follow-up — same as the
                  // old system: catalog items catch CODs whose delivery rows
                  // fall outside the delivery-derived window). Deduped by
                  // delivery_id — delivery-derived rows win; catalog rows with
                  // no delivery link always show.
                  const srcDeliveryIds = new Set(deliveryRows.map((it) => String(it.delivery_id)).filter((it) => it !== 'null' && it !== 'undefined'));
                  const catRows = (catalogUncollectedByLoc?.[loc.location_id] || []).
                  filter((it) => !it.delivery_id || !srcDeliveryIds.has(String(it.delivery_id)) && !retryCoverHides(it.delivery_id)).
                  map((it) => ({
                    key: it.key || `cat-${it.delivery_id || it.patientName}`,
                    delivery_id: it.delivery_id || null,
                    driver_id: it.driver_id || null,
                    driverName: it.driverName || null,
                    patientName: it.patientName || null,
                    storeAbbrev: it.storeAbbrev || null,
                    storeColor: it.storeColor || null,
                    amount: it.amount,
                    date: it.date || null,
                    pendingPickup: false,
                    notTapped: notTapped(it.delivery_id),
                    driverTapped: driverTappedMark(it.delivery_id),
                    cashAwaitingSquare: !!it.cashAwaitingSquare,
                    refunding: !!it.refunding
                  }));
                  // DRIVER SCOPE (owner rule Oct 9 2026): drivers only see
                  // the delivery items assigned to them. The card/balance
                  // math above stays global — it is the store's real card
                  // money — only the visible rows are scoped.
                  // Only stops that have NOT been delivered yet come from the
                  // delivery records (they are Awaiting Pickup), plus the catalogue
                  // items, which are the sole source for money still owed. A
                  // completed COD appears here only while its Square catalogue item
                  // still exists, which is exactly what the sync controls.
                  const _openStop = (it) => !!(it.pendingPickup || it.inTransit || it.failed);
                  const _srcRows = [...deliveryRows.filter(_openStop), ...catRows];
                  // REFUNDS STAY UNCOLLECTED (owner rule Dec 19 2026): a COD whose
                  // refund is only REQUESTED is still money to collect, so it keeps its
                  // row in Uncollected Today / Past uncollected and in the Uncollected By
                  // Driver cards, badged 'Refunding' in orange. It leaves by two routes
                  // only: the owner marks it Refunded (refundCodDelivery stamps
                  // cod_refunded_at, deletes the Square catalogue item, and the row moves
                  // to Collected), or a tender is picked on the badge, which cancels the
                  // request. The Dec 18 hold that dropped these rows is gone.
                  const combinedSrc = !driverScopeId ? _srcRows : _srcRows.filter((it) => String(it.driver_id || '') === driverScopeId);
                  // Owner spec (Oct 6 2026): cash-collected CODs STAY in
                  // Uncollected / Past uncollected — they are technically
                  // uncollected until processed back to the Square card. They
                  // render with a 'Cash' status badge (CardCodList) and keep
                  // their Card Spend pills.
                  // OWNER SPEC (Oct 27 2026): FUTURE-dated CODs (delivery_date
                  // after today) move to their own 'Awaiting Pickup' section
                  // BELOW Uncollected Past — they are scheduled but not
                  // collectible yet, so they leave the Today list.
                  // OWNER REPORT (Oct 29 2026): today's pending-status CODs (driver has not
                  // picked them up yet, 'Awaiting Pickup' pill) were listed under
                  // Uncollected Today while the Awaiting Pickup section read 'none'.
                  // The section is now: future-dated rows PLUS any pending-status row
                  // dated today. Past-dated pending rows stay in Uncollected Past
                  // (they are overdue, not merely scheduled).
                  const isAwaitingPickupRow = (it) => !!it && !it.cashAwaitingSquare && !it.failed && (
                  it.date && it.date > todayStr || !!it.pendingPickup && (!it.date || it.date === todayStr));

                  const awaitingPickupRows = combinedSrc.filter(isAwaitingPickupRow).map((it) => ({
                    key: it.key || `f-${it.delivery_id}`,
                    delivery_id: it.delivery_id || null,
                    driver_id: it.driver_id || null,
                    driverName: it.driverName || null,
                    patientName: it.patientName || it.patient || null,
                    storeAbbrev: it.storeAbbrev || null,
                    storeColor: it.storeColor || null,
                    amount: it.amount,
                    sub: it.sub || it.date,
                    date: it.date || null,
                    collected: false,
                    pendingPickup: !!it.pendingPickup,
                    inTransit: !!it.inTransit,
                    failed: !!it.failed,
                    hasCardSpend: false,
                    manualCardSpend: manualMark(it.delivery_id),
                    notTapped: notTapped(it.delivery_id),
                    driverTapped: driverTappedMark(it.delivery_id),
                    cashAwaitingSquare: !!it.cashAwaitingSquare,
                    refunding: !!it.refunding
                  }));
                  const uncollectedTodayRows = combinedSrc.filter((it) => (!it.date || it.date === todayStr) && !isAwaitingPickupRow(it)).map((it) => ({
                    key: it.key || `o-${it.delivery_id}`,
                    delivery_id: it.delivery_id || null,
                    driver_id: it.driver_id || null,
                    driverName: it.driverName || null,
                    patientName: it.patientName || it.patient || null,
                    storeAbbrev: it.storeAbbrev || null,
                    storeColor: it.storeColor || null,
                    amount: it.amount,
                    sub: `${it.date || todayStr}${it.sub ? ` · ${it.sub}` : ''}`,
                    date: it.date || todayStr,
                    collected: false,
                    pendingPickup: !!it.pendingPickup,
                    inTransit: !!it.inTransit,
                    failed: !!it.failed,
                    hasCardSpend: false, // Square-evidence swipe scan retired Oct 7 2026 — delivery data only
                    manualCardSpend: manualMark(it.delivery_id),
                    notTapped: notTapped(it.delivery_id),
                    driverTapped: driverTappedMark(it.delivery_id),
                    cashAwaitingSquare: !!it.cashAwaitingSquare,
                    refunding: !!it.refunding
                  }));
                  // Future-dated rows now live in the Awaiting Pickup section
                  // (owner spec Oct 27 2026) — nothing extra merges here.
                  const pastUncollectedRows = combinedSrc.filter((it) => it.date && it.date < todayStr).map((it) => ({
                    key: it.key || `p-${it.delivery_id}`,
                    delivery_id: it.delivery_id || null,
                    driver_id: it.driver_id || null,
                    driverName: it.driverName || null,
                    patientName: it.patientName || it.patient || null,
                    storeAbbrev: it.storeAbbrev || null,
                    storeColor: it.storeColor || null,
                    amount: it.amount,
                    sub: it.sub || it.date,
                    date: it.date || null,
                    collected: false,
                    pendingPickup: !!it.pendingPickup,
                    inTransit: !!it.inTransit,
                    failed: !!it.failed,
                    hasCardSpend: false, // Square-evidence swipe scan retired Oct 7 2026 — delivery data only
                    manualCardSpend: manualMark(it.delivery_id),
                    notTapped: notTapped(it.delivery_id),
                    driverTapped: driverTappedMark(it.delivery_id),
                    cashAwaitingSquare: !!it.cashAwaitingSquare,
                    refunding: !!it.refunding
                  }));
                  // Feed the per-driver cards with the two Uncollected lists this
                  // card just built (same objects, same order), tagging each row
                  // with its card so a tender fix still targets the right store.
                  for (const [bucket, rowsIn] of [['today', uncollectedTodayRows], ['past', pastUncollectedRows]]) {
                    for (const rowIn of rowsIn) {
                      if (!rowIn) continue;
                      const gKey = String(rowIn.driver_id || '') || (rowIn.driverName ? `name:${rowIn.driverName}` : '');
                      if (!gKey) continue;
                      if (!uncollectedByDriver.has(gKey)) {
                        uncollectedByDriver.set(gKey, { key: gKey, driverId: rowIn.driver_id || null, driverName: rowIn.driverName || null, today: [], past: [] });
                      }
                      const grp = uncollectedByDriver.get(gKey);
                      if (!grp.driverName && rowIn.driverName) grp.driverName = rowIn.driverName;
                      grp[bucket].push({ ...rowIn, key: `drv-${bucket}-${loc.location_id}-${rowIn.key}`, locId: loc.location_id, locName: loc.name || loc.location_id });
                    }
                  }
                  // OWNER RULE (Nov 3 2026): a completed COD marked Not Tapped
                  // keeps its row on the store card even after its collected
                  // date has passed — the MONEY is neutral, the row is not. It
                  // comes from the completed deduct items (balance scope, so
                  // past days are present), skipping any mark the card has
                  // since superseded by an actual charge.
                  const carryOverNotTappedRows = (() => {
                    const out = [];
                    const ded = (localOutstanding?.[loc.location_id] || codOutstandingByLoc[loc.location_id] || {}).deductItems || [];
                    const alreadyListed = new Set((codCollectedTodayByLoc[loc.location_id] || []).map((r) => String(r.delivery_id || '')));
                    // Still-uncollected CODs (cash sitting in the drawer, or a
                    // COD not collected at all) already have their own row in
                    // Uncollected Past — never carry those into Collected
                    // (owner report Nov 3 2026, Margit Kovalik $4.94 Bonnie
                    // Doon, whose matching Uncollected row is still open).
                    for (const it of [...(outItems || []), ...(cashItems || [])]) {
                      if (it?.delivery_id) alreadyListed.add(String(it.delivery_id));
                    }
                    for (const it of ded) {
                      if (String(it?.status || '') !== 'completed') continue;
                      if (String(it?.reason || '') !== 'collected_charge') continue;
                      const id = it?.delivery_id ? String(it.delivery_id) : null;
                      if (!id || alreadyListed.has(id)) continue;
                      const mark = manualSpendMarksRef.current?.[id];
                      if (!isTrueNotTappedMark(mark)) continue;
                      const markAt = mark?.touchedAt ? new Date(mark.touchedAt).getTime() : null;
                      const spendAt = it?.spend_at ? new Date(it.spend_at).getTime() : null;
                      const superseded = spendAt != null && Number.isFinite(spendAt) && (markAt == null || !Number.isFinite(markAt) || spendAt >= markAt);
                      if (superseded) continue;
                      const day = String(it?.date || '').slice(0, 10);
                      if (!day || day >= todayStr) continue; // today's rows are already listed
                      out.push({
                        key: `nt-${id}`,
                        delivery_id: id,
                        driver_id: it.driver_id || null,
                        driverName: it.driver_name || null,
                        patientName: it.patient || null,
                        storeAbbrev: it.storeAbbrev || null,
                        storeColor: it.storeColor || null,
                        amount: Number(it.amount) || 0,
                        sub: `${day.slice(5, 7)}/${day.slice(8, 10)}`,
                        collected: true,
                        hasCardSpend: false,
                        manualCardSpend: true,
                        notTapped: true,
                        collectedLabel: 'COD',
                        carriedOver: true
                      });
                    }
                    return out;
                  })();
                  // OWNER REQUEST (Dec 5 2026): "I think we can also show the card
                  // Top Ups and Transfers in the collected sections of store card
                  // too so every thing is viewable through out the day." A card load
                  // (Square's sweep of a sale's net, or a manual top up) is money
                  // ARRIVING on the card, and a card-to-card transfer moves money
                  // between cards, so both belong in the day's activity for the card
                  // they touch. They are marked nonCounted: the Collected TOTAL stays
                  // collections only, so the balance math and the true-up are
                  // untouched and these rows are purely what happened today.
                  const _edmDay = (iso) => {
                    try {return new Date(iso).toLocaleDateString('en-CA', { timeZone: 'America/Edmonton' });} catch {return '';}
                  };
                  const _edmTime = (iso) => {
                    try {return new Date(iso).toLocaleTimeString('en-CA', { timeZone: 'America/Edmonton', hour: 'numeric', minute: '2-digit' });} catch {return '';}
                  };
                  const _locLabel = (id) => (config?.locations || []).find((l) => String(l.location_id) === String(id))?.name || id;
                  const _dayKey = String(todayStr || '');
                  // OWNER REQUEST (Dec 5 2026): the top-up row's lower badge reads
                  // Debit or Credit straight from the transaction. Square reports the
                  // card brand on the source collection row - INTERAC is a debit
                  // card, VISA / MASTERCARD / AMEX / DISCOVER are credit.
                  const _tenderLabel = (tp) => {
                    const brand = String(tp?.card_brand || '').toUpperCase();
                    const tender = String(tp?.tender_type || '').toUpperCase();
                    if (tender === 'DEBIT' || brand === 'INTERAC') return 'Debit';
                    if (tender === 'CREDIT' || ['VISA', 'MASTERCARD', 'AMEX', 'AMERICAN EXPRESS', 'DISCOVER'].includes(brand)) return 'Credit';
                    return 'Card';
                  };
                  const _money = (v) => `$${Number(v || 0).toFixed(2)}`;
                  const dayActivityRows = [
                  ...(topups || []).
                  // OWNER CORRECTION (Dec 5 2026): "we do not need the card load
                  // cards because those are the same as the collected COD's. they
                  // are actually duplicates." A card_sale sweep is Square moving a
                  // sale's own net onto the card - that money is ALREADY listed as
                  // the collected COD card above it, so listing the sweep again
                  // shows one settlement twice. Only a real card TOP UP (money
                  // loaded onto the card from outside, sale_class top_up) belongs
                  // here. The sweep is still what credits the balance; it just is
                  // not a second row.
                  filter((tp) => String(tp?.card_location_id || '') === String(loc.location_id) && _edmDay(tp?.occurred_at) >= _dayKey && String(tp?.sale_class || '') === 'top_up').
                  map((tp) => {
                    const amountD = Number(tp?.amount || 0);
                    const feeD = tp?.fee_cents != null ? Number(tp.fee_cents) / 100 : null;
                    const loanD = tp?.loan_cents != null ? Number(tp.loan_cents) / 100 : null;
                    const folderD = tp?.folder_cents != null ? Number(tp.folder_cents) / 100 : null;
                    const settledD = tp?.settled_cents != null ? Number(tp.settled_cents) / 100 : null;
                    const feesSum = feeD != null && loanD != null && folderD != null ? Math.round((feeD + loanD + folderD) * 100) / 100 : null;
                    // OWNER FIX (Dec 7 2026): "it was $79.93 that should have been the
                    // settlement amount with $100 for the full amount ... the first row
                    // between the card top up and the top up bad should have been $100
                    // for the full amount that was topped up and then the next row should
                    // have been the 79.93 for the settlement amount." Square's payout row
                    // for a card load carries the NET that landed, not what was loaded, so
                    // subtracting the fees again gave a second line of 59.86. When the row
                    // amount already equals its settle, the gross load is the net plus the
                    // fee, folder and loan slices (79.93 + 0.82 + 2.00 + 17.25 = 100.00).
                    const isNetAmount = feesSum != null && settledD != null && feesSum > 0 && Math.abs(amountD - settledD) < 0.005;
                    // The source payment's own amount is the money that was actually
                    // loaded, so it wins over any reconstruction from the net.
                    const srcGrossD = tp?.gross != null && Number(tp.gross) > 0 ? Number(tp.gross) : null;
                    const gross = srcGrossD != null && srcGrossD >= amountD ? srcGrossD : isNetAmount ? Math.round((amountD + feesSum) * 100) / 100 : amountD;
                    const settle = settledD != null ? settledD : feesSum != null ? Math.round((gross - feesSum) * 100) / 100 : null;
                    const feesLine = [
                    feeD != null ? `Fee ${_money(feeD)}` : null,
                    loanD != null ? `Loan ${_money(loanD)}` : null,
                    folderD != null ? `Folder ${_money(folderD)}` : null].
                    filter(Boolean).join('  ·  ');
                    return {
                      key: `tu-${tp?.square_id || tp?.id}`,
                      kind: 'topup',
                      // row 1 the full amount that landed, row 2 what settled to the
                      // card, row 3 the same fee / loan / folder items a payment card
                      // shows, so a top up reads exactly like a collected sale.
                      patientName: 'Card Top Up',
                      sub: settle != null ? `Settle ${_money(settle)}` : null,
                      feesLine: feesLine || null,
                      // Row 3 uses the COD fee layout (S / F / L), so carry the
                      // three amounts as numbers, not just a string.
                      feeParts: feeD != null || folderD != null || loanD != null ? { fee: feeD || 0, folder: folderD || 0, loan: loanD || 0 } : null,
                      amount: gross,
                      settle,
                      tenderLabel: _tenderLabel(tp),
                      date: _edmDay(tp?.occurred_at),
                      timeLabel: _edmTime(tp?.occurred_at),
                      sortMs: (() => {const ms = new Date(tp?.occurred_at || 0).getTime();return Number.isFinite(ms) && ms > 0 ? ms : null;})(),
                      nonCounted: true,
                      isCardActivity: true
                    };
                  }),
                  ...(Array.isArray(config?.manual_transfers) ? config.manual_transfers : []).
                  filter((tr) => _edmDay(tr?.at) >= _dayKey).
                  flatMap((tr) => {
                    const cents = Math.round(Number(tr?.amount_cents || 0));
                    if (!(cents > 0)) return [];
                    const when = _edmTime(tr?.at);
                    const rows = [];
                    // Money leaving this card points AT the card it went to; money
                    // arriving points BACK at the card it came from.
                    if (String(tr?.from || '') === String(loc.location_id)) {
                      rows.push({ key: `tr-out-${tr?.id || tr?.at}`, kind: 'transfer', direction: 'out', patientName: `--> ${_locLabel(tr?.to)}`, sub: when, amount: -cents / 100, date: _edmDay(tr?.at), timeLabel: when, sortMs: new Date(tr?.at || 0).getTime() || null, nonCounted: true, isCardActivity: true });
                    }
                    if (String(tr?.to || '') === String(loc.location_id)) {
                      rows.push({ key: `tr-in-${tr?.id || tr?.at}`, kind: 'transfer', direction: 'in', patientName: `<-- ${_locLabel(tr?.from)}`, sub: when, amount: cents / 100, date: _edmDay(tr?.at), timeLabel: when, sortMs: new Date(tr?.at || 0).getTime() || null, nonCounted: true, isCardActivity: true });
                    }
                    return rows;
                  })];
                  const allCollectedRows = [...(dropStaleCollectedRows({ [loc.location_id]: codCollectedTodayByLoc[loc.location_id] || [] })[loc.location_id] || []), ...carryOverNotTappedRows, ...dayActivityRows];
                  // OWNER REQUEST (Dec 5 2026): "make sure all the collected items are
                  // sorted via the time stamps." Collected mixes delivery collections,
                  // Square payment cards, top ups and transfers, so each row is ordered
                  // by its real moment (sortMs), falling back to its printed time label
                  // ('3:02 AM' or '15:02') on today's date. Newest first; a row with no
                  // time at all sinks to the bottom, ties keep their original order.
                  const _labelMs = (r) => {
                    const m = String(r?.sub || r?.timeLabel || '').match(/(\d{1,2}):(\d{2})\s*([AaPp])?\.?[Mm]?/);
                    if (!m) return null;
                    let hh = Number(m[1]);
                    const mm = Number(m[2]);
                    const ap = (m[3] || '').toLowerCase();
                    if (ap === 'p' && hh < 12) hh += 12;
                    if (ap === 'a' && hh === 12) hh = 0;
                    return (hh * 60 + mm) * 60000;
                  };
                  // OWNER (Dec 5 2026): "make sure the items are sorted via date and
                  // time so that items processed after midnight but before 5am are
                  // later then the items processed before midnight." The business day
                  // starts at 05:00, so a 2:16 AM row is LATE in its day, not early:
                  // elapsed = (minutes - 300) wrapped into 0..1439.
                  const _bizOffsetMs = (min) => {
                    const el = ((Math.round(Number(min) || 0) - 300) % 1440 + 1440) % 1440;
                    return el * 60000;
                  };
                  const _rowMs = (r) => {
                    if (Number.isFinite(Number(r?.sortMs)) && Number(r.sortMs) > 0) return Number(r.sortMs);
                    const lm = _labelMs(r);
                    if (lm == null) return null;
                    const base = Date.parse(`${r?.date || todayStr}T00:00:00-06:00`) || 0;
                    return base + _bizOffsetMs(lm / 60000);
                  };
                  const _sortCollected = (rows) => rows.map((r, i) => ({ r, i, ms: _rowMs(r) })).
                  sort((a, b) => {
                    if (a.ms == null && b.ms == null) return a.i - b.i;
                    if (a.ms == null) return 1;
                    if (b.ms == null) return -1;
                    return b.ms - a.ms || a.i - b.i;
                  }).map((x) => x.r);
                  const collectedTodayRows = _sortCollected(!driverScopeId ? allCollectedRows : allCollectedRows.filter((r) => String(r.driver_id || '') === driverScopeId));
                  // Refunded rows show the refunded COD amount but are NOT kept money, so they never join the total.
                  // OWNER SPEC (Nov 14 2026): the Uncollected and Awaiting Pickup
                  // lists read by date, SOONEST FIRST, so whatever has been
                  // outstanding longest sits at the top. Rows with no date sort
                  // last (they are undated rather than old), and equal dates fall
                  // back to patient name so the order stays stable between refreshes.
                  const sortRowsByDateAsc = (rows = []) => rows.slice().sort((a, b) => {
                    const da = a?.date || '9999-12-31';
                    const db = b?.date || '9999-12-31';
                    if (da !== db) return da < db ? -1 : 1;
                    return String(a?.patientName || '').localeCompare(String(b?.patientName || ''));
                  });
                  // Card activity rows (top ups, transfers) are shown but never
                  // counted: the Collected total is collections only.
                  const sumOf = (rows) => rows.reduce((s, r) => s + (r.refunded || r.nonCounted ? 0 : Number(r.amount || 0)), 0);
                  return (
                    <CardCodList
                      canMarkSpend={!!currentUser}
                      isOwner={ownerCanEdit}
                      canEditNotes={canEditBalanceNotes}
                      balanceNotesById={balanceNotesById}
                      driverNotesById={driverNotesById}
                      onEditNote={(row) => {setNoteTarget({ ...row, cardLocId: loc.location_id });setNoteDraft(String(balanceNotesById[String(row.delivery_id)]?.note || ''));}}
                      onViewDriverNote={(row, note) => setDriverNoteView({ patientName: row?.patientName || null, sub: row?.sub || null, amount: row?.amount, note })}
                      combineCandidates={combineCandidates} locationOrder={(config?.locations || []).map((l) => l.location_id)} cardLocId={loc.location_id}
                      onMarkSpend={markCardSpend}
                      onSetSpendMode={setCardSpendMode}
                      onMarkRefunded={markFailedRefunded}
                      onCashToCard={cashToCard}
                      onRefundCod={refundCod}
                      pendingSwipes={(() => {
                        const fmtDay = (iso) => {try {return new Date(iso).toLocaleTimeString('en-CA', { hour: 'numeric', minute: '2-digit' });} catch {return '';}};
                        const man = (manualSwipes.rows || []).
                        filter((r) => String(r.location_id || '') === String(loc.location_id)).
                        map((r) => ({
                          key: `m-${r.id}`,
                          manualId: r.id,
                          amount: Number(r.amount_cents || 0) / 100,
                          storeName: 'Logged swipe',
                          dateLabel: r.swipe_date ? `${r.swipe_date.slice(5, 7)}/${r.swipe_date.slice(8, 10)}` : fmtDay(r.swiped_at),
                          note: r.note || ''
                        }));
                        // OWNER REPORT (Dec 2 2026, Barb Ostashek $71.85 at Londonderry):
                        // the POS had an OPEN tab whose line item was the SAME COD that is
                        // still listed as uncollected below, so the same money appeared
                        // twice - once as a Pending Swipe and once as the COD. A swipe whose
                        // "MM/DD(XX)-Patient" item resolves to an already-listed uncollected
                        // COD of the same amount IS that COD, so it is not a pending swipe.
                        const dedupeKey = (name, amount) => {
                          const n = String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
                          return n ? `${n}|${Math.round(Number(amount || 0) * 100)}` : '';
                        };
                        const listedCodKeys = new Set();
                        for (const r of [...uncollectedTodayRows, ...pastUncollectedRows, ...awaitingPickupRows]) {
                          const k = dedupeKey(r?.patientName, r?.amount);
                          if (k) listedCodKeys.add(k);
                        }
                        const sqr = (pendingSwipesByLoc?.[loc.location_id] || []).
                        filter((r) => {
                          if (swipeAlreadyReconciled(loc.location_id, r)) return false;
                          if (dismissedSwipeKeys.has(String(r.key))) return false;
                          const parsed = parseCatalogItemName(r.item_name);
                          const k = dedupeKey(parsed?.patientName || r.item_name, Number(r.amount_cents || 0) / 100);
                          return !(k && listedCodKeys.has(k));
                        }).
                        map((r) => ({
                          key: r.key,
                          manualId: null,
                          amount: Number(r.amount_cents || 0) / 100,
                          storeName: r.store_name || 'Store ?',
                          dateLabel: fmtDay(r.created_at),
                          note: r.item_name || ''
                        }));
                        // MATCHED TODAY (owner request Dec 4 2026): a logged swipe
                        // that a delivery answered stays visible until the business
                        // day rolls at 05:00 Edmonton, marked Matched, showing the
                        // delivery's patient name and store badge instead of the
                        // note the store typed. It is NOT pending money any more, so
                        // it never joins the count or the total.
                        const badgeById = new Map();
                        for (const r of [...(codCollectedTodayByLoc[loc.location_id] || []), ...uncollectedTodayRows, ...pastUncollectedRows, ...awaitingPickupRows]) {
                          if (r?.delivery_id) badgeById.set(String(r.delivery_id), r);
                        }
                        const matched = (manualSwipes.matchedRows || []).
                        filter((r) => String(r.location_id || '') === String(loc.location_id)).
                        map((r) => {
                          const meta = badgeById.get(String(r.cleared_delivery_id || '')) || {};
                          return {
                            key: `mm-${r.id}`,
                            // OWNER (Dec 5 2026): "still unable to manually delete the
                            // Pending Swipes items" - a MATCHED row is listed in that
                            // strip too, and it had no Dismiss at all. It carries its
                            // record id so the owner can clear it like any other.
                            manualId: r.id,
                            matched: true,
                            amount: Number(r.amount_cents || 0) / 100,
                            storeName: r.store_name || meta.storeAbbrev || 'Logged swipe',
                            storeColor: meta.storeColor || null,
                            dateLabel: r.swipe_date ? `${r.swipe_date.slice(5, 7)}/${r.swipe_date.slice(8, 10)}` : fmtDay(r.swiped_at),
                            note: r.note || meta.patientName || ''
                          };
                        });
                        const rows = [...man, ...sqr, ...matched];
                        return {
                          rows,
                          count: man.length + sqr.length,
                          total: [...man, ...sqr].reduce((a, r) => a + r.amount, 0)
                        };
                      })()}
                      onDismissSwipe={ownerCanEdit ? (id) => manualSwipes.close(id, 'dismissed') : null}
                      onDismissSwipeKey={ownerCanEdit ? dismissSquareSwipe : null}
                      loading={isLoading || localOutstanding === null || catalogUncollectedByLoc === undefined}
                      sections={[
                      { label: 'Collected', color: '#059669', rows: collectedTodayRows, total: sumOf(collectedTodayRows) },
                      { label: 'Uncollected Today', color: '#d97706', rows: sortRowsByDateAsc(uncollectedTodayRows), total: sumOf(uncollectedTodayRows) },
                      { label: 'Uncollected Past', color: '#64748b', rows: sortRowsByDateAsc(pastUncollectedRows), total: sumOf(pastUncollectedRows) },
                      { label: 'Awaiting Pickup', color: '#7c3aed', rows: sortRowsByDateAsc(awaitingPickupRows), total: sumOf(awaitingPickupRows) }]
                      } />);


                })()}
            </div>
          </div>);

        })}
      </div>

      {/* ADMIN NOTE DIALOG (owner request Nov 3 2026): pen icon on a COD
             delivery item card opens this; the note saves to that balance item
             and shows on the row for every admin/device. */}
      <Dialog open={!!noteTarget} onOpenChange={(o) => {if (!o) {setNoteTarget(null);setNoteDraft('');}}}>
        <DialogContent className="sm:max-w-md w-[94vw]">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <PenLine className="w-4 h-4" /> Note — {noteTarget?.patientName || 'COD'}
            </DialogTitle>
            <DialogDescription>
              {[noteTarget?.sub, noteTarget?.amount != null ? fmtMoney(noteTarget.amount) : null, noteTarget?.driverName].filter(Boolean).join(' · ') || 'COD delivery'}
              {balanceNotesById?.[String(noteTarget?.delivery_id)]?.author_name ? ` · last edit by ${balanceNotesById[String(noteTarget.delivery_id)].author_name}` : ''}
            </DialogDescription>
          </DialogHeader>
          <textarea
            value={noteDraft}
            onChange={(e) => setNoteDraft(e.target.value)}
            rows={5}
            autoFocus
            placeholder="Add a note about this COD (visible to admins on this row)…"
            className="w-full rounded-md border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 px-3 py-2 text-sm text-slate-900 dark:text-slate-50 focus:outline-none focus:ring-2 focus:ring-emerald-500" />
          
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] text-slate-400">Empty and saved = note removed</span>
            <div className="flex items-center gap-2">
              <Button variant="outline" size="sm" disabled={noteSaving} onClick={() => {setNoteTarget(null);setNoteDraft('');}}>Cancel</Button>
              <Button size="sm" className='bg-blue-600 hover:bg-blue-700 text-white' disabled={noteSaving} onClick={async () => {
                const ok = await saveBalanceNote(noteTarget, noteDraft);
                if (ok) {setNoteTarget(null);setNoteDraft('');}
              }}>{noteSaving ? 'Saving…' : 'Save note'}</Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* DRIVER NOTE VIEWER (owner request Nov 3 2026): tapping the note-paper
             icon shows the note the driver left on that delivery. Read only. */}
      <Dialog open={!!driverNoteView} onOpenChange={(o) => {if (!o) setDriverNoteView(null);}}>
        <DialogContent className="sm:max-w-md w-[94vw]">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <StickyNote className="w-4 h-4 text-sky-600 dark:text-sky-400" /> Driver note — {driverNoteView?.patientName || 'COD'}
            </DialogTitle>
            <DialogDescription>
              {[driverNoteView?.sub, driverNoteView?.amount != null ? fmtMoney(driverNoteView.amount) : null].filter(Boolean).join(' · ') || 'COD delivery'}
            </DialogDescription>
          </DialogHeader>
          <div className="max-h-[50vh] overflow-y-auto rounded-md border border-sky-200 dark:border-sky-800 bg-sky-50 dark:bg-sky-900/20 px-3 py-2 text-sm text-slate-800 dark:text-slate-100 whitespace-pre-wrap break-words">
            {driverNoteView?.note || 'No note'}
          </div>
          <div className="flex justify-end">
            <Button size="sm" variant="outline" onClick={() => setDriverNoteView(null)}>Close</Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* FEES BY DAY POPOUT DIALOG (owner spec Oct 27 2026 night): the
             per-store fee breakdown opens as a larger dialog instead of being
             stuck inside the store card. */}
      <Dialog open={!!feesByDayLoc} onOpenChange={(o) => {if (!o) {setFeesByDayLoc(null);setFeesViewMode('month');}}}>
        {/* Z LAYER (owner request Dec 18 2026: "I need the Fees by Day/Month on
              mobile to have it's z level raised to be higher then the Mobile header
              and bottom Nav"). The shared Dialog sits at z-10001 over a z-10000
              dimmer; the mobile header is z-50 and the bottom nav z-[150], but the
              panel is now pinned above every app chrome layer and taller on a phone
              so neither bar can show through at the top or bottom edge.
              overlayClassName lifts the dimmer with it (the shared component only
              raises the dimmer when the caller asks). */}
        <DialogContent
          overlayClassName="z-[10059]"
          className="sm:max-w-2xl w-[94vw] flex flex-col gap-3 overflow-hidden z-[10060] h-[92dvh] max-h-[92dvh] sm:h-auto sm:max-h-[90vh]">
          <DialogHeader>
            <div className="flex items-start justify-between gap-2 pr-6">
              <div className="min-w-0">
                {/* OWNER REQUEST (Dec 3 2026): the popout is opened from one
                     store's card button, but its store checkboxes decide what is
                     actually shown, so the title must not name the store that
                     happened to open it. */}
                <DialogTitle>{feesViewMode === 'year' ? 'Fees by month' : 'Fees by day'}</DialogTitle>
                <DialogDescription className="mt-1.5">
                  {feesViewMode === 'year' ?
                  'Month-by-month fees for collected CODs, full year, per store.' :
                  'Daily Square fee and Loan fee for collected CODs on this card, by month.'}
                </DialogDescription>
              </div>
              {/* VIEW TOGGLE (owner spec Oct 28 2026): single month <-> full year */}
              <div className="shrink-0 inline-flex rounded-md border border-slate-200 dark:border-slate-600 overflow-hidden text-xs" role="group" aria-label="Fees view">
                {[['month', 'Month'], ['year', 'Year']].map(([val, lbl]) =>
                <button
                  key={val}
                  type="button"
                  onClick={() => setFeesViewMode(val)}
                  aria-pressed={feesViewMode === val}
                  className={`px-2.5 py-1 transition-colors ${feesViewMode === val ? 'bg-teal-600 text-white' : 'bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700'}`}>
                  
                    {lbl}
                  </button>
                )}
              </div>
            </div>
          </DialogHeader>
          {feesByDayLoc &&
          <div className="flex-1 min-h-0 flex flex-col">
              <StoreFeesByDay
              locationId={feesByDayLoc}
              locationName={(config?.locations || []).find((l) => l.location_id === feesByDayLoc)?.name}
              locations={[...(config?.locations || []), ...inactiveFeeLocations]}
              viewMode={feesViewMode} />
            
            </div>
          }
        </DialogContent>
      </Dialog>

      {ownerCanEdit &&
      <div className="text-[11px] text-slate-400">
        Card = start + sales − fees − 2% folder − loan%. Loan and folder are computed from owner-supplied rates (not in Square's API). Off-card spending isn't tracked — use True-Up whenever the real Square numbers are checked.
      </div>
      }

      {/* True-up overlay: enter the CURRENT real numbers from each Square dashboard */}
      {showTrueUp &&
      <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4" onClick={() => !isSaving && setShowTrueUp(false)}>
          <div ref={trueUpPanelRef} className="w-full max-w-lg max-h-[85vh] overflow-y-auto rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-xl p-5 space-y-4" onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          // OWNER SPEC (Oct 8 2026): Enter on ANY field saves the True-Up.
          if (e.key === 'Enter' && e.target.tagName === 'INPUT' && !isSaving) {
            e.preventDefault();
            saveTrueUp();
          }
        }}>
            <div>
              <div className="text-sm font-semibold text-slate-900 dark:text-slate-50">True-Up: enter the CURRENT real numbers from each Square dashboard</div>
              <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">Dimmed numbers are what the cards show right now. Blank fields keep the existing value. This resets the tracking window to now. Enter saves.</div>
            </div>
            {(config.locations || []).map((loc, li) =>
          <div key={loc.location_id} className="space-y-1.5">
                <div className="text-sm font-medium text-slate-900 dark:text-slate-50">{loc.name || loc.location_id}</div>
                <div className="grid grid-cols-3 gap-1.5 items-end">
                  <label className="text-[10px] text-slate-500 dark:text-slate-400">Card balance
                    <Input type="text" inputMode="decimal" tabIndex={li + 1} className={"mt-0.5 px-2 text-xs" + trueUpEditedCls(trueUpDraft[loc.location_id]?.card)} placeholder={fmtMoney(trueUpCurrentValue(loc.location_id, 'card'))}
                value={fmtTrueUpField(trueUpDraft[loc.location_id]?.card)}
                onFocus={(e) => e.target.select()}
                onChange={(e) => setTrueUpCentsField(loc.location_id, 'card', e.target.value)} />
                  </label>
                  <label className="text-[10px] text-slate-500 dark:text-slate-400">Loan remaining
                    <Input type="text" inputMode="decimal" tabIndex={(config.locations || []).length + 2 + li} className={"mt-0.5 px-2 text-xs" + trueUpEditedCls(trueUpDraft[loc.location_id]?.loan)} placeholder={fmtMoney(trueUpCurrentValue(loc.location_id, 'loan'))}
                value={fmtTrueUpField(trueUpDraft[loc.location_id]?.loan)}
                onFocus={(e) => e.target.select()}
                onChange={(e) => setTrueUpCentsField(loc.location_id, 'loan', e.target.value)} />
                  </label>
                  <label className="text-[10px] text-slate-500 dark:text-slate-400">Loan rate %
                    <Input type="text" inputMode="decimal" tabIndex={2 * (config.locations || []).length + 2 + li} className={"mt-0.5 px-2 text-xs" + trueUpEditedCls(trueUpDraft[loc.location_id]?.loan_rate)} placeholder={fmtTrueUpField(Number(loc.loan_rate ?? 0) * 100)}
                value={fmtTrueUpField(trueUpDraft[loc.location_id]?.loan_rate)}
                onFocus={(e) => e.target.select()}
                onChange={(e) => setTrueUpCentsField(loc.location_id, 'loan_rate', e.target.value)} />
                  </label>
                </div>
              </div>
          )}
            <div className="space-y-1.5">
              <div className="text-sm font-medium text-slate-900 dark:text-slate-50">Folder (combined)</div>
              <div className="grid grid-cols-3 gap-1.5 items-end">
                <label className="text-[10px] text-slate-500 dark:text-slate-400">Folder balance
                  <Input type="text" inputMode="decimal" tabIndex={(config.locations || []).length + 1} className={"mt-0.5 px-2 text-xs" + trueUpEditedCls(trueUpDraft.__folder)} placeholder={fmtMoney(folderTotal)}
                value={fmtTrueUpField(trueUpDraft.__folder)}
                onFocus={(e) => e.target.select()}
                onChange={(e) => setTrueUpDraft((d) => ({ ...d, __folder: trueUpCentsValue(e.target.value) }))} />
                  </label>
              </div>
            </div>
            <div className="flex gap-2 justify-end pt-1">
              <Button size="sm" variant="outline" onClick={() => setShowTrueUp(false)} disabled={isSaving}>Cancel</Button>
              <Button size="sm" className='bg-blue-600 hover:bg-blue-700 text-white' onClick={saveTrueUp} disabled={isSaving}>{isSaving ? 'Saving…' : 'Save True-Up'}</Button>
            </div>
          </div>
        </div>
      }

      {/* Top-Up overlay: add money to each card's balance (does not reset the window) */}
      {showTopUp &&
      <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4" onClick={() => !isSaving && setShowTopUp(false)}>
          <div className="w-full max-w-md rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-xl p-5 space-y-4" onClick={(e) => e.stopPropagation()}>
            <div>
              <div className="text-sm font-semibold text-slate-900 dark:text-slate-50">Top Up / Collect</div>
              <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">A positive amount collects like a Square card sale: the fee, loan % and folder % come off the top and only the net lands on the card (loan and folder savings adjust too). Negative values like -5.93 deduct. Blank fields are skipped. This does not reset the tracking window.</div>
            </div>
            {(config?.locations || []).map((loc) =>
          <label key={loc.location_id} className="block space-y-1">
                <span className="text-xs font-medium text-slate-600 dark:text-slate-300">{loc.name || loc.location_id}</span>
                <Input
              type="text"
              inputMode="text"
              placeholder={`adjust ~${fmtMoney(perLocation.find((l) => l.location_id === loc.location_id)?.cardEstimate || 0)}`}
              value={fmtSignedCentsField(topUpDraft[loc.location_id])}
              disabled={isSaving}
              onFocus={(e) => e.target.select()}
              onChange={(e) => setTopUpDraft((d) => ({ ...d, [loc.location_id]: signedCentsRaw(e.target.value) }))} />

              </label>
          )}
            <div className="flex gap-2 justify-end">
              <Button size="sm" variant="outline" onClick={() => setShowTopUp(false)} disabled={isSaving}>Cancel</Button>
              <Button size="sm" className="bg-emerald-600 hover:bg-emerald-700 text-white" onClick={saveTopUp} disabled={isSaving}>
                {isSaving ? 'Applying…' : 'Apply to Cards'}
              </Button>
            </div>
          </div>
        </div>
      }

      {/* Folder Transfer overlay: move money from the shared folder onto a
                                      card (does not reset the window). One-way only — never card → folder. */}
      {folderTransferOpen &&
      <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4" onClick={() => !isSaving && setFolderTransferOpen(false)}>
          <div className="w-full max-w-md rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-xl p-5 space-y-4" onClick={(e) => e.stopPropagation()}>
            <div>
              <div className="text-sm font-semibold text-slate-900 dark:text-slate-50">Folder Transfer</div>
              <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">Move money from the folder onto a card. Does not reset the tracking window. Transfers out of the folder only — never into it.</div>
            </div>
            <div className="flex items-center justify-between rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-2">
              <span className="text-xs font-medium text-slate-500 dark:text-slate-400">From</span>
              <span className="text-sm font-semibold text-blue-600 dark:text-blue-400">Folder · {fmtMoney(folderTotal)} available</span>
            </div>
            <label className="block space-y-1">
              <span className="text-xs font-medium text-slate-600 dark:text-slate-300">Amount</span>
              <Input
              type="number"
              step="0.01"
              min="0"
              max={folderTotal}
              placeholder={`available ${fmtMoney(folderTotal)}`}
              value={folderTransferAmount}
              disabled={isSaving}
              onChange={(e) => setFolderTransferAmount(e.target.value)} />
            
            </label>
            <label className="block space-y-1">
              <span className="text-xs font-medium text-slate-600 dark:text-slate-300">To card</span>
              <select
              className="w-full h-9 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-2 text-sm text-slate-900 dark:text-slate-50"
              value={folderTransferToLocId}
              disabled={isSaving}
              onChange={(e) => setFolderTransferToLocId(e.target.value)}>
              
                <option value="">Select destination card…</option>
                {(config?.locations || []).map((loc) =>
              <option key={loc.location_id} value={loc.location_id}>{loc.name || loc.location_id}</option>
              )}
              </select>
            </label>
            <div className="flex gap-2 justify-end">
              <Button size="sm" variant="outline" onClick={() => setFolderTransferOpen(false)} disabled={isSaving}>Cancel</Button>
              <Button size="sm" className='bg-blue-600 hover:bg-blue-700 text-white' onClick={saveFolderTransfer} disabled={isSaving}>
                {isSaving ? 'Transferring…' : 'Transfer'}
              </Button>
            </div>
          </div>
        </div>
      }

      {/* Funds Transfer overlay: move money from one card to another (does not reset the window) */}
      {transferFromLoc &&
      <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4" onClick={() => !isSaving && setTransferFromLoc(null)}>
          <div className="w-full max-w-md rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-xl p-5 space-y-4" onClick={(e) => e.stopPropagation()}>
            <div>
              <div className="text-sm font-semibold text-slate-900 dark:text-slate-50">Funds Transfer</div>
              <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">Move money from this card to another card. Does not reset the tracking window.</div>
            </div>
            <div className="flex items-center justify-between rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-2">
              <span className="text-xs font-medium text-slate-500 dark:text-slate-400">From</span>
              <span className="text-sm font-semibold text-slate-900 dark:text-slate-50">{transferFromLoc.name || transferFromLoc.location_id}</span>
            </div>
            <label className="block space-y-1">
              <span className="text-xs font-medium text-slate-600 dark:text-slate-300">Amount</span>
              <Input
              type="number"
              step="0.01"
              min="0"
              autoFocus
              inputMode="decimal"
              placeholder={`available ~${fmtMoney(perLocation.find((l) => l.location_id === transferFromLoc.location_id)?.cardEstimate || 0)}`}
              value={transferAmount}
              disabled={isSaving}
              onChange={(e) => setTransferAmount(e.target.value)} />
            
            </label>
            <label className="block space-y-1">
              <span className="text-xs font-medium text-slate-600 dark:text-slate-300">To card</span>
              <select
              className="w-full h-9 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-2 text-sm text-slate-900 dark:text-slate-50"
              value={transferToLocId}
              disabled={isSaving}
              onChange={(e) => setTransferToLocId(e.target.value)}>
              
                <option value="">Select destination card…</option>
                {(config?.locations || []).filter((loc) => loc.location_id !== transferFromLoc.location_id).map((loc) =>
              <option key={loc.location_id} value={loc.location_id}>{loc.name || loc.location_id}</option>
              )}
              </select>
            </label>
            <div className="flex gap-2 justify-end">
              <Button size="sm" variant="outline" onClick={() => setTransferFromLoc(null)} disabled={isSaving}>Cancel</Button>
              <Button size="sm" className='bg-blue-600 hover:bg-blue-700 text-white' onClick={saveTransfer} disabled={isSaving}>
                {isSaving ? 'Transferring…' : 'Transfer'}
              </Button>
            </div>
          </div>
        </div>
      }

      {/* UNCOLLECTED BY DRIVER (owner request Dec 17 2026) — one card per driver,
              the same card layout as the store cards minus the Driver badges, ordered
              by the app's driver sort order. Sits above the badge guide, where the
              Payment Discrepancies section used to be. Drivers never see it (their
              own rows are already the only ones they get). */}
      {!driverScopeId && uncollectedByDriver.size > 0 && (() => {
        const groups = [...uncollectedByDriver.values()].map((g) => {
          const rows = [...g.today, ...g.past];
          return { ...g, rows, count: rows.length, total: rows.reduce((a, r) => a + (Number(r.amount) || 0), 0) };
        }).filter((g) => g.count > 0);
        groups.sort((a, b) => {
          const ai = a.driverId != null && driverOrderIndex.has(String(a.driverId)) ? driverOrderIndex.get(String(a.driverId)) : Number.MAX_SAFE_INTEGER;
          const bi = b.driverId != null && driverOrderIndex.has(String(b.driverId)) ? driverOrderIndex.get(String(b.driverId)) : Number.MAX_SAFE_INTEGER;
          if (ai !== bi) return ai - bi;
          return String(a.driverName || '').localeCompare(String(b.driverName || ''));
        });
        const grandTotal = groups.reduce((a, g) => a + g.total, 0);
        const grandCount = groups.reduce((a, g) => a + g.count, 0);
        const sumOfRows = (rows) => rows.reduce((a, r) => a + (Number(r.amount) || 0), 0);
        return (
          <div className="mt-4 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="text-sm font-semibold text-slate-700 dark:text-slate-200">Uncollected By Driver</div>
              <div className="text-[11px] tabular-nums text-slate-500 dark:text-slate-400">{grandCount} COD{grandCount === 1 ? '' : 's'} · {fmtMoney(grandTotal)}</div>
            </div>
            {/* SAME WIDTH AS THE STORE CARDS (owner request Dec 18 2026: "Those new
                 Uncollected By Driver cards lets make them the same width as the store
                 cards"). Each driver card rides the identical flex row and width band
                 the store cards use — 320 min / 380 max, 340 basis, flex-1, full width
                 on a phone — so a driver card sits directly under a store card instead
                 of stretching the whole page, and the row wraps and centres the same
                 way. Header and body mirror the store card shell: a px-4 pt-3 pb-2
                 header with a bottom rule, then a py-2 px-2 body. */}
            <div className="flex flex-wrap justify-center gap-3">
            {groups.map((g) =>
              <div key={g.key} className="rounded-xl border-2 bg-white dark:bg-slate-900 overflow-hidden w-full min-w-0 sm:w-[360px] sm:min-w-[320px] sm:max-w-[380px] sm:flex-1 sm:basis-[340px]" style={{ borderColor: 'var(--border-slate-200, #e2e8f0)' }}>
                <div className="px-4 pt-3 pb-2 border-b border-slate-100 dark:border-slate-800">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-sm font-semibold text-slate-900 dark:text-slate-50 truncate">{g.driverName || (g.driverId ? driverNameById.get(String(g.driverId)) : null) || 'No driver'}</div>
                      <div className="text-slate-400 text-[13px]">{g.count} uncollected COD{g.count === 1 ? '' : 's'}</div>
                    </div>
                    <div className="shrink-0 text-sm font-bold tabular-nums text-amber-600 dark:text-amber-400">{fmtMoney(g.total)}</div>
                  </div>
                </div>
                <div className="py-2 px-2">
                <CardCodList
                    hideDriverBadge
                    sections={[
                    g.today.length ? { label: 'Uncollected Today', color: '#d97706', rows: g.today, total: sumOfRows(g.today) } : null,
                    g.past.length ? { label: 'Uncollected Past', color: '#64748b', rows: g.past, total: sumOfRows(g.past) } : null].
                    filter(Boolean)}
                    canMarkSpend={!!currentUser}
                    isOwner={ownerCanEdit}
                    canEditNotes={canEditBalanceNotes}
                    balanceNotesById={balanceNotesById}
                    driverNotesById={driverNotesById}
                    onEditNote={(row) => {setNoteTarget({ ...row, cardLocId: row?.locId || null });setNoteDraft(String(balanceNotesById[String(row.delivery_id)]?.note || ''));}}
                    onViewDriverNote={(row, note) => setDriverNoteView({ patientName: row?.patientName || null, sub: row?.sub || null, amount: row?.amount, note })}
                    onMarkSpend={markCardSpend}
                    onSetSpendMode={setCardSpendMode}
                    onMarkRefunded={markFailedRefunded}
                    onCashToCard={cashToCard}
                    onRefundCod={refundCod}
                    combineCandidates={combineCandidates}
                    locationOrder={(config?.locations || []).map((l) => l.location_id)} />
                </div>
              </div>
              )}
            </div>
          </div>);
      })()}

      {/* HOW THE BADGES WORK (owner request Oct 9 2026): short usage guide
                for the clickable badges, collapsed by default at the bottom of the
                page. The S/F/L line is owner-only (drivers see settled amounts
                only). Drivers see a scope note — they only see their own rows. */}
      <details className="mt-4 rounded-xl border border-slate-200 dark:border-slate-700/60 bg-white dark:bg-slate-800/60 p-3">
        <summary className="cursor-pointer select-none text-sm font-semibold text-slate-700 dark:text-slate-200">
          How the badges work
        </summary>
        <div className="mt-3 space-y-2.5 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
          <div className="flex items-start gap-2">
            <span className="mt-0.5 shrink-0 inline-flex items-center rounded-full border border-sky-200 bg-sky-50 px-2 py-0.5 text-[10px] font-semibold text-sky-700 dark:border-sky-800 dark:bg-sky-900/40 dark:text-sky-300">Card Spend</span>
            <span>A pending COD with this pill is charged to the card and deducts from that card's balance estimate. Tap it to mark it <span className="font-semibold">Not Tapped</span> — the deduction stops.</span>
          </div>
          <div className="flex items-start gap-2">
            <span className="mt-0.5 shrink-0 inline-flex items-center rounded-full border border-violet-200 bg-violet-50 px-2 py-0.5 text-[10px] font-semibold text-violet-700 dark:border-violet-800 dark:bg-violet-900/40 dark:text-violet-300">Not Tapped</span>
            <span>Tap the pill again to flip it back to <span className="font-semibold">Card Spend</span> — the pending COD deducts from the card estimate again.</span>
          </div>
          <div className="flex items-start gap-2">
            <span className="mt-0.5 shrink-0 inline-flex items-center rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 dark:border-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300">Cash</span>
            <span>A cash-collected COD still keeps its amount deducted from the card — the drawer money isn't back on the card yet. Tap the badge to correct the tender: tick other items to combine them into <span className="font-semibold">one swipe</span>, then pick Debit or Credit — fees are computed on the swipe total and the net settles onto the card.</span>
          </div>
          <div className="flex items-start gap-2">
            <span className="mt-0.5 shrink-0 inline-flex items-center rounded-full border border-slate-200 bg-slate-50 px-2 py-0.5 text-[10px] font-semibold text-slate-600 dark:border-slate-700 dark:bg-slate-700/40 dark:text-slate-300">Debit / Credit</span>
            <span>Tap to switch the tender type, or revert to Cash — reverting puts the money back in the drawer, so the full amount deducts from the card balance again.</span>
          </div>
          <div className="flex items-start gap-2">
            <span className="mt-0.5 shrink-0 inline-flex items-center rounded-full border border-red-300 bg-red-50 px-2 py-0.5 text-[10px] font-semibold text-red-700 dark:border-red-800 dark:bg-red-900/40 dark:text-red-300">Failed</span>
            <span>A failed delivery's COD stays in Uncollected and keeps deducting from the card (the goods were charged). Tap the badge once the refund is registered in Square — the amount returns to the card balance and the row clears.</span>
          </div>
          {ownerCanEdit &&
          <div className="flex items-start gap-2">
            <span className="mt-0.5 shrink-0 font-mono text-[10px] font-semibold text-slate-500 dark:text-slate-400">S: F: L:</span>
            <span>On collected rows: S = Square fee, F = folder, L = loan — the amount after them is what settled back onto the card.</span>
          </div>
          }
          



          
        </div>
      </details>

      </div>);

}