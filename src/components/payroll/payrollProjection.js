// ── PAYROLL PROJECTION (owner request Dec 17 2026) ───────────────────────────
// "right on the same line next to the word net in brackets can we build a
// projection value show the driver what they're projected to make for this
// payroll ... based on what has so far been earned for this payroll per day
// multiplied by the number of days they are likely to work and based on the last
// 3 months worth of average deliveries for that driver ... we should do a
// projected gross and a projected net using the same calculations that are used
// for a regular pay."
//
// Owner decisions that shape the maths (Dec 17 2026):
//   • Projected deliveries come from a BLEND: the driver's own pace so far this
//     period, weighted up as the period ages, against their last-3-months average
//     deliveries per day. Until the period is ~5 days old the history carries most
//     of the weight, because day 1-2 is one big day away from nonsense.
//   • App fees and tax ARE projected, each at the rate the period is already
//     showing, because both are rate-based on a normal pay run.
//   • Bonuses are LEFT OUT of the projected net entirely (owner, Dec 17 2026:
//     "we should not include the bonus field for the net projections. Because
//     bonuses are stuff added based on missing monies from previous payrolls and
//     other stuff"). A bonus corrects an earlier period, so it is not earnings
//     this cycle is trending toward — the actual Net row still carries it.
//   • Deductions are NOT projected — the period's present values are used
//     verbatim, exactly as the owner asked.
//   • Nothing here writes anything. This is display only: Finalize, the PDF and
//     the stored Payroll record never see a projected figure.
import { base44 } from '@/api/base44Client';
import { getPeriodNetAmount, roundCurrency } from './payrollSummaryCalculations';

export const PROJECTION_BLEND_DAYS = 5;
export const PROJECTION_HISTORY_MONTHS = 3;

const DAY_MS = 86400000;

const toLocalDate = (value) => {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : new Date(value.getFullYear(), value.getMonth(), value.getDate());
  if (typeof value === 'string') {
    const m = value.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  return new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate());
};

