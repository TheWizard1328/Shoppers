import React, { useState, useEffect, useRef } from 'react';
import { ChevronDown, Check, ArrowRight } from 'lucide-react';
import { base44 } from '@/api/base44Client';
import { useUser } from '../utils/UserContext';
import { getPeriodNetAmount, sumDeductionAmounts } from './payrollSummaryCalculations';
import { applyStillOwedToNotes } from './stillOwedNote';
import { formatPayrollAmount } from '@/components/utils/currencyFormat';
import AddToPaidDialog from './AddToPaidDialog';
import { projectDriverPayroll, loadProjectionHistory, monthlyFeeProjectionFactor, isPeriodInProgress } from './payrollProjection';
import ProjectedAmount from './ProjectedAmount';

/**
 * PAID BOX COLOUR CODING (owner request Dec 3 2026) — identical rules to the
 * desktop Paid box: $0.00 yellow, below Net red, at/above Net green (and the
 * + button is disabled). Inline background so it beats bg-white / dark:bg-*
 * without an !important utility.
 */
const paidFillStyle = (paid, net) => {
  const p = Number(paid) || 0;
  const n = Number(net) || 0;
  if (p === 0) return { backgroundColor: 'rgba(250, 204, 21, 0.32)' };
  if (p + 0.005 < n) return { backgroundColor: 'rgba(239, 68, 68, 0.26)' };
  return { backgroundColor: 'rgba(16, 185, 129, 0.26)' };
};
const paidCoversNet = (paid, net) => {
  const p = Number(paid) || 0;
  const n = Number(net) || 0;
  return p > 0 && p + 0.005 >= n;
};

/** OWNER REQUEST (Dec 9 2026): the green check beside the + shows only while
 *  the driver is short by a real cent. */
const paidIsShort = (paid, net) => {
  const p = Number(paid) || 0;
  const n = Number(net) || 0;
  return n > 0 && p + 0.005 < n;
};

/** OWNER REQUEST (Dec 9 2026): once Paid equals what is owed to the cent, the
 *  + and the green check both disappear. */
const paidMatchesNet = (paid, net) => {
  const p = Number(paid) || 0;
  const n = Number(net) || 0;
  return Math.abs(p - n) < 0.005;
};

/**
 * Mobile-friendly payroll card for displaying driver payroll
 * Collapses stats into expandable sections and stacks pay summary vertically
 */
