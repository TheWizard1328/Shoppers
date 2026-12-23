/**
 * The Collected-today COD list rendered inside each Square Balances store card.
 *
 * OWNER REQUEST (Dec 19 2026, code scan finding #1): "CardCodList is still
 * defined inline ... extract CardCodList plus the COD/refund tabs into their own
 * files." It was 628 lines inside a 6,162-line page module, which made the
 * money page impossible to scan. Moved here verbatim, no logic changes: the page
 * renders it at two call sites (the store cards and the refund/COD tab), so both
 * keep working off this one definition.
 */
import { useState } from 'react';
import { Loader2, PenLine, StickyNote } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { edmontonBusinessDayKey } from '@/components/utils/albertaTime';
import { DriverBadge, DriverInitialsBadge, StoreAbbrevBadge, driverInitialsByDriver } from './CodCardBadges';
import { fmtMoney } from './squareBalancesFormat';

export default function CardCodList({ sections, canMarkSpend, onMarkSpend, onSetSpendMode, onMarkRefunded, onCashToCard, onRefundCod, loading, isOwner = true, combineCandidates = null, locationOrder = [], cardLocId = null, onDismissSwipeKey = null,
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
              [{ storeAbbrev: r.storeAbbrev, storeColor: r.storeColor, patientName: r.patientName, amount: r.amount, sub: r.sub, driverName: r.driverName, driver_id: r.driver_id }];
              // OWNER REQUEST (Dec 22 2026): "use the drivers badges with just
              // their initials before each of the patients names if the assigned
              // driver for any of them are different". A combined transaction can
              // span drivers (MD Inderjit/Mathew, CW Mahsa/Robert, SC Jennifer/
              // Erin paid by Robert), so each patient row names its own driver as
              // an initial pill; the footer then names the driver who PAID.
              const itemDrivers = combinedList ? rowItems.map((it) => it.driverName).filter(Boolean) : [];
              const mixedDrivers = new Set(itemDrivers.map((n) => String(n).trim().toLowerCase())).size > 1;
              const initialsByDriver = mixedDrivers ? driverInitialsByDriver(itemDrivers) : null;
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
                  {mixedDrivers &&
                      <DriverInitialsBadge
                        name={it.driverName}
                        driverId={it.driver_id}
                        initials={initialsByDriver?.get(String(it.driverName || '').trim().toLowerCase())} />
                      }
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
                  {/* PAYER, NOT ASSIGNEE (owner request Dec 22 2026): "the name
                           next to the Transaction Date/Time should be Robert" on a
                           three-driver swipe Robert paid for. r.paidByName is the
                           driver whose Square team member rang the payment (stamped
                           by squareLedgerSync) or the user who converted the tender
                           in the app; it falls back to the assigned driver, which is
                           what every single-driver row has always shown. */}
                  {(r.paidByName || r.driverName) && !hideDriverBadge &&
                      <DriverBadge name={r.paidByName || r.driverName} driverId={r.paidById || r.driver_id} />}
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
