import { formatCurrency as formatCurrencyCAD, formatPayrollAmount as formatPayrollAmountShared } from '@/components/utils/currencyFormat';
import { getDeliveryTypeFlags } from '@/components/utils/deliveryTypeUtils';
import React, { useMemo, useState, useEffect, useLayoutEffect, useRef, useCallback, forwardRef, useImperativeHandle } from 'react';
import { getAppSettingRows } from '@/components/utils/appSettingsCache';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Download, Calculator, CheckCircle, AlertCircle, Clock, Users, X, Loader2, Pencil, Check, Lock, FileText } from 'lucide-react';
import html2canvas from 'html2canvas';
import { toast } from 'sonner';
import ScreenshotShareModal from '../common/ScreenshotShareModal';
import { projectDriverPayroll, loadProjectionHistory, monthlyFeeProjectionFactor, isPeriodInProgress } from './payrollProjection';
import ProjectedAmount from './ProjectedAmount';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle } from
"@/components/ui/dialog";
import { base44 } from '@/api/base44Client';
import { useUser } from '../utils/UserContext';
import { userHasRole, isAppOwner } from '../utils/userRoles';
import { notifyDriverConfirmedPayroll, notifyAdminApprovedPayroll } from '../utils/deliveryMessaging';
import { calculateYtdPayroll } from '../utils/payrollYtdCalculator';
import PayrollMobileCard from './PayrollMobileCard';
import AddToPaidDialog from './AddToPaidDialog';
import LeftStatsAndNotes from './LeftStatsAndNotes';
import { AppFeeAllDriversDialog } from './AppFeeDialogs';
import { syncPayrollRecordsWithLiveData } from '../utils/payrollEntitySync';
import { getReturnCountFromPatientId } from '../utils/returnDeliveryUtils';
import { freezePayrollKmOverrides } from './freezePayrollKmOverrides';
import { exportPayrollPdf } from './payrollPdfExport';
import PayrollSummaryRangeDialog from './PayrollSummaryRangeDialog';
import { getDefaultPaidAmount, getPeriodNetAmount, sumDeductionAmounts, roundCurrency } from './payrollSummaryCalculations';
import { liveTotalsShrinkRecord, keepStoredDeliveryTotals } from './payrollCompleteness';
import { readFeeSnapshot, writeFeeSnapshot, feeSnapshotKey } from './payrollFeeSnapshot';
import { globalFilters } from '@/components/utils/globalFilters';
import { normalizePayrollWrite, getPayableAmount, getBasePay, getStillOwed } from './payrollAmounts';
import { applyStillOwedToNotes } from './stillOwedNote';
import { applyRolloverToNotes, nextPayPeriodFor, hasRolloverLine, rolloverSignedAmount, clearRolloverLines, hasForwardedToNextLine, applyForwardedToNextPayToNotes, hasAnyCarryLine } from './forwardPayrollNote';
import { toDateOnlyStr } from '@/components/utils/dateOnly';
import { bumpOnlineStamp } from '@/components/payroll/payrollSyncStamp';
import { isAfterHoursPickupStop, isAfterHoursDeliveryStop } from './payrollDeliveryUnits';
import { getActiveDeductionsForPeriod, formatDeductionDateRange, normalizeDate, recurringDeductionKey, applyRecurringOverrides } from '../utils/deductionHelpers';
import { edmontonTodayKey } from '@/components/utils/albertaTime';
import { LOGISTICS_COMPANY_ID } from '@/components/utils/deliveryIdentity';

const PROVINCE_TAX_RATES = { 'AB': 0.05, 'BC': 0.05, 'SK': 0.05, 'MB': 0.05, 'ON': 0.13, 'QC': 0.05, 'NB': 0.15, 'NS': 0.15, 'PE': 0.15, 'NL': 0.15, 'YT': 0.05, 'NT': 0.05, 'NU': 0.05 };

/**
 * Resolve the effective pay rates for a driver as of a given DATE.
 * PER-DELIVERY classification: uses the delivery date (not period start) to determine
 * which rate was active. If date is before all history entries, uses the earliest entry.
 * Falls back to current AppUser fields if no history exists.
 */
const getEffectiveRates = (appUser, date) => {
  const history = Array.isArray(appUser?.pay_rate_history) ? appUser.pay_rate_history : [];
  if (history.length > 0 && date) {
    // Calendar-date comparison, INCLUSIVE of the effective day (owner rule).
    // `date.toISOString()` was used here before, which is the UTC day — for an
    // Edmonton evening it reported tomorrow, and a stored effective_date with a
    // time tail ('2026-10-31T00:00:00.000Z' <= '2026-10-31') never matched its
    // own start day. Both are fixed by normalizing to local date-only strings.
    const dateStr = toDateOnlyStr(date);
    // Sort descending so we pick the most-recent entry that is still <= date
    const sorted = [...history].sort((a, b) =>
    toDateOnlyStr(b.effective_date).localeCompare(toDateOnlyStr(a.effective_date))
    );
    const match = sorted.find((e) => {
      const eStr = toDateOnlyStr(e.effective_date);
      return !eStr || eStr <= dateStr;
    });
    if (match) {
      return {
        pay_rate_per_delivery: match.pay_rate_per_delivery ?? appUser?.pay_rate_per_delivery ?? 0,
        extra_km_rate: match.extra_km_rate ?? appUser?.extra_km_rate ?? 0,
        extra_km_limit: match.extra_km_limit ?? appUser?.extra_km_limit ?? 0,
        oversized_item_rate: match.oversized_item_rate ?? appUser?.oversized_item_rate ?? 0,
        gst_hst_enabled: match.gst_hst_enabled ?? appUser?.gst_hst_enabled ?? false,
        pay_cycle_type: match.pay_cycle_type ?? appUser?.pay_cycle_type ?? 'monthly'
      };
    }
    // Date is before all history entries — use earliest entry's rates
    const earliest = sorted[sorted.length - 1];
    if (earliest) {
      return {
        pay_rate_per_delivery: earliest.pay_rate_per_delivery ?? appUser?.pay_rate_per_delivery ?? 0,
        extra_km_rate: earliest.extra_km_rate ?? appUser?.extra_km_rate ?? 0,
        extra_km_limit: earliest.extra_km_limit ?? appUser?.extra_km_limit ?? 0,
        oversized_item_rate: earliest.oversized_item_rate ?? appUser?.oversized_item_rate ?? 0,
        gst_hst_enabled: earliest.gst_hst_enabled ?? appUser?.gst_hst_enabled ?? false,
        pay_cycle_type: earliest.pay_cycle_type ?? appUser?.pay_cycle_type ?? 'monthly'
      };
    }
  }
  return {
    pay_rate_per_delivery: appUser?.pay_rate_per_delivery ?? 0,
    extra_km_rate: appUser?.extra_km_rate ?? 0,
    extra_km_limit: appUser?.extra_km_limit ?? 0,
    oversized_item_rate: appUser?.oversized_item_rate ?? 0,
    gst_hst_enabled: appUser?.gst_hst_enabled ?? false,
    pay_cycle_type: appUser?.pay_cycle_type ?? 'monthly'
  };
};

/**
 * PAID BOX COLOUR CODING (owner request Dec 3 2026):
 *   $0.00        -> yellow fill  (nothing recorded yet)
 *   below Net    -> red fill     (money still owing)
 *   at/above Net -> green fill   (paid in full; the + button is disabled)
 * Inline background wins over the input's own bg-white / dark:bg-slate-900
 * classes without needing a !important utility, and the tints stay legible on
 * both themes.
 */
const paidFillStyle = (paid, net) => {
  const p = Number(paid) || 0;
  const n = Number(net) || 0;
  if (p === 0) return { backgroundColor: 'rgba(250, 204, 21, 0.32)' };
  if (p + 0.005 < n) return { backgroundColor: 'rgba(239, 68, 68, 0.26)' };
  return { backgroundColor: 'rgba(16, 185, 129, 0.26)' };
};

/** True when nothing is left to add, so the + beside the Paid box is disabled. */
const paidCoversNet = (paid, net) => {
  const p = Number(paid) || 0;
  const n = Number(net) || 0;
  return p > 0 && p + 0.005 >= n;
};

/** OWNER REQUEST (Dec 9 2026): the green check beside the + is only offered
 *  while the driver is genuinely short by a real cent, so a fully paid or
 *  overpaid card never shows it. */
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