export const toYMD = (value) => {
  const d = toLocalDate(value);
  if (!d) return null;
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const da = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${da}`;
};

const shiftDaysYMD = (value, days) => {
  const d = toLocalDate(value);
  if (!d) return null;
  return toYMD(new Date(d.getFullYear(), d.getMonth(), d.getDate() + days));
};

const shiftMonthsYMD = (value, months) => {
  const d = toLocalDate(value);
  if (!d) return null;
  const shifted = new Date(d.getFullYear(), d.getMonth() + months, d.getDate());
  return toYMD(shifted);
};

const daysInclusive = (a, b) => Math.round((b - a) / DAY_MS) + 1;

/**
 * App fees are a MONTH figure (a driver's share of the month's fee pool, paid out
 * on the last period of the month), so projecting one is day-scaling: the pool
 * and every share of it grow with the month. 31/17 on Dec 17, and exactly 1.0 on
 * the last day of the month so the projection lands on the real number.
 *
 * OWNER REPORT (Jan 1 2027): "For the App Fee I am seeing an Estimated value for
 * Dec 16-31 of ~$16,837.65. First off this is way wrong and second since the pay
 * cycle is finished there should not be an estimate any more showing." The month
 * used to come from the CLOCK, so on Jan 1 a December cycle was scaled by 31/1
 * (543.15 x 31 = 16,837.65). The month is now taken from the PERIOD, and a period
 * that has already ended returns 1.0, i.e. no scaling at all.
 */
export function monthlyFeeProjectionFactor(today = new Date(), periodEnd = null) {
  const now = toLocalDate(today);
  if (!now) return 1;
  const end = periodEnd ? toLocalDate(periodEnd) : null;
  // A finished cycle's real fee is final; never day-scale it.
  if (end && now > end) return 1;
  // The month belongs to the period being shown, not to whatever month the clock
  // is in. Without a period end, fall back to the clock's month as before.
  const basis = end || now;
  const sameMonth = now.getFullYear() === basis.getFullYear() && now.getMonth() === basis.getMonth();
  const daysInMonth = new Date(basis.getFullYear(), basis.getMonth() + 1, 0).getDate();
  // A period in a later month than the clock (January on Jan 1) still scales from
  // day 1; a month already behind the clock is complete, so the factor is 1.
  const daysElapsed = sameMonth
    ? Math.min(daysInMonth, Math.max(1, now.getDate()))
    : (now > basis ? daysInMonth : 1);
  return daysInMonth / daysElapsed;
}

/**
 * Is this pay period the one being worked right now? Only a period in progress is
 * allowed to show a bracketed projection anywhere on the payroll screens — a
 * finished cycle has its real figures and must never carry an estimate (owner,
 * Jan 1 2027). This is the same gate projectDriverPayroll applies per driver.
 */
export function isPeriodInProgress(periodStart, periodEnd, today = new Date()) {
  const start = toLocalDate(periodStart);
  const end = toLocalDate(periodEnd);
  const now = toLocalDate(today);
  if (!start || !end || !now) return false;
  return now >= start && now <= end;
}

/**
 * One driver's projection for a pay period that is currently in progress.
 * Returns null when there is nothing honest to show: the period has not started,
 * it is already over (the real numbers are final), or there is neither a pace
 * this period nor any history to fall back on.
 */
export function projectDriverPayroll({
  periodStart,
  periodEnd,
  today = new Date(),
  grossSoFar = 0,
  deliveriesSoFar = 0,
  taxAmount = 0,
  deductions = [],
  appFeeAmount = 0,
  projectedAppFee = null,
  history = [],
}) {
  const start = toLocalDate(periodStart);
  const end = toLocalDate(periodEnd);
  const now = toLocalDate(today);
  if (!start || !end || !now) return null;
  // Only a period in progress gets a projection: a finished period's real
  // numbers are already on screen, and a future one has nothing to project from.
  if (now < start || now > end) return null;

  const periodDays = daysInclusive(start, end);
  if (periodDays <= 0) return null;
  const daysElapsed = Math.min(periodDays, Math.max(1, daysInclusive(start, now)));

  const gross = Math.max(0, Number(grossSoFar) || 0);
  const deliveries = Math.max(0, Number(deliveriesSoFar) || 0);

  const historyRows = (Array.isArray(history) ? history : []).filter((row) => (Number(row?.deliveries) || 0) > 0);
  const historyDeliveries = historyRows.reduce((sum, row) => sum + (Number(row.deliveries) || 0), 0);
  const historyDays = historyRows.reduce((sum, row) => sum + (Number(row.days) || 0), 0);
  const historyEarnings = historyRows.reduce((sum, row) => sum + (Number(row.earnings) || 0), 0);

  const historyPace = historyDays > 0 ? historyDeliveries / historyDays : 0;
  const currentPace = daysElapsed > 0 ? deliveries / daysElapsed : 0;

  // Weight of the driver's OWN pace. Zero until they have delivered something,
  // then it climbs over PROJECTION_BLEND_DAYS days — and it can never exceed the
  // share of the period that has actually elapsed. Without that second cap a hot
  // first two days (31 deliveries a day against a 17-a-day norm) claimed 40% of
  // the weight and projected a figure bigger than the driver's best full period
  // (owner report Dec 17 2026: the projected values looked like a whole month
  // rather than this pay cycle). Day 2 of 16 now carries 12.5% of the weight.
  const warmupWeight = Math.min(1, Math.max(0, daysElapsed / PROJECTION_BLEND_DAYS));
  const elapsedShare = Math.min(1, daysElapsed / periodDays);
  const blend = deliveries > 0 ? Math.min(warmupWeight, elapsedShare) : 0;
  const pacePerDay = blend * currentPace + (1 - blend) * historyPace;
  if (!(pacePerDay > 0)) return null;

  const projectedDeliveries = pacePerDay * periodDays;

  // Per-delivery earnings come from this period when there is anything to divide
  // by, so a rate change follows automatically; otherwise from the history rows.
  const perDelivery = deliveries > 0 && gross > 0
    ? gross / deliveries
    : (historyDeliveries > 0 ? historyEarnings / historyDeliveries : 0);
  if (!(perDelivery > 0)) return null;

  // Never project less than has already been banked.
  const projectedGross = roundCurrency(Math.max(projectedDeliveries * perDelivery, gross));

  // Tax and app fees keep the exact rate the period is already showing (a normal
  // pay run applies both as rates); deductions stay as they are and no bonus is
  // added (see above).
  const taxRate = gross > 0 ? (Number(taxAmount) || 0) / gross : 0;
  const appFeeRate = gross > 0 ? (Number(appFeeAmount) || 0) / gross : 0;
  const projectedTax = roundCurrency(taxRate * projectedGross);
  // A month-end app fee is a share of the month's fee pool, not a percentage of
  // this period's gross, so the payroll card passes its own day-scaled figure
  // (monthlyFeeProjectionFactor) and it wins. Without one, fall back to scaling
  // the period's own fee rate.
  // (Named apart from the argument: a local with the same name would hit the TDZ.)
  const projectedAppFeeAmount = projectedAppFee != null && Number.isFinite(Number(projectedAppFee))
    ? roundCurrency(Number(projectedAppFee))
    : roundCurrency(appFeeRate * projectedGross);

  // bonusPay is deliberately 0: a bonus makes up money missing from an earlier
  // payroll, so it is never part of what this cycle is projecting (owner, Dec 17
  // 2026). The actual Net row keeps it.
  const projectedNet = getPeriodNetAmount({
    grandTotal: projectedGross,
    taxAmount: projectedTax,
    bonusPay: 0,
    deductions,
    appFeeAmount: projectedAppFeeAmount,
  });

  return {
    projectedGross,
    projectedNet,
    projectedTax,
    projectedAppFee: projectedAppFeeAmount,
    projectedDeliveries: Math.round(projectedDeliveries),
    perDelivery: roundCurrency(perDelivery),
    pacePerDay,
    blend,
    historyPeriods: historyRows.length,
  };
}

// ── history: last 3 months of saved Payroll rows ─────────────────────────────
// One query per period per page (module cache + in-flight dedupe), because the
// same history feeds every driver card and the All Drivers summary box.
const CACHE_TTL_MS = 10 * 60 * 1000;
const _cache = new Map();
const _inflight = new Map();

// The Payroll table carries the same period twice when a driver's cycle was
// re-saved (Robert has both 11-15..11-29 and 11-16..11-30, identical figures).
// Counting both doubles that period's days AND deliveries, so the average is
// skewed; two rows that overlap by most of the shorter one are one period.
const OVERLAP_DUPLICATE_RATIO = 0.6;

const dropOverlappingDuplicates = (entries) => {
  const sorted = [...entries].sort((a, b) => a.start - b.start || b.days - a.days);
  const kept = [];
  sorted.forEach((entry) => {
    const duplicate = kept.some((other) => {
      const overlapStart = entry.start > other.start ? entry.start : other.start;
      const overlapEnd = entry.end < other.end ? entry.end : other.end;
      const overlapDays = daysInclusive(overlapStart, overlapEnd);
      if (overlapDays <= 0) return false;
      return overlapDays / Math.min(entry.days, other.days) >= OVERLAP_DUPLICATE_RATIO;
    });
    if (!duplicate) kept.push(entry);
  });
  return kept;
};

const groupHistoryRows = (rows) => {
  const byDriver = new Map();
  const seen = new Set();
  (Array.isArray(rows) ? rows : []).forEach((row) => {
    const driverId = row?.driver_id;
    if (!driverId) return;
    const periodKey = `${driverId}|${row?.pay_period_start || ''}|${row?.pay_period_end || ''}`;
    if (seen.has(periodKey)) return; // newest row per period wins (query is sorted desc)
    seen.add(periodKey);
    const start = toLocalDate(row?.pay_period_start);
    const end = toLocalDate(row?.pay_period_end);
    if (!start || !end) return;
    const days = daysInclusive(start, end);
    if (days <= 0) return;
    // payrollEntitySync stores net_pay = the period's gross earnings (the UI's
    // Gross row) and gross_pay = the amount actually paid out. Per-delivery
    // earnings must divide by net_pay, never gross_pay.
    const earnings = Number(row?.net_pay) || 0;
    const deliveries = Number(row?.total_deliveries) || 0;
    if (!byDriver.has(driverId)) byDriver.set(driverId, []);
    byDriver.get(driverId).push({ deliveries, earnings, days, start, end });
  });
  byDriver.forEach((entries, driverId) => {
    byDriver.set(driverId, dropOverlappingDuplicates(entries).map(({ deliveries: d, earnings: e, days: dy }) => ({ deliveries: d, earnings: e, days: dy })));
  });
  return byDriver;
};

export async function loadProjectionHistory({ before, months = PROJECTION_HISTORY_MONTHS } = {}) {
  const beforeYMD = toYMD(before);
  if (!beforeYMD) return new Map();
  const cutoff = shiftMonthsYMD(beforeYMD, -Math.abs(months));
  // $lte on the day before the period starts, never $lt: the entity API is only
  // proven with $gte/$lte in this codebase, and a date-only bound makes the two
  // identical.
  const lastHistoryDay = shiftDaysYMD(beforeYMD, -1);
  if (!cutoff || !lastHistoryDay) return new Map();
  const key = `${cutoff}|${beforeYMD}`;

  const cached = _cache.get(key);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.byDriver;
  if (_inflight.has(key)) return _inflight.get(key);

  const promise = (async () => {
    try {
      const rows = await base44.entities.Payroll.filter(
        { pay_period_end: { $gte: cutoff, $lte: lastHistoryDay } },
        '-pay_period_end',
        400,
      );
      const byDriver = groupHistoryRows(rows);
      _cache.set(key, { at: Date.now(), byDriver });
      return byDriver;
    } catch (_) {
      // A failed read must never fake a projection: callers fall back to the
      // current-period pace alone.
      return new Map();
    } finally {
      _inflight.delete(key);
    }
  })();
  _inflight.set(key, promise);
  return promise;
}

/** Test/refresh hook: forget every cached history read. */
export function clearProjectionHistoryCache() {
  _cache.clear();
  _inflight.clear();
}