export default function PayrollMobileCard({
  wsRevision = 0,
  data,
  isAdmin,
  canFinalize,
  driverHasConfirmed,
  adminHasFinalized,
  showBadge,
  canShowConfirmButton,
  onConfirmClick,
  isFinalizing,
  formatCurrency,
  deliveries = [],
  patients = [],
  currentPeriod = null,
  bonusAmount = 0,
  appFeeAmount = 0,
  appFeePercent = 0,
  ytdDataByDriver = {},
  isPeriodEndOfMonth = false,
  onDeductionsClick,
  onBonusClick,
  onAppFeeClick,
  onNotesClick,
  onPaidAmountSave,
  onForwardVariance,
  isVarianceForwarded = false,
  // OWNER REQUEST (Jan 1 2027): a cycle that is a whole cycle behind still owes
  // money with nothing entered in Paid, so the Underpaid line and its Forward
  // pill must print there too.
  showZeroPaidArrears = false,
  appUsers = [],
  // The page's own record for this driver and period. Previously passed but never
  // read, which is why this card had to ask the server for something the page
  // already had.
  payrollRecord: pagePayrollRecord = null
}) {
  const [expandedSection, setExpandedSection] = useState(null);
  const { currentUser } = useUser();
  const [payrollRecordId, setPayrollRecordId] = useState(null);
  const [payrollRecord, setPayrollRecord] = useState(null);
  const [forwardingVariance, setForwardingVariance] = useState(false);
  const [adminNotes, setAdminNotes] = useState('');
  const [driverNotes, setDriverNotes] = useState('');
  const [isSavingAdmin, setIsSavingAdmin] = useState(false);
  const [isSavingDriver, setIsSavingDriver] = useState(false);
  const [paidDraft, setPaidDraft] = useState('0.00');
  // The last paid amount this card painted from a record, so a page refresh that
  // carries the same value never overwrites an amount being typed in Paid.
  const lastAppliedPaidRef = useRef(null);
  // PAID FIELD UX (owner Nov 29 2026): comma-grouped when unfocused, raw while
  // editing, and a small + that opens AddToPaidDialog for a top-up payment.
  const [paidFocused, setPaidFocused] = useState(false);
  const [showAddPaid, setShowAddPaid] = useState(false);
  // Projected gross/net for a period in progress (owner request Dec 17 2026).
  const [projection, setProjection] = useState(null);

  const toLocalYMD = (d) => {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const da = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${da}`;
  };

  // OWNER (Jan 1 2027): "the Forward button [was] supposed to be visible too for a
  // $0 paid driver". This card used to learn its own record from ONE network filter
  // on mount, so a refused or rate-limited read left payrollRecordId null — and the
  // Forward pill, the only control gated on that id, silently vanished while the
  // Underpaid line still printed. The page already holds this driver's record for
  // the selected period (and refreshes it over the websocket), so that record is
  // used first with no request at all; the server is only asked when the page has
  // nothing for this driver and period.
  React.useEffect(() => {
    if (!currentPeriod || !data?.driver?.id) return;
    const startStr = toLocalYMD(currentPeriod.start);
    const endStr = toLocalYMD(currentPeriod.end);
    const applyRecord = (rec) => {
      const paidStr = (Number(rec?.paid_amount) || 0).toFixed(2);
      if (rec) {
        setPayrollRecordId(rec.id);
        setPayrollRecord(rec);
        setAdminNotes(rec.admin_notes || '');
        setDriverNotes(rec.driver_notes || '');
      } else {
        setPayrollRecordId(null);
        setPayrollRecord(null);
        setAdminNotes('');
        setDriverNotes('');
      }
      // Only a changed paid amount touches the field, so a refresh cannot wipe
      // what the admin is typing.
      if (lastAppliedPaidRef.current !== paidStr) {
        lastAppliedPaidRef.current = paidStr;
        setPaidDraft(paidStr);
      }
    };
    const dayOnly = (v) => String(v || '').slice(0, 10);
    // 1. Offline first: the record the page already loaded, no request.
    if (pagePayrollRecord && dayOnly(pagePayrollRecord.pay_period_start) === startStr &&
        dayOnly(pagePayrollRecord.pay_period_end) === endStr) {
      applyRecord(pagePayrollRecord);
      return;
    }
    // 2. Only a driver the page has no record for falls back to the server.
    (async () => {
      try {
        const list = await base44.entities.Payroll.filter({ driver_id: data.driver.id, pay_period_start: startStr, pay_period_end: endStr }, '-updated_date', 1);
        applyRecord(Array.isArray(list) ? list[0] : list);
      } catch (_) {/* no-op */}
    })();
  // wsRevision: another device edited notes or paid, so re-read this driver's record
  }, [currentPeriod?.start, currentPeriod?.end, data?.driver?.id, wsRevision, pagePayrollRecord?.id, pagePayrollRecord?.updated_date]);

  const canEditDriverNotes = isAdmin || currentUser?.id === data.driver.id;
  const canEditAdminNotes = !!isAdmin;

  const saveAdminNotes = async (value) => {
    if (!payrollRecordId || !canEditAdminNotes) return;
    setIsSavingAdmin(true);
    try {await base44.entities.Payroll.update(payrollRecordId, { admin_notes: value });} finally
    {setIsSavingAdmin(false);}
  };

  const saveDriverNotes = async (value) => {
    if (!payrollRecordId || !canEditDriverNotes) return;
    setIsSavingDriver(true);
    try {await base44.entities.Payroll.update(payrollRecordId, { driver_notes: value });} finally
    {setIsSavingDriver(false);}
  };

  const toggleSection = (section) => {
    setExpandedSection(expandedSection === section ? null : section);
  };

  const periodDeductions = sumDeductionAmounts(payrollRecord?.deductions || data?.deductionsArray || []);
  const periodBonus = bonusAmount || 0;
  const periodAppFee = appFeeAmount || 0;
  // Month-end app fee projection (owner Dec 17 2026): the fee is a share of the
  // month's fee pool, so it is projected by day-scaling the month, and only when
  // this is the month-end cycle and a fee % is actually set.
  // OWNER REPORT (Jan 1 2027): a finished pay cycle must not carry an estimate,
  // and the month being scaled is the PERIOD's month, never the clock's (Jan 1
  // turned the Dec 16-31 fee into a ~16,837.65 projection).
  const periodInProgress = isPeriodInProgress(currentPeriod?.start, currentPeriod?.end);
  const showProjectedAppFee = periodInProgress && isPeriodEndOfMonth && (Number(appFeePercent) || 0) > 0;
  const projectedAppFeeAmount = showProjectedAppFee
    ? Math.round(periodAppFee * monthlyFeeProjectionFactor(new Date(), currentPeriod?.end) * 100) / 100
    : 0;
  const periodGross = data?.grandTotal || 0;
  const periodTax = data?.taxAmount || 0;
  const paidAmountValue = Number(payrollRecord?.paid_amount) || 0;
  const periodNet = getPeriodNetAmount({
    grandTotal: periodGross,
    taxAmount: periodTax,
    bonusPay: periodBonus,
    deductions: payrollRecord?.deductions || data?.deductionsArray || [],
    appFeeAmount: periodAppFee
  });
  // OWNER (Jan 1 2027): "we also need to make sure that once the paid amount is
  // equal to the net the paid field gets locked too." Paid in full settles the box
  // like a forward does; the lock stands down while the box is focused so the
  // keystroke that completes the amount still reaches its blur save.
  const paidAtNet = periodNet > 0.005 && paidMatchesNet(Number.parseFloat(paidDraft || '0') || 0, periodNet);
  const paidFieldLocked = (isVarianceForwarded || paidAtNet) && !paidFocused;

  // PROJECTION (owner request Dec 17 2026). Display only: it never touches the
  // Paid box, Finalize, the PDF or the saved Payroll record. Scalars only in the
  // dependency list — the deductions array is reduced to its sum so a re-created
  // array upstream cannot re-run this effect forever.
  React.useEffect(() => {
    let cancelled = false;
    if (!currentPeriod?.start || !currentPeriod?.end || !data?.driver?.id) {
      setProjection(null);
      return () => { cancelled = true; };
    }
    (async () => {
      const historyByDriver = await loadProjectionHistory({ before: currentPeriod.start });
      if (cancelled) return;
      const next = projectDriverPayroll({
        periodStart: currentPeriod.start,
        periodEnd: currentPeriod.end,
        grossSoFar: periodGross,
        deliveriesSoFar: data?.totalDeliveries || 0,
        taxAmount: periodTax,
        deductions: [{ amount: periodDeductions }],
        appFeeAmount: periodAppFee,
        projectedAppFee: projectedAppFeeAmount,
        history: historyByDriver?.get?.(data.driver.id) || [],
      });
      if (!cancelled) setProjection(next);
    })();
    return () => { cancelled = true; };
  }, [currentPeriod?.start, currentPeriod?.end, data?.driver?.id, periodGross, data?.totalDeliveries, periodTax, periodAppFee, projectedAppFeeAmount, periodDeductions]);

  // OWNER REQUEST (Dec 9 2026): the green check pays exactly what is still owed.
  // Same write path as the Paid box and Add to Paid, so the WebSocket
  // transmission and the Still Owed note stay identical.
  const payExactOwed = async () => {
    const target = Math.round((Number(periodNet) || 0) * 100) / 100;
    setPaidDraft(target.toFixed(2));
    if (payrollRecordId && onPaidAmountSave) {
      await onPaidAmountSave(data.driver.id, target);
      setPayrollRecord((prev) => prev ? { ...prev, paid_amount: target } : prev);
      const owedLocal = applyStillOwedToNotes(driverNotes, periodNet, target);
      if (owedLocal.changed) setDriverNotes(owedLocal.notes);
    }
  };



  const driverAppUser = appUsers.find((au) => au && (au.user_id === data.driver.id || au.id === data.driver.id));
  const eTransEmail = driverAppUser?.ETrans_Email || data.driver?.ETrans_Email || null;

  return (
    <div className="bg-white dark:bg-slate-900 px-2 rounded-lg space-y-3 dark:bg-slate-800/50 w-full max-w-full overflow-hidden">
      {/* Driver Name Header */}
      {/* OWNER REQUEST (Dec 16 2026): "align the confirmed payroll green check
          mark all the way to the right side." The confirmed/finalized check was
          rendered INSIDE the name heading, so it sat directly after the email
          address and the right edge of the card stayed empty. It now lives in
          the header's right-hand column (shrink-0, ml-auto) beside the Confirm
          button, matching the desktop card in PayrollSummaryCard. */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex-1 min-w-0">
          <h3 className="font-semibold text-body">
            {data.driver.user_name || data.driver.full_name}
            {eTransEmail &&
              <span className="text-xs font-normal text-slate-500 dark:text-slate-400 ml-1">(E-Trans: {eTransEmail})</span>
            }
          </h3>
        </div>
        <div className="flex items-center gap-2 shrink-0 ml-auto">
          {canShowConfirmButton &&
          <button
            onClick={onConfirmClick}
            disabled={isFinalizing}
            className="px-3 py-1.5 rounded text-xs font-medium gap-1 bg-emerald-600 hover:bg-emerald-700 text-white disabled:opacity-50 disabled:cursor-not-allowed transition-colors">

              {isFinalizing ? 'Confirming...' : 'Confirm'}
            </button>
          }
          {showBadge &&
          <span className="inline-flex items-center justify-center w-5 h-5 shrink-0 rounded-full bg-emerald-500"
          title={isAdmin ? 'Driver confirmed' : 'Admin finalized'}>
              <svg className="w-3 h-3 text-white" fill="currentColor" viewBox="0 0 20 20">
                <path fillRule="evenodd" d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z" clipRule="evenodd" />
              </svg>
            </span>
          }
        </div>
      </div>

      {/* Deliveries Section - Collapsible */}
      <div className="border rounded border-slate-200 dark:border-slate-700">
        <button
          onClick={() => toggleSection('deliveries')}
          className="w-full px-3 py-2 flex items-center justify-between bg-slate-50 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 transition-colors">

          <span className="text-xs font-semibold text-body-2">Deliveries</span>
          <ChevronDown
            className="w-4 h-4 transition-transform text-soft" style={{ transform: expandedSection === 'deliveries' ? 'rotate(180deg)' : 'rotate(0deg)' }} />

        </button>
        {expandedSection === 'deliveries' &&
        <div className="px-3 py-2 text-xs font-mono flex flex-col justify-between overflow-x-hidden w-full bg-slate-50 dark:bg-slate-800 border-t border-slate-200 dark:border-slate-700" style={{ minHeight: '120px' }}>
            {/* 5-column grid layout */}
            <div className="space-y-1" style={{ display: 'grid', gridTemplateColumns: '1fr 0.5fr 0.8fr 0.35fr 1fr', columnGap: '0.25rem', fontSize: '0.75rem', fontFamily: 'monospace', minWidth: 0, width: '100%' }}>
              {/* Total */}
              <span className="text-label">Total:</span>
              <span className="font-semibold text-right text-body">{data.totalDeliveries}x</span>
              <span className="text-right text-label">@ {formatCurrency(data.payRate)}</span>
              <span className="text-label">= $</span>
              <span className="font-semibold text-right text-body">{data.totalBasePay.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>

              {/* Extra KM */}
              <span style={{ display: data.totalExtraKm > 0 ? 'block' : 'none' }} className="text-label">Extra KM:</span>
              <span className="font-semibold text-right text-body" style={{ display: data.totalExtraKm > 0 ? 'block' : 'none' }}>{data.totalExtraKm.toFixed(2)}km</span>
              <span className="text-right text-label" style={{ display: data.totalExtraKm > 0 ? 'block' : 'none' }}>@ {formatCurrency(data.extraKmRate, 3)}</span>
              <span style={{ display: data.totalExtraKm > 0 ? 'block' : 'none' }} className="text-label">= $</span>
              <span className="font-semibold text-right text-body" style={{ display: data.totalExtraKm > 0 ? 'block' : 'none' }}>{data.totalExtraKmPay.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>

              {/* Oversized */}
              <span style={{ display: data.oversizedCount > 0 ? 'block' : 'none' }} className="text-label">Oversized:</span>
              <span className="font-semibold text-right text-body" style={{ display: data.oversizedCount > 0 ? 'block' : 'none' }}>{data.oversizedCount}x</span>
              <span className="text-right text-label" style={{ display: data.oversizedCount > 0 ? 'block' : 'none' }}>@ {formatCurrency(data.oversizedRate)}</span>
              <span style={{ display: data.oversizedCount > 0 ? 'block' : 'none' }} className="text-label">= $</span>
              <span className="font-semibold text-right text-body" style={{ display: data.oversizedCount > 0 ? 'block' : 'none' }}>{data.totalOversizedPay.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
            </div>

            {/* Failed & Returns counts */}
            <div className="flex items-center gap-3 pt-1 border-t border-surface">
              {(data.failedCount > 0 || data.returnsCount > 0 || Number(data.afterHoursCount) > 0 || Number(data.noChargeCount) > 0) &&
            <>
                  <span style={{ color: 'var(--text-red-600)' }}>Failed: <span className="font-semibold">{data.failedCount}</span></span>
                  <span style={{ color: 'var(--text-orange-600)' }}>Returns: <span className="font-semibold">{data.returnsCount}</span></span>
                  <span className="text-label">A/H: <span className="font-semibold">{Number(data.afterHoursPickupCount) || 0}p + {Number(data.afterHoursDeliveryCount) || 0}d</span></span>
                  <span className="text-label">N/C: <span className="font-semibold">{Number(data.noChargeCount) || 0}</span></span>
                </>
            }
            </div>
          </div>
        }
      </div>

      {/* Pay Summary - Table Layout with Aligned Columns */}
      {currentPeriod &&
      <div className="px-2 py-2 rounded-lg border w-full overflow-x-hidden bg-surface border-surface" style={{ fontVariantNumeric: 'tabular-nums' }}>
        <div className="text-xs font-mono text-body" style={{ minWidth: 0, width: '100%' }}>
          {/* Header Row */}
          <div className="grid gap-1 mb-2 font-semibold pb-1 border-b text-body-2 border-surface" style={{ gridTemplateColumns: '1fr 14px 60px 14px 74px', columnGap: '2px' }}>
            <div></div>
            <div></div>
            <div className="text-right">Period</div>
            <div style={{ borderLeft: '1px solid var(--border-slate-300)' }}></div>
            <div className="text-right">YTD</div>
          </div>

          {/* Net */}
          <div className="grid gap-1" style={{ gridTemplateColumns: '1fr 14px 60px 14px 74px', columnGap: '2px' }}>
            <div className="text-left text-label flex justify-between items-baseline">Gross:<ProjectedAmount value={projection?.projectedGross} /></div>
            <div className="text-right text-label">$</div>
            <div className="text-right font-semibold">{formatPayrollAmount(periodGross)}</div>
            <div className="text-right text-label" style={{ borderLeft: '1px solid var(--border-slate-300)' }}>$</div>
            <div className="text-right font-semibold">{formatPayrollAmount((ytdDataByDriver[data.driver.id]?.ytdGrossPay || 0))}</div>
          </div>

          {/* Tax (if any) */}
          {((data.taxAmount || 0) > 0 || (ytdDataByDriver[data.driver.id]?.ytdTaxAmount || 0) > 0) &&
          <div className="grid gap-1" style={{ gridTemplateColumns: '1fr 14px 60px 14px 74px', columnGap: '2px' }}>
            <div className="text-left text-label flex justify-between items-baseline">Tax:<ProjectedAmount value={projection?.projectedTax} title="Projected tax for this pay period" /></div>
            <div className="text-right text-label">$</div>
            <div className="text-right font-semibold">{formatPayrollAmount(periodTax)}</div>
            <div className="text-right text-label" style={{ borderLeft: '1px solid var(--border-slate-300)' }}>$</div>
            <div className="text-right font-semibold">{formatPayrollAmount((ytdDataByDriver[data.driver.id]?.ytdTaxAmount || 0))}</div>
          </div>
          }

          {/* Deductions (if any) */}
          {(isAdmin || periodDeductions !== 0 || (ytdDataByDriver[data.driver.id]?.ytdDeductionsAmount || 0) !== 0) &&
          (() => {
            const ytdDed = ytdDataByDriver[data.driver.id]?.ytdDeductionsAmount || 0;
            const isNeg = periodDeductions < 0;
            const isYtdNeg = ytdDed < 0;
            const dedLabel = periodDeductions < 0 ? "Add On's:" : "Deductions:";
            return (
            <div className="grid gap-1" style={{ gridTemplateColumns: '1fr 14px 60px 14px 74px', columnGap: '2px', color: isNeg ? '#16a34a' : '#ef4444' }}>
              <div className="text-left">
                {isAdmin && onDeductionsClick ?
                <span onClick={() => onDeductionsClick(data.driver.id)} className="text-blue-600 hover:text-blue-700 font-medium cursor-pointer">
                    {dedLabel}
                  </span> :
                dedLabel
                }
              </div>
              <div className="text-right">{isNeg ? '+$' : '-$'}</div>
              <div className="text-right font-semibold">{formatPayrollAmount(Math.abs(periodDeductions))}</div>
              <div className="text-right" style={{ color: isYtdNeg ? '#16a34a' : '#ef4444', borderLeft: '1px solid var(--border-slate-300)' }}>{isYtdNeg ? '+$' : '-$'}</div>
              <div className="text-right font-semibold" style={{ color: isYtdNeg ? '#16a34a' : '#ef4444' }}>{formatPayrollAmount(Math.abs(ytdDed))}</div>
            </div>
            );
          })()
          }

          {/* Bonus (if any) */}
          {(isAdmin || (bonusAmount || 0) > 0 || (ytdDataByDriver[data.driver.id]?.ytdBonusAmount || 0) > 0) &&
          <div className="grid gap-1" style={{ gridTemplateColumns: '1fr 14px 60px 14px 74px', columnGap: '2px', color: 'var(--text-blue-700)' }}>
              <div className="text-left">
                {isAdmin && onBonusClick ?
              <span onClick={() => onBonusClick(data.driver.id)} className="text-blue-600 hover:text-blue-700 font-medium cursor-pointer">
                    Bonus:
                  </span> :

              'Bonus:'
              }
              </div>
              <div className="text-right">+$</div>
              <div className="text-right font-semibold">{formatPayrollAmount((bonusAmount || 0))}</div>
              <div className="text-right" style={{ borderLeft: '1px solid var(--border-slate-300)' }}>+$</div>
              <div className="text-right font-semibold">{formatPayrollAmount((ytdDataByDriver[data.driver.id]?.ytdBonusAmount || 0))}</div>
            </div>
          }

          {/* App Fee (if any) */}
          {isAdmin && (isPeriodEndOfMonth || (appFeeAmount || 0) > 0 || (ytdDataByDriver[data.driver.id]?.ytdAppFeeAmount || 0) > 0) &&
          <div className="grid gap-1" style={{ gridTemplateColumns: '1fr 14px 60px 14px 74px', columnGap: '2px', color: 'var(--text-purple-700)' }}>
              <div className="text-left flex justify-between items-baseline">
                {onAppFeeClick ?
              <button onClick={() => onAppFeeClick(data.driver.id)} className="text-blue-600 hover:text-blue-700 font-medium">
                    App Fee %:
                  </button> :

              'App Fee %:'
              }
              {showProjectedAppFee && <ProjectedAmount value={projection?.projectedAppFee} title="Projected app fee for the month" />}
              </div>
              <div className="text-right">+$</div>
              <div className="text-right font-semibold">{formatPayrollAmount((appFeeAmount || 0))}</div>
              <div className="text-right" style={{ borderLeft: '1px solid var(--border-slate-300)' }}>+$</div>
              <div className="text-right font-semibold">{formatPayrollAmount((ytdDataByDriver[data.driver.id]?.ytdAppFeeAmount || 0))}</div>
            </div>
          }

          {/* Gross (bold, divider) */}
          <div className="grid gap-1 pt-1 border-t font-bold border-surface" style={{ gridTemplateColumns: '1fr 14px 60px 14px 74px', columnGap: '2px', color: '#10b981' }}>
            <div className="text-left flex justify-between items-baseline">Net:<ProjectedAmount value={projection?.projectedNet} /></div>
            <div className="text-right">$</div>
            <div className="text-right">{formatPayrollAmount(periodNet)}</div>
            <div className="text-right" style={{ borderLeft: '1px solid var(--border-slate-300)' }}>$</div>
            <div className="text-right">{formatPayrollAmount((ytdDataByDriver[data.driver.id]?.ytdNetPay || 0))}</div>
          </div>

          {/* OWNER RULE (Dec 18 2026): "on payrolls that haven't been confirmed yet
              the paid field should not be visible" — the whole Paid row (field and
              actions) waits for the driver's confirmation, for the admin too. */}
          {(canFinalize && driverHasConfirmed && (isAdmin || currentUser?.id === data.driver.id)) &&
          <div className="grid gap-1 text-label" style={{ gridTemplateColumns: '1fr 14px 60px 14px 74px', columnGap: '2px' }}>
            <div className="text-left">Paid:</div>
            <div className="text-right">$</div>
            <div className="text-right font-semibold">
              {(isAdmin || currentUser?.id === data.driver.id) ? (
                <div className="flex items-center justify-end">
                  <input
                    type="text"
                    inputMode="decimal"
                    // OWNER (Jan 1 2027): a forwarded cycle locks Paid; the + and the
                    // green check are hidden beside it.
                    disabled={paidFieldLocked}
                    title={isVarianceForwarded ? 'This cycle was forwarded to the next pay cycle, so Paid is locked'
                      : paidAtNet ? 'Paid matches Net, so Paid is locked' : undefined}
                    value={paidFocused ? paidDraft : formatPayrollAmount(Number.parseFloat(paidDraft || '0') || 0)}
                    onFocus={(e) => { setPaidFocused(true); e.target.select(); }}
                    onChange={(e) => setPaidDraft(e.target.value.replace(/[^0-9.]/g, ''))}
                    onBlur={async () => {
                      setPaidFocused(false);
                      const nextPaidAmount = Number.parseFloat(paidDraft || '0') || 0;
                      const formatted = nextPaidAmount.toFixed(2);
                      setPaidDraft(formatted);
                      if (payrollRecordId && onPaidAmountSave) {
                        // periodNet rides along so the page can keep a forwarded
                        // next cycle in step with the new Paid amount (Dec 20 2026).
                        await onPaidAmountSave(data.driver.id, nextPaidAmount, periodNet);
                        setPayrollRecord((prev) => prev ? { ...prev, paid_amount: nextPaidAmount } : prev);
                        // Keep the local notes textarea in sync with the
                        // "Still Owed" line the save just wrote server-side —
                        // same util, same math, zero drift.
                        const owedLocal = applyStillOwedToNotes(driverNotes, periodNet, nextPaidAmount);
                        if (owedLocal.changed) setDriverNotes(owedLocal.notes);
                      }
                    }}
                    style={paidFillStyle(Number.parseFloat(paidDraft || '0') || 0, periodNet)}
                    className="h-[18px] min-h-0 w-full min-w-0 rounded border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 px-1 py-0 text-[11px] leading-none text-right font-semibold text-slate-900 dark:text-slate-100"
                  />
                </div>
              ) : (
                formatPayrollAmount(paidAmountValue)
              )}
            </div>
            {/* OWNER RULE (Dec 11 2026): the Paid field sits directly under Net in
                the same 88px column, and the + and green check live on the OTHER
                side of the divider, in the YTD columns' space.
                OWNER RULE (Dec 18 2026): both appear the moment the DRIVER confirms
                — they no longer wait for the admin's finalize pass. */}
            <div style={{ borderLeft: '1px solid var(--border-slate-300)' }}></div>
            <div className="flex items-center justify-center">
              <div className="flex items-center gap-[2px]">
                {(isAdmin || currentUser?.id === data.driver.id) && driverHasConfirmed && !isVarianceForwarded && !paidMatchesNet(Number.parseFloat(paidDraft || '0') || 0, periodNet) ?
                  <button
                    type="button"
                    disabled={paidCoversNet(Number.parseFloat(paidDraft || '0') || 0, periodNet)}
                    onClick={() => setShowAddPaid(true)}
                    title={paidCoversNet(Number.parseFloat(paidDraft || '0') || 0, periodNet)
                      ? 'Paid in full — nothing left to add'
                      : 'Add an amount to what has already been paid'}
                    aria-label="Add to paid amount"
                    className="h-[18px] w-[18px] shrink-0 rounded border border-slate-300 dark:border-slate-600 flex items-center justify-center text-[11px] font-bold leading-none disabled:cursor-not-allowed disabled:opacity-40">

                    +
                  </button> :
                  null}
                {(isAdmin || currentUser?.id === data.driver.id) && driverHasConfirmed && !isVarianceForwarded && paidIsShort(Number.parseFloat(paidDraft || '0') || 0, periodNet) ?
                  <button
                    type="button"
                    data-pay-exact-owed="true"
                    onClick={payExactOwed}
                    title="Set Paid to what is owed"
                    aria-label="Set paid to the amount owed"
                    className="h-[18px] w-[18px] shrink-0 rounded border flex items-center justify-center"
                    style={{ borderColor: '#16a34a', background: 'rgba(16, 185, 129, 0.14)', color: '#15803d' }}>
                    <Check className="h-3 w-3" strokeWidth={3} />
                  </button> :
                  null}
              </div>
            </div>
          </div>
          }

          {/* OWNER REQUEST (Dec 8 2026): "I need to also see the Underpaid &
              OverPaid on the mobile devices payroll page too." Same rule as the
              desktop card: only once money is actually in Paid, and only when the
              gap is a real cent or more, so a blank Paid box never pops a red line.

              OWNER REQUEST (Dec 18 2026): the Forward pill reads just "Forward"
              with the arrow in front and rides ON THE SAME LINE as the
              Underpaid/Overpaid amount, immediately to its right (cols 4-5), so it
              never rolls over onto a row of its own. */}
          {(() => {
            const paidNow = Number.parseFloat(paidDraft || '0') || 0;
            const zeroPaidArrears = !paidNow && showZeroPaidArrears && periodNet > 0.005;
            if (!paidNow && !zeroPaidArrears) return null;
            const variance = Math.round((paidNow - periodNet) * 100) / 100;
            if (!Number.isFinite(variance) || Math.abs(variance) < 0.005) return null;
            const over = variance > 0;
            const amount = Math.abs(variance);
            // Forward only exists for a confirmed pay that is actually SHORT.
            // OWNER CORRECTION (Dec 20 2026): Forward no longer settles this cycle,
            // so the variance and this pill stay after a tap. Disable it once the
            // page says this cycle's variance was already carried over.
            // OWNER REQUEST (Dec 20 2026): the pill is HIDDEN once this cycle's
            // variance is carried onto the next cycle, and comes back when that
            // cycle's forwarded note and bonus are cleared.
            const alreadyForwarded = !!isVarianceForwarded;
            // OWNER (Jan 1 2027): "the Forward button [was] supposed to be visible too
            // for a $0 paid driver". On a cycle that is a whole cycle behind the pay is
            // settled by the calendar, so the pill no longer waits for the confirmed
            // status (which a stale local row can still report as draft).
            const canForward = !alreadyForwarded && !!onForwardVariance && !!payrollRecordId &&
              (isAdmin || currentUser?.id === data.driver.id) &&
              (driverHasConfirmed || zeroPaidArrears) && variance < -0.005;
            return (
              <div
                data-paid-variance="true"
                className="grid gap-1 text-label font-semibold"
                style={{ gridTemplateColumns: '1fr 14px 60px 14px 74px', columnGap: '2px', color: over ? '#b45309' : '#b91c1c' }}>
                <div className="text-left">{over ? 'Overpaid:' : 'Underpaid:'}</div>
                <div className="text-right">{over ? '+$' : '-$'}</div>
                <div className="text-right">{formatPayrollAmount(amount)}</div>
                <div className="flex items-center justify-end" style={{ gridColumn: '4 / 6' }}>
                  {canForward ? (
                    <button
                      type="button"
                      disabled={forwardingVariance}
                      onClick={async () => {
                        setForwardingVariance(true);
                        try {
                          // Nothing changes on THIS card any more: Paid keeps its value
                          // and the driver notes are left alone (owner Dec 20 2026). The
                          // amount and its note land on the NEXT cycle's record.
                          await onForwardVariance(data.driver.id, variance, periodNet);
                        } finally {
                          setForwardingVariance(false);
                        }
                      }}
                      title={`Forward the ${formatPayrollAmount(amount)} unpaid to the next pay cycle as a bonus`}
                      aria-label="Forward the unpaid amount to the next pay cycle"
                      className="inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-2 py-1 text-[11px] font-semibold leading-none disabled:opacity-50"
                      style={{ borderColor: '#2563eb', background: 'rgba(37, 99, 235, 0.10)', color: '#1d4ed8' }}>
                      <ArrowRight className="h-3 w-3 shrink-0" strokeWidth={3} />
                      {forwardingVariance ? 'Forwarding…' : 'Forward'}
                    </button>
                  ) : null}
                </div>
              </div>);
          })()}

          {/* Add to Paid dialog (owner Nov 29 2026) */}
          <AddToPaidDialog
            open={showAddPaid}
            onOpenChange={setShowAddPaid}
            driverName={data.driver?.full_name || data.driver?.user_name || 'this driver'}
            currentPaid={Number.parseFloat(paidDraft || '0') || 0}
            onConfirm={async (amountToAdd) => {
              const next = Math.round(((Number.parseFloat(paidDraft || '0') || 0) + Number(amountToAdd || 0)) * 100) / 100;
              setPaidDraft(next.toFixed(2));
              if (payrollRecordId && onPaidAmountSave) {
                await onPaidAmountSave(data.driver.id, next);
                setPayrollRecord((prev) => prev ? { ...prev, paid_amount: next } : prev);
                const owedLocal = applyStillOwedToNotes(driverNotes, periodNet, next);
                if (owedLocal.changed) setDriverNotes(owedLocal.notes);
              }
            }} />

          {/* Inline Notes (hidden from exports) */}
          <div data-notes-section="true" className="mt-3 space-y-3">
            {isAdmin &&
            <div>
                {/* OWNER REQUEST (Dec 20 2026): the "Saving..." line belongs ABOVE the
                    notes box, on the same row as the Admin/Driver Notes label and right
                    aligned, not below the box. */}
                <div className="mb-1 flex items-baseline justify-between gap-2">
                  <div className="text-xs font-semibold text-slate-700 dark:text-slate-300">Admin Notes</div>
                  {isSavingAdmin && <div className="text-[10px] text-slate-500 dark:text-slate-400">Saving...</div>}
                </div>
                <textarea
                value={adminNotes}
                onChange={(e) => setAdminNotes(e.target.value)}
                onBlur={() => saveAdminNotes(adminNotes)}
                disabled={!canEditAdminNotes || !payrollRecordId}
                className="w-full min-h-[64px] text-xs p-2 rounded border border-slate-200 bg-white text-slate-900 placeholder-slate-400 dark:bg-slate-900 dark:border-slate-700 dark:text-slate-100 dark:placeholder-slate-500 disabled:opacity-60"
                placeholder={payrollRecordId ? "Private notes (admins only)" : "Notes unavailable (no record yet)"} />
              </div>
            }
            <div>
                <div className="mb-1 flex items-baseline justify-between gap-2">
                  <div className="text-xs font-semibold text-slate-700 dark:text-slate-300">Driver Notes</div>
                  {isSavingDriver && <div className="text-[10px] text-slate-500 dark:text-slate-400">Saving...</div>}
                </div>
                <textarea
                value={driverNotes}
                onChange={(e) => setDriverNotes(e.target.value)}
                onBlur={() => saveDriverNotes(driverNotes)}
                disabled={!canEditDriverNotes || !payrollRecordId}
                className="w-full min-h-[64px] text-xs p-2 rounded border border-slate-200 bg-white text-slate-900 placeholder-slate-400 dark:bg-slate-900 dark:border-slate-700 dark:text-slate-100 dark:placeholder-slate-500 disabled:opacity-60"
                placeholder={payrollRecordId ? "Visible to driver + admins" : "Notes unavailable (no record yet)"} />
            </div>
          </div>
        </div>
      </div>
      }
    </div>);

}