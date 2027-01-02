import { jsPDF } from 'jspdf';
import { toast } from 'sonner';
import { roundCurrency, sumDeductionAmounts } from './payrollSummaryCalculations';
import { savePdfCrossPlatform } from './payrollPdfExport';

/**
 * PAYROLL SUMMARY RANGE PDF (owner request Dec 2 2026)
 *
 * A SECOND, SEPARATE PDF — the existing full payroll PDF (payrollPdfExport.jsx)
 * is untouched and keeps every chart, store matrix, note and bonus line.
 *
 * This one prints the raw money values only, one section per pay period, stacked
 * oldest → newest:
 *      Gross · Tax · Deductions · Bonus · App Fees · Net
 * No notes, no delivery counts, no graphs.
 *
 * OWNER REPORT (Jan 1 2027): "the PDF is still wrong ... But the PDF shows only
 * Gross 1,617.87 ... Net 1,752.97" while the card showed Net 2,999.57. Two
 * separate faults: the record under the PDF had been overwritten with 228
 * deliveries instead of 306 (fixed at the source), and this summary deliberately
 * left the bonus out of the Net, so its Net could never match the card the owner
 * reads. The Net here is now the SAME Net the payroll card shows:
 *      net = gross + tax - deductions + bonus + appFees
 * and a Bonus row prints whenever the period actually has one, so the printed
 * lines always add up to the printed Net.
 *
 * Field convention (owner-confirmed, w4 Dec 2 2026): Payroll.net_pay stores the
 * period GROSS (the UI Gross row, i.e. grandTotal) and Payroll.gross_pay stores
 * the amount to be paid INCLUDING bonus. So the summary reads net_pay as Gross
 * and recomputes the Net from the parts — never gross_pay, which would bake the
 * bonus in twice.
 */

