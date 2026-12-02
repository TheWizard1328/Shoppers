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
 *      Gross · Tax · Deductions · App Fees · Net
 * No bonuses (never added, never subtracted), no notes, no delivery counts, no
 * graphs. Net here is exactly what was earned that period plus tax, minus
 * deductions, plus app fees:
 *      net = gross + tax - deductions + appFees
 *
 * Field convention (owner-confirmed, w4 Dec 2 2026): Payroll.net_pay stores the
 * period GROSS (the UI Gross row, i.e. grandTotal) and Payroll.gross_pay stores
 * the amount to be paid INCLUDING bonus. So the bonus-free summary must read
 * net_pay as Gross and recompute the net without bonus_pay — never gross_pay,
 * which would bake the bonus in.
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
  // Bonus is deliberately absent: this summary shows what was earned, nothing else.
  const net = roundCurrency(gross + tax - deductions + appFees);
  return { gross, tax, deductions, appFees, net };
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

/**
 * Build and open the summary PDF.
 *
 * @param {Object}   params
 * @param {Array}    params.records     Payroll records already filtered to the range
 * @param {string}   params.driverName  Name printed in the header
 * @param {string}   params.rangeStart  YYYY-MM-DD
 * @param {string}   params.rangeEnd    YYYY-MM-DD
 * @param {boolean}  [params.groupByDriver] When true (admin "all drivers"), each
 *                                      driver gets a heading block of their own.
 */
export async function exportPayrollSummaryRangePdf({ records = [], driverName = 'Driver', rangeStart, rangeEnd, groupByDriver = false }) {
  const rows = (Array.isArray(records) ? records : [])
    .filter((r) => r && r.pay_period_start && r.pay_period_end)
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
    // App fees are ADDED to the pay (owner formula: gross + tax - deductions +
    // app fees), so they print as a positive figure - a minus sign here would
    // contradict the Net below it.
    if (!isZeroAmount(values.appFees)) line('App Fees', money(values.appFees));

    doc.setDrawColor(203, 213, 225);
    doc.setLineWidth(0.6);
    doc.line(marginX + 8, y - 10, valueX - 8, y - 10);
    y += 2;
    line('Net', money(values.net), { bold: true });

    y += 14;
  };

  header();

  if (groupByDriver) {
    const byDriver = new Map();
    rows.forEach((r) => {
      const key = String(r.driver_id || 'unknown');
      if (!byDriver.has(key)) byDriver.set(key, []);
      byDriver.get(key).push(r);
    });
    [...byDriver.entries()]
      .map(([key, list]) => ({ key, list, name: list[0]?.driver_name || list[0]?.driver_user_name || 'Driver' }))
      .sort((a, b) => String(a.name).localeCompare(String(b.name)))
      .forEach((group, index) => {
        if (index > 0) {
          ensureSpace(46);
          y += 6;
        }
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(12.5);
        doc.setTextColor(15, 23, 42);
        doc.text(group.name, marginX, y);
        y += 20;
        group.list.forEach(drawSection);
      });
  } else {
    rows.forEach(drawSection);
  }

  // Grand total across every section — only when more than one period is printed.
  if (rows.length > 1 && !groupByDriver) {
    const totals = rows.reduce((acc, r) => {
      const v = summaryValuesForRecord(r);
      acc.gross += v.gross; acc.tax += v.tax; acc.deductions += v.deductions; acc.appFees += v.appFees; acc.net += v.net;
      return acc;
    }, { gross: 0, tax: 0, deductions: 0, appFees: 0, net: 0 });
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
    doc.text('RxDeliver payroll summary - gross, tax, deductions, app fees and net only', marginX, pageHeight - 28);
    doc.text(`Page ${p} of ${pageCount}`, valueX, pageHeight - 28, { align: 'right' });
  }

  const safeName = String(driverName || 'Payroll').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'Payroll';
  const fileRange = `${String(rangeStart || '').slice(0, 10)}_${String(rangeEnd || '').slice(0, 10)}`;
  await savePdfCrossPlatform(doc, `Payroll-Summary-${safeName}-${fileRange}.pdf`);
}