const parsePaidAmount = (value, fallback = 0) => {
  if (value === '' || value == null) return fallback;
  const parsed = parseFloat(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

/**
 * ColumnDivider — the thin vertical rule between the Period and YTD columns.
 * OWNER REQUEST (Nov 29 2026): the rule must stop at the bottom of the Net row
 * instead of stretching down the taller YTD column. A flex child stretches to
 * the tallest sibling, so measure from the top of the shared flex parent down
 * to the Period Net row and pin that height on the divider.
 */
// OWNER REQUEST (Dec 20 2026, second pass): "The Forward button is not left
// aligned with the + button." Centre-matching was not what he wanted: the pair
// is 42px wide and Forward needs ~55px, so centring both in one column left
// Forward hanging 8px further left than the +. Both overlays are now LEFT
// aligned in a shared column, and the column's left edge is pinned to where the
// pair's left edge already was (half the pair's width, left of the divider), so
// the + does not move and Forward starts on exactly the same x as the +.
const OVERLAY_COLUMN_PX = '58px';
const OVERLAY_PAIR_PX = 42;   // two 20px buttons plus their 2px gap
const OVERLAY_LEFT_SHIFT = `${-OVERLAY_PAIR_PX / 2}px`;

function ColumnDivider({ targetSelector, anchorSelector, children, secondAnchorSelector = null, secondChildren = null }) {
  const dividerRef = useRef(null);
  const childRef = useRef(null);
  // OWNER REQUEST (Dec 20 2026): the Forward button must sit on the SAME row as the
  // Underpaid/Overpaid label while + and the check stay on the Paid row. One
  // overlay can only centre on one row, so Forward gets its own, pinned to
  // secondAnchorSelector. It is hidden (display:none) until that row exists.
  const secondRef = useRef(null);
  const syncRef = useRef(() => {});
  useLayoutEffect(() => {
    const el = dividerRef.current;
    const parent = el?.parentElement;
    if (!el || !parent) return;
    const sync = () => {
      const target = parent.querySelector(targetSelector);
      if (!target) return;
      const parentBox = parent.getBoundingClientRect();
      const targetBox = target.getBoundingClientRect();
      el.style.height = `${Math.max(0, Math.round(targetBox.bottom - parentBox.top))}px`;
      const anchor = anchorSelector ? parent.querySelector(anchorSelector) : null;
      if (anchor && childRef.current) {
        const anchorBox = anchor.getBoundingClientRect();
        childRef.current.style.top = `${Math.round(anchorBox.top + anchorBox.height / 2 - parentBox.top)}px`;
      }
      const second = secondAnchorSelector ? parent.querySelector(secondAnchorSelector) : null;
      if (secondRef.current) {
        if (second) {
          const secondBox = second.getBoundingClientRect();
          secondRef.current.style.top = `${Math.round(secondBox.top + secondBox.height / 2 - parentBox.top)}px`;
          secondRef.current.style.display = '';
        } else {
          // No Underpaid/Overpaid row yet: nothing to align to, so do not
          // leave Forward floating at the top of the card.
          secondRef.current.style.display = 'none';
        }
      }
    };
    syncRef.current = sync;
    sync();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(sync) : null;
    if (observer) {
      observer.observe(parent);
      const t = parent.querySelector(targetSelector);
      if (t) observer.observe(t);
    }
    window.addEventListener('resize', sync);
    // Late layout: the Paid row (and its + button) can appear after the first
    // paint once payroll permissions/finalize state settle.
    const frame = requestAnimationFrame(sync);
    const timers = [setTimeout(sync, 250), setTimeout(sync, 900)];
    return () => {
      if (observer) observer.disconnect();
      window.removeEventListener('resize', sync);
      cancelAnimationFrame(frame);
      timers.forEach(clearTimeout);
    };
  }, [targetSelector, anchorSelector, secondAnchorSelector]);
  return (
    <div ref={dividerRef} style={{ width: '1px', background: 'var(--border-slate-300)', alignSelf: 'flex-start', flex: '0 0 1px', position: 'relative' }}>
      {children ?
      <div
        ref={(node) => {
          childRef.current = node;
          if (node) syncRef.current();
        }}
        style={{ position: 'absolute', left: '50%', top: '0px', transform: `translate(${OVERLAY_LEFT_SHIFT}, -50%)`, width: OVERLAY_COLUMN_PX, display: 'flex', justifyContent: 'flex-start' }}>{children}</div> :
      null}
      {secondChildren ?
      <div
        ref={(node) => {
          secondRef.current = node;
          if (node) syncRef.current();
        }}
        style={{ position: 'absolute', left: '50%', top: '0px', transform: `translate(${OVERLAY_LEFT_SHIFT}, -50%)`, width: OVERLAY_COLUMN_PX, display: 'none', justifyContent: 'flex-start' }}>{secondChildren}</div> :
      null}
    </div>);

}

const PayrollSummaryCard = forwardRef(function PayrollSummaryCard({
  wsRevision = 0,
  deliveries,
  drivers,
  appUsers,
  patients,
  cities,
  stores,
  selectedYear,
  selectedDriverId,
  selectedCityId,
  payPeriod,
  currentPeriod,
  onFinalizePayroll,
  onPayrollRecordsChange,
  // OWNER REQUEST (Dec 3 2026): the mobile header's Net Pay must be this card's
  // Net total, never the Gross row. The card owns the live net (delivery pay +
  // tax - deductions + bonus + app fee), so it reports the figure it prints.
  onNetTotalsChange,
  payrollRecords: externalPayrollRecords,
  allPayrollRecords = [],
  refreshPayrollRecords,
  driverStats = {},
  onExportingChange,
  forceFinalizedSyncToken = 0
}, ref) {
  const { currentUser } = useUser();
  const [showConfirmDialog, setShowConfirmDialog] = useState(false);
  const [isFinalizing, setIsFinalizing] = useState(false);
  const [payrollRecords, setPayrollRecords] = useState([]);
  // OWNER CORRECTION (Dec 20 2026): Forward no longer settles the cycle, so the
  // variance - and therefore the Forward button - stay on the card after a tap.
  // This remembers which cycles were already carried over, so a second tap cannot
  // pay the same money twice. Session-scoped on purpose: it is a duplicate-tap
  // guard, not a payroll record.
  const forwardedKeysRef = useRef(new Set());
  const [forwardedVarianceKeys, setForwardedVarianceKeys] = useState(() => new Set());
  // OWNER REQUEST (Dec 20 2026): "once the under/over paid amount has been
  // forwarded to the next cycle, the Forward button should be hidden. if the next
  // pay cycle has the forwarded notes and bonus amounts cleared the Forward button
  // should be visible again."
  // So the pill is now driven by the NEXT cycle's own record: its "from last pay"
  // line means the variance is already carried. Loading that record is what lets
  // the pill come back after the line is cleared on the next period.
  const [nextCycleRecords, setNextCycleRecords] = useState([]);
  const [driverEdits, setDriverEdits] = useState({});
  const [deductionOverlayDriverId, setDeductionOverlayDriverId] = useState(null);
  const [bonusOverlayDriverId, setBonusOverlayDriverId] = useState(null);
  const [isCapturingScreenshot, setIsCapturingScreenshot] = useState(false);
  const [isExportingPdf, setIsExportingPdf] = useState(false);
  // OWNER REQUEST (Dec 2 2026): a SECOND, separate PDF - raw money values only
  // (gross, tax, deductions, app fees, net) per pay period, no bonuses, no notes,
  // no delivery graph. The full PDF button above is untouched.
  const [showSummaryRangeDialog, setShowSummaryRangeDialog] = useState(false);
  const [screenshotDataUrl, setScreenshotDataUrl] = useState(null);
  const [showScreenshotModal, setShowScreenshotModal] = useState(false);
  // APP FEES IN THE SNAPSHOT (owner report Dec 24 2026): the fee row sat at $0.00
  // for 10-30s while the backend fee pool was fetched. The last known inputs and
  // pool hydrate synchronously here, so the first paint shows the real numbers and
  // the background sync below corrects them.
  const feeScopeKey = useMemo(() => feeSnapshotKey({
    companyId: globalFilters.getSelectedCompanyId?.() || null,
    cityId: selectedCityId || null,
    year: currentPeriod?.start ? currentPeriod.start.getFullYear() : null,
  }), [selectedCityId, currentPeriod?.start]);
  const feeSnapshot = useMemo(() => readFeeSnapshot(feeScopeKey), [feeScopeKey]);
  const [adminMetricsFeeTotals, setAdminMetricsFeeTotals] = useState(() => feeSnapshot.adminMetricsFeeTotals || null);
  const [appFeesPerDelivery, setAppFeesPerDelivery] = useState(() => Number(feeSnapshot.appFeesPerDelivery) || 0);
  const [extraAppFeePercent, setExtraAppFeePercent] = useState(() => Number(feeSnapshot.extraAppFeePercent) || 0);
  const [otherAppFeePercent, setOtherAppFeePercent] = useState(() => Number(feeSnapshot.otherAppFeePercent) || 0);
  const [appFeeOverlayAllDriversId, setAppFeeOverlayAllDriversId] = useState(null);
  const [activeInputField, setActiveInputField] = useState(null);
  const [paidDrafts, setPaidDrafts] = useState({});
  // PAID FIELD UX (owner Nov 29 2026): comma-grouped display while the box is
  // not focused, and a + button that opens AddToPaidDialog.
  const [paidFocusedKey, setPaidFocusedKey] = useState(null);
  const [addPaidTarget, setAddPaidTarget] = useState(null);
  const [bonusDraftValue, setBonusDraftValue] = useState('');
  const paidRefreshPauseRef = useRef({});
  const [deductionDraftName, setDeductionDraftName] = useState('');
  const [deductionDraftAmount, setDeductionDraftAmount] = useState('');
  const [deductionDraftStartDate, setDeductionDraftStartDate] = useState('');
  const [deductionDraftEndDate, setDeductionDraftEndDate] = useState('');
  const [editingDeductionUid, setEditingDeductionUid] = useState(null);
  const [editDeductionName, setEditDeductionName] = useState('');
  const [editDeductionAmount, setEditDeductionAmount] = useState('');
  const [editDeductionStartDate, setEditDeductionStartDate] = useState('');
  const [editDeductionEndDate, setEditDeductionEndDate] = useState('');
  const contentRef = useRef(null);

  const isAdmin = currentUser && userHasRole(currentUser, 'admin');
  const isDriver = currentUser && userHasRole(currentUser, 'driver') && !isAdmin;

  // Format period dates for querying
  const periodStartStr = currentPeriod?.start ? edmontonTodayKey(currentPeriod.start) : null;
  const periodEndStr = currentPeriod?.end ? edmontonTodayKey(currentPeriod.end) : null;

  // ── UNPAID ON A CLOSED CYCLE, EVEN AT ZERO PAID (owner request Jan 1 2027) ──
  // "if the following pay period has finished and there is still an amount unpaid
  // from the previous pay period then the Unpaid section for a driver should start
  // showing even if the paid amount = 0. IE: Sharuk has 0 paid for the Dec 1 to 15
  // and the Dec 16 to 31 cycle is closed so his Unpaid: $2130.15 and the Forward
  // button should now be visible for the Dec 1 to 15 cycle."
  //
  // The Underpaid row used to require money actually entered in Paid, so a driver
  // nobody paid showed nothing at all. It now also appears on a cycle that has
  // ENDED whose FOLLOWING cycle has also ended — at that point the money is a
  // cycle behind, not "not paid yet" — so the arrears and its Forward button
  // surface. A cycle still being paid (or the only one closed) is untouched.
  const payrollTodayKey = edmontonTodayKey();
  const cycleHasEnded = !!periodEndStr && periodEndStr < payrollTodayKey;
  // The cycle type comes from the page's selected cycle, and falls back to the
  // current period's own length so an unresolved state never reads as monthly.
  const cycleTypeForGate = payPeriod || payrollData?.payrollRecords?.[0]?.pay_period_type || 'semimonthly';
  const nextCycleEnd = nextPayPeriodFor({ pay_period_end: periodEndStr, pay_period_type: cycleTypeForGate })?.end || null;
  const nextCycleHasEnded = !!nextCycleEnd && nextCycleEnd < payrollTodayKey;
  const showZeroPaidArrears = cycleHasEnded && nextCycleHasEnded;

  // ── The pay cycle AFTER this one (owner request Dec 20 2026) ───────────────
  // Every cycle type runs contiguously, so the next cycle starts the day after
  // this one ends. Its records are loaded separately because payrollRecords stops
  // at this period, and the Forward pill is now driven by what is actually on that
  // cycle: its "from last pay" line hides the pill, and clearing it brings the
  // pill back.
  const nextCycleStartStr = useMemo(() => {
    if (!periodEndStr) return null;
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(periodEndStr));
    if (!m) return null;
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12);
    d.setDate(d.getDate() + 1);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }, [periodEndStr]);

  const reloadNextCycleRecords = useCallback(async () => {
    if (!nextCycleStartStr) {
      setNextCycleRecords([]);
      return;
    }
    try {
      const records = await base44.entities.Payroll.filter({ pay_period_start: nextCycleStartStr });
      setNextCycleRecords(records || []);
      // The server now reflects every carry-over, so the optimistic bridge set
      // from a tap made this session is no longer needed.
      forwardedKeysRef.current = new Set();
      setForwardedVarianceKeys(new Set());
    } catch (e) {/* offline: keep whatever we already have */}
  }, [nextCycleStartStr]);

  useEffect(() => {
    reloadNextCycleRecords();
  }, [reloadNextCycleRecords]);

  const nextCycleRecordFor = (driverId) =>
  nextCycleRecords.find((r) => r && r.driver_id === driverId) || null;

  // True when THIS cycle's variance is already carried onto the next one.
  const isVarianceForwardedFor = (driverId) => {
    // OWNER REQUEST (Jan 1 2027): "use this line to make sure that the Forward
    // button no longer shows for the selected pay period with that note." The
    // selected cycle's own 'Forwarded to next pay: $X' line now hides the pill,
    // so the marker sits on the cycle the money left instead of only on the next.
    const thisCycle = getDriverPayrollRecord(driverId);
    if (thisCycle && hasForwardedToNextLine(thisCycle.driver_notes)) return true;
    const rec = nextCycleRecordFor(driverId);
    if (rec && hasRolloverLine(rec.driver_notes)) return true;
    // Bridge for the moment between a tap and the reload landing.
    return forwardedVarianceKeys.has(`${driverId}|${String(periodEndStr || '')}`);
  };

  const payrollData = useMemo(() => {
    if (!deliveries || !drivers || !appUsers || !currentPeriod) return [];
    const driversToCalc = selectedDriverId === 'all' ? drivers.filter((d) => d) : drivers.filter((d) => d && (d.id === selectedDriverId || d.user_id === selectedDriverId));
    return driversToCalc.map((driver) => {
      const driverId = driver.user_id || driver.id;
      const appUser = appUsers.find((au) => au && (au.user_id === driverId || au.id === driver.id)) || driver;
      // Default rates for the period start date — used as fallback.
      // Per-delivery rate lookup is done below when rate changes exist in history.
      const effectiveRates = getEffectiveRates(appUser, currentPeriod?.start);
      const payRate = effectiveRates.pay_rate_per_delivery;
      const extraKmRate = effectiveRates.extra_km_rate;
      const extraKmLimit = effectiveRates.extra_km_limit;
      const oversizedRate = effectiveRates.oversized_item_rate;

      // Check if this driver has rate changes in their history — if so, we need
      // per-delivery rate lookup instead of using the period-start rate for everything.
      const hasRateHistory = Array.isArray(appUser?.pay_rate_history) && appUser.pay_rate_history.length > 0;

      const periodDeliveries = deliveries.filter((d) => {
        if (!d || !d.delivery_date || d.driver_id !== driverId) return false;

        // N/C (no_charge) deliveries are INCLUDED here so their oversized and
        // extra km pay count. Only the BASE delivery pay is excluded (below).
        const matchedPatient = d.patient_id ?
        patients?.find((p) => p && (p.id === d.patient_id || p.patient_id === d.patient_id)) :
        null;
        const isPatientReturn = String(matchedPatient?.address || '').toUpperCase().includes('(RTN)');

        const isInterStore = getDeliveryTypeFlags(d).isInterStore;
        const isPatientOrTransfer = !!d.patient_id || isInterStore;
        const isAfterHours = d.after_hours_pickup === true;

        if (d.status === 'completed' || d.status === 'failed') {/* valid */} else
        if (d.status === 'cancelled') {
          if (!isAfterHours && !isPatientReturn) {
            return false;
          }
        } else {
          return false;
        }

        if (!isPatientOrTransfer && !isAfterHours) return false;

        const date = new Date(d.delivery_date + 'T00:00:00');
        const inPeriod = date >= currentPeriod.start && date <= currentPeriod.end;
        if (!inPeriod) return false;

        // Per-delivery cycle check: only include deliveries whose cycle on that date
        // matches the current payPeriod. Handles mid-period cycle changes (e.g. a
        // driver switching from semimonthly to weekly mid-week — pre-change days
        // must stay in the old cycle's view, not bleed into the new one).
        if (payPeriod) {
          const deliveryCycle = getEffectiveRates(appUser, d.delivery_date).pay_cycle_type;
          if (deliveryCycle && deliveryCycle !== payPeriod) return false;
        }

        return true;
      });

      const deliveryCount = periodDeliveries.length;
      // If driver has rate history, compute pay per-delivery using each delivery's date.
      // Otherwise use the period-start rate for all deliveries (fast path).
      // N/C deliveries earn NO base pay — skip them here. Oversized/extra km
      // (computed below) still include N/C deliveries.
      let basePay;
      if (hasRateHistory && periodDeliveries.length > 0) {
        basePay = periodDeliveries.reduce((sum, d) => {
          if (d.no_charge) return sum;
          const r = getEffectiveRates(appUser, d.delivery_date);
          // After Hours: deliveries (patient/interstore) get 2x base, pickups get 1x (normally 0)
          const dIsPickup = !d.patient_id && !String(d.delivery_id || '').toUpperCase().startsWith('IS');
          const multiplier = d.after_hours_pickup ? dIsPickup ? 1 : 2 : dIsPickup ? 0 : 1;
          return sum + r.pay_rate_per_delivery * multiplier;
        }, 0);
      } else {
        // After Hours: deliveries get 2x base, pickups get 1x (normally 0)
        const ahDeliveries = periodDeliveries.filter((d) => !d.no_charge && d.after_hours_pickup && (d.patient_id || String(d.delivery_id || '').toUpperCase().startsWith('IS')));
        const ahPickups = periodDeliveries.filter((d) => !d.no_charge && d.after_hours_pickup && !d.patient_id && !String(d.delivery_id || '').toUpperCase().startsWith('IS'));
        const normalDeliveries = periodDeliveries.filter((d) => !d.no_charge && !d.after_hours_pickup && (d.patient_id || String(d.delivery_id || '').toUpperCase().startsWith('IS')));
        basePay = (normalDeliveries.length + ahDeliveries.length * 2 + ahPickups.length) * payRate;
      }

      let extraKmPay = 0,totalExtraKm = 0;
      periodDeliveries.forEach((d) => {
        const r = hasRateHistory ? getEffectiveRates(appUser, d.delivery_date) : effectiveRates;
        const dExtraKmRate = r.extra_km_rate;
        const dExtraKmLimit = r.extra_km_limit;
        const dist = Number(d.paid_km_override) > 0 ? Number(d.paid_km_override) : (d.patient_id && patients ? Number(patients.find((p) => p && p.id === d.patient_id)?.distance_from_store) : 0) || 0;
        if (dist > dExtraKmLimit && dExtraKmRate > 0) {const ek = dist - dExtraKmLimit;totalExtraKm += ek;extraKmPay += ek * dExtraKmRate;}
      });

      const oversizedDeliveries = periodDeliveries.filter((d) => d.oversized);
      const oversizedCount = oversizedDeliveries.length;
      let oversizedPay;
      if (hasRateHistory) {
        oversizedPay = oversizedDeliveries.reduce((sum, d) => {
          return sum + getEffectiveRates(appUser, d.delivery_date).oversized_item_rate;
        }, 0);
      } else {
        oversizedPay = oversizedCount * oversizedRate;
      }
      const payrollRecord = payrollRecords.find((r) => r.driver_id === driverId);
      const appFeePercentage = payrollRecord?.app_fee_percentage ?? appUser?.app_fee_percentage ?? 0;
      const afterHoursPickupCount = periodDeliveries.filter((d) => isAfterHoursPickupStop(d)).length;
      const afterHoursDeliveryCount = periodDeliveries.filter((d) => isAfterHoursDeliveryStop(d)).length;
      const afterHoursCount = afterHoursPickupCount + afterHoursDeliveryCount;
      // OWNER RULE Nov 3 2026 — DELIVERY UNITS: every payable delivery counts as
      // one; an AFTER-HOURS DELIVERY adds one extra unit (2x base pay = 2
      // deliveries); an after-hours PICKUP is its own single delivery. The card
      // total, the payroll store/day grid and the saved Payroll.total_deliveries
      // all read from these units so they can never disagree.
      const deliveryUnits = deliveryCount + afterHoursDeliveryCount;
      const noChargeCount = periodDeliveries.filter((d) => d.no_charge).length;
      const failedCount = periodDeliveries.filter((d) => d.status === 'failed').length;
      const returnsCount = periodDeliveries.reduce(
        (sum, d) => sum + getReturnCountFromPatientId(d, patients),
        0
      );
      const storeReturnCount = returnsCount;
      const totalPay = basePay + extraKmPay + oversizedPay;
      const gstHstEnabled = effectiveRates.gst_hst_enabled;
      let taxAmount = 0,taxRate = 0,provinceCode = null;
      if (gstHstEnabled && cities) {
        const driverCity = appUser?.city_id ? cities.find((c) => c && c.id === appUser.city_id) : null;
        if (driverCity?.province_state) {
          const prov = driverCity.province_state.toUpperCase();
          const PM = { 'ALBERTA': 'AB', 'BRITISH COLUMBIA': 'BC', 'SASKATCHEWAN': 'SK', 'MANITOBA': 'MB', 'ONTARIO': 'ON', 'QUEBEC': 'QC', 'NEW BRUNSWICK': 'NB', 'NOVA SCOTIA': 'NS', 'PRINCE EDWARD ISLAND': 'PE', 'NEWFOUNDLAND': 'NL', 'NEWFOUNDLAND AND LABRADOR': 'NL', 'YUKON': 'YT', 'NORTHWEST TERRITORIES': 'NT', 'NUNAVUT': 'NU' };
          provinceCode = prov.length === 2 && PROVINCE_TAX_RATES[prov] ? prov : PM[prov] || null;
          if (provinceCode && PROVINCE_TAX_RATES[provinceCode]) {taxRate = PROVINCE_TAX_RATES[provinceCode];taxAmount = totalPay * taxRate;}
        }
      }
      // Filter recurring deductions to those active for THIS pay period.
      // Reference date = pay period start date; empty start_date/end_date = open bound.
      const allDriverDeductions = Array.isArray(appUser?.deductions) ? appUser.deductions : [];
      // Use date-range OVERLAP (not period-start reference) so a one-time deduction
      // whose start_date falls mid-period is still applied to that pay period — e.g.
      // a Aug 15 one-time deduction applies to the Aug 1–31 monthly period.
      const cycleRecord = payrollRecords.find((r) => r.driver_id === driverId && r.pay_period_start === periodStartStr && r.pay_period_end === periodEndStr);
      const deductionsArray = applyRecurringOverrides(periodStartStr && periodEndStr ?
      getActiveDeductionsForPeriod(allDriverDeductions, periodStartStr, periodEndStr) :
      allDriverDeductions, cycleRecord?.deductions);
      const totalDeductions = totalPay > 0 ? sumDeductionAmounts(deductionsArray) : 0;
      const grossPay = totalPay > 0 ? totalPay + taxAmount - totalDeductions : 0;
      const storedPaidAmount = payrollRecord?.paid_amount;

      const graphPayableDeliveries = periodDeliveries.filter((delivery) => {
        if (!delivery) return false;
        const validStatus = delivery.status === 'completed' || delivery.status === 'failed' || delivery.status === 'cancelled' && delivery.after_hours_pickup;
        if (!validStatus) return false;
        const isIS = getDeliveryTypeFlags(delivery).isInterStore;
        if (!delivery.patient_id && !delivery.after_hours_pickup && !isIS) return false;
        return true;
      });
      const graphDeliveryCount = graphPayableDeliveries.length;
      // After-hours DELIVERIES are paid at 2× the per-delivery rate, so the pay-weighted
      // "delivery unit" count adds one extra unit per after-hours delivery (they are already
      // counted once in graphDeliveryCount). This keeps the displayed "Del: count = $pay"
      // badge consistent with the graphBasePay weighting.
      const graphAhDeliveryCount = graphPayableDeliveries.filter(
        (d) => d.after_hours_pickup && (d.patient_id || String(d.delivery_id || '').toUpperCase().startsWith('IS'))
      ).length;
      const graphDeliveryUnits = graphDeliveryCount + graphAhDeliveryCount;
      // Compute graph pay from the graphPayableDeliveries subset with per-delivery rates
      // (same logic as basePay/extraKmPay/oversizedPay above, but scoped to graph subset)
      let graphBasePay,graphExtraKmPay = 0,graphOversizedPay = 0;
      if (hasRateHistory && graphDeliveryCount > 0) {
        graphBasePay = graphPayableDeliveries.reduce((sum, d) => {
          const r = getEffectiveRates(appUser, d.delivery_date);
          // After Hours: deliveries (patient/interstore) get 2x base, pickups get 1x (normally 0).
          // no_charge deliveries are still paid at base rate (counted in Total deliveries).
          const dIsPickup = !d.patient_id && !String(d.delivery_id || '').toUpperCase().startsWith('IS');
          const multiplier = d.after_hours_pickup ? dIsPickup ? 1 : 2 : dIsPickup ? 0 : 1;
          return sum + r.pay_rate_per_delivery * multiplier;
        }, 0);
        graphPayableDeliveries.forEach((d) => {
          const r = getEffectiveRates(appUser, d.delivery_date);
          const dExtraKmRate = r.extra_km_rate;
          const dExtraKmLimit = r.extra_km_limit;
          const dist = Number(d.paid_km_override) > 0 ? Number(d.paid_km_override) : (d.patient_id && patients ? Number(patients.find((p) => p && p.id === d.patient_id)?.distance_from_store) : 0) || 0;
          if (dist > dExtraKmLimit && dExtraKmRate > 0) {
            graphExtraKmPay += (dist - dExtraKmLimit) * dExtraKmRate;
          }
        });
        graphOversizedPay = graphPayableDeliveries.filter((d) => d.oversized).reduce((sum, d) => {
          return sum + getEffectiveRates(appUser, d.delivery_date).oversized_item_rate;
        }, 0);
      } else {
        // After Hours: deliveries (patient/interstore) get 2x base, pickups get 1x (normally 0).
        const gAhDeliveries = graphPayableDeliveries.filter((d) => !d.no_charge && d.after_hours_pickup && (d.patient_id || String(d.delivery_id || '').toUpperCase().startsWith('IS')));
        const gAhPickups = graphPayableDeliveries.filter((d) => !d.no_charge && d.after_hours_pickup && !d.patient_id && !String(d.delivery_id || '').toUpperCase().startsWith('IS'));
        const gNormalDeliveries = graphPayableDeliveries.filter((d) => !d.no_charge && !d.after_hours_pickup && (d.patient_id || String(d.delivery_id || '').toUpperCase().startsWith('IS')));
        graphBasePay = (gNormalDeliveries.length + gAhDeliveries.length * 2 + gAhPickups.length) * payRate;
        graphPayableDeliveries.forEach((d) => {
          const dist = Number(d.paid_km_override) > 0 ? Number(d.paid_km_override) : (d.patient_id && patients ? Number(patients.find((p) => p && p.id === d.patient_id)?.distance_from_store) : 0) || 0;
          if (dist > extraKmLimit && extraKmRate > 0) {
            graphExtraKmPay += (dist - extraKmLimit) * extraKmRate;
          }
        });
        graphOversizedPay = graphPayableDeliveries.filter((d) => d.oversized).length * oversizedRate;
      }
      const graphGrandTotal = graphBasePay + graphExtraKmPay + graphOversizedPay;
      const graphTaxAmount = gstHstEnabled && taxRate > 0 ? graphGrandTotal * taxRate : 0;
      const graphGrossPay = graphGrandTotal > 0 ? graphGrandTotal + graphTaxAmount - totalDeductions : 0;
      const graphNetPay = graphGrandTotal + graphTaxAmount - totalDeductions;

      return {
        driver: { ...driver, id: driverId }, payRate, extraKmRate, extraKmLimit, oversizedRate,
        totalDeliveries: deliveryUnits, totalBasePay: basePay, graphDeliveryCount, graphDeliveryUnits, graphBasePay, graphExtraKmPay, graphOversizedPay, totalExtraKm, totalExtraKmPay: extraKmPay,
        oversizedCount, totalOversizedPay: oversizedPay, afterHoursCount, afterHoursPickupCount, afterHoursDeliveryCount, noChargeCount, failedCount, returnsCount,
        storeReturnCount, grandTotal: graphGrandTotal, gstHstEnabled, taxRate, taxAmount: graphTaxAmount, provinceCode,
        deductions: totalDeductions, deductionsArray, grossPay: graphGrossPay, netPay: graphNetPay, appFeePercentage, storedPaidAmount
      };
    });
  }, [deliveries, drivers, appUsers, patients, cities, selectedYear, selectedDriverId, currentPeriod, payrollRecords]);

  const lastAutoCreatePeriodRef = React.useRef(null);
  const autoCreateInProgressRef = React.useRef(false);
  const initialYtdCalculationDone = React.useRef(false);

  // Calculate YTD values whenever period changes
  useEffect(() => {
    if (!currentPeriod) return;
    if (periodStartStr && periodEndStr) initialYtdCalculationDone.current = false;
    if (initialYtdCalculationDone.current) return;
    initialYtdCalculationDone.current = true;
    const yearStart = edmontonTodayKey(new Date(currentPeriod.start.getFullYear(), 0, 1));
    const periodEnd = edmontonTodayKey(currentPeriod.end);
    base44.entities.Payroll.filter({ pay_period_end: { $gte: yearStart, $lte: periodEnd } }).then((records) => {setPayrollRecords(records || []);if (onPayrollRecordsChange) onPayrollRecordsChange(records || []);}).catch(() => {});
  }, [currentPeriod, periodStartStr, periodEndStr]);

  // Use payroll records provided by the parent page, which already loads the full year once.
  useEffect(() => {
    if (externalPayrollRecords) {
      setPayrollRecords(externalPayrollRecords);
      return;
    }
    setPayrollRecords([]);
  }, [externalPayrollRecords]);

  // Auto-create missing Payroll records - ONLY when period changes
  useEffect(() => {
    if (!periodStartStr || !periodEndStr || !payrollData || payrollData.length === 0) return;
    const currentPeriodKey = `${periodStartStr}-${periodEndStr}`;
    if (lastAutoCreatePeriodRef.current === currentPeriodKey || autoCreateInProgressRef.current) return;
    lastAutoCreatePeriodRef.current = currentPeriodKey;
    autoCreateInProgressRef.current = true;
    const autoCreateMissingRecords = async () => {
      try {
        const latestRecords = await base44.entities.Payroll.filter({ pay_period_start: periodStartStr, pay_period_end: periodEndStr });
        const driversWithDeliveries = payrollData.filter((data) => data.graphDeliveryCount > 0).map((data) => data.driver.id);
        if (driversWithDeliveries.length === 0) return;
        const existingDriverIds = new Set(latestRecords.map((r) => r.driver_id));
        const driversNeedingRecords = driversWithDeliveries.filter((driverId) => !existingDriverIds.has(driverId));
        if (driversNeedingRecords.length === 0) return;
        console.log(`🔄 [Payroll] Auto-creating ${driversNeedingRecords.length} records`);

        // Create records for missing drivers
        const newRecords = await Promise.all(
          driversNeedingRecords.map((driverId) => {
            const driverData = payrollData.find((d) => d.driver.id === driverId);
            const periodAppFeeAmount = countBillableDeliveries(driverId) * (driverData?.appFeePercentage || 0) / 100;
            // CRITICAL FIX: Use the driver's actual pay_cycle_type from their AppUser record,
            // NOT the page-level payPeriod. This prevents semimonthly drivers from getting
            // monthly payroll records when the admin is viewing the monthly tab.
            // Also include company_id which was previously missing entirely.
            const driverAppUser = appUsers?.find((au) => au && (au.user_id === driverId || au.id === driverId));
            const driverPayCycle = getEffectiveRates(driverAppUser, currentPeriod?.start).pay_cycle_type || driverData?.driver?.pay_cycle_type || payPeriod;
            // OWNER REPORT Nov 6 2026: Sharuk carried payroll records for ranges that
            // belonged to a DIFFERENT cycle (e.g. 2026-10-26..11-01 stored as
            // semimonthly, 2026-11-01..11-30 stored as weekly) because this auto-create
            // stamped the driver's cycle onto whatever period the viewer had open. A
            // record only exists for the cycle that actually governs that period, so
            // skip any driver whose effective cycle here is not the period's cycle.
            if (payPeriod && driverPayCycle && driverPayCycle !== payPeriod) return null;
            const driverCompanyId = driverAppUser?.company_id || driverData?.driver?.company_id || LOGISTICS_COMPANY_ID;

            const recordData = { driver_id: driverId, company_id: driverCompanyId,
              city_id: selectedCityId && selectedCityId !== 'all' ? selectedCityId : currentUser?.city_id || null,
              pay_period_start: periodStartStr, pay_period_end: periodEndStr, pay_period_type: driverPayCycle,
              total_deliveries: driverData?.totalDeliveries || 0, total_extra_km: driverData?.totalExtraKm || 0,
              total_oversized_deliveries: driverData?.oversizedCount || 0, total_after_hours_deliveries: driverData?.afterHoursCount || 0,
              gross_pay: getPeriodNetAmount({ grandTotal: driverData?.grandTotal || 0, taxAmount: driverData?.taxAmount || 0, bonusPay: 0, deductions: driverData?.deductionsArray || [], appFeeAmount: periodAppFeeAmount }), net_pay: driverData?.grandTotal || 0,
              total_deductions: driverData?.deductions || 0, deductions: driverData?.deductionsArray || [],
              bonus_pay: 0, app_fee_percentage: 0, app_fee_amount: periodAppFeeAmount,
              tax_amount: driverData?.taxAmount || 0, pay_rate_per_delivery: driverData?.payRate || 0,
              extra_km_rate: driverData?.extraKmRate || 0, extra_km_limit: driverData?.extraKmLimit || 0,
              oversized_item_rate: driverData?.oversizedRate || 0, gst_hst_enabled: driverData?.gstHstEnabled || false, status: 'draft' };

            return base44.entities.Payroll.create(roundPayrollData(recordData));
          })
        );

        const allRecords = [...latestRecords, ...newRecords.filter(Boolean)];
        setPayrollRecords(allRecords);
        if (onPayrollRecordsChange) onPayrollRecordsChange(allRecords);
      } catch (error) {console.error('❌ [Payroll] Auto-create failed:', error);} finally
      {autoCreateInProgressRef.current = false;}
    };
    autoCreateMissingRecords();
  }, [periodStartStr, periodEndStr]);

  // Get finalization status for each driver
  // CRITICAL: Only return records that match the current period's dates
  const getDriverPayrollRecord = (driverId) => {
    return payrollRecords.find((r) =>
    r.driver_id === driverId &&
    r.pay_period_start === periodStartStr &&
    r.pay_period_end === periodEndStr
    );
  };

  // Check if current driver has finalized (for driver view)
  const currentDriverRecord = isDriver && currentUser ? getDriverPayrollRecord(currentUser.id) : null;
  const isCurrentDriverFinalized = currentDriverRecord?.status === 'driver_finalized' ||
  currentDriverRecord?.status === 'admin_finalized' ||
  currentDriverRecord?.status === 'paid';



  // Count billable deliveries for app fee calculation
  const countBillableDeliveries = useCallback((driverId) => {
    let count = 0;
    deliveries.forEach((d) => {
      if (!d || driverId && d.driver_id !== driverId) return;
      const matchedPatient = d.patient_id ?
      patients?.find((p) => p && (p.id === d.patient_id || p.patient_id === d.patient_id)) :
      null;
      const isPatientReturn = String(matchedPatient?.address || '').toUpperCase().includes('(RTN)');
      const deliveryDate = new Date(d.delivery_date + 'T00:00:00');
      if (deliveryDate < new Date(periodStartStr + 'T00:00:00') || deliveryDate > new Date(periodEndStr + 'T00:00:00')) return;
      // Exclude no-charge deliveries from app fee billing
      if (d.no_charge) return;
      const isInterStore = getDeliveryTypeFlags(d).isInterStore;
      const isPatientOrTransfer = !!d.patient_id || isInterStore;
      const isAfterHours = d.after_hours_pickup === true;
      const validStatus = d.status === 'completed' || d.status === 'failed' || d.status === 'cancelled' && (isAfterHours || isPatientReturn);
      if (!validStatus) return;
      if (!isPatientOrTransfer && !isAfterHours) return;
      const store = stores.find((s) => s?.id === d.store_id);
      if (!store) return;
      let paysAppFees = store.pays_app_fees || false;
      if (store.app_fee_history?.length > 0) {
        const sorted = [...store.app_fee_history].sort((a, b) => new Date(b.effective_date) - new Date(a.effective_date));
        const entry = sorted.find((e) => new Date(e.effective_date) <= deliveryDate);
        if (entry) paysAppFees = entry.pays_app_fees;
      }
      if (paysAppFees) count++;
    });
    return count;
  }, [deliveries, stores, patients, periodStartStr, periodEndStr]);

  // Handle immediate save to Payroll entity and offline DB
  const savePayrollChanges = async (driverId, updates, opts = {}) => {
    try {
      let existingRecord = getDriverPayrollRecord(driverId);
      if (!existingRecord) {
        // CRITICAL: Check server before creating — prevents duplicate payroll records
        const serverRecords = await base44.entities.Payroll.filter({
          driver_id: driverId,
          pay_period_start: periodStartStr,
          pay_period_end: periodEndStr
        });
        if (serverRecords && serverRecords.length > 0) {
          existingRecord = serverRecords.sort((a, b) =>
          new Date(b.updated_date || b.created_date) - new Date(a.updated_date || a.created_date)
          )[0];
          // Merge server record into local state
          const updatedLocal = [...payrollRecords];
          const idx = updatedLocal.findIndex((r) => r.id === existingRecord.id);
          if (idx >= 0) {updatedLocal[idx] = existingRecord;} else
          {updatedLocal.push(existingRecord);}
          setPayrollRecords(updatedLocal);
          if (onPayrollRecordsChange) onPayrollRecordsChange(updatedLocal);
          // Delete extra server-side duplicates
          for (const dup of serverRecords.slice(1)) {
            try {await base44.entities.Payroll.delete(dup.id);} catch (e) {}
          }
        } else {
          const driverData = payrollData.find((d) => d.driver.id === driverId);
          if (!driverData) return;
          const saveAppFeeAmount = countBillableDeliveries(driverId) * (driverData.appFeePercentage || 0) / 100;

          const driverAppUser = appUsers?.find((au) => au && (au.user_id === driverId || au.id === driverId));
          const driverPayCycle = getEffectiveRates(driverAppUser, currentPeriod?.start).pay_cycle_type || driverData?.driver?.pay_cycle_type || payPeriod;
          const driverCompanyId = driverAppUser?.company_id || driverData?.driver?.company_id || LOGISTICS_COMPANY_ID;
          const newRecordData = {
            driver_id: driverId,
            company_id: driverCompanyId,
            city_id: selectedCityId && selectedCityId !== 'all' ? selectedCityId : currentUser?.city_id || null,
            pay_period_start: periodStartStr,
            pay_period_end: periodEndStr,
            pay_period_type: driverPayCycle,
            total_deliveries: driverData.totalDeliveries,
            total_extra_km: driverData.totalExtraKm,
            total_oversized_deliveries: driverData.oversizedCount,
            total_after_hours_deliveries: driverData.afterHoursCount || 0,
            // gross_pay = amount to be paid (UI Net row); net_pay = the Gross row
            gross_pay: getPeriodNetAmount({ grandTotal: driverData.grandTotal, taxAmount: driverData.taxAmount, bonusPay: 0, deductions: driverData.deductionsArray || [], appFeeAmount: saveAppFeeAmount }),
            net_pay: driverData.grandTotal,
            total_deductions: driverData.deductions,
            deductions: driverData.deductionsArray,
            bonus_pay: 0,
            app_fee_percentage: 0,
            app_fee_amount: saveAppFeeAmount,
            // OWNER REPORT Dec 2 2026: an admin could not set a driver's paid
            // amount to 0. When the record had to be created here the typed
            // value was ignored and the default (the full net) was written, so
            // an explicit 0 is honoured first.
            paid_amount: updates?.paid_amount !== undefined ?
            roundCurrency(Number(updates.paid_amount) || 0) :
            getDefaultPaidAmount({ grandTotal: driverData.grandTotal, taxAmount: driverData.taxAmount, bonusPay: 0, deductions: driverData.deductionsArray || [] }),
            tax_amount: driverData.taxAmount,
            pay_rate_per_delivery: driverData.payRate,
            extra_km_rate: driverData.extraKmRate,
            extra_km_limit: driverData.extraKmLimit,
            oversized_item_rate: driverData.oversizedRate,
            gst_hst_enabled: driverData.gstHstEnabled,
            status: 'draft'
          };

          const newRecord = await base44.entities.Payroll.create(roundPayrollData(newRecordData));

          const nextPayrollRecords = [...payrollRecords, newRecord];
          setPayrollRecords(nextPayrollRecords);
          if (onPayrollRecordsChange) {
            onPayrollRecordsChange(nextPayrollRecords);
          }
          try {
            const { broadcastMutation } = await import('../utils/realtimeSync');
            await broadcastMutation('Payroll', 'create', newRecord.id, newRecord);
          } catch (e) {/* ignore */}
          existingRecord = newRecord;
        }
      }

      const driverData = payrollData.find((d) => d.driver.id === driverId);
      // OWNER REPORT (Nov 27 2026): Net 2940.67 − Paid 2140.20 showed Underpaid
      // 800.47 on the card but the note said "Still Owed: 571.47". The note was
      // subtracting the STORED app_fee_amount (a stale pool value) while the
      // card shows the live, normalized month fee. One number for both now.
      const liveAppFee = (() => {
        const editAmt = Number(driverEdits[driverId]?.appFeeAmount);
        if (Number.isFinite(editAmt) && editAmt > 0) return editAmt;
        const calc = calculateAppFeeAmount(driverId, driverEdits[driverId]?.appFeePercent || 0);
        if (Number.isFinite(calc) && calc > 0) return calc;
        return Number(existingRecord.app_fee_amount) || 0;
      })();
      let recalculatedUpdates = { ...updates };
      if (updates.deductions !== undefined || updates.bonus_pay !== undefined) {
        const newDed = updates.total_deductions !== undefined ? updates.total_deductions : existingRecord.total_deductions || 0;
        const newBonus = updates.bonus_pay !== undefined ? updates.bonus_pay : existingRecord.bonus_pay || 0;
        // FIX: This must update net_pay (gross + tax - deductions + bonus + appFee), NOT gross_pay.
        // gross_pay represents base earnings before bonus/deduction adjustments and should stay untouched here.
        recalculatedUpdates.net_pay = roundCurrency(
          (driverData?.grandTotal ?? existingRecord.gross_pay ?? 0) + (
          driverData?.taxAmount || 0) -
          newDed +
          newBonus + liveAppFee
        );
      }

      // ─── "Still Owed" note (owner feature, Oct 21 2026) ────────────────────
      // Entering a Paid amount stamps/updates a "Still Owed: $X" line as the
      // first line of the driver's payroll notes; paid == net removes it.
      // Rides the SAME update call — one write, no extra API traffic.
      if (updates.paid_amount !== undefined) {
        const owedNet = recalculatedUpdates.net_pay != null ?
        recalculatedUpdates.net_pay :
        getPeriodNetAmount({
          // Mirror the card's own Net line exactly (live edits first, then
          // the stored record) so the note can never disagree with it.
          grandTotal: driverData?.grandTotal ?? existingRecord.gross_pay ?? 0,
          taxAmount: driverData?.taxAmount ?? existingRecord.tax_amount ?? 0,
          bonusPay: Number(driverEdits[driverId]?.bonusPay) || existingRecord.bonus_pay || 0,
          deductions: driverEdits[driverId]?.deductions || existingRecord.deductions || driverData?.deductionsArray || [],
          appFeeAmount: isPeriodEndOfMonth ? liveAppFee : 0
        });
        const owedResult = applyStillOwedToNotes(existingRecord.driver_notes, owedNet, updates.paid_amount);
        if (owedResult.changed) recalculatedUpdates.driver_notes = owedResult.notes;
      }

      // OWNER FEATURE (Dec 11 2026): a Forward tap settles this cycle AND stamps
      // its rollover wording in the SAME write, so the note and the Paid amount
      // can never disagree about what happened.
      if (typeof opts?.transformNotes === 'function') {
        const baseNotes = recalculatedUpdates.driver_notes !== undefined ?
        recalculatedUpdates.driver_notes :
        existingRecord.driver_notes;
        const nextNotes = opts.transformNotes(baseNotes);
        if (nextNotes !== baseNotes) recalculatedUpdates.driver_notes = nextNotes;
      }

      const finalUpdates = roundPayrollData(recalculatedUpdates);
      const updatedRecord = await base44.entities.Payroll.update(existingRecord.id, finalUpdates);
      const mergedRecord = { ...existingRecord, ...finalUpdates, ...updatedRecord };
      const nextPayrollRecords = payrollRecords.map((r) => r.id === existingRecord.id ? mergedRecord : r);
      setPayrollRecords(nextPayrollRecords);
      if (onPayrollRecordsChange) onPayrollRecordsChange(nextPayrollRecords);
      try {
        const { broadcastMutation } = await import('../utils/realtimeSync');
        await broadcastMutation('Payroll', 'update', mergedRecord.id, mergedRecord);
      } catch (e) {/* ignore */}

      const mergedPaidAmount = mergedRecord?.paid_amount;
      if (mergedPaidAmount != null) {
        const paidAsString = Number(mergedPaidAmount).toFixed(2);
        setDriverEdits((prev) => ({
          ...prev,
          [driverId]: {
            ...prev[driverId],
            paidAmount: paidAsString
          }
        }));
        setPaidDrafts((prev) => ({
          ...prev,
          [driverId]: paidAsString
        }));
      }

      try {
        const { offlineDB } = await import('../utils/offlineDatabase');
        await offlineDB.save(offlineDB.STORES.PAYROLL, mergedRecord);
      } catch (e) {/* ignore */}
    } catch (error) {console.error('❌ [Payroll] Failed to save changes:', error);}
  };

  // ── FORWARD A PAY VARIANCE INTO THE NEXT CYCLE (owner request Dec 11 2026) ──
  // "below the + & Check buttons add a Forward button. This button will take the
  // Unpaid or Over Paid amount and forward it to the next pay cycle as a bonus.
  // And add a drivers note to the current pay: 'Unpaid/Over paid from last pay:
  // $[amount]' and for the next cycle add: 'Rolled over from last pay:
  // $[amount]' or 'Over paid from last pay: $[amount]'."
  //
  // CORRECTED Dec 20 2026: "When I click the button, it suddenly sets the paid
  // field to the Net amount, which it should not do. Then it inserts 'Unpaid/Over
  // paid from last pay: $[Unpaid Amount]' on the current pay notes. It should not
  // do this on the current cycles notes. But on the next cycles notes it should
  // show, 'Unpaid from last pay: $[Amount]' or 'Over paid from last pay:
  // $[Amount]'."
  //
  // So a tap now writes NOTHING on this cycle (no Paid change, no note) and only
  // carries the amount onto the NEXT cycle's record as a SIGNED bonus with its
  // note. The sign matters: money the driver was short goes on as a bonus, money
  // they were already given comes back off the next pay, so nothing is paid twice.
  /**
   * Put "Forwarded to next pay: $X" on the SELECTED cycle's own notes (owner
   * request Jan 1 2027). Offline-first like every other payroll write: the local
   * row and state change first so the pill hides at once, then the server write
   * goes through the durable queue and cannot be lost to a rate limit.
   */
  const markForwardedOnThisCycle = async (driverId, amount, currentRecord) => {
    const rounded = Math.round(Math.abs(Number(amount) || 0) * 100) / 100;
    if (!(rounded > 0)) return;
    const rec = currentRecord || getDriverPayrollRecord(driverId);
    if (!rec?.id) return;                        // no saved record — nothing to annotate
    const nextNotes = applyForwardedToNextPayToNotes(rec.driver_notes, rounded).notes;
    if (nextNotes === String(rec.driver_notes || '')) return;   // already there
    // Local first, so the pill disappears without waiting on the network.
    const patched = { ...rec, driver_notes: nextNotes, updated_date: new Date().toISOString() };
    const nextRecords = (payrollRecords || []).map((r) => (r && r.id === rec.id ? patched : r));
    setPayrollRecords(nextRecords);
    if (onPayrollRecordsChange) onPayrollRecordsChange(nextRecords);
    try {
      const { offlineDB } = await import('../utils/offlineDatabase');
      await offlineDB.save(offlineDB.STORES.PAYROLL, patched).catch(() => {});
    } catch (e) {/* ignore */}
    try {
      const { updatePayrollLocal } = await import('../utils/offlineMutations');
      await updatePayrollLocal(rec.id, { driver_notes: nextNotes });
    } catch (e) {
      try {
        await base44.entities.Payroll.update(rec.id, { driver_notes: nextNotes });
      } catch (e2) {
        try {
          const { offlineDB } = await import('../utils/offlineDatabase');
          await offlineDB.addPendingMutation({ operation: 'update', entity: 'Payroll', recordId: rec.id, payload: { driver_notes: nextNotes } });
        } catch (e3) {/* ignore */}
      }
    }
    try {
      const { broadcastMutation } = await import('../utils/realtimeSync');
      await broadcastMutation('Payroll', 'update', rec.id, patched);
    } catch (e) {/* ignore */}
  };

  const forwardPayrollVariance = async (driverId, variance, _netAmount) => {
    const amount = Math.round(Math.abs(Number(variance) || 0) * 100) / 100;
    if (!(amount > 0)) return { success: false };
    const overPaid = Number(variance) > 0;
    const signedBonus = overPaid ? -amount : amount;
    // The cycle being left, read only to work out the NEXT period (cycle type,
    // company, city). Nothing is written to it. When no record exists yet the
    // page's own period state stands in, so Forward still works on a card nobody
    // has saved.
    const currentRecord = getDriverPayrollRecord(driverId) || {
      pay_period_start: periodStartStr,
      pay_period_end: periodEndStr,
      pay_period_type: payPeriod,
      company_id: LOGISTICS_COMPANY_ID,
      city_id: selectedCityId && selectedCityId !== 'all' ? selectedCityId : currentUser?.city_id || null
    };
    const nextPeriod = nextPayPeriodFor(currentRecord);
    if (!nextPeriod) {
      toast.error('Could not work out the next pay cycle', { description: 'This payroll record has no pay period end date.' });
      return { success: false };
    }

    const forwardKey = `${driverId}|${String(periodEndStr || '')}`;
    if (forwardedKeysRef.current.has(forwardKey)) {
      toast.error('Already forwarded', {
        description: "This cycle's variance was already carried onto the next pay cycle."
      });
      return { success: false, alreadyForwarded: true };
    }

    // 1) OWNER REQUEST (Jan 1 2027): "the forward button also adds a note to the
    //    current payroll period notes for the driver, 'Forwarded to next pay:
    //    $[Unpaid Amount]'." Paid is still never touched (owner Dec 20 2026); the
    //    only thing written here is that one line, which is also what hides the
    //    Forward button for this period from now on.
    await markForwardedOnThisCycle(driverId, amount, currentRecord);

    // 2) Carry the amount onto the next cycle (its record is created if the
    //    cycle has not been opened yet).
    try {
      const matches = await base44.entities.Payroll.filter({
        driver_id: driverId,
        pay_period_start: nextPeriod.start,
        pay_period_end: nextPeriod.end
      });
      const existingNext = (matches || []).sort((a, b) =>
      new Date(b.updated_date || b.created_date) - new Date(a.updated_date || a.created_date)
      )[0];

      // DURABLE duplicate guard (Dec 20 2026): the session guard above cannot see
      // a forward done on another device or in an earlier session, and since
      // Forward no longer settles the cycle the pill stays available forever. The
      // next cycle's own "from last pay" line is the marker - only Forward writes
      // it - so a second carry-over of the same variance is refused outright
      // instead of silently paying the money twice.
      // OWNER REQUEST (Jan 1 2027): the next cycle may already carry this money
      // under an older wording ('Unpaid from last pay', which live Dec 16-31 rows
      // still hold). hasAnyCarryLine sees every wording, so a tap can never pay
      // the same variance twice — it records the line on this cycle and stops.
      if (existingNext && hasAnyCarryLine(existingNext.driver_notes)) {
        forwardedKeysRef.current.add(forwardKey);
        setForwardedVarianceKeys((prev) => {
          const next = new Set(prev);
          next.add(forwardKey);
          return next;
        });
        await markForwardedOnThisCycle(driverId, amount, currentRecord);
        toast.error('Already forwarded', {
          description: `This cycle's variance is already on the ${nextPeriod.start} to ${nextPeriod.end} cycle.`
        });
        return { success: false, alreadyForwarded: true };
      }

      let nextRecord;
      if (existingNext) {
        const nextUpdates = {
          bonus_pay: roundCurrency((Number(existingNext.bonus_pay) || 0) + signedBonus),
          net_pay: roundCurrency((Number(existingNext.net_pay) || 0) + signedBonus),
          driver_notes: applyRolloverToNotes(existingNext.driver_notes, signedBonus).notes
        };
        const saved = await base44.entities.Payroll.update(existingNext.id, nextUpdates);
        nextRecord = { ...existingNext, ...nextUpdates, ...(saved || {}) };
      } else {
        const created = await base44.entities.Payroll.create(roundPayrollData({
          driver_id: driverId,
          company_id: currentRecord.company_id || LOGISTICS_COMPANY_ID,
          city_id: currentRecord.city_id || null,
          pay_period_start: nextPeriod.start,
          pay_period_end: nextPeriod.end,
          pay_period_type: currentRecord.pay_period_type || payPeriod,
          total_deliveries: 0,
          total_extra_km: 0,
          total_oversized_deliveries: 0,
          total_after_hours_deliveries: 0,
          gross_pay: 0,
          // Net carries the rollover so the next cycle shows it before any work
          // is done; the live sync recomputes gross/net from deliveries later and
          // never touches bonus_pay (payrollEntitySync), so it cannot be wiped.
          net_pay: signedBonus,
          bonus_pay: signedBonus,
          tax_amount: 0,
          total_deductions: 0,
          deductions: [],
          app_fee_percentage: 0,
          app_fee_amount: 0,
          paid_amount: 0,
          status: 'draft',
          driver_notes: applyRolloverToNotes('', signedBonus).notes
        }));
        nextRecord = created;
      }

      const nextRecords = payrollRecords.some((r) => r.id === nextRecord.id) ?
      payrollRecords.map((r) => r.id === nextRecord.id ? nextRecord : r) :
      [...payrollRecords, nextRecord];
      setPayrollRecords(nextRecords);
      if (onPayrollRecordsChange) onPayrollRecordsChange(nextRecords);
      try {
        const { broadcastMutation } = await import('../utils/realtimeSync');
        await broadcastMutation('Payroll', 'update', nextRecord.id, nextRecord);
      } catch (e) {/* ignore */}
      try {
        const { offlineDB } = await import('../utils/offlineDatabase');
        await offlineDB.save(offlineDB.STORES.PAYROLL, nextRecord);
      } catch (e) {/* ignore */}

      forwardedKeysRef.current.add(forwardKey);
      setForwardedVarianceKeys((prev) => {
        const next = new Set(prev);
        next.add(forwardKey);
        return next;
      });

      // The next cycle now carries the line, so re-read it: from here the pill is
      // hidden by that record itself, and it comes back if the line is cleared.
      reloadNextCycleRecords();

      toast.success(
        `${overPaid ? 'Overpay' : 'Unpaid'} ${formatPayrollAmount(amount)} forwarded to the next pay cycle`,
        { description: overPaid ?
          `It comes off the next pay as a negative bonus (${formatPayrollAmount(-amount)}).` :
          `It is added to the next pay as a bonus (${formatPayrollAmount(amount)}).` }
      );
      return { success: true, amount, signedBonus, nextPeriod, overPaid };
    } catch (error) {
      console.error('❌ [Payroll] Forward to next cycle failed:', error);
      toast.error('Forwarded the note, but the next cycle could not be updated', {
        description: error?.message || 'Try the Forward button again.'
      });
      return { success: false, amount, signedBonus, overPaid };
    }
  };

  // Auto-populate App Owner fee amount when the "Manage App Owner App Fee" dialog opens
  useEffect(() => {
    if (appFeeOverlayAllDriversId !== 'all' || !currentUser?.id) return;
    const existingAmt = driverEdits[currentUser.id]?.appFeeAmount;
    if (Number(existingAmt) != 0) return; // only prefill if blank/zero
    // When App Owner fee is 0, prefill with the full monthly app fee total
    const ownerPct = Math.max(0, 100 - sumAllDriversAppFeePercent - otherAppFeePercent);
    const ownerAmt = Math.round((ownerPct > 0 ? calculateAppFeeAmount(currentUser.id, ownerPct) : monthlyAppFeeBaseTotal) * 100) / 100;
    setDriverEdits((prev) => ({
      ...prev,
      [currentUser.id]: {
        ...prev[currentUser.id],
        appFeePercent: ownerPct,
        appFeeAmount: ownerAmt
      }
    }));
  }, [appFeeOverlayAllDriversId]);

  // Initialize deduction input drafts when dialog opens. Default the new
  // deduction's date range to the current pay period — it's meant to be a
  // single-pay-cycle extra by default, but the admin can widen/narrow it.
  useEffect(() => {
    setDeductionDraftName('');
    setDeductionDraftAmount('');
    setDeductionDraftStartDate(deductionOverlayDriverId ? periodStartStr || '' : '');
    setDeductionDraftEndDate(deductionOverlayDriverId ? periodEndStr || '' : '');
    setEditingDeductionUid(null);
    setEditDeductionName('');
    setEditDeductionAmount('');
    setEditDeductionStartDate('');
    setEditDeductionEndDate('');
  }, [deductionOverlayDriverId, periodStartStr, periodEndStr]);

  // Initialize bonus input draft when dialog opens
  useEffect(() => {
    if (!bonusOverlayDriverId) {
      setBonusDraftValue('');
      return;
    }
    const currentBonus = driverEdits[bonusOverlayDriverId]?.bonusPay;
    setBonusDraftValue(currentBonus != null ? String(currentBonus) : '0');
  }, [bonusOverlayDriverId]);

  const commitBonusDraft = async (driverId, rawValue = bonusDraftValue) => {
    if (!driverId) return;

    const parsedValue = rawValue === '' ? 0 : parseFloat(rawValue);
    const nextBonusValue = Number.isFinite(parsedValue) ? parsedValue : 0;
    const currentBonusValue = driverEdits[driverId]?.bonusPay ?? 0;

    setDriverEdits((prev) => ({
      ...prev,
      [driverId]: { ...prev[driverId], bonusPay: nextBonusValue }
    }));

    setBonusDraftValue(String(nextBonusValue));

    if (nextBonusValue !== currentBonusValue) {
      await savePayrollChanges(driverId, { bonus_pay: nextBonusValue });
    }
  };

  // Handle bonus pay save and close
  const handleBonusClose = async () => {
    const driverId = bonusOverlayDriverId;
    if (!driverId) return;
    await commitBonusDraft(driverId);
    setBonusOverlayDriverId(null);
  };

  // Handle driver finalization
  const handleDriverFinalize = async (driverData) => {
    setIsFinalizing(true);
    try {
      // OWNER SPEC (Dec 9 2026): freeze EVERY patient-backed delivery's Paid Km
      // Override at the PATIENT km for this driver + pay cycle BEFORE the payroll
      // record is written, so no patient km edit (a crow-flies to road conversion
      // included) can alter a confirmed payroll. One driver, one cycle per call;
      // failures never block payroll.
      await freezePayrollKmOverrides({
        driverId: driverData.driver.id,
        periodStart: periodStartStr,
        periodEnd: periodEndStr
      });
      let existingRecord = getDriverPayrollRecord(driverData.driver.id);
      // CRITICAL: Check server before creating — prevents duplicate payroll records
      if (!existingRecord) {
        const serverRecs = await base44.entities.Payroll.filter({
          driver_id: driverData.driver.id,
          pay_period_start: periodStartStr,
          pay_period_end: periodEndStr
        });
        if (serverRecs && serverRecs.length > 0) {
          existingRecord = serverRecs.sort((a, b) =>
          new Date(b.updated_date || b.created_date) - new Date(a.updated_date || a.created_date)
          )[0];
          // Clean up extra duplicates
          for (const dup of serverRecs.slice(1)) {
            try {await base44.entities.Payroll.delete(dup.id);} catch (e) {}
          }
        }
      }
      const edit = driverEdits[driverData.driver.id] || {};
      // Same app-fee source the Net row shows, so the confirmed record matches
      // the number the driver just agreed to.
      const finalizeAppFeeAmount = isPeriodEndOfMonth ?
      edit.appFeeAmount || calculateAppFeeAmount(driverData.driver.id, edit.appFeePercent || 0) :
      0;
      const finalizedNetPay = getPeriodNetAmount({
        grandTotal: driverData.grandTotal,
        taxAmount: driverData.taxAmount,
        bonusPay: edit.bonusPay || 0,
        deductions: driverData.deductionsArray || [],
        appFeeAmount: finalizeAppFeeAmount
      });
      const finalizedPaidAmount = parsePaidAmount(edit.paidAmount, finalizedNetPay);
      const finalizeDriverId = driverData.driver.id;
      const finalizeAppUser = appUsers?.find((au) => au && (au.user_id === finalizeDriverId || au.id === finalizeDriverId));
      const finalizePayCycle = getEffectiveRates(finalizeAppUser, currentPeriod?.start).pay_cycle_type || driverData?.driver?.pay_cycle_type || payPeriod;
      const finalizeCompanyId = finalizeAppUser?.company_id || driverData?.driver?.company_id || LOGISTICS_COMPANY_ID;
      const payrollRecord = { driver_id: finalizeDriverId, company_id: finalizeCompanyId,
        city_id: selectedCityId && selectedCityId !== 'all' ? selectedCityId : currentUser?.city_id || null,
        pay_period_start: periodStartStr, pay_period_end: periodEndStr, pay_period_type: finalizePayCycle,
        total_deliveries: driverData.totalDeliveries, total_extra_km: driverData.totalExtraKm,
        total_oversized_deliveries: driverData.oversizedCount, total_after_hours_deliveries: driverData.afterHoursCount || 0,
        gross_pay: finalizedNetPay, net_pay: driverData.grandTotal,
        total_deductions: driverData.deductions, deductions: driverData.deductionsArray,
        bonus_pay: edit.bonusPay || 0, app_fee_percentage: edit.appFeePercent || 0, app_fee_amount: finalizeAppFeeAmount, paid_amount: finalizedPaidAmount,
        tax_amount: driverData.taxAmount, pay_rate_per_delivery: driverData.payRate,
        extra_km_rate: driverData.extraKmRate, extra_km_limit: driverData.extraKmLimit,
        oversized_item_rate: driverData.oversizedRate, gst_hst_enabled: driverData.gstHstEnabled,
        status: 'driver_finalized', driver_finalized_at: new Date().toISOString() };

      // OWNER REPORT (Jan 1 2027): a confirm must never replace a record's
      // delivery-backed totals with a SMALLER set. Robert's Dec 16-31 went from 306
      // deliveries (gross 2,232.15) to 228 (1,617.87) after a later write, and the
      // summary PDF printed the shrunken row. When the page's live totals cover
      // less work than the stored record, keep the stored counts, gross and tax
      // and only apply what the driver actually changed.
      let recordToWrite = payrollRecord;
      if (existingRecord && liveTotalsShrinkRecord(existingRecord, driverData)) {
        console.warn('[Payroll] confirm refused to shrink delivery totals', {
          driver: finalizeDriverId, period: `${periodStartStr}..${periodEndStr}`,
          stored: existingRecord.total_deliveries, live: driverData.totalDeliveries
        });
        recordToWrite = keepStoredDeliveryTotals(existingRecord, payrollRecord);
      }

      const savedRecord = existingRecord ?
      await base44.entities.Payroll.update(existingRecord.id, roundPayrollData(recordToWrite)) :
      await base44.entities.Payroll.create(roundPayrollData(recordToWrite));

      const mergedRecord = { ...existingRecord, ...roundPayrollData(recordToWrite), ...savedRecord };
      const nextPayrollRecords = existingRecord ?
      payrollRecords.map((record) => record.id === existingRecord.id ? mergedRecord : record) :
      [...payrollRecords, mergedRecord];

      // Update UI immediately — no need to wait for background tasks
      setPayrollRecords(nextPayrollRecords);
      if (onPayrollRecordsChange) onPayrollRecordsChange(nextPayrollRecords);
      setIsFinalizing(false);
      setShowConfirmDialog(false);

      // Fire-and-forget background tasks (don't await — UI is already updated)
      Promise.all([
      import('../utils/realtimeSync').then(({ broadcastMutation }) =>
      broadcastMutation('Payroll', existingRecord ? 'update' : 'create', mergedRecord.id, mergedRecord)
      ).catch(() => {}),
      import('../utils/offlineDatabase').then(({ offlineDB }) =>
      offlineDB.save(offlineDB.STORES.PAYROLL, mergedRecord)
      ).catch(() => {}),
      notifyDriverConfirmedPayroll({ driver: currentUser, periodLabel: currentPeriod?.label || 'this period', appUsers, excludeUserId: isAdmin ? currentUser?.id : null }).catch(() => {})]
      );
    } catch (error) {
      console.error('❌ [Payroll] Failed to finalize:', error);
      alert('Failed to save payroll confirmation.');
      setIsFinalizing(false);
      setShowConfirmDialog(false);
    }
  };

  // Handle admin finalization (all drivers)
  const handleAdminFinalize = async () => {
    setIsFinalizing(true);
    try {
      const dwdList = payrollData.filter((d) => d.totalDeliveries > 0);
      const finalizedById = new Map();
      for (const dd of dwdList) {
        const rec = getDriverPayrollRecord(dd.driver.id);
        // OWNER SPEC (Dec 9 2026): Finalize All freezes every patient-backed
        // delivery's Paid Km Override, one driver + pay cycle at a time, and ONLY
        // for drivers that are not already confirmed (an already
        // driver-finalized / admin-finalized cycle keeps the overrides it was
        // confirmed with).
        const alreadyConfirmed = !!rec && ['driver_finalized', 'admin_finalized'].includes(String(rec.status || ''));
        if (!alreadyConfirmed) {
          await freezePayrollKmOverrides({
            driverId: dd.driver.id,
            periodStart: periodStartStr,
            periodEnd: periodEndStr
          });
        }
        const edit = driverEdits[dd.driver.id] || {};
        const appFeeAmount = edit.appFeeAmount || calculateAppFeeAmount(dd.driver.id, edit.appFeePercent || 0);
        const netAmount = getPeriodNetAmount({
          grandTotal: dd.grandTotal,
          taxAmount: dd.taxAmount,
          bonusPay: edit.bonusPay || 0,
          deductions: edit.deductions || [],
          appFeeAmount
        });
        const paidAmount = parsePaidAmount(edit.paidAmount, netAmount);
        if (rec) {
          const finalizedRecord = await base44.entities.Payroll.update(rec.id, { paid_amount: paidAmount, status: 'admin_finalized', admin_finalized_at: new Date().toISOString(), admin_finalized_by: currentUser?.id });
          const mergedRecord = { ...rec, ...finalizedRecord, paid_amount: paidAmount, status: 'admin_finalized', admin_finalized_at: finalizedRecord?.admin_finalized_at || new Date().toISOString(), admin_finalized_by: currentUser?.id };
          finalizedById.set(rec.id, mergedRecord);
          try {
            const { broadcastMutation } = await import('../utils/realtimeSync');
            await broadcastMutation('Payroll', 'update', mergedRecord.id || rec.id, mergedRecord);
          } catch (e) {/* ignore */}
        }
      }
      // CRITICAL: merge the finalized records into local state immediately so the
      // UI reflects the finalized status. Do NOT call refreshPayrollRecords() here —
      // that helper only re-filters the stale boot-loaded payrollData cache and
      // would overwrite the just-finalized records back to their pre-finalize status
      // (the UI "reverts to unfinalized" even though the entity is finalized).
      // onPayrollRecordsChange also pushes the finalized records into the parent's
      // payrollData.payrollRecords cache, so it stays fresh too.
      if (finalizedById.size > 0) {
        const nextPayrollRecords = payrollRecords.map((r) => finalizedById.get(r.id) || r);
        setPayrollRecords(nextPayrollRecords);
        if (onPayrollRecordsChange) onPayrollRecordsChange(nextPayrollRecords);
      }
      await notifyAdminApprovedPayroll({ admin: currentUser, periodLabel: currentPeriod?.label || 'this period', driversWithDeliveries: dwdList, appUsers });
      if (onFinalizePayroll) onFinalizePayroll({ period: currentPeriod, payrollData: dwdList, grandTotals: { Gross: grandTotalAllDrivers, tax: grandTotalTax, deductions: grandTotalDeductions, Net: grandTotalGross } });
    } catch (error) {console.error('Failed to admin finalize payroll:', error);} finally
    {setIsFinalizing(false);setShowConfirmDialog(false);}
  };

  // Handle screenshot capture for sharing
  const handleCaptureScreenshot = async () => {
    if (!contentRef.current) return;
    setIsCapturingScreenshot(true);
    try {
      const controlsElement = document.getElementById('payroll-controls');
      if (controlsElement) controlsElement.style.display = 'none';
      const userCanSeeAppFee = isAppOwner(currentUser) || isDriver && selectedDriverId === currentUser?.id;
      const appFeeRows = document.querySelectorAll('[data-app-fee-row="true"]');
      const appFeeYtdRows = document.querySelectorAll('[data-app-fee-ytd-row="true"]');
      if (!userCanSeeAppFee) {appFeeRows.forEach((r) => r.style.display = 'none');appFeeYtdRows.forEach((r) => r.style.display = 'none');}
      const canvas = await html2canvas(contentRef.current, { backgroundColor: '#ffffff', scale: 2, useCORS: true, logging: false });
      setScreenshotDataUrl(canvas.toDataURL('image/png'));
      setShowScreenshotModal(true);
      if (controlsElement) controlsElement.style.display = 'flex';
      appFeeRows.forEach((r) => r.style.display = '');
      appFeeYtdRows.forEach((r) => r.style.display = '');
    } catch (error) {console.error('Failed to capture screenshot:', error);} finally
    {setIsCapturingScreenshot(false);}
  };

  // Export to PDF (extracted to payrollPdfExport.js). Async because it may
  // hand the PDF to the native Share Sheet (see payrollPdfExport.jsx for why).
  const handleExport = async (storesList = []) => {
    if (isExportingPdf) return;
    setIsExportingPdf(true);
    onExportingChange?.(true);
    try {
      await exportPayrollPdf({
        currentPeriod, selectedDriverId, selectedCityId, payPeriod, payrollData,
        deliveries, patients, stores: storesList, cities, currentUser,
        grandTotalAllDrivers, grandTotalTax, grandTotalDeductions, grandTotalGross,
        driverEdits, calculateAppFeeAmount, extraAppFeePercent, otherAppFeePercent, isPeriodEndOfMonth,
        driversWithDeliveries, appFeesPerDelivery
      });
    } catch (error) {
      console.error('Failed to export payroll PDF:', error);
      toast.error('Could not create the payroll PDF. Please try again.');
    } finally {
      setIsExportingPdf(false);
      onExportingChange?.(false);
    }
  };

  // Let the parent page trigger the full-data PDF export (used by the Share
  // buttons — a real PDF replaces the old screen-snapshot approach, which
  // could never reliably capture the whole scrollable page).
  useImperativeHandle(ref, () => ({
    exportPdf: () => handleExport(stores || []),
    // OWNER REQUEST (Dec 2 2026): on mobile the summary PDF lives in the bottom
    // action bar instead of the top toolbar, so the footer opens this dialog.
    openSummaryRangePdf: () => setShowSummaryRangeDialog(true)
  }), [handleExport, stores]);

  // Currency comes from the shared CAD formatter (scan item 4, Nov 21 2026):
  // this card used to format en-US/USD while the mobile summary used CAD.
  const formatCurrency = formatCurrencyCAD;
  const formatPayrollAmount = formatPayrollAmountShared;
  const getPaidDraftValue = (driverId, fallback) => {
    if (Object.prototype.hasOwnProperty.call(paidDrafts, driverId)) return paidDrafts[driverId];
    return fallback.toFixed(2);
  };
  const formatCentsInput = (value) => {
    const cleaned = String(value || '').replace(/[^\d]/g, '');
    const cents = parseInt(cleaned, 10) || 0;
    return (cents / 100).toFixed(2);
  };

  // ONE writer for the Paid box (owner Nov 29 2026): the input's onBlur and the
  // + Add-to-Paid dialog both land here, so the draft, the edit overlay, the
  // refresh pause and the server save stay identical on both paths.
  // OWNER REQUEST (Dec 20 2026): "Also changing the Paid amount should also update
  // the next pay cycles bonus and notes."
  // When this cycle's variance was already forwarded, a new Paid amount REPLACES
  // the carry-over instead of leaving the old number behind: the amount already on
  // the next cycle is read back off its own note, swapped for the new one, and the
  // bonus and net move by the difference only - so a bonus that also carries other
  // money is never overwritten. A variance that reaches zero (Paid now equals the
  // Net) removes the line and takes the money back off the next cycle.
  const syncForwardedVariance = async (driverId, variance) => {
    const magnitude = roundCurrency(Math.abs(Number(variance) || 0));
    // Underpaid money is a POSITIVE bonus on the next cycle, overpaid NEGATIVE.
    const newSigned = magnitude < 0.005 ? 0 : roundCurrency(Number(variance) > 0 ? -magnitude : magnitude);
    const currentRecord = getDriverPayrollRecord(driverId) || {
      pay_period_start: periodStartStr,
      pay_period_end: periodEndStr,
      pay_period_type: payPeriod,
      company_id: LOGISTICS_COMPANY_ID,
      city_id: selectedCityId && selectedCityId !== 'all' ? selectedCityId : currentUser?.city_id || null
    };
    const nextPeriod = nextPayPeriodFor(currentRecord);
    if (!nextPeriod) return { synced: false };
    try {
      const matches = await base44.entities.Payroll.filter({
        driver_id: driverId,
        pay_period_start: nextPeriod.start,
        pay_period_end: nextPeriod.end
      });
      const next = (matches || []).sort((a, b) =>
      new Date(b.updated_date || b.created_date) - new Date(a.updated_date || a.created_date)
      )[0];
      // Nothing was forwarded for this cycle, so there is nothing to keep in step.
      if (!next || !hasRolloverLine(next.driver_notes)) return { synced: false };
      const oldSigned = rolloverSignedAmount(next.driver_notes);
      // A hand-written older wording ("Rolled over from last pay") has no reliable
      // sign, so its amount is left alone rather than risk moving the wrong way.
      if (oldSigned === null) return { synced: false, reason: 'legacy-wording' };
      const delta = roundCurrency(newSigned - oldSigned);
      if (Math.abs(delta) < 0.005) return { synced: false, reason: 'unchanged' };
      const updates = {
        bonus_pay: roundCurrency((Number(next.bonus_pay) || 0) + delta),
        net_pay: roundCurrency((Number(next.net_pay) || 0) + delta),
        driver_notes: newSigned === 0 ?
        clearRolloverLines(next.driver_notes) :
        applyRolloverToNotes(next.driver_notes, newSigned).notes
      };
      const saved = await base44.entities.Payroll.update(next.id, updates);
      const merged = { ...next, ...updates, ...(saved || {}) };
      setNextCycleRecords((prev) => prev.map((r) => r.id === next.id ? merged : r));
      try {
        const { broadcastMutation } = await import('../utils/realtimeSync');
        await broadcastMutation('Payroll', 'update', next.id, merged);
      } catch (e) {/* ignore */}
      try {
        const { offlineDB } = await import('../utils/offlineDatabase');
        await offlineDB.save(offlineDB.STORES.PAYROLL, merged);
      } catch (e) {/* ignore */}
      return { synced: true, newSigned, delta, nextPeriod };
    } catch (e) {
      console.error('[Payroll] Forward sync failed:', e);
      return { synced: false, error: e };
    }
  };

  const persistPaidAmount = async (key, nextPaidAmount, netForCard) => {
    const amount = Number(nextPaidAmount) || 0;
    const formattedPaidAmount = amount.toFixed(2);
    setPaidDrafts((prev) => ({ ...prev, [key]: formattedPaidAmount }));
    setDriverEdits((prev) => ({
      ...prev,
      [key]: { ...prev[key], paidAmount: formattedPaidAmount }
    }));
    paidRefreshPauseRef.current[key] = false;
    skipNextAutoSyncRef.current = true;
    await savePayrollChanges(key, { paid_amount: amount });
    // Changing Paid after a Forward updates the next cycle's bonus and notes
    // (owner Dec 20 2026). netForCard is the card's own net, so the variance here
    // is the same one the Underpaid/Overpaid row prints.
    if (Number.isFinite(netForCard)) {
      await syncForwardedVariance(key, roundCurrency(amount - netForCard));
    }
  };
  const roundPayrollData = (data) => {
    const rounded = { ...data };
    ['gross_pay', 'net_pay', 'payable_amount', 'base_pay', 'total_deductions', 'bonus_pay', 'app_fee_amount', 'paid_amount', 'tax_amount', 'pay_rate_per_delivery', 'extra_km_rate', 'extra_km_limit', 'oversized_item_rate', 'total_extra_km'].forEach((f) => {if (rounded[f] != null) rounded[f] = Math.round(rounded[f] * 100) / 100;});
    // OWNER REQUEST (Dec 24 2026): keep the correctly named columns in step with
    // the legacy gross_pay / net_pay on every save, so a reader can trust either.
    return normalizePayrollWrite(rounded);
  };

  const driversWithDeliveries = useMemo(() => payrollData.filter((d) => d.graphDeliveryCount > 0), [payrollData]);
  const isPeriodEndOfMonth = useMemo(() => {if (!currentPeriod?.end) return false;const d = new Date(currentPeriod.end);const n = new Date(d);n.setDate(n.getDate() + 1);return n.getMonth() !== d.getMonth();}, [currentPeriod?.end]);

  // True when the pay period ends on OR spans across a month's last day
  // (Sep 26-Oct 9 crosses Sep 30; Oct 17-31 ends on Oct 31). These periods
  // settle the App Fee, so the App Fee % auto-fills on them.
  const periodSpansMonthEnd = useMemo(() => {
    if (!currentPeriod?.start || !currentPeriod?.end) return false;
    const start = new Date(currentPeriod.start);start.setHours(12, 0, 0, 0);
    const end = new Date(currentPeriod.end);end.setHours(12, 0, 0, 0);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) return false;
    for (let t = start.getTime(); t <= end.getTime(); t += 86400000) {
      const n = new Date(t);n.setDate(n.getDate() + 1);
      if (n.getMonth() !== new Date(t).getMonth()) return true;
    }
    return false;
  }, [currentPeriod?.start, currentPeriod?.end]);
  const driversWithDeliveriesIds = useMemo(() => driversWithDeliveries.map((d) => d.driver.id), [driversWithDeliveries]);
  const finalizedDriversCount = useMemo(() => driversWithDeliveriesIds.filter((id) => {const r = getDriverPayrollRecord(id);return r?.status === 'driver_finalized' || r?.status === 'admin_finalized' || r?.status === 'paid';}).length, [driversWithDeliveriesIds, payrollRecords]);
  const allDriversFinalized = finalizedDriversCount === driversWithDeliveriesIds.length && driversWithDeliveriesIds.length > 0;

  // Check if finalization is allowed (6pm local time on last day of pay period, or after)
  const canFinalize = useMemo(() => {
    if (!currentPeriod?.end || !cities || !currentUser) return false;
    const userCity = cities.find((c) => c && c.id === (currentUser.city_id || selectedCityId));
    const TZ = { 'AB': 'America/Edmonton', 'BC': 'America/Vancouver', 'SK': 'America/Regina', 'MB': 'America/Winnipeg', 'ON': 'America/Toronto', 'QC': 'America/Montreal', 'NB': 'America/Moncton', 'NS': 'America/Halifax', 'PE': 'America/Halifax', 'NL': 'America/St_Johns', 'YT': 'America/Whitehorse', 'NT': 'America/Yellowknife', 'NU': 'America/Iqaluit' };
    const pc = userCity?.province_state?.toUpperCase()?.substring(0, 2);
    const tz = pc && TZ[pc] || 'America/Edmonton';
    const now = new Date(new Date().toLocaleString('en-US', { timeZone: tz }));
    const today = new Date(now);today.setHours(0, 0, 0, 0);
    const pe = new Date(currentPeriod.end);pe.setHours(0, 0, 0, 0);
    if (today > pe) return true;
    if (today.getTime() === pe.getTime()) return now.getHours() >= 18;
    return false;
  }, [currentPeriod?.end, cities, currentUser, selectedCityId]);

  const isAdminFinalized = useMemo(() => driversWithDeliveriesIds.length > 0 && driversWithDeliveriesIds.every((id) => {const r = getDriverPayrollRecord(id);return r?.status === 'admin_finalized' || r?.status === 'paid';}), [driversWithDeliveriesIds, payrollRecords]);

  // OWNER SPEC (Dec 1 2026): the admin payroll push opens this page with
  // ?finalize=1. Landing here must ARM the finalize flow — the Finalize All
  // dialog already open — or, when another admin got there first, say the
  // payroll is already finalized instead of showing a dead button. The push
  // itself never finalizes anything.
  const [alreadyFinalizedNotice, setAlreadyFinalizedNotice] = useState(false);
  const autoFinalizeHandledRef = useRef(false);
  useEffect(() => {
    if (autoFinalizeHandledRef.current) return;
    if (!currentPeriod || !Array.isArray(payrollData) || payrollData.length === 0) return;
    let wantsFinalize = false;
    try {
      const params = new URLSearchParams(window.location.search);
      wantsFinalize = params.get('finalize') === '1';
      if (wantsFinalize) {
        params.delete('finalize');
        const qs = params.toString();
        window.history.replaceState({}, '', `${window.location.pathname}${qs ? `?${qs}` : ''}`);
      }
    } catch {/* ignore */}
    autoFinalizeHandledRef.current = true;
    if (!wantsFinalize || !isAdmin) return;
    const rows = payrollData.filter((d) => (d.totalDeliveries || 0) > 0);
    const allFinalized = rows.length > 0 && rows.every((d) => {
      const rec = getDriverPayrollRecord(d.driver.id);
      return ['admin_finalized', 'paid'].includes(String(rec?.status || ''));
    });
    if (allFinalized) setAlreadyFinalizedNotice(true);else
    setShowConfirmDialog(true);
  }, [currentPeriod, payrollData, isAdmin, getDriverPayrollRecord]);


  const selectedMonthIndex = currentPeriod?.start?.getMonth?.() ?? null;

  // OWNER REPORT (Dec 24 2026): "with the updated 1305 deliveries on the Admin
  // Metrics * 0.45 I get 587.25 but the payroll page is showing only 426.25 ...
  // Thats a 161.1 diff." The pool bills only PAYABLE deliveries at stores that
  // pay fees, so fee / rate is not the delivery count on the metrics page. The
  // billable count is now shown beside the fee so the arithmetic is visible
  // instead of looking like a short payment.
  const selectedMonthBillableCount = useMemo(() => {
    const counts = adminMetricsFeeTotals?.monthlyBillable;
    if (!Array.isArray(counts) || selectedMonthIndex == null) return null;
    return Number(counts[selectedMonthIndex]) || 0;
  }, [adminMetricsFeeTotals, selectedMonthIndex]);
  const monthlyAppFeeBaseTotal = useMemo(() => {
    if (selectedMonthIndex == null) return 0;
    return adminMetricsFeeTotals?.monthlyFees?.[selectedMonthIndex] || 0;
  }, [adminMetricsFeeTotals, selectedMonthIndex]);

  const ytdAppFeeBaseTotal = useMemo(() => {
    if (!adminMetricsFeeTotals?.monthlyFees || selectedMonthIndex == null) return 0;
    return adminMetricsFeeTotals.monthlyFees.slice(0, selectedMonthIndex + 1).reduce((sum, value) => sum + (Number(value) || 0), 0);
  }, [adminMetricsFeeTotals, selectedMonthIndex]);

  // Calculate YTD data from payroll records.
  // Owner Oct 12 FIX: the internal `payrollRecords` copy flips between the
  // full-year list, the once-per-period server YTD fetch, and the parent's
  // PERIOD-FILTERED list (refreshPayrollRecords filters to the selected
  // period). Summing YTD over that churn made the YTD columns flicker
  // between correct year totals and single-period (wrong) totals. YTD now
  // always sums over a merged FULL-YEAR pool: allPayrollRecords (full year
  // from the page's payroll data) as the base, overridden per-id by the
  // fresher internal records (server YTD fetch + live edits). The pool can
  // only grow per id, never shrink to a period subset.
  const ytdDataByDriver = useMemo(() => {
    const ytdMap = {};
    const pool = new Map();
    (allPayrollRecords || []).forEach((r) => {if (r?.id) pool.set(r.id, r);});
    (payrollRecords || []).forEach((r) => {if (r?.id) pool.set(r.id, r);});
    const poolArr = Array.from(pool.values());
    payrollData.forEach((data) => {
      const yearStart = `${currentPeriod.start.getFullYear()}-01-01`;
      const periodEnd = edmontonTodayKey(currentPeriod.end);
      const ytdRecords = poolArr.filter((r) => r && r.driver_id === data.driver.id && r.pay_period_end >= yearStart && r.pay_period_end <= periodEnd);
      const appUser = appUsers.find((au) => au && (au.user_id === data.driver.id || au.id === data.driver.id));
      ytdMap[data.driver.id] = calculateYtdPayroll(ytdRecords, data, cities, appUser);
    });
    return ytdMap;
  }, [payrollData, payrollRecords, allPayrollRecords, currentPeriod, appUsers, cities]);

  // A scope switch must not show the previous scope's fees while the backend
  // refreshes, so re-hydrate from that scope's own snapshot first.
  useEffect(() => {
    const snap = readFeeSnapshot(feeScopeKey);
    if (snap.adminMetricsFeeTotals) setAdminMetricsFeeTotals(snap.adminMetricsFeeTotals);
    if (snap.appFeesPerDelivery !== undefined) setAppFeesPerDelivery(Number(snap.appFeesPerDelivery) || 0);
    if (snap.extraAppFeePercent !== undefined) setExtraAppFeePercent(Number(snap.extraAppFeePercent) || 0);
    if (snap.otherAppFeePercent !== undefined) setOtherAppFeePercent(Number(snap.otherAppFeePercent) || 0);
  }, [feeScopeKey]);

  // Re-gather the fee pool when the page comes back into view, so a device that
  // sat on the page (or was opened before another device synced) does not keep
  // showing an older pool than the Admin Metrics page.
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const refreshPool = () => {
      if (document.hidden || !currentPeriod?.start || !selectedCityId || selectedCityId === 'all') return;
      base44.functions.invoke('getAdminMetricsAndPayrollData', {
        adminMetricsYear: currentPeriod.start.getFullYear(),
        adminMetricsCityId: selectedCityId,
        forceRefreshCurrentYear: true,
        payrollYear: null,
        payrollCityId: null
      }).then((response) => {
        const adminMetrics = response?.data?.adminMetrics || response?.adminMetrics;
        const pool = adminMetrics?.storeFeeTotals || null;
        if (pool) { setAdminMetricsFeeTotals(pool); writeFeeSnapshot(feeScopeKey, { adminMetricsFeeTotals: pool }); }
      }).catch(() => {});
    };
    window.addEventListener('focus', refreshPool);
    document.addEventListener('visibilitychange', refreshPool);
    return () => {
      window.removeEventListener('focus', refreshPool);
      document.removeEventListener('visibilitychange', refreshPool);
    };
  }, [currentPeriod?.start, selectedCityId, feeScopeKey]);

  // Load app fees per delivery setting
  useEffect(() => {
    getAppSettingRows('refresh_intervals').then((settings) => {
      const sv = settings?.[0]?.setting_value;
      if (sv?.app_fees_per_delivery) setAppFeesPerDelivery(parseFloat(sv.app_fees_per_delivery));
      if (sv?.Extra_App_Fee_Percentage !== undefined) setExtraAppFeePercent(parseFloat(sv.Extra_App_Fee_Percentage));
      if (sv?.Other_App_Fee_Percentage !== undefined) setOtherAppFeePercent(parseFloat(sv.Other_App_Fee_Percentage));
      // remember the inputs so the next open paints fees immediately
      writeFeeSnapshot(feeScopeKey, {
        appFeesPerDelivery: sv?.app_fees_per_delivery !== undefined ? parseFloat(sv.app_fees_per_delivery) : undefined,
        extraAppFeePercent: sv?.Extra_App_Fee_Percentage !== undefined ? parseFloat(sv.Extra_App_Fee_Percentage) : undefined,
        otherAppFeePercent: sv?.Other_App_Fee_Percentage !== undefined ? parseFloat(sv.Other_App_Fee_Percentage) : undefined,
      });
    }).catch(() => {});
  }, []);

  useEffect(() => {
    if (!currentPeriod?.start || !selectedCityId || selectedCityId === 'all') {
      setAdminMetricsFeeTotals(null);
      return;
    }

    base44.functions.invoke('getAdminMetricsAndPayrollData', {
      adminMetricsYear: currentPeriod.start.getFullYear(),
      adminMetricsCityId: selectedCityId,
      payrollYear: null,
      payrollCityId: null
    }).then((response) => {
      const adminMetrics = response?.data?.adminMetrics || response?.adminMetrics;
      const pool = adminMetrics?.storeFeeTotals || null;
      setAdminMetricsFeeTotals(pool);
      if (pool) writeFeeSnapshot(feeScopeKey, { adminMetricsFeeTotals: pool });
    }).catch(() => {
      setAdminMetricsFeeTotals(null);
    });
  }, [currentPeriod?.start, selectedCityId]);

  // OWNER REPORT (Nov 26 2026): "the AppFees at the end of the month are
  // greater than the total amount of App Fees being paid out to all the
  // drivers ... since I am getting 100% right now my App Fees % amount should
  // match the current Total Fees for Nov". The pool was multiplied by each
  // driver's RAW percentage, so a leftover share (his stored 62.23% against a
  // $450.45 pool = $280.35) never got paid out and "Total Fees" always read
  // higher than the sum of the driver lines. The percentages are now NORMALIZED
  // across the drivers who actually take a share: each one gets
  // pct / sum(pct) of the pool, so the driver amounts always add up to the
  // month's total and a sole 100% owner takes the whole pool.
  const appFeeAllocPercentSum = useMemo(() => {
    let sum = 0;
    (driversWithDeliveries || []).forEach((d) => {
      const id = d?.driver?.id;
      if (!id) return;
      const pct = Number(driverEdits[id]?.appFeePercent) ||
      Number(getDriverPayrollRecord(id)?.app_fee_percentage) || 0;
      if (pct > 0) sum += pct;
    });
    return sum;
  }, [driversWithDeliveries, driverEdits, payrollRecords]);

  // Calculate AppFeeAmount for a driver - distribute from total monthly app fee pool (calendar month)
  const calculateAppFeeAmount = useCallback((driverId, appFeePercent) => {
    if (!currentPeriod || appFeePercent <= 0) return 0;
    const sum = appFeeAllocPercentSum > 0 ? appFeeAllocPercentSum : appFeePercent;
    // Every fee is money: always land on 2 decimals.
    return Math.round(monthlyAppFeeBaseTotal * appFeePercent / sum * 100) / 100;
  }, [currentPeriod, monthlyAppFeeBaseTotal, appFeeAllocPercentSum]);

  // ── Owner Oct 24 2026: persist the live month-end App Fee to draft records ──
  // The sidebar badge (usePayrollBadge) sums the RECORD's gross + bonus + app
  // fee, but month-end app fees were display-side only (driverEdits auto-fill)
  // until the owner saved the fee dialog — Robert's Oct badge read $1400.15
  // while the card displayed +$417.60 app fee. This effect writes the
  // auto-filled fee into the draft Payroll record (server + IDB mirror + WS
  // broadcast) so every consumer — the badge included — sees the same number
  // the card displays. Guardrails: only draft records that still have a zero
  // saved fee; the owner's dialog edits / finalize / paid records are never
  // touched, and a record that already carries an amount is skipped (so the
  // effect settles after one write per driver per period).
  useEffect(() => {
    if (!isPeriodEndOfMonth || !monthlyAppFeeBaseTotal || monthlyAppFeeBaseTotal <= 0) return;
    if (!payrollData?.length || !periodStartStr || !periodEndStr) return;
    // Only the CURRENT month's drafts are kept in sync. Browsing a past cycle
    // must never rewrite its saved fees (owner report Nov 26 2026: Jan-Sept
    // app fees were being zeroed).
    // OWNER REPORT (Jan 1 2027): "the dashboard is still showing 2 incorrect
    // payroll values for robert. Both are wrong and should be 2999.57." On Jan 1
    // the Dec 16-31 cycle IS the one being confirmed, but its month (2026-12) no
    // longer equals the current month (2027-01), so this guard returned before
    // writing the live month-end fee: the record stayed at 2936.12 while the card
    // and the page Net read 2999.57. Allow the LATEST period in the data (the
    // cycle being closed) and still refuse anything older, which is what the
    // Nov 26 guard was for.
    {
      const latestEnd = (allPayrollRecords || payrollRecords || [])
        .reduce((max, r) => (r?.pay_period_end && String(r.pay_period_end) > max ? String(r.pay_period_end) : max), '');
      if (latestEnd && String(periodEndStr) < latestEnd) return;
    }
    let cancelled = false;
    (async () => {
      // Percentage precedence — identical to the display mapping effect above:
      // current record first, then carried forward from the driver's most
      // recent prior record with a saved percentage; when NO driver has any
      // saved percentage, the AppOwner driver takes 100% of the pool.
      const pctByDriver = {};
      let anySaved = false;
      payrollData.filter((d) => d.totalDeliveries > 0).forEach((data) => {
        const k = data.driver.id;
        let pct = Number(getDriverPayrollRecord(k)?.app_fee_percentage) || 0;
        if (pct <= 0) {
          const hist = (allPayrollRecords || []).
          filter((r) => r?.driver_id === k && (Number(r?.app_fee_percentage) || 0) > 0).
          sort((a, b) => String(b?.pay_period_start || '').localeCompare(String(a?.pay_period_start || '')));
          pct = Number(hist[0]?.app_fee_percentage) || 0;
        }
        if (pct > 0) anySaved = true;
        pctByDriver[k] = pct;
      });
      if (!anySaved) {
        if (isAppOwner(currentUser) && pctByDriver[currentUser?.id] !== undefined) {
          pctByDriver[currentUser.id] = 100;
        } else {
          return;
        }
      }
      const updatedRecords = [];
      for (const data of payrollData) {
        if (!data?.totalDeliveries || data.totalDeliveries <= 0) continue;
        const k = data.driver.id;
        const pct = pctByDriver[k] || 0;
        if (pct <= 0) continue;
        // Same normalized split as calculateAppFeeAmount, so the persisted
        // draft fee and the displayed fee can never disagree.
        const allocSum = Object.values(pctByDriver).reduce((sum, v) => sum + (Number(v) || 0), 0);
        const amount = Math.round(monthlyAppFeeBaseTotal * (pct / (allocSum > 0 ? allocSum : pct)) * 100) / 100;
        if (amount <= 0) continue;
        const rec = getDriverPayrollRecord(k);
        if (!rec || rec.status && rec.status !== 'draft') continue;
        // REWRITE A STALE AMOUNT (owner report Nov 26 2026): a draft fee saved
        // with the old raw-percentage math (62.23% of the pool) kept the driver
        // line at $280.35 forever because any non-zero saved amount was skipped.
        // A draft is refreshed whenever it disagrees with the normalized split;
        // finalized/paid records are never touched.
        const storedCents = Math.round((Number(rec.app_fee_amount) || 0) * 100);
        if (Math.abs(storedCents - Math.round(amount * 100)) < 1) continue;
        // OWNER REPORT (Jan 1 2027): Robert's card Net read 2999.57 while the
        // record still held 2936.12 — the live month-end split (543.15) had not
        // reached the record because a rate-limited Payroll read (429 at
        // 06:45:17Z) left this write un-run until the next page load. Retry the
        // write twice on a short delay so the record converges to the number the
        // card shows instead of waiting for a reload.
        let wrote = false;
        for (let attempt = 0; attempt < 3 && !wrote && !cancelled; attempt++) {
          try {
            const updated = await base44.entities.Payroll.update(rec.id, {
              app_fee_percentage: pct, app_fee_amount: amount
            });
            updatedRecords.push(updated || { ...rec, app_fee_percentage: pct, app_fee_amount: amount });
            wrote = true;
          } catch (e) {
            if (attempt < 2) await new Promise((r) => setTimeout(r, 4000 * (attempt + 1)));
          }
        }
      }
      if (cancelled || !updatedRecords.length) return;
      try {
        const { offlineDB } = await import('../utils/offlineDatabase');
        await offlineDB.bulkSave(offlineDB.STORES.PAYROLL, updatedRecords);
      } catch (e) {/* IDB mirror is best-effort */}
      // Merge into local state so the card/dialog reflect persistence at once
      const merged = [...payrollRecords];
      updatedRecords.forEach((u) => {
        const i = merged.findIndex((r) => r.id === u.id);
        if (i >= 0) merged[i] = u;else merged.push(u);
      });
      setPayrollRecords(merged);
      if (onPayrollRecordsChange) onPayrollRecordsChange(merged);
      // Wake the sidebar badge: its IDB-first read must re-read the new amount
      window.dispatchEvent(new CustomEvent('payrollRecordsUpdated'));
      // OWNER DESIGN (Jan 1 2027): whichever device writes payroll publishes a new
      // shared stamp, so another device viewing payroll pulls this update.
      if (selectedCityId) {
        bumpOnlineStamp(currentPeriod?.start?.getFullYear?.() || new Date().getFullYear(), selectedCityId, 'payroll-write')
          .catch(() => {});
      }
    })();
    return () => {cancelled = true;};
  }, [payrollData, payrollRecords, monthlyAppFeeBaseTotal, isPeriodEndOfMonth, allPayrollRecords, currentUser, periodStartStr, periodEndStr]);

  const grandTotalAllDrivers = driversWithDeliveries.reduce((sum, d) => sum + d.grandTotal, 0);
  const grandTotalTax = driversWithDeliveries.reduce((sum, d) => sum + d.taxAmount, 0);
  const grandTotalDeductions = driversWithDeliveries.reduce((sum, d) => sum + sumDeductionAmounts(driverEdits[d.driver.id]?.deductions || d.deductionsArray || []), 0);
  const grandTotalBonus = driversWithDeliveries.reduce((sum, d) => sum + (Number(driverEdits[d.driver.id]?.bonusPay) || 0), 0);
  // A manually typed fee is used verbatim (an explicit $0 must not fall through
  // to the saved amount or the derived split).
  const manualFeeFor = (id) => {
    const e = driverEdits[id];
    if (e?.appFeeManual !== true) return null;
    return Number(e?.appFeeAmount) || 0;
  };
  const totalDriverAppFeesPaid = driversWithDeliveries.reduce((sum, d) => {
    if (!isPeriodEndOfMonth) return sum;
    const manual = manualFeeFor(d.driver.id);
    const fee = manual != null ?
    manual :
    Number(driverEdits[d.driver.id]?.appFeeAmount) || Number(getDriverPayrollRecord(d.driver.id)?.app_fee_amount) || calculateAppFeeAmount(d.driver.id, driverEdits[d.driver.id]?.appFeePercent || 0);
    return sum + fee;
  }, 0);
  const grandTotalAppFee = isPeriodEndOfMonth ? Math.max(0, monthlyAppFeeBaseTotal - totalDriverAppFeesPaid) : 0;
  const grandTotalGross = driversWithDeliveries.reduce((sum, d) => sum + d.grossPay, 0);

  // OWNER REPORT (Dec 2 2026): the Confirm Your Payroll dialog printed grossPay,
  // which leaves OUT the driver's bonus and app fee — Robert's Nov 16-30 total
  // read $2009.06 instead of $2725.17, exactly Bonus + App Fees short. The money
  // a driver is actually paid is the same per-driver figure grandTotalNet sums,
  // so both now read from ONE helper and cannot drift apart again.
  const driverPayExtras = (driverId) => {
    const edits = driverEdits[driverId] || {};
    const bonus = Number(edits.bonusPay) || 0;
    const appFee = isPeriodEndOfMonth ?
    manualFeeFor(driverId) ?? (edits.appFeeAmount || calculateAppFeeAmount(driverId, edits.appFeePercent || 0)) :
    0;
    return { bonus, appFee };
  };
  const driverNetAmount = (driverId) => {
    const d = driversWithDeliveries.find((x) => x.driver.id === driverId);
    if (!d) return 0;
    const edits = driverEdits[driverId] || {};
    const deductions = sumDeductionAmounts(edits.deductions || d.deductionsArray || []);
    const { bonus, appFee } = driverPayExtras(driverId);
    return (d.grandTotal || 0) + (d.taxAmount || 0) - deductions + bonus + appFee;
  };
  const myNetPay = driverNetAmount(currentUser?.id);

  const grandTotalNet = driversWithDeliveries.reduce((sum, d) => sum + driverNetAmount(d.driver.id), 0);

  // ── PROJECTION (owner request Dec 17 2026) ─────────────────────────────────
  // The All Drivers summary box carries the same bracketed projection as a single
  // driver's card, summed across drivers: each driver is projected on their own
  // numbers first, then added, never a blended per-delivery rate (owner, Dec 17
  // 2026). Display only — Finalize, the PDF and the saved Payroll records are
  // untouched.
  // App fees are a month figure paid out on the month-end cycle, so the projected
  // fee is the driver's own fee day-scaled across the month (owner Dec 17 2026:
  // "show the projected app fees next to each drivers app fees at the end of the
  // month cycle only if there is a fees % set"). No fee % means no projection.
  // OWNER REPORT (Jan 1 2027): "since the pay cycle is finished there should not
  // be an estimate any more showing". Every bracket on this card is now gated on
  // the period actually being in progress, and the month factor is taken from the
  // PERIOD (Dec 16-31), never from the clock (Jan 1), which is what turned
  // Robert's 543.15 fee into a ~16,837.65 estimate.
  const periodInProgress = useMemo(
    () => isPeriodInProgress(currentPeriod?.start, currentPeriod?.end),
    [currentPeriod?.start, currentPeriod?.end]
  );
  const feeMonthFactor = useMemo(
    () => monthlyFeeProjectionFactor(new Date(), currentPeriod?.end),
    [currentPeriod?.end]
  );
  const appFeePercentFor = (driverId) => Number(driverEdits[driverId]?.appFeePercent) ||
  Number(getDriverPayrollRecord(driverId)?.app_fee_percentage) || 0;
  const projectedAppFeeFor = (driverId) => {
    if (!periodInProgress || !isPeriodEndOfMonth || appFeePercentFor(driverId) <= 0) return 0;
    const fee = Number(driverPayExtras(driverId).appFee) || 0;
    return Math.round(fee * feeMonthFactor * 100) / 100;
  };
  const projectedAppFeeTotal = periodInProgress && isPeriodEndOfMonth && appFeeAllocPercentSum > 0 ?
  Math.round((Number(monthlyAppFeeBaseTotal) || 0) * feeMonthFactor * 100) / 100 :
  0;

  const projectionFingerprint = useMemo(() => driversWithDeliveries.map((d) => {
    const edits = driverEdits[d.driver.id] || {};
    return [
    d.driver.id,
    Number(d.grandTotal) || 0,
    Number(d.totalDeliveries) || 0,
    Number(d.taxAmount) || 0,
    sumDeductionAmounts(edits.deductions || d.deductionsArray || []),
    isPeriodEndOfMonth ? Number(edits.appFeeAmount) || 0 : 0,
    isPeriodEndOfMonth ? appFeePercentFor(d.driver.id) : 0].
    join(':');
  }).join('|'), [driversWithDeliveries, driverEdits, isPeriodEndOfMonth]);

  const [driverProjections, setDriverProjections] = useState({});
  useEffect(() => {
    let cancelled = false;
    if (!currentPeriod?.start || !currentPeriod?.end || !driversWithDeliveries.length) {
      setDriverProjections({});
      return () => {cancelled = true;};
    }
    (async () => {
      const historyByDriver = await loadProjectionHistory({ before: currentPeriod.start });
      if (cancelled) return;
      const next = {};
      driversWithDeliveries.forEach((d) => {
        const edits = driverEdits[d.driver.id] || {};
        const extras = driverPayExtras(d.driver.id);
        const projected = projectDriverPayroll({
          periodStart: currentPeriod.start,
          periodEnd: currentPeriod.end,
          grossSoFar: d.grandTotal || 0,
          deliveriesSoFar: d.totalDeliveries || 0,
          taxAmount: d.taxAmount || 0,
          deductions: [{ amount: sumDeductionAmounts(edits.deductions || d.deductionsArray || []) }],
          appFeeAmount: extras.appFee,
          projectedAppFee: projectedAppFeeFor(d.driver.id),
          history: historyByDriver?.get?.(d.driver.id) || []
        });
        if (projected) next[d.driver.id] = projected;
      });
      if (!cancelled) setDriverProjections(next);
    })();
    return () => {cancelled = true;};
  }, [projectionFingerprint, currentPeriod?.start, currentPeriod?.end]);

  const projectedTotals = useMemo(() => {
    let gross = 0;
    let net = 0;
    let tax = 0;
    let appFee = 0;
    Object.values(driverProjections).forEach((proj) => {
      gross += Number(proj?.projectedGross) || 0;
      net += Number(proj?.projectedNet) || 0;
      tax += Number(proj?.projectedTax) || 0;
      appFee += Number(proj?.projectedAppFee) || 0;
    });
    return { gross, net, tax, appFee };
  }, [driverProjections]);

  // Report the printed Net total to the page so the mobile header cannot drift
  // from the Summary. grandTotalNet is already scoped by selectedDriverId, so a
  // single driver reports that driver's net and "All Drivers" reports the sum.
  useEffect(() => {
    if (typeof onNetTotalsChange !== 'function') return;
    onNetTotalsChange(grandTotalNet);
  }, [grandTotalNet, onNetTotalsChange]);

  const sumAllDriversAppFeePercent = useMemo(() => driversWithDeliveries.reduce((sum, d) => d.driver.id === currentUser?.id && isAppOwner(currentUser) ? sum : sum + (driverEdits[d.driver.id]?.appFeePercent || 0), 0), [driversWithDeliveries, driverEdits, currentUser]);
  const appOwnerAppFeePercent = useMemo(() => Math.max(0, 100 - sumAllDriversAppFeePercent - otherAppFeePercent), [sumAllDriversAppFeePercent, otherAppFeePercent]);
  const ytdGrandTotalGross = useMemo(() => driversWithDeliveries.reduce((sum, d) => sum + (ytdDataByDriver[d.driver.id]?.ytdGrossPay ?? 0), 0), [driversWithDeliveries, ytdDataByDriver]);
  const totalPeriodPaidAmount = useMemo(() => {
    const visibleDriverIds = new Set(driversWithDeliveries.map((d) => d.driver.id));
    return payrollRecords.reduce((sum, record) => {
      if (
      !record ||
      record.pay_period_start !== periodStartStr ||
      record.pay_period_end !== periodEndStr ||
      record.pay_period_type !== payPeriod ||
      !visibleDriverIds.has(record.driver_id))
      {
        return sum;
      }
      return sum + (Number(record.paid_amount) || 0);
    }, 0);
  }, [driversWithDeliveries, payrollRecords, periodStartStr, periodEndStr, payPeriod]);
  const ytdGrandTotalTax = useMemo(() => driversWithDeliveries.reduce((sum, d) => sum + (ytdDataByDriver[d.driver.id]?.ytdTaxAmount ?? 0), 0), [driversWithDeliveries, ytdDataByDriver]);
  const ytdGrandTotalDeductions = useMemo(() => driversWithDeliveries.reduce((sum, d) => sum + (ytdDataByDriver[d.driver.id]?.ytdDeductionsAmount ?? 0), 0), [driversWithDeliveries, ytdDataByDriver]);
  const ytdGrandTotalBonus = useMemo(() => driversWithDeliveries.reduce((sum, d) => sum + (ytdDataByDriver[d.driver.id]?.ytdBonusAmount ?? 0), 0), [driversWithDeliveries, ytdDataByDriver]);
  const ytdGrandTotalNet = useMemo(() => driversWithDeliveries.reduce((sum, d) => sum + (ytdDataByDriver[d.driver.id]?.ytdNetPay ?? 0), 0), [driversWithDeliveries, ytdDataByDriver]);

  // Owner Oct 12 FIX: the Manage Deductions dialog used ARRAY INDEX to target
  // the row being edited/deleted. When the list rebuilt mid-edit (background
  // sync / record refresh), the stale index hit the WRONG row — the edited
  // values were written onto a different entry while the original survived,
  // which looked like "the check mark duplicated the deduction". Every entry
  // now carries a stable _uid, and edit/delete target that instead of index.
  const withStableDeductionUids = (list) => (list || []).map((d, i) => {
    if (!d) return d;
    if (d._uid) return d;
    // Identity must NOT depend on the editable values (name/amount/dates), or the
    // uid changes the instant an edit is saved and the editor/row desync.
    // An owner override of a recurring deduction inherits the ORIGINAL recurring
    // entry's identity (its key), so the override replaces it in place.
    const base = d.overrides_recurring_key || (d.is_one_time ? `ot:${d.created_at_ms || ''}:${i}` : recurringDeductionKey(d));
    return { ...d, _uid: `ded:${base}` };
  });

  // Initialize and sync driver edits with payroll records
  useEffect(() => {
    setDriverEdits((prev) => {
      const next = {};
      // ── Month-end App Fee % auto-fill ──
      // For periods ending on / crossing a month's last day, each driver's
      // App Fee % auto-fills from their SAVED percentage: the current period's
      // payroll record first, then carried forward from their most recent prior
      // record. When NO driver has any saved percentage anywhere, the AppOwner
      // driver takes 100% of the fee pool.
      const autoFillFees = periodSpansMonthEnd;
      const savedPercentByDriver = {};
      if (autoFillFees) {
        payrollData.filter((d) => d.totalDeliveries > 0).forEach((data) => {
          const k = data.driver.id;
          let pct = Number(getDriverPayrollRecord(k)?.app_fee_percentage) || 0;
          if (pct <= 0) {
            const hist = (allPayrollRecords || []).
            filter((r) => r?.driver_id === k && (Number(r?.app_fee_percentage) || 0) > 0).
            sort((a, b) => String(b?.pay_period_start || '').localeCompare(String(a?.pay_period_start || '')));
            pct = Number(hist[0]?.app_fee_percentage) || 0;
          }
          savedPercentByDriver[k] = pct;
        });
        const anySaved = Object.values(savedPercentByDriver).some((v) => v > 0);
        if (!anySaved && isAppOwner(currentUser) && savedPercentByDriver[currentUser?.id] !== undefined) {
          savedPercentByDriver[currentUser.id] = 100;
        }
      }
      payrollData.filter((d) => d.totalDeliveries > 0).forEach((data) => {
        const k = data.driver.id;
        const pr = getDriverPayrollRecord(k);
        const netAmount = (data.grandTotal || 0) + (data.taxAmount || 0) - sumDeductionAmounts(pr?.deductions || data.deductionsArray || []) + (pr?.bonus_pay || 0) + (isPeriodEndOfMonth ? pr?.app_fee_amount ?? 0 : 0);
        const paidAmount = pr?.paid_amount != null ? pr.paid_amount : netAmount;
        next[k] = {
          ...prev[k],
          // Recurring deductions ALWAYS come live from AppUser.deductions
          // (data.deductionsArray, period-overlap filtered) — never from the
          // persisted `pr.deductions` snapshot, which can go stale if the admin
          // edits a recurring deduction on the driver's profile after this
          // Payroll record was created. One-time, single-pay-cycle extras added
          // via the Manage Deductions overlay live ONLY on `pr.deductions`
          // (tagged is_one_time) since they don't exist on AppUser at all —
          // pull those in from the persisted snapshot so they survive this sync
          // instead of being silently discarded (previous bug: any non-empty
          // recurring array wholesale replaced the entire persisted list,
          // throwing away one-time adds/edits/removals on every re-sync).
          deductions: withStableDeductionUids([
          ...applyRecurringOverrides(data.deductionsArray || [], pr?.deductions),
          ...(pr?.deductions || []).filter((d) => d?.is_one_time)]),
          bonusPay: pr?.bonus_pay !== undefined ? pr.bonus_pay : 0,
          // A row the owner typed into by hand is never re-derived here, so a
          // deliberate $0 (or any custom amount) survives every sync.
          appFeePercent: prev[k]?.appFeeManual === true ? Number(prev[k]?.appFeePercent) || 0 : autoFillFees ? savedPercentByDriver[k] || 0 : pr?.app_fee_percentage ?? 0,
          appFeeManual: prev[k]?.appFeeManual === true,
          // OWNER REPORT (Nov 26 2026): "something is stopping the drivers App
          // Fees fields from updating during the page load and syncs" — the
          // stored app_fee_amount was preferred, so a fee persisted with the
          // old raw-percentage math ($280.35 on a $450.45 pool) came back on
          // every load and the normalized split never showed. At month end the
          // field is always re-derived from the percentage.
          appFeeAmount: (() => {
            if (prev[k]?.appFeeManual === true) return Number(prev[k]?.appFeeAmount) || 0;
            const calc = autoFillFees && savedPercentByDriver[k] > 0 ? calculateAppFeeAmount(k, savedPercentByDriver[k]) : 0;
            // OWNER REPORT (Nov 26 2026): Jan-Sept fees showed, then dropped to
            // $0. Those months carry a saved fee but no month pool loaded yet,
            // so re-deriving gave 0 and wiped the stored amount. A computed fee
            // only wins when it is actually positive; otherwise the saved amount
            // stands.
            return calc > 0 ? calc : pr?.app_fee_amount ?? 0;
          })(),
          paidAmount,
          showDeductionManager: false,
          newDeductionName: '',
          newDeductionAmount: ''
        };
      });
      return next;
    });

    setPaidDrafts((prev) => {
      const next = {};
      payrollData.filter((d) => d.totalDeliveries > 0).forEach((data) => {
        const k = data.driver.id;
        const pr = getDriverPayrollRecord(k);
        const netAmount = (data.grandTotal || 0) + (data.taxAmount || 0) - sumDeductionAmounts(pr?.deductions || data.deductionsArray || []) + (pr?.bonus_pay || 0) + (isPeriodEndOfMonth ? pr?.app_fee_amount ?? 0 : 0);
        const paidAmount = pr?.paid_amount != null ? pr.paid_amount : netAmount;
        next[k] = paidRefreshPauseRef.current[k] ? prev[k] ?? String(paidAmount.toFixed(2)) : String(paidAmount.toFixed(2));
      });
      return next;
    });
  }, [payrollData, payrollRecords, calculateAppFeeAmount, allPayrollRecords, periodSpansMonthEnd, currentUser]);

  // Auto-sync payroll entity records with live-calculated data whenever payrollData or records change
  const syncInProgressRef = useRef(false);
  const skipNextAutoSyncRef = useRef(false);
  // Owner Oct 30 2026: the header Refresh spinner must push the recalculated
  // totals onto the period's stored Payroll records even when the period is
  // already driver-confirmed / admin-finalized. The parent bumps
  // forceFinalizedSyncToken on a manual refresh; that one sync pass is allowed
  // to rewrite finalized (never 'paid') totals.
  const forceFinalizedOnceRef = useRef(false);
  useEffect(() => {
    if (forceFinalizedSyncToken > 0) forceFinalizedOnceRef.current = true;
  }, [forceFinalizedSyncToken]);
  useEffect(() => {
    if (!payrollData || payrollData.length === 0 || !periodStartStr || !periodEndStr) return;
    if (syncInProgressRef.current || skipNextAutoSyncRef.current) {
      skipNextAutoSyncRef.current = false;
      return;
    }
    const driversWithData = payrollData.filter((d) => d.graphDeliveryCount > 0);
    if (driversWithData.length === 0) return;
    const hasRecords = driversWithData.some((d) => getDriverPayrollRecord(d.driver.id));
    if (!hasRecords) return;
    syncInProgressRef.current = true;
    syncPayrollRecordsWithLiveData(payrollData, getDriverPayrollRecord, (updated) => {
      if (updated.length > 0) {
        console.log(`✅ [PayrollSync] Auto-synced ${updated.length} records`);
        setPayrollRecords((prev) => {
          const updatedMap = {};
          updated.forEach((u) => {updatedMap[u.recordId] = u.updates;});
          return prev.map((r) => updatedMap[r.id] ? { ...r, ...updatedMap[r.id] } : r);
        });
        if (onPayrollRecordsChange) {
          onPayrollRecordsChange(payrollRecords.map((r) => {
            const u = updated.find((u) => u.recordId === r.id);
            return u ? { ...r, ...u.updates } : r;
          }));
        }
      }
    }, { forceFinalized: forceFinalizedOnceRef.current }).finally(() => {
      forceFinalizedOnceRef.current = false;
      syncInProgressRef.current = false;
    });
  }, [payrollData, payrollRecords, periodStartStr, periodEndStr, forceFinalizedSyncToken]);

  // Per-driver net, the same formula the row displays. Still used by the Paid
  // box colour coding (owner Dec 3 2026) after the owing-only view was retired.
  const netForPayrollRow = useCallback((data) => {
    if (!data?.driver?.id) return 0;
    const edit = driverEdits[data.driver.id] || {};
    return (data.grandTotal || 0) + (data.taxAmount || 0) -
    sumDeductionAmounts(edit.deductions || data.deductionsArray || []) + (
    Number(edit.bonusPay) || 0) + (
    isPeriodEndOfMonth ? edit.appFeeAmount || calculateAppFeeAmount(data.driver.id, edit.appFeePercent || 0) : 0);
  }, [driverEdits, isPeriodEndOfMonth, calculateAppFeeAmount]);

  const payrollRowsWithDeliveries = useMemo(
    () => payrollData.filter((data) => data.graphDeliveryCount > 0),
    [payrollData]
  );


  // Guard clause AFTER all hooks
  if (payrollData.length === 0) {
    return (
      <Card className="mt-4 bg-surface border-surface">
        <CardContent className="p-6 text-center text-soft">
          No payroll data available for this period. 
          {drivers?.length === 0 && ' No drivers found.'}
          {drivers?.length > 0 && appUsers?.length === 0 && ' No driver pay rates configured.'}
          {drivers?.length > 0 && appUsers?.length > 0 && deliveries?.length === 0 && ' No deliveries in selected period.'}
        </CardContent>
      </Card>);
  }

  return (
    <>
      <style>{`
        input[type='number'].no-spinner::-webkit-outer-spin-button,
        input[type='number'].no-spinner::-webkit-inner-spin-button {
          -webkit-appearance: none;
          margin: 0;
        }
        input[type='number'].no-spinner[type=number] {
          -moz-appearance: textfield;
        }
      `}</style>
     <Card className="bg-card text-card-foreground mt-1 py-2 rounded-xl border shadow bg-surface border-surface">
       <CardHeader className="px-4 py-1 space-y-1.5 flex flex-col">
        {/* Mobile View: 2 rows */}
        <div className="md:hidden flex flex-col gap-2">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <CardTitle className="flex items-center gap-2 text-base text-body">
                <Calculator className="w-5 h-5" />
                Payroll
              </CardTitle>

              {isAdmin && driversWithDeliveriesIds.length > 0 && selectedDriverId === 'all' && !isAdminFinalized &&
                <span className="text-xs text-soft">
                  <Users className="w-3 h-3 inline mr-1" />
                  {finalizedDriversCount}/{driversWithDeliveriesIds.length} confirmed
                </span>
                }
            </div>

            <div className="flex items-center gap-2 justify-end">
              {isAdmin && driversWithDeliveriesIds.length > 0 && selectedDriverId === 'all' && !isAdminFinalized &&
                <Button
                  size="sm"
                  onClick={() => setShowConfirmDialog(true)}
                  disabled={isFinalizing || !canFinalize || isAdminFinalized}
                  className={`gap-2 h-8 ${allDriversFinalized && canFinalize ? 'bg-emerald-600 hover:bg-emerald-700' : 'bg-blue-600 hover:bg-blue-700'}`}
                  title={isAdminFinalized ? 'Already finalized' : !canFinalize ? 'Cannot finalize until pay period ends' : ''}>
                  {allDriversFinalized ?
                  <>
                      <CheckCircle className="w-4 h-4" />
                      {isFinalizing ? 'Finalizing...' : 'Finalize All'}
                    </> :

                  <>
                      <Clock className="w-4 h-4" />
                      {isFinalizing ? 'Finalizing...' : 'Finalize All'}
                    </>
                  }
                </Button>
                }

              {(isDriver && selectedDriverId === currentUser?.id ||
                isAdmin && userHasRole(currentUser, 'driver') && selectedDriverId === currentUser?.id) &&
                !isCurrentDriverFinalized &&
                <Button
                  size="sm"
                  onClick={() => setShowConfirmDialog(true)}
                  disabled={isFinalizing || !canFinalize || isCurrentDriverFinalized}
                  className="gap-2 bg-emerald-600 hover:bg-emerald-700 h-8"
                  title={isCurrentDriverFinalized ? 'Already confirmed' : !canFinalize ? 'Cannot finalize until pay period ends' : ''}>
                    <CheckCircle className="w-4 h-4" />
                    {isFinalizing ? 'Finalizing...' : 'Confirm My Payroll'}
                  </Button>
                }

              <Button size="sm" variant="outline" disabled={isExportingPdf} onClick={() => handleExport(stores || [])} className="gap-2 h-8 text-body bg-surface" style={{ borderColor: 'var(--border-slate-300)' }}>
                {isExportingPdf ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}
                {isExportingPdf ? 'Preparing...' : 'PDF'}
              </Button>

            </div>
          </div>

          {isAdmin && driversWithDeliveriesIds.length > 0 && selectedDriverId === 'all' && isAdminFinalized &&
            <div className="flex items-center justify-end gap-1 text-sm text-emerald-600 font-medium px-2">
              <CheckCircle className="w-4 h-4" />
              Finalized
            </div>
            }

          {(isDriver && selectedDriverId === currentUser?.id ||
            isAdmin && userHasRole(currentUser, 'driver') && selectedDriverId === currentUser?.id) &&
            isCurrentDriverFinalized &&
            <div className="flex items-center justify-end gap-1 text-sm text-emerald-600 font-medium px-2">
                <CheckCircle className="w-4 h-4" />
                Confirmed
              </div>
            }
        </div>
        
        {/* Desktop View: Original single row layout */}
        <div className="hidden md:flex items-center justify-between">
          <CardTitle className="flex items-center gap-2 text-base text-body">
            <Calculator className="w-5 h-5" />
            Payroll Summary
          </CardTitle>
          <div className="flex gap-2 items-center" id="payroll-controls">
            <Button size="sm" variant="outline" disabled={isExportingPdf} onClick={() => handleExport(stores || [])} className="gap-2 text-body bg-surface" style={{ borderColor: 'var(--border-slate-300)' }}>
              {isExportingPdf ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}
              {isExportingPdf ? 'Preparing...' : 'PDF'}
            </Button>

            <Button size="sm" variant="outline" onClick={() => setShowSummaryRangeDialog(true)} className="gap-2 text-body bg-surface" style={{ borderColor: 'var(--border-slate-300)' }} title="Gross, tax, deductions, app fees and net only - no bonuses, no notes">
              <FileText className="w-4 h-4" />
              Summary PDF
            </Button>
            
            {/* Driver Finalize Button - for drivers OR admin-drivers viewing their own payroll (single driver mode) */}
            {(isDriver && selectedDriverId === currentUser?.id ||
              isAdmin && userHasRole(currentUser, 'driver') && selectedDriverId === currentUser?.id) &&
              !isCurrentDriverFinalized &&
              <Button
                size="sm"
                onClick={() => setShowConfirmDialog(true)}
                disabled={isFinalizing || !canFinalize || isCurrentDriverFinalized}
                className="gap-2 bg-emerald-600 hover:bg-emerald-700"
                title={isCurrentDriverFinalized ? 'Already confirmed' : !canFinalize ? 'Cannot finalize until pay period ends' : ''}>

                <CheckCircle className="w-4 h-4" />
                {isFinalizing ? 'Finalizing...' : 'Confirm My Payroll'}
              </Button>
              }
            
            {/* Driver Finalized Status - for drivers OR admin-drivers viewing their own payroll */}
            {(isDriver && isCurrentDriverFinalized ||
              isAdmin && userHasRole(currentUser, 'driver') && selectedDriverId === currentUser?.id && isCurrentDriverFinalized) &&
              <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-emerald-100 text-emerald-700 text-xs font-semibold">
                <CheckCircle className="w-3.5 h-3.5" />
                Confirmed
              </span>
              }

            {/* Admin View: Show finalization progress - but only in multi-driver view, NOT if viewing single driver */}
            {isAdmin && driversWithDeliveriesIds.length > 0 &&
              selectedDriverId === 'all' &&
              <>
                {!isAdminFinalized &&
                <div className="flex items-center gap-2">
                    <span className="text-xs text-soft">
                      <Users className="w-3 h-3 inline mr-1" />
                      {finalizedDriversCount}/{driversWithDeliveriesIds.length} confirmed
                    </span>
                    <Button
                    size="sm"
                    onClick={() => setShowConfirmDialog(true)}
                    disabled={isFinalizing || !canFinalize || isAdminFinalized}
                    className={`gap-2 ${allDriversFinalized && canFinalize ? 'bg-emerald-600 hover:bg-emerald-700' : 'bg-blue-600 hover:bg-blue-700'}`}
                    title={isAdminFinalized ? 'Already finalized' : !canFinalize ? 'Cannot finalize until pay period ends' : ''}>

                      {allDriversFinalized ?
                    <>
                          <CheckCircle className="w-4 h-4" />
                          {isFinalizing ? 'Finalizing...' : 'Finalize All'}
                        </> :

                    <>
                          <Clock className="w-4 h-4" />
                          {isFinalizing ? 'Finalizing...' : 'Finalize All'}
                        </>
                    }
                    </Button>
                  </div>
                }
                {isAdminFinalized &&
                <div className="flex items-center gap-1 text-sm text-emerald-600 font-medium px-2">
                    <CheckCircle className="w-4 h-4" />
                    Finalized
                  </div>
                }
              </>
              }
          </div>
        </div>
      </CardHeader>

      {/* Driver Confirmation Dialog - also for admin-drivers viewing their own payroll */}
      <Dialog open={showConfirmDialog && (isDriver || isAdmin && userHasRole(currentUser, 'driver') && selectedDriverId === currentUser?.id)} onOpenChange={setShowConfirmDialog}>
        <DialogContent className="bg-surface border-surface">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-body">
              <CheckCircle className="w-5 h-5 text-emerald-500" />
              Confirm Your Payroll
            </DialogTitle>
            <DialogDescription className="text-label">
              You are confirming your payroll for <strong>{currentPeriod?.label}</strong>.
              <br /><br />
              <strong>Amount to be paid:</strong> {formatCurrency(myNetPay)}
              <br /><br />
              Please review your deliveries and pay above before confirming. Once confirmed, you will not be able to edit any stops for this pay period.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => setShowConfirmDialog(false)} disabled={isFinalizing} style={{ borderColor: 'var(--border-slate-300)' }} className="text-body bg-surface">
              Cancel
            </Button>
            <Button
                onClick={() => {
                  const myData = payrollData.find((d) => d.driver.id === currentUser?.id);
                  if (myData) handleDriverFinalize(myData);
                }}
                disabled={isFinalizing}
                className="bg-emerald-600 hover:bg-emerald-700">

              {isFinalizing ? 'Confirming...' : 'Confirm My Payroll'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Payroll summary range PDF (owner Dec 2 2026): raw money values only,
             one section per pay period - gross, tax, deductions, app fees, net.
             Separate from the full PDF; bonuses are never added or subtracted. */}
      <PayrollSummaryRangeDialog
          open={showSummaryRangeDialog}
          onOpenChange={setShowSummaryRangeDialog}
          drivers={payrollData.map((p) => p?.driver).filter(Boolean)}
          defaultDriverId={selectedDriverId && selectedDriverId !== 'all' ? selectedDriverId : isDriver ? currentUser?.id || 'all' : 'all'}
          currentPeriod={currentPeriod}
          canPickDriver={!!isAdmin} />
        

      {/* Add to Paid dialog (owner Nov 29 2026): the small + beside the Paid box.
             currentPaid is read at render time from the live draft so a value typed
             into the box a moment earlier is already included in the total. */}
      {addPaidTarget &&
        <AddToPaidDialog
          open={true}
          onOpenChange={(open) => !open && setAddPaidTarget(null)}
          driverName={addPaidTarget.driverName}
          currentPaid={parsePaidAmount(getPaidDraftValue(addPaidTarget.driverKey, addPaidTarget.fallback), addPaidTarget.fallback)}
          onConfirm={async (amountToAdd) => {
            const base = parsePaidAmount(getPaidDraftValue(addPaidTarget.driverKey, addPaidTarget.fallback), addPaidTarget.fallback);
            const next = Math.round((base + Number(amountToAdd || 0)) * 100) / 100;
            await persistPaidAmount(addPaidTarget.driverKey, next, addPaidTarget.fallback);
            toast.success(`Added $${formatPayrollAmount(amountToAdd)} — paid is now $${formatPayrollAmount(next)}`);
          }} />
        }

      {/* Deduction Manager Overlay Dialog */}
      {deductionOverlayDriverId && driverEdits[deductionOverlayDriverId] &&
        <Dialog open={true} onOpenChange={(open) => !open && setDeductionOverlayDriverId(null)}>
          <DialogContent className="bg-surface border-surface">
            <DialogHeader>
              <DialogTitle className="text-body">Manage Deductions</DialogTitle>
            </DialogHeader>
            
            <div className="space-y-3">
              <div>
                <label className="text-xs font-semibold text-label">Current Deductions:</label>
                <div className="mt-2 space-y-1">
                  {driverEdits[deductionOverlayDriverId]?.deductions?.map((ded, idx) => {
                    if (ded?.removed) return null; // owner-removed recurring entry (tombstone)
                    const isOneTime = !!ded?.is_one_time && !ded?.was_recurring;
                    const dateRangeLabel = formatDeductionDateRange(ded);
                    const isEditingThis = editingDeductionUid === ded._uid;

                    if (isEditingThis) {
                      return (
                        <div key={ded._uid || idx} className="p-2 bg-slate-50 dark:bg-slate-800 rounded space-y-1.5">
                          <input
                            type="text"
                            value={editDeductionName}
                            onChange={(e) => setEditDeductionName(e.target.value)}
                            placeholder="Deduction name"
                            className="w-full px-2 py-1 text-sm border rounded" />
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="flex items-center text-sm">$</span>
                            <input
                              type="number"
                              value={editDeductionAmount}
                              onChange={(e) => setEditDeductionAmount(e.target.value)}
                              step="0.01"
                              className="w-20 px-2 py-1 text-sm border rounded" />
                            <input
                              type="date"
                              value={editDeductionStartDate}
                              onChange={(e) => setEditDeductionStartDate(e.target.value)}
                              title="Start date"
                              className="flex-1 min-w-[110px] px-1.5 py-1 text-xs border rounded" />
                            <span className="text-xs text-slate-400">→</span>
                            <input
                              type="date"
                              value={editDeductionEndDate}
                              onChange={(e) => setEditDeductionEndDate(e.target.value)}
                              title="End date"
                              className="flex-1 min-w-[110px] px-1.5 py-1 text-xs border rounded" />
                            <button
                              onClick={async () => {
                                const name = editDeductionName.trim();
                                const amount = editDeductionAmount;
                                if (!name || !amount) return;
                                // resolve the row by stable uid at click time (the list may
                                // have rebuilt while the edit popover was open)
                                const liveList = driverEdits[deductionOverlayDriverId].deductions || [];
                                const curIdx = liveList.findIndex((x) => x?._uid === editingDeductionUid);
                                if (curIdx < 0) {setEditingDeductionUid(null);return;}
                                const d = liveList[curIdx];
                                const parsedAmount = parseFloat(amount);
                                const newStart = normalizeDate(editDeductionStartDate) || undefined;
                                const newEnd = normalizeDate(editDeductionEndDate) || undefined;
                                const isRecurringRow = !d.is_one_time || d.was_recurring;
                                // Owner Oct 12: editing a RECURRING deduction updates the driver's
                                // recurring definition on AppUser too, so EVERY unfinalized pay period
                                // (and future ones) syncs to the new value — not just this cycle.
                                // The old behavior stored a per-cycle override only, so other periods
                                // kept syncing the old value. This record still gets the override
                                // (keyed to the NEW values so the updated live entry hides here).
                                if (isRecurringRow) {
                                  const auKey = d.overrides_recurring_key || recurringDeductionKey(d);
                                  const au = (appUsers || []).find((a) => a && (a.user_id === deductionOverlayDriverId || a.id === deductionOverlayDriverId));
                                  if (au?.id && Array.isArray(au.deductions)) {
                                    const auList = au.deductions.map((x) => recurringDeductionKey(x) === auKey ?
                                    { ...x, name, amount: parsedAmount, start_date: newStart, end_date: newEnd } :
                                    x);
                                    base44.entities.AppUser.update(au.id, { deductions: auList }).catch(() => {});
                                  }
                                }
                                const updatedDeductions = liveList.map((x, i) =>
                                i === curIdx ?
                                {
                                  ...x,
                                  name,
                                  amount: parsedAmount,
                                  start_date: newStart,
                                  end_date: newEnd,
                                  is_one_time: true,
                                  // override keyed to the NEW recurring identity (after the AppUser
                                  // update the live entry carries these values, and must stay hidden)
                                  ...(isRecurringRow ? { overrides_recurring_key: recurringDeductionKey({ name, amount: parsedAmount, start_date: newStart, end_date: newEnd }), was_recurring: true } : {})
                                } :
                                x
                                );
                                setDriverEdits((prev) => ({
                                  ...prev,
                                  [deductionOverlayDriverId]: {
                                    ...prev[deductionOverlayDriverId],
                                    deductions: updatedDeductions
                                  }
                                }));
                                setEditingDeductionUid(null);
                                await savePayrollChanges(deductionOverlayDriverId, {
                                  deductions: updatedDeductions,
                                  total_deductions: updatedDeductions.reduce((sum, d) => sum + (d?.amount || 0), 0)
                                });
                              }}
                              className="p-1 hover:bg-emerald-100 rounded">
                              <Check className="w-4 h-4 text-emerald-600" />
                            </button>
                            <button
                              onClick={() => setEditingDeductionUid(null)}
                              className="p-1 hover:bg-slate-200 rounded">
                              <X className="w-4 h-4 text-slate-500" />
                            </button>
                          </div>
                        </div>);

                    }

                    return (
                      <div key={ded._uid || idx} className="flex items-center justify-between text-sm p-2 bg-slate-50 dark:bg-slate-800 rounded gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="truncate">{ded.name}</div>
                          {(dateRangeLabel || !isOneTime) &&
                          <div className="text-[10px] text-slate-500 dark:text-slate-400 truncate">
                            {dateRangeLabel}{dateRangeLabel && !isOneTime ? ' · recurring' : !isOneTime ? 'Recurring' : ''}
                          </div>
                          }
                        </div>
                        <div className="flex items-center gap-1.5 flex-shrink-0">
                          <span className="font-semibold">{Number(ded.amount || 0) < 0 ? `+$${formatPayrollAmount(Math.abs(Number(ded.amount)))}` : `-$${formatPayrollAmount(Number(ded.amount || 0))}`}</span>
                          {isOneTime || isAppOwner(currentUser) ?
                          <>
                            <button
                              onClick={() => {
                                setEditingDeductionUid(ded._uid);
                                setEditDeductionName(ded.name || '');
                                setEditDeductionAmount(String(ded.amount ?? ''));
                                setEditDeductionStartDate(normalizeDate(ded.start_date));
                                setEditDeductionEndDate(normalizeDate(ded.end_date));
                              }}
                              className="p-1 hover:bg-blue-100 rounded">
                              <Pencil className="w-3.5 h-3.5 text-blue-600" />
                            </button>
                            <button
                              onClick={async () => {
                                // owner removing a RECURRING deduction: this cycle only. Replace it
                                // with a $0 tombstone carrying the override key so the live recurring
                                // entry stays hidden on every re-sync. One-time entries just go away.
                                // Resolve by stable uid at click time (list may have rebuilt).
                                const liveList = driverEdits[deductionOverlayDriverId].deductions || [];
                                const curIdx = liveList.findIndex((x) => x?._uid === ded._uid);
                                if (curIdx < 0) return;
                                const target = liveList[curIdx];
                                if (target && (!target.is_one_time || target.was_recurring)) {
                                  // Same propagation rule as edits: a removed recurring deduction is
                                  // removed from the driver's AppUser definition so other unfinalized
                                  // periods stop syncing it. This record keeps a hidden $0 tombstone.
                                  const auKey = target.overrides_recurring_key || recurringDeductionKey(target);
                                  const au = (appUsers || []).find((a) => a && (a.user_id === deductionOverlayDriverId || a.id === deductionOverlayDriverId));
                                  if (au?.id && Array.isArray(au.deductions)) {
                                    const auList = au.deductions.filter((x) => recurringDeductionKey(x) !== auKey);
                                    base44.entities.AppUser.update(au.id, { deductions: auList }).catch(() => {});
                                  }
                                }
                                const updatedDeductions = target && (!target.is_one_time || target.was_recurring) ?
                                liveList.map((d, i) => i === curIdx ? { name: d.name, amount: 0, is_one_time: true, removed: true, overrides_recurring_key: recurringDeductionKey(d), _uid: d._uid } : d) :
                                liveList.filter((_, i) => i !== curIdx);
                                setDriverEdits((prev) => ({
                                  ...prev,
                                  [deductionOverlayDriverId]: {
                                    ...prev[deductionOverlayDriverId],
                                    deductions: updatedDeductions
                                  }
                                }));
                                // Save immediately
                                await savePayrollChanges(deductionOverlayDriverId, {
                                  deductions: updatedDeductions,
                                  total_deductions: updatedDeductions.reduce((sum, d) => sum + (d?.amount || 0), 0)
                                });
                              }}
                              className="p-1 hover:bg-red-100 rounded">
                              <X className="w-4 h-4 text-red-600" />
                            </button>
                          </> :

                          <span
                            title="Recurring deduction — edit it on the driver's profile in Driver Settings"
                            className="p-1 opacity-40 cursor-not-allowed">
                            <Lock className="w-3.5 h-3.5 text-slate-400" />
                          </span>
                          }
                        </div>
                      </div>);

                  })}
                  {!driverEdits[deductionOverlayDriverId]?.deductions?.length &&
                  <p className="text-xs text-slate-500 dark:text-slate-400">No deductions</p>
                  }
                </div>
              </div>
              
              <div className="border-t pt-3">
                <label className="text-xs font-semibold block mb-2 text-label">Add New Deduction (this pay cycle only):</label>
                <div className="space-y-2">
                  <input
                    type="text"
                    placeholder="Deduction name"
                    value={deductionDraftName}
                    onChange={(e) => setDeductionDraftName(e.target.value)}
                    className="w-full px-2 py-1 text-sm border rounded" />

                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="flex items-center text-sm">$</span>
                    <input
                      type="number"
                      placeholder="Amount"
                      value={deductionDraftAmount}
                      onChange={(e) => setDeductionDraftAmount(e.target.value)}
                      className="w-20 px-2 py-1 text-sm border rounded"
                      step="0.01" />
                    <input
                      type="date"
                      value={deductionDraftStartDate}
                      onChange={(e) => setDeductionDraftStartDate(e.target.value)}
                      title="Start date"
                      className="flex-1 min-w-[110px] px-1.5 py-1 text-xs border rounded" />
                    <span className="text-xs text-slate-400">→</span>
                    <input
                      type="date"
                      value={deductionDraftEndDate}
                      onChange={(e) => setDeductionDraftEndDate(e.target.value)}
                      title="End date"
                      className="flex-1 min-w-[110px] px-1.5 py-1 text-xs border rounded" />

                    <button
                      onClick={async () => {
                        const name = deductionDraftName.trim();
                        const amount = deductionDraftAmount;
                        if (name && amount) {
                          const newDed = {
                            name,
                            amount: parseFloat(amount), // negatives allowed (credit / deduction correction)
                            is_one_time: true,
                            created_at_ms: Date.now(),
                            _uid: `ded:ot:${Date.now()}:new`,
                            start_date: normalizeDate(deductionDraftStartDate) || undefined,
                            end_date: normalizeDate(deductionDraftEndDate) || undefined
                          };
                          const newDeductions = [...(driverEdits[deductionOverlayDriverId].deductions || []), newDed];
                          setDriverEdits((prev) => ({
                            ...prev,
                            [deductionOverlayDriverId]: {
                              ...prev[deductionOverlayDriverId],
                              deductions: newDeductions
                            }
                          }));
                          setDeductionDraftName('');
                          setDeductionDraftAmount('');
                          setDeductionDraftStartDate(periodStartStr || '');
                          setDeductionDraftEndDate(periodEndStr || '');
                          // Save immediately
                          await savePayrollChanges(deductionOverlayDriverId, {
                            deductions: newDeductions,
                            total_deductions: newDeductions.reduce((sum, d) => sum + (d?.amount || 0), 0)
                          });
                        }
                      }}
                      className="px-3 py-1 bg-emerald-600 text-white rounded text-sm font-medium hover:bg-emerald-700 whitespace-nowrap">

                     Add
                    </button>
                  </div>
                </div>
              </div>
            </div>
            
            <DialogFooter>
              <Button
                variant="outline"
                onClick={() => setDeductionOverlayDriverId(null)}
                style={{ borderColor: 'var(--border-slate-300)' }} className="bg-surface">

                Close
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
        }

      {/* Bonus Manager Overlay Dialog */}
       {bonusOverlayDriverId && driverEdits[bonusOverlayDriverId] &&
        <Dialog open={true} onOpenChange={(open) => !open && handleBonusClose()}>
           <DialogContent className="bg-surface border-surface">
             <DialogHeader>
               <DialogTitle className="text-body">Manage Bonus Pay</DialogTitle>
             </DialogHeader>

             <div className="space-y-3">
               <div>
                 <label className="text-xs font-semibold block mb-2 text-label">Bonus Pay for {payrollData.find((d) => d.driver.id === bonusOverlayDriverId)?.driver.user_name}:</label>
                 <div className="flex gap-2">
                   <span className="flex items-center">$</span>
                   <input
                    type="number"
                    value={bonusDraftValue}
                    onChange={(e) => setBonusDraftValue(e.target.value)}
                    onBlur={() => commitBonusDraft(bonusOverlayDriverId, bonusDraftValue)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        commitBonusDraft(bonusOverlayDriverId, bonusDraftValue);
                        const closeButton = document.querySelector('[data-dialog-close="bonus"]');
                        if (closeButton) closeButton.click();
                      }
                    }}
                    placeholder="0.00"
                    className="flex-1 px-2 py-1 text-sm border rounded"
                    step="0.01" />

                 </div>
                 <p className="text-xs text-slate-500 dark:text-slate-400 mt-2">Enter the bonus amount to add to this driver's payroll for {currentPeriod?.label}.</p>
               </div>
             </div>

             <DialogFooter>
                <Button
                variant="outline"
                data-dialog-close="bonus"
                onClick={handleBonusClose}
                style={{ borderColor: 'var(--border-slate-300)' }} className="bg-surface">

                  Close
                </Button>
              </DialogFooter>
           </DialogContent>
        </Dialog>
        }

      <AppFeeAllDriversDialog
          open={appFeeOverlayAllDriversId === 'all' && isAppOwner(currentUser)} onClose={() => setAppFeeOverlayAllDriversId(null)}
          driversWithDeliveries={driversWithDeliveries} driverEdits={driverEdits} setDriverEdits={setDriverEdits}
          currentUser={currentUser} otherAppFeePercent={otherAppFeePercent} setOtherAppFeePercent={setOtherAppFeePercent}
          sumAllDriversAppFeePercent={sumAllDriversAppFeePercent} calculateAppFeeAmount={calculateAppFeeAmount}
          totalMonthlyAppFees={monthlyAppFeeBaseTotal}
          appFeesPerDelivery={appFeesPerDelivery} extraAppFeePercent={extraAppFeePercent} getDriverPayrollRecord={getDriverPayrollRecord} />

      {/* Already finalized by another admin — the push link still lands here. */}
      <Dialog open={alreadyFinalizedNotice} onOpenChange={setAlreadyFinalizedNotice}>
        <DialogContent className="bg-surface border-surface">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-body">
              <CheckCircle className="w-5 h-5 text-emerald-500" />
              Payroll already finalized
            </DialogTitle>
            <DialogDescription className="text-label">
              {currentPeriod?.label} was already finalized by another admin, so there is nothing left to finalize.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button onClick={() => setAlreadyFinalizedNotice(false)} className="bg-emerald-600 hover:bg-emerald-700 text-white">
              OK
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={showConfirmDialog && isAdmin && !(userHasRole(currentUser, 'driver') && selectedDriverId === currentUser?.id)} onOpenChange={setShowConfirmDialog}>
        <DialogContent className="bg-surface border-surface">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-body">
              <AlertCircle className="w-5 h-5 text-amber-500" />
              Finalize All Driver Payrolls
            </DialogTitle>
            <DialogDescription className="text-label">
              You are about to finalize payroll for <strong>{currentPeriod?.label}</strong>.
              <br /><br />
              <strong>Total Net Pay:</strong> {formatCurrency(grandTotalNet)}
              {Math.abs((totalPeriodPaidAmount || 0) - (grandTotalNet || 0)) > 0.009 &&
                <>
                  <br />
                  <strong>Actual Paid:</strong> {formatCurrency(totalPeriodPaidAmount)}
                </>
                }
              <br />
              <strong>Drivers Confirmed:</strong> {finalizedDriversCount}/{driversWithDeliveriesIds.length}
              <br /><br />
              This will lock all deliveries for this pay period. Drivers will no longer be able to edit stops.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => setShowConfirmDialog(false)} disabled={isFinalizing} style={{ borderColor: 'var(--border-slate-300)' }} className="text-body bg-surface">
              Cancel
            </Button>
            <Button
                onClick={handleAdminFinalize}
                disabled={isFinalizing}
                className="bg-emerald-600 hover:bg-emerald-700">

              {isFinalizing ? 'Finalizing...' : 'Finalize All Payrolls'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {/* Screenshot Share Modal */}
      <ScreenshotShareModal
          isOpen={showScreenshotModal}
          onClose={() => setShowScreenshotModal(false)}
          imageDataUrl={screenshotDataUrl}
          filename={`payroll-summary-${currentPeriod?.label || 'report'}.png`} />


      <CardContent ref={contentRef} className="px-1 py-1">
        <div className="space-y-2">
          {/* OWING-ONLY TOGGLE RETIRED (owner request Dec 3 2026): the button and
                 its filter are gone; the list is always every driver with stops. */}
          {payrollRowsWithDeliveries.map((data, idx) => {
              const hasTaxOrDeductions = data.taxAmount > 0 || data.deductions > 0;
              const driverPayrollRecord = getDriverPayrollRecord(data.driver.id);
              const driverHasConfirmed = driverPayrollRecord?.status === 'driver_finalized' ||
              driverPayrollRecord?.status === 'admin_finalized' ||
              driverPayrollRecord?.status === 'paid';
              const adminHasFinalized = driverPayrollRecord?.status === 'admin_finalized' ||
              driverPayrollRecord?.status === 'paid';

              // For admins: show badge when driver confirmed
              // For drivers: show badge when admin finalized
              const showBadge = isAdmin ? driverHasConfirmed : adminHasFinalized;

              // Check if this is the current admin-driver's own card in "All Drivers" mode
              const isOwnCardInAllDriversMode = isAdmin &&
              userHasRole(currentUser, 'driver') &&
              selectedDriverId === 'all' &&
              data.driver.id === currentUser?.id;
              const canShowConfirmButton = isOwnCardInAllDriversMode && !driverHasConfirmed && canFinalize;

              const shouldShowMobile = (() => {
                if (typeof window === 'undefined') return false;
                const ua = navigator.userAgent;
                if (/Android.*Mobile|iPhone|iPod|BlackBerry|IEMobile|Opera Mini/i.test(ua)) return true;
                if (/iPad|Android(?!.*Mobile)/i.test(ua)) return window.innerWidth < window.innerHeight;
                return window.innerWidth < 768;
              })();

              if (shouldShowMobile) {
                return (
                  <PayrollMobileCard
                    wsRevision={wsRevision}
                    key={data.driver.id}
                    data={data}
                    isAdmin={isAdmin}
                    canFinalize={canFinalize}
                    driverHasConfirmed={driverHasConfirmed}
                    adminHasFinalized={adminHasFinalized}
                    showBadge={showBadge}
                    canShowConfirmButton={canShowConfirmButton}
                    onConfirmClick={() => handleDriverFinalize(data)}
                    isFinalizing={isFinalizing}
                    formatCurrency={formatCurrency}
                    deliveries={deliveries}
                    patients={patients}
                    currentPeriod={currentPeriod}
                    bonusAmount={driverEdits[data.driver.id]?.bonusPay || 0}
                    appFeeAmount={isPeriodEndOfMonth ? (() => {
                      const calc = calculateAppFeeAmount(data.driver.id, driverEdits[data.driver.id]?.appFeePercent || 0);
                      // Never show $0 over a saved fee (past cycles have no month pool loaded).
                      return calc > 0 ? calc : Number(driverEdits[data.driver.id]?.appFeeAmount) || 0;
                    })() : 0}
                    appFeePercent={driverEdits[data.driver.id]?.appFeePercent || 0}
                    ytdDataByDriver={ytdDataByDriver}
                    isPeriodEndOfMonth={isPeriodEndOfMonth}
                    onDeductionsClick={setDeductionOverlayDriverId}
                    onBonusClick={setBonusOverlayDriverId}
                    payrollRecord={driverPayrollRecord}
                    appUsers={appUsers}
                    onPaidAmountSave={async (driverId, paidAmount, netForCard) => {
                      skipNextAutoSyncRef.current = true;
                      await savePayrollChanges(driverId, { paid_amount: paidAmount });
                      // Changing Paid after a Forward updates the next cycle too.
                      if (Number.isFinite(netForCard)) {
                        await syncForwardedVariance(driverId, roundCurrency(paidAmount - netForCard));
                      }
                    }}
                    onForwardVariance={forwardPayrollVariance}
                    showZeroPaidArrears={showZeroPaidArrears}
                    isVarianceForwarded={isVarianceForwardedFor(data.driver.id)} />);


              }

              const driverKey = data.driver.id;
              const edit = driverEdits[driverKey] || {};

              const updateEdit = (updates) => {
                setDriverEdits((prev) => ({
                  ...prev,
                  [driverKey]: { ...edit, ...updates }
                }));
              };

              // The Paid row (and its + button) only exists for someone allowed to
              // enter money, so the + beside the divider uses the same gate.
              // OWNER RULE (Dec 18 2026): "on payrolls that haven't been confirmed
              // yet the paid field should not be visible" — the admin's view waits
              // for the driver's confirmation too.
              const canEditPaid = canFinalize && driverHasConfirmed && (isAdmin || selectedDriverId === currentUser?.id);
              // OWNER (Jan 1 2027): "when forwarded the + and Check buttons should be
              // hidden too and the Paid field locked from being edited." Once the
              // variance has moved on, this cycle is settled: the Paid row stays visible
              // so the amount can be read, but the box is disabled and the two payroll
              // buttons are gone. Same predicate as the Forward pill.
              const forwardedForCard = isVarianceForwardedFor(driverKey);
              // OWNER (Jan 1 2027): the Forward pill rides on the Underpaid row, and that
              // row now prints on a cycle that is a whole cycle behind even at zero paid.
              // The pill must follow it there without waiting for a confirmed status.
              const forwardOnClosedCycle = showZeroPaidArrears && (isAdmin || selectedDriverId === currentUser?.id);
              const paidFallbackForCard = (data.grandTotal || 0) + (data.taxAmount || 0) - sumDeductionAmounts(edit.deductions || []) + (edit.bonusPay || 0) + (isPeriodEndOfMonth ? edit.appFeeAmount || calculateAppFeeAmount(driverKey, edit.appFeePercent || 0) : 0);

              // ── ONE NET PER CARD (owner report Dec 20 2026) ─────────────────────
              // "On the Dec 1-15 cycle it shows $1392.20 Underpaid but once it takes
              // it and sets it to the next pay cycle it enters $1392.19."
              // The Underpaid row has always used getPeriodNetAmount, which rounds
              // EVERY component to cents before adding them, while the Forward pill
              // and the green check used paidFallbackForCard above - the same
              // components summed as raw floats. One sub-cent component (km math,
              // tax, a deduction) is enough to land those two sums one cent apart,
              // so the row read $1392.20 and the amount that travelled was $1392.19.
              // Everything on this card that talks about what is owed (the variance
              // row, Forward, the green check, the + dialog and the Paid box fill)
              // now reads this single value, so the number on screen is exactly the
              // number that is paid or forwarded.
              const cardNet = getPeriodNetAmount({
                grandTotal: data.grandTotal || 0,
                taxAmount: data.taxAmount || 0,
                deductions: edit.deductions || [],
                bonusPay: edit.bonusPay || 0,
                appFeeAmount: isPeriodEndOfMonth ? edit.appFeeAmount || calculateAppFeeAmount(driverKey, edit.appFeePercent || 0) : 0
              });

              const driverAppUser = appUsers.find((au) => au && (au.user_id === data.driver.id || au.id === data.driver.id));
              const eTransEmail = driverAppUser?.ETrans_Email || data.driver?.ETrans_Email || null;
              return (
                <div key={data.driver.id} className="hidden md:block p-3 rounded-lg" style={{ background: idx % 2 === 0 ? 'var(--bg-slate-50)' : 'transparent' }}>
              {/* Driver Name - Top Left with optional Confirm button for admin-drivers */}
              <div className="flex items-center justify-between mb-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <h3 className="font-semibold text-body">
                    {data.driver.user_name || data.driver.full_name}
                    {eTransEmail ?
                        <span className="text-xs font-normal text-slate-500 dark:text-slate-400 ml-1">(E-Trans: {eTransEmail})</span> :
                        isDriver && data.driver.id === currentUser?.id ?
                        <span className="text-xs font-normal text-amber-600 ml-1">(No e-Transfer email set)</span> :
                        null}
                  </h3>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {canShowConfirmButton &&
                      <Button
                        size="sm"
                        onClick={() => handleDriverFinalize(data)}
                        disabled={isFinalizing || driverHasConfirmed}
                        className="gap-1 bg-emerald-600 hover:bg-emerald-700 text-xs h-7 px-2"
                        title={driverHasConfirmed ? 'Already confirmed' : ''}>
                      <CheckCircle className="w-3 h-3" />
                      {isFinalizing ? '...' : 'Confirm My Payroll'}
                    </Button>
                      }
                  {showBadge &&
                      <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-emerald-500" title={isAdmin ? 'Driver confirmed' : 'Admin finalized'}>
                      <CheckCircle className="w-3.5 h-3.5 text-white" />
                    </span>
                      }
                </div>
              </div>

              {/* Stats and Pay Summary - Side by Side */}
              <div className="grid grid-cols-[minmax(0,1.45fr)_minmax(430px,0.9fr)] gap-4 items-stretch">
                <div className="rounded-lg border px-4 py-3 bg-surface border-surface">
                  <LeftStatsAndNotes
                        data={data}
                        formatCurrency={formatCurrency}
                        isAdmin={isAdmin}
                        isDriver={isDriver}
                        currentUser={currentUser}
                        driverKey={driverKey}
                        setDeductionOverlayDriverId={setDeductionOverlayDriverId}
                        setBonusOverlayDriverId={setBonusOverlayDriverId}
                        getDriverPayrollRecord={getDriverPayrollRecord}
                        savePayrollChanges={savePayrollChanges} />
                      
                </div>

                <div className="rounded-lg border px-4 py-3 bg-surface border-surface">
                  <div className="text-xs h-full flex items-start justify-end" style={{ fontVariantNumeric: 'tabular-nums' }}>
                    <div className="ml-auto flex gap-6">
                      <div className="flex flex-col">
                        <div className="font-bold text-center mb-1 pb-1 border-b" style={{ borderColor: 'var(--border-slate-300)' }}>Period</div>
                        <table className="border-collapse">
                          <tbody>
                            <tr className="text-label">
                              <td className="text-left pr-2 whitespace-nowrap" style={{ width: '124px' }}><div className="flex justify-between items-baseline w-full">Gross:<ProjectedAmount value={driverProjections[data.driver?.id]?.projectedGross} /></div></td>
                              <td className="text-right">$</td>
                              <td className="text-right font-semibold" style={{ width: '88px' }}>{formatPayrollAmount(data.grandTotal || 0)}</td>
                            </tr>
                            <tr className="text-label">
                              <td className="text-left pr-2 whitespace-nowrap" style={{ width: '124px' }}><div className="flex justify-between items-baseline w-full">Tax:<ProjectedAmount value={driverProjections[data.driver?.id]?.projectedTax} title="Projected tax for this pay period" /></div></td>
                              <td className="text-right">$</td>
                              <td className="text-right font-semibold" style={{ width: '88px' }}>{formatPayrollAmount(data.taxAmount || 0)}</td>
                            </tr>
                            {(() => {const dedTotal = sumDeductionAmounts(edit.deductions || []);const isNegDed = dedTotal < 0;const dedLabel = dedTotal < 0 ? "Add On's:" : "Deductions:";return (
                                    <tr style={{ color: isNegDed ? '#16a34a' : '#ef4444' }}>
                              <td className="text-left pr-2 whitespace-nowrap">
                                {isAdmin ?
                                        <button onClick={() => setDeductionOverlayDriverId(data.driver.id)} className={`${isNegDed ? 'text-green-600 hover:text-green-700' : 'text-red-600 hover:text-red-700'} cursor-pointer font-medium !min-h-0 h-auto py-0 leading-none align-middle`}>
                                    {dedLabel}
                                  </button> :
                                        dedLabel
                                        }
                              </td>
                              <td className="text-right">{isNegDed ? '+$' : '-$'}</td>
                              <td className="text-right font-semibold" style={{ width: '88px' }}>{formatPayrollAmount(Math.abs(dedTotal))}</td>
                            </tr>);
                                })()}
                            <tr style={{ color: '#16a34a' }}>
                              <td className="text-left pr-2 whitespace-nowrap">
                                {isAdmin ?
                                    <button onClick={() => setBonusOverlayDriverId(data.driver.id)} className="text-green-600 hover:text-green-700 cursor-pointer font-medium !min-h-0 h-auto py-0 leading-none align-middle">
                                    Bonus:
                                  </button> :
                                    'Bonus:'
                                    }
                              </td>
                              <td className="text-right">+$</td>
                              <td className="text-right font-semibold" style={{ width: '88px' }}>{formatPayrollAmount(edit.bonusPay || 0)}</td>
                            </tr>
                            {isAdmin && isPeriodEndOfMonth && (isAppOwner(currentUser) || (edit.appFeePercent || 0) > 0) &&
                                <tr className="text-label" data-app-fee-row="true">
                                <td className="text-left pr-2 whitespace-nowrap" style={{ width: '124px' }}>
                                  <div className="flex justify-between items-baseline w-full">
                                    <span>App Fee %:</span>
                                    {(edit.appFeePercent || 0) > 0 && <ProjectedAmount value={driverProjections[data.driver?.id]?.projectedAppFee} title="Projected app fee for the month" />}
                                  </div>
                                </td>
                                <td className="text-right">+$</td>
                                <td className="text-right font-semibold" style={{ width: '88px' }}>{formatPayrollAmount(edit.appFeeAmount || calculateAppFeeAmount(driverKey, edit.appFeePercent || 0))}</td>
                              </tr>
                                }
                            <tr style={{ borderTop: '1px solid var(--border-slate-300)' }}>
                              <td colSpan="3" className="pt-1"></td>
                            </tr>
                            <tr className="text-lg font-bold text-emerald-600" data-period-net-row="true">
                              <td className="text-left pr-2 whitespace-nowrap" style={{ width: '124px' }}><div className="flex justify-between items-baseline w-full">Net:<ProjectedAmount value={driverProjections[data.driver?.id]?.projectedNet} /></div></td>
                              <td className="text-right">$</td>
                              <td className="text-right" style={{ width: '88px' }}>{formatPayrollAmount(getPeriodNetAmount({ grandTotal: data.grandTotal || 0, taxAmount: data.taxAmount || 0, deductions: edit.deductions || [], bonusPay: edit.bonusPay || 0, appFeeAmount: isPeriodEndOfMonth ? edit.appFeeAmount || calculateAppFeeAmount(driverKey, edit.appFeePercent || 0) : 0 }))}</td>
                            </tr>
                            {(canEditPaid || forwardedForCard) &&
                                <tr className="text-label" data-period-paid-row="true">
                              <td className="text-left pr-2 whitespace-nowrap">Paid:</td>
                              <td className="text-right">$</td>
                              <td className="pr-0" style={{ width: '88px' }}>
                                {isAdmin || isDriver && selectedDriverId === currentUser?.id ?
                                    (() => {
                                      // PAID FIELD (owner Nov 29 2026): comma-grouped when the box
                                      // is not focused, raw digits while it is, and a small + that
                                      // opens AddToPaidDialog to add to what was already received.
                                      const paidFallback = (data.grandTotal || 0) + (data.taxAmount || 0) - sumDeductionAmounts(edit.deductions || []) + (edit.bonusPay || 0) + (isPeriodEndOfMonth ? edit.appFeeAmount || calculateAppFeeAmount(driverKey, edit.appFeePercent || 0) : 0);
                                      const storedPaid = getDriverPayrollRecord(driverKey)?.paid_amount;
                                      const paidBase = storedPaid !== null && storedPaid !== undefined && storedPaid !== '' ?
                                      Number(storedPaid) || 0 :
                                      paidFallback;
                                      const paidRaw = getPaidDraftValue(driverKey, parsePaidAmount(edit.paidAmount, paidBase));
                                      const paidValue = parsePaidAmount(paidRaw, paidBase);
                                      const paidIsFocused = paidFocusedKey === driverKey;
                                      // OWNER (Jan 1 2027): "we also need to make sure that once
                                      // the paid amount is equal to the net the paid field gets
                                      // locked too." Paid in full settles the box the same way a
                                      // forward does. The lock stands down while the box is
                                      // focused so the keystroke that completes the amount is
                                      // never swallowed before its blur save runs.
                                      const paidAtNet = Number(cardNet) > 0.005 && paidMatchesNet(paidValue, cardNet);
                                      const paidLocked = (forwardedForCard || paidAtNet) && !paidIsFocused;
                                      return (
                                        <div className="w-full">
                                          <Input
                                            type="text"
                                            inputMode="numeric"
                                            disabled={paidLocked}
                                            title={forwardedForCard ? 'This cycle was forwarded to the next pay cycle, so Paid is locked'
                                              : paidAtNet ? 'Paid matches Net, so Paid is locked' : undefined}
                                            value={paidIsFocused ? paidRaw : formatPayrollAmount(paidValue)}
                                            onFocus={(e) => {
                                              paidRefreshPauseRef.current[driverKey] = true;
                                              setPaidFocusedKey(driverKey);
                                              e.target.select();
                                            }}
                                            onChange={(e) => {
                                              const formattedValue = formatCentsInput(e.target.value);
                                              setPaidDrafts((prev) => ({ ...prev, [driverKey]: formattedValue }));
                                              updateEdit({ paidAmount: formattedValue });
                                            }}
                                            onBlur={async (e) => {
                                              setPaidFocusedKey((prev) => prev === driverKey ? null : prev);
                                              // An explicitly cleared box is a real $0, not
                                              // "pay the full net" (owner report Dec 2 2026).
                                              const rawPaid = String(e.target.value ?? '').trim();
                                              await persistPaidAmount(driverKey, rawPaid === '' ? 0 : parsePaidAmount(rawPaid, 0), cardNet);
                                            }}
                                            style={paidFillStyle(paidValue, cardNet)}
                                            className="flex rounded-md border px-1 py-1 shadow-sm transition-colors file:border-0 file:bg-transparent file:text-sm file:font-medium placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 h-[20px] min-h-0 w-full px-1 py-0 text-[17px] leading-none text-right font-semibold" />
                                        </div>);

                                    })() :
                                    <div className="h-7 min-h-0 w-full flex items-center justify-end text-right font-semibold">
                                    {formatPayrollAmount(parsePaidAmount(
                                        edit.paidAmount,
                                        (data.grandTotal || 0) + (data.taxAmount || 0) - sumDeductionAmounts(edit.deductions || []) + (edit.bonusPay || 0) + (isPeriodEndOfMonth ? edit.appFeeAmount || calculateAppFeeAmount(driverKey, edit.appFeePercent || 0) : 0)
                                      ))}
                                  </div>
                                    }
                              </td>
                            </tr>
                                }
                            {(() => {
                                  // Owner report Oct 30 2026 (Anna, Oct 1-15: paid $590.03 vs
                                  // Net $582.29): a finalized period whose stored paid_amount no
                                  // longer matches the recalculated Net hid the difference. Shown
                                  // right under the Paid row (owner Oct 31: Paid first, then the gap).
                                  // Owner Oct 31 2026: the gap is only meaningful once money
                                  // has actually been entered in the Paid field — a blank Paid
                                  // box must not pop a red Underpaid line on every card.
                                  const paidFieldRaw = String(edit.paidAmount ?? '').trim();
                                  const paidFieldValue = parsePaidAmount(edit.paidAmount, 0);
                                  if (!Number.isFinite(paidFieldValue)) return null;
                                  // Zero paid only prints once the cycle is a whole cycle
                                  // behind (owner request Jan 1 2027) — see showZeroPaidArrears.
                                  const zeroPaidArrears = paidFieldValue === 0 && cardNet > 0.005 && showZeroPaidArrears;
                                  if (!zeroPaidArrears && (!paidFieldRaw || paidFieldValue === 0)) return null;
                                  // Same net Forward will use, to the cent (Dec 20 2026).
                                  const variance = roundCurrency(paidFieldValue - cardNet);
                                  if (!Number.isFinite(variance) || Math.abs(variance) < 0.005) return null;
                                  return (
                                    <tr data-paid-variance="true" style={{ color: variance > 0 ? '#b45309' : '#b91c1c' }}>
                                  <td className="text-left pr-2 whitespace-nowrap">{variance > 0 ? 'Paid over Net:' : 'Underpaid:'}</td>
                                  <td className="text-right">{variance > 0 ? '+$' : '-$'}</td>
                                  <td className="text-right font-semibold" style={{ width: '88px' }}>{formatPayrollAmount(Math.abs(variance))}</td>
                                </tr>);

                                })()}
                          </tbody>
                        </table>
                      </div>

                      {/* OWNER REQUEST (Dec 20 2026): "+ & Check aligned on the same row as the
                               Paid input field. Forward button aligned on the same row as the
                               Underpaid/overpaid label." Both used to share ONE overlay
                               anchored to the Paid row, so Forward hung below it. The +/check
                               pair now centres on the Paid row and Forward gets its own
                               overlay centred on the Underpaid/Overpaid row. */}
                      <ColumnDivider
                            targetSelector='[data-period-net-row="true"]'
                            anchorSelector='[data-period-paid-row="true"]'
                            secondAnchorSelector='[data-paid-variance="true"]'
                            secondChildren={canEditPaid || forwardOnClosedCycle ?
                            (() => {
                              // Same gating as before the split: a confirmed pay, a value
                              // actually entered in Paid, and that value SHORT of the Net
                              // (owner rules Dec 11 and Dec 18 2026).
                              // Read the SAME paid value the Underpaid row reads, so the
                              // amount this pill forwards is the row's variance to the cent
                              // (the draft is only a fallback for a card nobody typed into).
                              const rowPaidNow = parsePaidAmount(edit.paidAmount, 0);
                              const paidNow = rowPaidNow > 0 ? rowPaidNow :
                                parsePaidAmount(getPaidDraftValue(driverKey, paidFallbackForCard), paidFallbackForCard);
                              const owedNow = cardNet;
                              // OWNER (Jan 1 2027): "the Forward button [was] supposed to be
                              // visible too for a $0 paid driver". The confirmed-status gate is
                              // what still hid it: a $0 paid cycle nobody has confirmed (or a
                              // stale local row that still says draft) never offers the pill,
                              // even though the calendar has already settled the pay. On a cycle
                              // that is a whole cycle behind the pay IS settled, so the pill is
                              // offered without that status. Every other card keeps the rule.
                              if (!driverHasConfirmed && !showZeroPaidArrears) return null;
                              if (paidMatchesNet(paidNow, owedNow)) return null;
                              // OWNER REQUEST (Jan 1 2027): the pill must also show on a
                              // cycle that is a cycle behind with nothing paid yet.
                              const canForwardNow = paidNow < owedNow - 0.005 &&
                                (paidNow > 0 || (paidNow === 0 && owedNow > 0.005 && showZeroPaidArrears));
                              if (!canForwardNow) return null;
                              // OWNER REQUEST (Dec 20 2026): "once the under/over paid amount
                              // has been forwarded to the next cycle, the Forward button
                              // should be hidden." Hidden, not disabled - and it comes back
                              // on its own when the next cycle's forwarded note and bonus are
                              // cleared, because this reads that record, not a local flag.
                              if (isVarianceForwardedFor(driverKey)) return null;
                              return (
                                <button
                                  type="button"
                                  onClick={() => {
                                    // owedNow is cardNet, so this is exactly the variance
                                    // the Underpaid row prints.
                                    forwardPayrollVariance(driverKey, roundCurrency(paidNow - owedNow), owedNow);
                                  }}
                                  title={`Forward the ${formatPayrollAmount(owedNow - paidNow)} unpaid to the next pay cycle as a bonus`}
                                  aria-label="Forward the unpaid amount to the next pay cycle"
                                  className="h-5 w-full whitespace-nowrap rounded border bg-surface flex items-center justify-center font-semibold leading-none cursor-pointer hover:bg-slate-100 px-0.5 text-xs"
                                  style={{ borderColor: 'var(--border-slate-300)', color: 'var(--text-slate-600)' }}>
                                  Forward
                                </button>);

                            })() :
                            null}>
                        {canEditPaid && !forwardedForCard ?
                            (() => {
                              // OWNER REQUEST (Dec 9 2026): a green check sits next to the
                              // + on every card, desktop and mobile.
                              // OWNER REQUEST (Jan 1 2027): both are hidden once the cycle
                              // has been forwarded, with the Paid box locked. It is offered only
                              // while the driver is short, and one click makes Paid equal
                              // exactly what is owed. Both buttons disappear once Paid
                              // matches the Net to the cent.
                              const paidNow = parsePaidAmount(getPaidDraftValue(driverKey, paidFallbackForCard), paidFallbackForCard);
                              const owedNow = cardNet;
                              // OWNER RULE (Dec 11 2026): the +, the green check and
                              // Forward are payroll actions on a settled pay.
                              // OWNER RULE (Dec 18 2026): "the plus button and the check
                              // button appear as soon as the driver has confirmed their
                              // payroll" — the admin-finalize pass is no longer a
                              // prerequisite, and a Paid box still reading $0 keeps both
                              // buttons (there is everything left to add, and the check
                              // pays the whole Net in one tap). They still disappear the
                              // moment Paid matches the Net to the cent.
                              if (!driverHasConfirmed) return null;
                              if (paidMatchesNet(paidNow, owedNow)) return null;
                              const coversNow = paidCoversNet(paidNow, owedNow);
                              // OWNER RULE (Dec 11 2026): Forward only once a value has
                              // actually been entered in Paid that is LESS than what the
                              // driver should be paid.
                              const canForwardNow = paidNow > 0 && paidNow < owedNow - 0.005;
                              return (
                                <div className="flex items-center justify-start gap-[2px] w-full">
                                <button
                                    type="button"
                                    disabled={coversNow}
                                    onClick={() => setAddPaidTarget({ driverKey, driverName: data.driver?.full_name || data.driver?.user_name || 'this driver', fallback: cardNet })}
                                    title={coversNow ?
                                    'Paid in full — nothing left to add' :
                                    'Add an amount to what has already been paid'}
                                    aria-label="Add to paid amount"
                                    className="h-5 w-5 shrink-0 rounded border bg-surface flex items-center justify-center font-bold leading-none cursor-pointer hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent text-sm"
                                    style={{ borderColor: 'var(--border-slate-300)' }}>
                                  +
                                </button>
                                {paidIsShort(paidNow, owedNow) ?
                                  <button
                                    type="button"
                                    data-pay-exact-owed="true"
                                    onClick={() => persistPaidAmount(driverKey, Math.round(owedNow * 100) / 100, cardNet)}
                                    title={`Set Paid to the ${formatPayrollAmount(owedNow)} that is owed`}
                                    aria-label="Set paid to the amount owed"
                                    className="h-5 w-5 shrink-0 rounded border flex items-center justify-center cursor-pointer hover:brightness-95"
                                    style={{ borderColor: '#16a34a', background: 'rgba(16, 185, 129, 0.14)', color: '#15803d' }}>
                                    <Check className="h-3.5 w-3.5" strokeWidth={3} />
                                  </button> :
                                  null}
                                </div>);

                            })() :
                            null}
                      </ColumnDivider>

                      <div className="flex flex-col">
                        <div className="font-bold text-center mb-1 pb-1 border-b" style={{ borderColor: 'var(--border-slate-300)' }}>YTD</div>
                        <table className="border-collapse">
                          <tbody>
                            <tr className="text-label">
                              <td className="text-right">$</td>
                              <td className="text-right font-semibold" style={{ width: '88px' }}>{formatPayrollAmount(ytdDataByDriver[data.driver.id]?.ytdNetPay ?? 0)}</td>
                            </tr>
                            <tr className="text-label">
                              <td className="text-right">$</td>
                              <td className="text-right font-semibold" style={{ width: '88px' }}>{formatPayrollAmount(ytdDataByDriver[data.driver.id]?.ytdTaxAmount ?? 0)}</td>
                            </tr>
                            {(() => {const ytdDed = ytdDataByDriver[data.driver.id]?.ytdDeductionsAmount ?? 0;const isNegYtdDed = ytdDed < 0;return (
                                    <tr style={{ color: isNegYtdDed ? '#16a34a' : '#ef4444' }}>
                              <td className="text-right">{isNegYtdDed ? '+$' : '-$'}</td>
                              <td className="text-right font-semibold" style={{ width: '88px' }}>{formatPayrollAmount(Math.abs(ytdDed))}</td>
                            </tr>);
                                })()}
                            <tr style={{ color: '#16a34a' }}>
                              <td className="text-right">+$</td>
                              <td className="text-right font-semibold" style={{ width: '88px' }}>{formatPayrollAmount(ytdDataByDriver[data.driver.id]?.ytdBonusAmount ?? 0)}</td>
                            </tr>
                            {isAdmin && isPeriodEndOfMonth && (isAppOwner(currentUser) || driverEdits[data.driver.id]?.appFeePercent > 0) &&
                                <tr className="text-label" data-app-fee-ytd-row="true">
                                <td className="text-right">+$</td>
                                <td className="text-right font-semibold" style={{ width: '88px' }}>{formatPayrollAmount(ytdDataByDriver[data.driver.id]?.ytdAppFeeAmount ?? 0)}</td>
                              </tr>
                                }
                            <tr style={{ borderTop: '1px solid var(--border-slate-300)' }}>
                              <td colSpan="2" className="pt-1"></td>
                            </tr>
                            <tr className="text-lg font-bold text-emerald-600">
                              <td className="text-right">$</td>
                              <td className="text-right" style={{ width: '88px' }}>{formatPayrollAmount(ytdDataByDriver[data.driver.id]?.ytdGrossPay ?? 0)}</td>
                            </tr>
                          </tbody>
                        </table>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>);

            })}
          
          {/* Total App Fees Collected - App Owner Only */}
          {payrollData.length > 1 && isAdmin && isPeriodEndOfMonth && isAppOwner(currentUser) && isAppOwner(currentUser) &&
            <div className="pt-2">
            {/* Desktop View */}
            <div className="hidden md:block">
              <div className="pr-3 pl-3 grid grid-cols-[minmax(0,1.45fr)_minmax(430px,0.9fr)] gap-4 items-stretch">
                <div className="rounded-lg border px-4 py-3 bg-surface border-surface">
                  <div className="flex h-full flex-col justify-center gap-2">
                    <div className="text-sm font-semibold text-body-2">
                      Total App Fees Collected
                    </div>
                    <div className="text-xs text-soft">
                      Monthly and year-to-date app fee totals.
                    </div>
                  </div>
                </div>

                <div className="pt-3 pr-4 pb-3 pl-4 rounded-lg border bg-surface border-surface">
                  <div className="text-xs h-full flex items-start justify-end" style={{ fontVariantNumeric: 'tabular-nums' }}>
                    <div className="ml-auto flex gap-6 items-start">
                      {/* Period Column */}
                      <div className="flex flex-col">
                        <div className="text-xs text-center font-bold mb-1 pb-1 border-b text-soft" style={{ borderColor: 'var(--border-slate-300)' }}>Month</div>
                        <table className="border-collapse">
                          <tbody>
                            <tr className="text-label">
                              <td className="text-left pr-2 whitespace-nowrap">
                                <button
                                    onClick={() => setAppFeeOverlayAllDriversId('all')}
                                    className="text-blue-600 hover:text-blue-700 cursor-pointer font-medium !min-h-0 h-auto py-0 leading-none align-middle">
                                  Total Fees:
                                </button>
                                <ProjectedAmount value={projectedAppFeeTotal} title="Projected app fees for the month" />
                              </td>
                              <td className="text-right">$</td>
                              <td className="text-right font-semibold" style={{ width: '84px' }}>
                                {formatPayrollAmount(monthlyAppFeeBaseTotal)}
                                {selectedMonthBillableCount != null &&
                                  <span className="block text-[10px] font-normal text-soft leading-tight">
                                    {selectedMonthBillableCount} billable
                                  </span>}
                              </td>
                            </tr>
                          </tbody>
                        </table>
                      </div>

                      <div style={{ width: '1px', background: 'var(--border-slate-300)' }}></div>

                      {/* YTD Column */}
                      <div className="flex flex-col">
                        <div className="text-xs text-center font-bold mb-1 pb-1 border-b text-soft" style={{ borderColor: 'var(--border-slate-300)' }}>YTD</div>
                        <table className="border-collapse">
                          <tbody>
                            <tr className="text-label">
                              <td className="text-right">$</td>
                              <td className="text-right font-semibold" style={{ width: '84px' }}>
                                {formatPayrollAmount(ytdAppFeeBaseTotal)}
                              </td>
                            </tr>
                          </tbody>
                        </table>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            {/* Mobile View */}
            <div className="md:hidden">
              <div className="text-xs font-semibold mb-2 text-body-2">
                Total App Fees Collected
              </div>
              
              <div className="p-3 rounded-lg border bg-surface border-surface" style={{ fontVariantNumeric: 'tabular-nums' }}>
                <div className="text-xs font-mono">
                  {/* Header Row */}
                  <div className="grid gap-1 mb-2 font-semibold pb-1 border-b text-body-2 border-surface" style={{ gridTemplateColumns: '1fr 14px 60px 14px 74px', columnGap: '2px' }}>
                    <div></div>
                    <div></div>
                    <div className="text-right">Month</div>
                    <div></div>
                    <div className="text-right">YTD</div>
                  </div>

                  {/* Total Fees */}
                  <div className="grid gap-1" style={{ gridTemplateColumns: '1fr 14px 60px 14px 74px', columnGap: '2px', color: 'var(--text-purple-700)' }}>
                    <div className="text-left flex justify-between items-baseline">Total Fees:<ProjectedAmount value={projectedAppFeeTotal} title="Projected app fees for the month" /></div>
                    <div className="text-right">$</div>
                    <div className="text-right font-semibold">
                      {formatPayrollAmount(monthlyAppFeeBaseTotal)}
                    </div>
                    <div className="text-right">$</div>
                    <div className="text-right font-semibold">
                      {formatPayrollAmount(ytdAppFeeBaseTotal)}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
            }

          {/* Grand Total for All Drivers */}
          {payrollData.length > 1 &&
            <div className="pt-4" style={{ borderTop: '2px solid var(--border-slate-300)' }}>
              <div style={{
                display: (() => {
                  if (typeof window === 'undefined') return 'block';
                  const ua = navigator.userAgent;
                  if (/Android.*Mobile|iPhone|iPod|BlackBerry|IEMobile|Opera Mini/i.test(ua)) return 'none';
                  if (/iPad|Android(?!.*Mobile)/i.test(ua)) return window.innerWidth < window.innerHeight ? 'none' : 'block';
                  return window.innerWidth >= 768 ? 'block' : 'none';
                })()
              }}>
                <div className="flex items-center justify-between mb-2">
                  <div className="font-semibold text-body-2">Total Payroll (All Drivers)</div>
                </div>

                {/* Two Column Layout */}
                <div className="pr-3 pl-3 grid grid-cols-[minmax(0,1.45fr)_minmax(430px,0.9fr)] gap-4 items-stretch">
                  <div className="rounded-lg border px-4 py-3 bg-surface border-surface">
                    <div className="grid grid-cols-3 gap-3 text-sm">
                      <div className="flex flex-col gap-1">
                        <span className="text-label">Deliveries</span>
                        <span className="rounded-md px-2 py-1 text-xs font-semibold text-body-2" style={{ background: 'var(--bg-slate-100)' }}>
                          {driversWithDeliveries.reduce((sum, d) => sum + d.totalDeliveries, 0)} = ${formatPayrollAmount(driversWithDeliveries.reduce((sum, d) => sum + d.totalBasePay, 0))}
                        </span>
                      </div>
                      <div className="flex flex-col gap-1">
                        <span className="text-label">Extra KM</span>
                        <span className="rounded-md px-2 py-1 text-xs font-semibold text-body-2" style={{ background: 'var(--bg-slate-100)' }}>
                          {formatPayrollAmount(driversWithDeliveries.reduce((sum, d) => sum + d.totalExtraKm, 0))} = ${driversWithDeliveries.reduce((sum, d) => sum + d.totalExtraKmPay, 0).toFixed(2)}
                        </span>
                      </div>
                      <div className="flex flex-col gap-1">
                        <span className="text-label">Oversized</span>
                        <span className="rounded-md px-2 py-1 text-xs font-semibold text-body-2" style={{ background: 'var(--bg-slate-100)' }}>
                          {driversWithDeliveries.reduce((sum, d) => sum + d.oversizedCount, 0)} = ${formatPayrollAmount(driversWithDeliveries.reduce((sum, d) => sum + d.totalOversizedPay, 0))}
                        </span>
                      </div>
                      <div className="col-span-2 col-start-1 flex items-center gap-4 text-sm">
                        <div className="flex items-center gap-2">
                          <span className="text-label">Failed:</span>
                          <span className="rounded-md bg-red-100 dark:bg-red-900/40 px-2 py-1 text-xs font-semibold text-red-700 dark:text-red-300">
                            {driversWithDeliveries.reduce((sum, d) => sum + d.failedCount, 0)}
                          </span>
                        </div>
                        <div className="flex items-center gap-2">
                          <span className="text-label">Returns:</span>
                          <span className="rounded-md bg-orange-100 dark:bg-orange-900/40 px-2 py-1 text-xs font-semibold text-orange-700 dark:text-orange-300">
                            {driversWithDeliveries.reduce((sum, d) => sum + (d.returnsCount || 0), 0)}
                          </span>
                        </div>
                      </div>
                    </div>
                  </div>

                  <div className="rounded-lg border px-4 py-3 bg-surface border-surface">
                    <div className="text-xs h-full flex items-start justify-end" style={{ fontVariantNumeric: 'tabular-nums' }}>
                      <div className="ml-auto flex gap-4">
                        <div className="flex flex-col">
                          <div className="font-bold text-center mb-1 pb-1 border-b" style={{ borderColor: 'var(--border-slate-300)' }}>Period</div>
                          <table className="border-collapse">
                            <tbody>
                              <tr className="text-label">
                                <td className="text-left pr-2 whitespace-nowrap" style={{ width: '124px' }}><div className="flex justify-between items-baseline w-full">Gross:<ProjectedAmount value={projectedTotals.gross} /></div></td>
                                <td className="text-right">$</td>
                                <td className="text-right font-semibold" style={{ width: '84px' }}>{formatPayrollAmount(grandTotalAllDrivers)}</td>
                              </tr>
                              {grandTotalTax > 0 &&
                              <tr className="text-label">
                                  <td className="text-left pr-2 whitespace-nowrap" style={{ width: '124px' }}><div className="flex justify-between items-baseline w-full">Tax:<ProjectedAmount value={projectedTotals.tax} title="Projected tax for this pay period" /></div></td>
                                  <td className="text-right">$</td>
                                  <td className="text-right font-semibold" style={{ width: '84px' }}>{formatPayrollAmount(grandTotalTax)}</td>
                                </tr>
                              }
                              {grandTotalDeductions !== 0 &&
                              <tr style={{ color: grandTotalDeductions < 0 ? '#16a34a' : '#ef4444' }}>
                                 <td className="text-left pr-2 whitespace-nowrap">{grandTotalDeductions < 0 ? "Add On's:" : "Deductions:"}</td>
                                 <td className="text-right">{grandTotalDeductions < 0 ? '+$' : '-$'}</td>
                                 <td className="text-right font-semibold" style={{ width: '84px' }}>{formatPayrollAmount(Math.abs(grandTotalDeductions))}</td>
                               </tr>
                              }
                              <tr style={{ color: '#16a34a' }}>
                                <td className="text-left pr-2 whitespace-nowrap">Bonus:</td>
                                <td className="text-right">+$</td>
                                <td className="text-right font-semibold" style={{ width: '84px' }}>{formatPayrollAmount(grandTotalBonus)}</td>
                              </tr>
                              {isPeriodEndOfMonth &&
                              <tr className="text-label">
                                  <td className="text-left pr-2 whitespace-nowrap">Extra App Fee Cut:</td>
                                  <td className="text-right">-$</td>
                                  <td className="text-right font-semibold" style={{ width: '84px' }}>{formatPayrollAmount(grandTotalAppFee)}</td>
                                </tr>
                              }
                              <tr style={{ borderTop: '1px solid var(--border-slate-300)' }}>
                                <td colSpan="3" className="pt-1"></td>
                              </tr>
                              <tr className="text-lg font-bold text-emerald-600">
                                <td className="text-left pr-2 whitespace-nowrap" style={{ width: '124px' }}><div className="flex justify-between items-baseline w-full">Net:<ProjectedAmount value={projectedTotals.net} /></div></td>
                                <td className="text-right">$</td>
                                <td className="text-right" style={{ width: '84px' }}>{formatPayrollAmount(grandTotalNet)}</td>
                              </tr>
                              {isAdmin &&
                              <tr className="text-label">
                                <td className="text-left pr-2 whitespace-nowrap">Paid:</td>
                                <td className="text-right">$</td>
                                <td className="text-right text-md font-semibold" style={{ width: '84px' }}>{formatPayrollAmount(totalPeriodPaidAmount)}</td>
                              </tr>
                              }
                            </tbody>
                          </table>
                        </div>

                        <div style={{ width: '1px', background: 'var(--border-slate-300)' }}></div>

                        <div className="flex flex-col">
                          <div className="font-bold text-center mb-1 pb-1 border-b" style={{ borderColor: 'var(--border-slate-300)' }}>YTD</div>
                          <table className="border-collapse">
                            <tbody>
                              <tr className="text-label">
                                <td className="text-right">$</td>
                                <td className="text-right font-semibold" style={{ width: '84px' }}>{formatPayrollAmount(ytdGrandTotalNet)}</td>
                              </tr>
                              {ytdGrandTotalTax > 0 &&
                              <tr className="text-label">
                                  <td className="text-right">$</td>
                                  <td className="text-right font-semibold" style={{ width: '84px' }}>{formatPayrollAmount(ytdGrandTotalTax)}</td>
                                </tr>
                              }
                              {ytdGrandTotalDeductions !== 0 &&
                              <tr style={{ color: ytdGrandTotalDeductions < 0 ? '#16a34a' : '#ef4444' }}>
                                 <td className="text-right">{ytdGrandTotalDeductions < 0 ? '+$' : '-$'}</td>
                                 <td className="text-right font-semibold" style={{ width: '84px' }}>{formatPayrollAmount(Math.abs(ytdGrandTotalDeductions))}</td>
                               </tr>
                              }
                              <tr style={{ color: '#16a34a' }}>
                                <td className="text-right">+$</td>
                                <td className="text-right font-semibold" style={{ width: '84px' }}>{formatPayrollAmount(ytdGrandTotalBonus)}</td>
                              </tr>
                              {isPeriodEndOfMonth &&
                              <tr className="text-label">
                                  <td className="text-right">-$</td>
                                  <td className="text-right font-semibold" style={{ width: '84px' }}>{formatPayrollAmount(calculateAppFeeAmount('extra-app-fee', extraAppFeePercent) + calculateAppFeeAmount('other-app-fee', otherAppFeePercent))}</td>
                                </tr>
                              }
                              <tr style={{ borderTop: '1px solid var(--border-slate-300)' }}>
                                <td colSpan="2" className="pt-1"></td>
                              </tr>
                              <tr className="text-lg font-bold text-emerald-600">
                                <td className="text-right">$</td>
                                <td className="text-right" style={{ width: '84px' }}>{formatPayrollAmount(ytdGrandTotalGross)}</td>
                              </tr>
                            </tbody>
                          </table>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              <div style={{
                display: (() => {
                  if (typeof window === 'undefined') return 'none';
                  const ua = navigator.userAgent;
                  if (/Android.*Mobile|iPhone|iPod|BlackBerry|IEMobile|Opera Mini/i.test(ua)) return 'block';
                  if (/iPad|Android(?!.*Mobile)/i.test(ua)) return window.innerWidth < window.innerHeight ? 'block' : 'none';
                  return window.innerWidth < 768 ? 'block' : 'none';
                })()
              }} className="px-2">
                <div className="font-semibold mb-3 text-sm text-body-2">Total Payroll (All Drivers)</div>
                
                {/* Pay Summary Table */}
                <div className="p-3 rounded-lg border bg-surface border-surface" style={{ fontVariantNumeric: 'tabular-nums' }}>
                  <div className="text-xs font-mono">
                    {/* Header Row */}
                    <div className="grid gap-1 mb-2 font-semibold pb-1 border-b text-body-2 border-surface" style={{ gridTemplateColumns: '1fr 14px 60px 14px 74px', columnGap: '2px' }}>
                      <div></div>
                      <div></div>
                      <div className="text-right">Period</div>
                      <div></div>
                      <div className="text-right">YTD</div>
                    </div>

                    {/* Gross */}
                    <div className="grid gap-1 text-label" style={{ gridTemplateColumns: '1fr 14px 60px 14px 74px', columnGap: '2px' }}>
                      <div className="text-left flex justify-between items-baseline">Gross:<ProjectedAmount value={projectedTotals.gross} /></div>
                      <div className="text-right">$</div>
                      <div className="text-right font-semibold">{formatPayrollAmount(grandTotalAllDrivers)}</div>
                      <div className="text-right">$</div>
                      <div className="text-right font-semibold">{formatPayrollAmount(ytdGrandTotalGross)}</div>
                    </div>

                    {/* Tax */}
                    {grandTotalTax > 0 &&
                    <div className="grid gap-1 text-label" style={{ gridTemplateColumns: '1fr 14px 60px 14px 74px', columnGap: '2px' }}>
                      <div className="text-left flex justify-between items-baseline">Tax:<ProjectedAmount value={projectedTotals.tax} title="Projected tax for this pay period" /></div>
                      <div className="text-right">$</div>
                      <div className="text-right font-semibold">{formatPayrollAmount(grandTotalTax)}</div>
                      <div className="text-right">$</div>
                      <div className="text-right font-semibold">{formatPayrollAmount(ytdGrandTotalTax)}</div>
                    </div>
                    }

                    {/* Deductions */}
                    {grandTotalDeductions !== 0 &&
                    <div className="grid gap-1" style={{ gridTemplateColumns: '1fr 14px 60px 14px 74px', columnGap: '2px', color: grandTotalDeductions < 0 ? '#16a34a' : '#ef4444' }}>
                      <div className="text-left">{grandTotalDeductions < 0 ? "Add On's:" : "Deductions:"}</div>
                      <div className="text-right">{grandTotalDeductions < 0 ? '+$' : '-$'}</div>
                      <div className="text-right font-semibold">{formatPayrollAmount(Math.abs(grandTotalDeductions))}</div>
                      <div className="text-right">{ytdGrandTotalDeductions < 0 ? '+$' : '-$'}</div>
                      <div className="text-right font-semibold">{formatPayrollAmount(Math.abs(ytdGrandTotalDeductions))}</div>
                    </div>
                    }

                    {/* Bonus */}
                    <div className="grid gap-1" style={{ gridTemplateColumns: '1fr 14px 60px 14px 74px', columnGap: '2px', color: '#16a34a' }}>
                      <div className="text-left">Bonus:</div>
                      <div className="text-right">+$</div>
                      <div className="text-right font-semibold">{formatPayrollAmount(grandTotalBonus)}</div>
                      <div className="text-right">+$</div>
                      <div className="text-right font-semibold">{formatPayrollAmount(ytdGrandTotalBonus)}</div>
                    </div>

                    {/* App Fee Cut (if end of month) */}
                    {isPeriodEndOfMonth &&
                    <div className="grid gap-1" style={{ gridTemplateColumns: '1fr 14px 60px 14px 74px', columnGap: '2px', color: 'var(--text-purple-700)' }}>
                      <div className="text-left">App Fee Cut:</div>
                      <div className="text-right">-$</div>
                      <div className="text-right font-semibold">{formatPayrollAmount(grandTotalAppFee)}</div>
                      <div className="text-right">-$</div>
                      <div className="text-right font-semibold">{formatPayrollAmount(grandTotalAppFee)}</div>
                    </div>
                    }

                    {/* Net (bold, divider) */}
                    <div className="grid gap-1 pt-1 border-t font-bold border-surface" style={{ gridTemplateColumns: '1fr 14px 60px 14px 74px', columnGap: '2px', color: '#10b981' }}>
                      <div className="text-left flex justify-between items-baseline">Net:<ProjectedAmount value={projectedTotals.net} /></div>
                      <div className="text-right">$</div>
                      <div className="text-right">{formatPayrollAmount(grandTotalNet)}</div>
                      <div className="text-right">$</div>
                      <div className="text-right">{formatPayrollAmount(ytdGrandTotalNet)}</div>
                    </div>
                  </div>
                </div>
              </div>
              </div>
            }
                  </div>
                  </CardContent>
                  </Card>
        </>);

});

export default PayrollSummaryCard;