export const summaryValuesForRecord = (record) => {
  const gross = roundCurrency(Number(record?.net_pay) || 0);
  const tax = roundCurrency(Number(record?.tax_amount) || 0);
  // The persisted total_deductions snapshot is authoritative (it already has the
  // recurring-override tombstones applied). Only fall back to summing the array
  // when the snapshot is missing/zero but entries exist, so a raw array that
  // still holds a replaced recurring row can never double-count.
  const deductionList = Array.isArray(record?.deductions) ? record.deductions : [];
  const storedTotal = Number(record?.total_deductions);
  const deductions = roundCurrency(
    Number.isFinite(storedTotal) && (storedTotal !== 0 || deductionList.length === 0)
      ? storedTotal
      : sumDeductionAmounts(deductionList)
  );
  const appFees = roundCurrency(Number(record?.app_fee_amount) || 0);
  // The bonus is a real part of the pay and the card's Net counts it, so the PDF
  // counts it too: a Net that disagreed with the screen is what the owner reported.
  const bonus = roundCurrency(Number(record?.bonus_pay) || 0);
  const net = roundCurrency(gross + tax - deductions + bonus + appFees);
  return { gross, tax, deductions, bonus, appFees, net };
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// Pay-cycle badge (owner request Dec 2 2026): every period section names its own
// cycle type, taken from the record's pay_period_type snapshot.
const PAY_CYCLE_LABELS = {
  weekly: 'Weekly',
  biweekly: 'Bi-Weekly',
  semimonthly: 'Semi-Monthly',
  monthly: 'Monthly',
};
const payCycleLabel = (record) => PAY_CYCLE_LABELS[String(record?.pay_period_type || '').toLowerCase()] || '';

// OWNER REQUEST (Dec 2 2026): with All Drivers selected the printout is divided
// by PAY CYCLE only, in this order - monthly, semi-monthly, bi-weekly, weekly -
// and every pay period inside a cycle is ONE summary combining all the drivers
// who were paid for that period. Anything with an unrecognised cycle prints last.
const CYCLE_ORDER = ['monthly', 'semimonthly', 'biweekly', 'weekly'];
const CYCLE_HEADINGS = {
  monthly: 'Monthly',
  semimonthly: 'Semi-Monthly',
  biweekly: 'Bi-Weekly',
  weekly: 'Weekly',
};
const cycleKeyOf = (record) => String(record?.pay_period_type || '').toLowerCase();
const periodKeyOf = (record) => `${String(record?.pay_period_start || '').slice(0, 10)}|${String(record?.pay_period_end || '').slice(0, 10)}`;

const parseKey = (value) => {
  const key = String(value || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) return null;
  const [y, m, d] = key.split('-').map(Number);
  return { y, m, d };
};

export const formatPeriodLabel = (startKey, endKey) => {
  const s = parseKey(startKey);
  const e = parseKey(endKey);
  if (!s || !e) return 'Pay period';
  const left = `${MONTHS[s.m - 1]} ${String(s.d).padStart(2, '0')}`;
  const right = `${MONTHS[e.m - 1]} ${String(e.d).padStart(2, '0')}, ${e.y}`;
  return s.y === e.y ? `${left} - ${right}` : `${left}, ${s.y} - ${right}`;
};

const formatRangeLabel = (startKey, endKey) => {
  const s = parseKey(startKey);
  const e = parseKey(endKey);
  if (!s || !e) return '';
  return `${MONTHS[s.m - 1]} ${String(s.d).padStart(2, '0')}, ${s.y} - ${MONTHS[e.m - 1]} ${String(e.d).padStart(2, '0')}, ${e.y}`;
};

// OWNER REQUEST (Dec 2 2026): every amount prints as a comma-grouped dollar
// figure, e.g. $2,322.48. Grouping is done by hand so it never depends on the
// device locale.
const groupThousands = (intDigits) => String(intDigits).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const money = (value) => {
  const n = Number(value) || 0;
  const [int, dec] = Math.abs(n).toFixed(2).split('.');
  return `${n < 0 ? '-' : ''}$${groupThousands(int)}.${dec}`;
};
const isZeroAmount = (value) => Math.abs(Number(value) || 0) < 0.005;

// ── ONE ROW PER REAL PAY CYCLE (owner report Jan 1 2027) ─────────────────────
// "the Payroll Summary PDF generator is off by a full pay roll cycle. The PDF for
// Dec 1 to 15 2026 is showing the data for Dec 16 to 31 2026." The PDF read every
// stored row in the range, and the Payroll table holds bulk-created drafts whose
// cycle is shifted a day off the real one (11-15~11-29 and 11-30~12-14, written
// for every driver on Dec 8 and Dec 18 with nothing paid). They printed as extra
// "cycles" between the real ones and were added into the range total, so every
// date after them looked one cycle out.
//
// A semi-monthly cycle starts on the 1st or the 16th and ends on the 15th or the
// last day of its month. A semi-monthly row that is neither is not a cycle.
// Weekly, bi-weekly and monthly rows are left exactly as stored.
const lastDayOfMonth = (y, m) => new Date(y, m, 0).getDate();
export const isRealSemiMonthlyCycle = (record) => {
  const s = parseKey(record?.pay_period_start);
  const e = parseKey(record?.pay_period_end);
  if (!s || !e || s.y !== e.y || s.m !== e.m) return false;
  if (s.d === 1) return e.d === 15;
  if (s.d === 16) return e.d === lastDayOfMonth(e.y, e.m);
  return false;
};
export const dropNonCycleRecords = (records) => {
  const list = Array.isArray(records) ? records : [];
  const kept = list.filter((r) => String(r?.pay_period_type || '').toLowerCase() !== 'semimonthly' || isRealSemiMonthlyCycle(r));
  // If the same driver still has two rows for one real cycle, keep the newest.
  const byKey = new Map();
  kept.forEach((r) => {
    const key = `${r.driver_id || ''}|${periodKeyOf(r)}|${cycleKeyOf(r)}`;
    const prev = byKey.get(key);
    const stamp = (x) => String(x?.updated_date || x?.created_date || '');
    if (!prev || stamp(r) > stamp(prev)) byKey.set(key, r);
  });
  return [...byKey.values()];
};

/**
 * Build and open the summary PDF.
 *
 * @param {Object}   params
 * @param {Array}    params.records     Payroll records already filtered to the range
 * @param {string}   params.driverName  Name printed in the header
 * @param {string}   params.rangeStart  YYYY-MM-DD
 * @param {string}   params.rangeEnd    YYYY-MM-DD
 * @param {boolean}  [params.groupByDriver] When true (admin "all drivers"), the
 *                                      printout is divided by pay cycle only and
 *                                      each period is a combined total of every
 *                                      driver paid for that period.
 */
export async function exportPayrollSummaryRangePdf({ records = [], driverName = 'Driver', rangeStart, rangeEnd, groupByDriver = false }) {
  const rows = dropNonCycleRecords(
    (Array.isArray(records) ? records : []).filter((r) => r && r.pay_period_start && r.pay_period_end)
  )
    .slice()
    .sort((a, b) => String(a.pay_period_start).localeCompare(String(b.pay_period_start)));

  if (rows.length === 0) {
    toast.error('No payroll records in that date range.');
    return;
  }

  const doc = new jsPDF({ orientation: 'portrait', unit: 'pt', format: 'letter' });
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const marginX = 54;
  const contentWidth = pageWidth - marginX * 2;
  const valueX = pageWidth - marginX;
  let y = 0;

  const header = () => {
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(17);
    doc.setTextColor(15, 23, 42);
    doc.text('Payroll Summary', marginX, 58);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(11);
    doc.setTextColor(71, 85, 105);
    doc.text(String(driverName || 'Driver'), marginX, 76);
    if (rangeStart && rangeEnd) {
      doc.setFontSize(9.5);
      doc.text(`Range: ${formatRangeLabel(rangeStart, rangeEnd)}`, marginX, 91);
    }
    doc.setDrawColor(203, 213, 225);
    doc.setLineWidth(0.8);
    doc.line(marginX, 100, valueX, 100);
    y = 122;
  };

  const ensureSpace = (needed) => {
    if (y + needed <= pageHeight - 46) return;
    doc.addPage();
    y = 58;
  };

  const drawSection = (record) => {
    const values = summaryValuesForRecord(record);
    const sectionHeight = 132;
    ensureSpace(sectionHeight);

    // Period heading bar
    doc.setFillColor(241, 245, 249);
    doc.rect(marginX, y - 12, contentWidth, 22, 'F');

    const periodLabel = formatPeriodLabel(record.pay_period_start, record.pay_period_end);
    const cycleLabel = payCycleLabel(record);
    let badgeWidth = 0;
    if (cycleLabel) {
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(8);
      badgeWidth = doc.getTextWidth(cycleLabel) + 14;
    }
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(11);
    const periodLabelWidth = doc.getTextWidth(periodLabel);
    doc.setTextColor(15, 23, 42);
    doc.text(periodLabel, marginX + 8, y + 3);

    if (cycleLabel && periodLabelWidth + badgeWidth + 24 < contentWidth) {
      const badgeX = valueX - 8 - badgeWidth;
      const badgeTop = y - 7.5;
      doc.setFillColor(219, 234, 254);
      doc.roundedRect(badgeX, badgeTop, badgeWidth, 15, 7, 7, 'F');
      doc.setFontSize(8);
      doc.setTextColor(30, 64, 175);
      doc.text(cycleLabel, badgeX + badgeWidth / 2, badgeTop + 10.3, { align: 'center' });
      doc.setTextColor(15, 23, 42);
    }
    y += 26;

    const line = (label, value, opts = {}) => {
      doc.setFont('helvetica', opts.bold ? 'bold' : 'normal');
      doc.setFontSize(10.5);
      doc.setTextColor(opts.bold ? 15 : 51, opts.bold ? 23 : 65, opts.bold ? 42 : 85);
      doc.text(label, marginX + 8, y);
      doc.text(value, valueX - 8, y, { align: 'right' });
      y += 17;
    };

    line('Gross', money(values.gross));
    // OWNER REQUEST (Dec 2 2026): a zero tax or app fee row is not printed at all.
    if (!isZeroAmount(values.tax)) line('Tax', money(values.tax));
    line('Deductions', `-${money(values.deductions)}`);
    // Bonus and app fees are both ADDED to the pay, so they print as positive
    // figures - a minus sign would contradict the Net below them. Bonus only
    // prints for a period that has one, and then the lines add up to the Net.
    if (!isZeroAmount(values.bonus)) line('Bonus', money(values.bonus));
    if (!isZeroAmount(values.appFees)) line('App Fees', money(values.appFees));

    doc.setDrawColor(203, 213, 225);
    doc.setLineWidth(0.6);
    doc.line(marginX + 8, y - 10, valueX - 8, y - 10);
    y += 2;
    line('Net', money(values.net), { bold: true });

    y += 14;
  };

  header();

  // How many period sections actually print - drives the range total below.
  let sectionCount = 0;

  if (groupByDriver) {
    // OWNER SPEC (Dec 2 2026): "each period is a summary of all the drivers in
    // that pay period, the only separation of the printouts will be by pay
    // cycle". So: bucket every record by its pay cycle, then by period, and sum
    // the five money values across all drivers for that period. No driver names.
    const periodsByCycle = new Map();
    rows.forEach((r) => {
      const cycle = cycleKeyOf(r);
      if (!periodsByCycle.has(cycle)) periodsByCycle.set(cycle, new Map());
      const periods = periodsByCycle.get(cycle);
      const key = periodKeyOf(r);
      const values = summaryValuesForRecord(r);
      const current = periods.get(key) || {
        pay_period_start: r.pay_period_start,
        pay_period_end: r.pay_period_end,
        pay_period_type: r.pay_period_type,
        net_pay: 0,
        tax_amount: 0,
        total_deductions: 0,
        bonus_pay: 0,
        app_fee_amount: 0,
        deductions: [],
      };
      // net_pay stores the period GROSS (see the field convention above), so the
      // combined gross is the sum of each driver's gross.
      current.net_pay = roundCurrency(current.net_pay + values.gross);
      current.tax_amount = roundCurrency(current.tax_amount + values.tax);
      current.total_deductions = roundCurrency(current.total_deductions + values.deductions);
      current.bonus_pay = roundCurrency(current.bonus_pay + values.bonus);
      current.app_fee_amount = roundCurrency(current.app_fee_amount + values.appFees);
      periods.set(key, current);
    });

    const orderedCycles = [
      ...CYCLE_ORDER.filter((c) => periodsByCycle.has(c)),
      ...[...periodsByCycle.keys()].filter((c) => !CYCLE_ORDER.includes(c)).sort(),
    ];

    orderedCycles.forEach((cycle, index) => {
      const periods = [...periodsByCycle.get(cycle).values()]
        .sort((a, b) => String(a.pay_period_start).localeCompare(String(b.pay_period_start)));
      if (!periods.length) return;
      if (index > 0) {
        ensureSpace(60);
        y += 12;
      } else {
        ensureSpace(50);
      }
      // Cycle heading with a rule under it - this is the only division.
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(13.5);
      doc.setTextColor(15, 23, 42);
      doc.text(CYCLE_HEADINGS[cycle] || 'Other', marginX, y);
      y += 8;
      doc.setDrawColor(15, 23, 42);
      doc.setLineWidth(1.2);
      doc.line(marginX, y, valueX, y);
      y += 18;
      periods.forEach((period) => {
        drawSection(period);
        sectionCount += 1;
      });
    });
  } else {
    rows.forEach(drawSection);
    sectionCount = rows.length;
  }

  // Grand total across every section — only when more than one period is printed.
  // For All Drivers this is the fleet total for the whole range.
  if (sectionCount > 1) {
    const totals = rows.reduce((acc, r) => {
      const v = summaryValuesForRecord(r);
      acc.gross += v.gross; acc.tax += v.tax; acc.deductions += v.deductions; acc.bonus += v.bonus; acc.appFees += v.appFees; acc.net += v.net;
      return acc;
    }, { gross: 0, tax: 0, deductions: 0, bonus: 0, appFees: 0, net: 0 });
    ensureSpace(120);
    doc.setDrawColor(148, 163, 184);
    doc.setLineWidth(1);
    doc.line(marginX, y, valueX, y);
    y += 18;
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(11);
    doc.setTextColor(15, 23, 42);
    doc.text('Range total', marginX, y);
    y += 18;
    // `value` may already be a formatted string ("-$529.54") for the deduction
    // line, so only format plain numbers here.
    const line = (label, value) => {
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(10.5);
      doc.setTextColor(51, 65, 85);
      doc.text(label, marginX + 8, y);
      doc.text(typeof value === 'string' ? value : money(value), valueX - 8, y, { align: 'right' });
      y += 17;
    };
    line('Gross', totals.gross);
    if (!isZeroAmount(totals.tax)) line('Tax', money(totals.tax));
    line('Deductions', `-${money(totals.deductions)}`);
    if (!isZeroAmount(totals.bonus)) line('Bonus', money(totals.bonus));
    if (!isZeroAmount(totals.appFees)) line('App Fees', money(totals.appFees));
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(11);
    doc.setTextColor(15, 23, 42);
    doc.text('Net', marginX + 8, y);
    doc.text(money(roundCurrency(totals.net)), valueX - 8, y, { align: 'right' });
    y += 20;
  }

  // Footer on every page
  const pageCount = doc.internal.getNumberOfPages();
  for (let p = 1; p <= pageCount; p++) {
    doc.setPage(p);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8.5);
    doc.setTextColor(148, 163, 184);
    doc.text('RxDeliver payroll summary - gross, tax, deductions, bonus, app fees and net only', marginX, pageHeight - 28);
    doc.text(`Page ${p} of ${pageCount}`, valueX, pageHeight - 28, { align: 'right' });
  }

  const safeName = String(driverName || 'Payroll').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'Payroll';
  const fileRange = `${String(rangeStart || '').slice(0, 10)}_${String(rangeEnd || '').slice(0, 10)}`;
  await savePdfCrossPlatform(doc, `Payroll-Summary-${safeName}-${fileRange}.pdf`);
}
