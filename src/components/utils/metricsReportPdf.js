import { jsPDF } from 'jspdf';
import { statHolidayName } from './albertaStatHolidays';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const num = (value) => Number(value || 0).toLocaleString('en-CA');

const storeMonthRow = (rawMetrics, month, store) => {
  const rows = rawMetrics?.storeDataByMonth?.[month] || [];
  return rows.find((row) => row.storeId === store.id || row.abbreviation === store.abbreviation) || null;
};

// Normalised counts for one month or day row. After Hrs is split into pickups (P)
// and patient deliveries (D).
// Owner rule Dec 10 2026: the inter-store pickups (ISP) and drop-offs (ISD) are
// sectioned out of the completed figure and shown as their own column, so Total
// still counts every finished stop exactly once.
// OWNER REPORT (Dec 11 2026, SM Nov 9/12/26 and LR Nov 14 one completed short):
// returns were being taken off completed a SECOND time. The backend's completed
// counter already excludes returns (isCountableCompletedDelivery requires
// !isReturnDelivery) and counts them in their own returned counter, so the old
// `- returned` made every store-day with a return print one fewer, and every
// month card and year total short by that store's return count. Only the
// inter-store transfers are still sectioned out here; returns ride in their own
// column and Total adds them back once.
const counts = (row) => {
  const returned = Number(row?.returned || 0);
  const afterHours = Number(row?.afterHours || 0);
  const deliveries = Number(row?.afterHoursDeliveries || 0);
  const pickups = row?.afterHoursPickups != null ? Number(row.afterHoursPickups) : Math.max(0, afterHours - deliveries);
  const isPickups = Number(row?.interstorePickups || 0);
  const isDropoffs = Number(row?.interstoreDropoffs || 0);
  const interstore = isPickups + isDropoffs;
  const completed = Math.max(0, Number(row?.completed || 0) - interstore);
  const failed = Number(row?.failed || 0);
  return {
    completed, failed, returned, afterHours, pickups, deliveries, isPickups, isDropoffs, interstore,
    total: completed + failed + returned + afterHours + interstore
  };
};

const monthCounts = (rawMetrics, month, store) => counts(storeMonthRow(rawMetrics, month, store));

const dayRows = (rawMetrics, month, store) => (rawMetrics?.dailyStoreData?.[month]?.[store.id] || []).
slice().
sort((a, b) => (a.day || 0) - (b.day || 0));

// Owner rule Dec 9 2026: every day of a reported month gets a row, including days
// with no deliveries, so a month reads continuously instead of jumping 2, 3, 7.
// A month the store did not work at all still gets no card. The month in progress
// stops at today, since the rest of it has not happened yet.
const daysInMonth = (year, month) => new Date(year, month, 0).getDate();
// Owner request Dec 9 2026: Saturdays and Sundays are shaded in the daily cards.
const isWeekend = (year, month, day) => {
  const weekday = new Date(year, month - 1, day).getDay();
  return weekday === 0 || weekday === 6;
};
const fullDayRows = (rawMetrics, year, month, store) => {
  const byDay = new Map(dayRows(rawMetrics, month, store).map((entry) => [Number(entry.day), entry]));
  const today = new Date();
  const inProgress = today.getFullYear() === year && today.getMonth() + 1 === month;
  const lastDay = inProgress ? Math.min(today.getDate(), daysInMonth(year, month)) : daysInMonth(year, month);
  const rows = [];
  for (let day = 1; day <= lastDay; day += 1) {
    rows.push({ day, weekend: isWeekend(year, month, day), holiday: statHolidayName(year, month, day), ...counts(byDay.get(day) || null) });
  }
  return rows;
};

const addTotals = (list) => list.reduce((acc, item) => ({
  completed: acc.completed + item.completed,
  failed: acc.failed + item.failed,
  returned: acc.returned + item.returned,
  afterHours: acc.afterHours + item.afterHours,
  pickups: acc.pickups + item.pickups,
  deliveries: acc.deliveries + item.deliveries,
  isPickups: acc.isPickups + (item.isPickups || 0),
  isDropoffs: acc.isDropoffs + (item.isDropoffs || 0),
  interstore: acc.interstore + (item.interstore || 0),
  total: acc.total + item.total
}), { completed: 0, failed: 0, returned: 0, afterHours: 0, pickups: 0, deliveries: 0, isPickups: 0, isDropoffs: 0, interstore: 0, total: 0 });

const INK = [15, 23, 42];
const MUTED = [100, 116, 139];
const GRID = [203, 213, 225];
const HEAD_FILL = [241, 245, 249];
const TOTAL_FILL = [248, 250, 252];
const CARD_LINE = [226, 232, 240];
const WEEKEND_FILL = [226, 232, 240];
// Owner request Dec 9 2026: stat holidays get a blue row so they read apart from
// the grey weekends.
const HOLIDAY_FILL = [219, 234, 254];

// Owner rule Dec 9 2026: a zero prints as an empty cell, so the pack reads as
// activity rather than a wall of noughts. The P/D pair stays paired while either
// side has a count.
const blankZero = (value) => Number(value || 0) === 0 ? '' : num(value);
// A pickups/drop-offs pair prints as "P/D" and stays blank only when both sides
// are zero, so the two halves always read together.
const pairCell = (left, right) => Number(left || 0) === 0 && Number(right || 0) === 0 ? '' : `${num(left)}/${num(right)}`;
// OWNER REQUEST (Dec 11 2026): the Inter-Store pair now sits directly after
// Completed, so every table reads Completed, ISP/ISD, Failed, Returns, AH, Total.
const cells = (label, c) => [
  label,
  blankZero(c.completed),
  pairCell(c.isPickups, c.isDropoffs),
  blankZero(c.failed),
  blankZero(c.returned),
  pairCell(c.pickups, c.deliveries),
  blankZero(c.total)
];

/**
 * Statistics PDF for the Admin Metrics Share button (owner Dec 9 2026). Same look as
 * the printed Sherwood Park pack: dark title rule, grey header cells, bordered cards
 * two to a row. Drawn straight into jsPDF as vector text (sharp, selectable, small),
 * not screenshotted. Every table carries a Total column and After Hrs (P/D).
 * Synchronous, but kept async-compatible for the caller.
 */
export const buildMetricsReportPdf = async ({ year, stores = [], rawMetrics, month = null, cityName = '' }) => {
  const doc = new jsPDF({ unit: 'pt', format: 'letter' });
  const pageW = doc.internal.pageSize.getWidth();
  const pageH = doc.internal.pageSize.getHeight();
  const margin = 32;
  const usable = pageW - margin * 2;
  const gap = 10;
  const cardW = (usable - gap) / 2;
  const dayCardW = (usable - gap * 2) / 3;
  let y = margin;

  const setInk = () => doc.setTextColor(...INK);

  const newPage = () => {
    doc.addPage();
    y = margin;
  };

  const heading = (text, size = 13) => {
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(size);
    setInk();
    doc.text(text, margin, y);
    y += 4;
    doc.setDrawColor(...INK);
    doc.setLineWidth(1.6);
    doc.line(margin, y, margin + usable, y);
    y += 10;
  };

  /**
   * Draws a table at (x, top) in width w. First column left aligned, the rest right
   * aligned, last row bold when `totalRow`. Returns the bottom y. When `dryRun` it
   * only measures.
   */
  const table = ({ x, top, w, head, rows, fontSize, rowH, firstColW, shadeRows = [], dryRun = false }) => {
    const rest = (w - firstColW) / (head.length - 1);
    const colX = (index) => index === 0 ? x : x + firstColW + rest * (index - 1);
    const colW = (index) => index === 0 ? firstColW : rest;
    let cy = top;
    const drawRow = (values, kind, shade = false) => {
      if (!dryRun) {
        if (kind === 'body' && shade) {
          doc.setFillColor(...shade);
          doc.rect(x, cy, w, rowH, 'F');
        }
        if (kind === 'head') {
          doc.setFillColor(...HEAD_FILL);
          doc.rect(x, cy, w, rowH, 'F');
        } else if (kind === 'total') {
          doc.setFillColor(...TOTAL_FILL);
          doc.rect(x, cy, w, rowH, 'F');
        }
        doc.setDrawColor(...GRID);
        doc.setLineWidth(0.5);
        doc.rect(x, cy, w, rowH);
        doc.setFont('helvetica', kind === 'body' ? 'normal' : 'bold');
        doc.setFontSize(fontSize);
        setInk();
        values.forEach((value, index) => {
          if (index > 0) doc.line(colX(index), cy, colX(index), cy + rowH);
          const ty = cy + rowH / 2 + fontSize * 0.35;
          // Owner rule Dec 9 2026: headers and values are centred in every table.
          doc.text(String(value), colX(index) + colW(index) / 2, ty, { align: 'center' });
        });
      }
      cy += rowH;
    };
    drawRow(head, 'head');
    rows.forEach((values, index) => drawRow(values, index === rows.length - 1 && rows.totalRow ? 'total' : 'body', shadeRows[index]));
    return cy;
  };

  const longHead = ['Month', 'Completed', 'ISP/ISD (P/D)', 'Failed', 'Returns', 'AH (P/D)', 'Total'];
  // The card and daily tables are narrow, so their headers drop the spaces and
  // brackets that would collide at 7-8pt.
  const shortHead = (first) => [first, 'Comp', 'IS(P/D)', 'Fail', 'Ret', 'AH(P/D)', 'Total'];

  const withTotal = (rows) => {
    rows.totalRow = true;
    return rows;
  };

  // Cards: bordered box, bold title, table inside. Returns the card height so a
  // pair can share a baseline.
  const cardHeight = (rowCount, rowH) => 6 + 12 + rowH * (rowCount + 1) + 6;
  const drawCard = ({ x, top, w, title, head, rows, fontSize, rowH, firstColW, height, shadeRows }) => {
    doc.setDrawColor(...CARD_LINE);
    doc.setLineWidth(0.8);
    doc.roundedRect(x, top, w, height, 4, 4);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10);
    setInk();
    doc.text(title, x + 8, top + 15);
    table({ x: x + 8, top: top + 20, w: w - 16, head, rows, fontSize, rowH, firstColW, shadeRows });
  };

  const monthList = month ? [month] : Array.from({ length: 12 }, (_, index) => index + 1);
  const scopeNames = stores.map((store) => `${store.name} (${store.abbreviation})`).join(' and ');
  const today = new Date().toLocaleDateString('en-CA', { day: 'numeric', month: 'long', year: 'numeric' });

  // Page 1: title, totals, month by month
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(21);
  setInk();
  doc.text(`${cityName ? cityName + ' ' : ''}${year} delivery statistics`, margin, y + 14);
  y += 24;
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.setTextColor(...MUTED);
  doc.text(`${scopeNames}${month ? ' - ' + MONTHS[month - 1] : ''} - generated ${today} - completed excludes returns and inter-store transfers`, margin, y + 4);
  y += 20;

  heading(month ? `${MONTHS[month - 1]} ${year} totals` : `${year} totals`);
  const storeTotals = stores.map((store) => ({ store, c: addTotals(monthList.map((m) => monthCounts(rawMetrics, m, store))) }));
  const totalRows = storeTotals.map(({ store, c }) => cells(`${store.name} (${store.abbreviation})`, c));
  if (stores.length > 1) totalRows.push(cells('All stores', addTotals(storeTotals.map((entry) => entry.c))));
  if (stores.length > 1) totalRows.totalRow = true;
  y = table({
    x: margin, top: y, w: usable, head: ['Store', 'Completed', 'ISP/ISD (P/D)', 'Failed', 'Returns', 'After Hrs (P/D)', 'Total'],
    rows: totalRows, fontSize: 9, rowH: 18, firstColW: usable - 6 * 68
  }) + 14;

  if (monthList.length > 1) {
    heading('Month by month');
    const rowH = 16;
    const cardsHeight = cardHeight(monthList.length + 1, rowH);
    for (let i = 0; i < stores.length; i += 2) {
      if (y + cardsHeight > pageH - margin) newPage();
      stores.slice(i, i + 2).forEach((store, offset) => {
        const rows = monthList.map((m) => cells(MONTHS[m - 1], monthCounts(rawMetrics, m, store)));
        rows.push(cells('Total', addTotals(monthList.map((m) => monthCounts(rawMetrics, m, store)))));
        drawCard({
          x: margin + offset * (cardW + gap), top: y, w: cardW, title: `${store.name} (${store.abbreviation}) - monthly ${year}`,
          head: shortHead('Month'), rows: withTotal(rows), fontSize: 8.2, rowH, firstColW: 44, height: cardsHeight
        });
      });
      y += cardsHeight + gap;
    }
  }

  // Daily cards: two to a row, rows share the tallest card's height
  const dayCards = [];
  stores.forEach((store) => {
    monthList.forEach((m) => {
      const days = fullDayRows(rawMetrics, year, m, store);
      if (!days.some((day) => day.total > 0)) return;
      const rows = days.map((day) => cells(String(day.day), day));
      // Holiday blue wins over weekend grey when the two ever coincide.
      const shadeRows = days.map((day) => (day.holiday ? HOLIDAY_FILL : day.weekend ? WEEKEND_FILL : null));
      rows.push(cells('Total', addTotals(days)));
      shadeRows.push(null);
      dayCards.push({ title: `${store.abbreviation} - ${MONTHS[m - 1]} ${year} (daily)`, rows: withTotal(rows), shadeRows });
    });
  });

  if (dayCards.length) {
    const dayRowH = 8.6;
    const dayFont = 5.7;
    newPage();
    heading('Daily breakdown');
    for (let i = 0; i < dayCards.length; i += 3) {
      const trio = dayCards.slice(i, i + 3);
      const tallest = Math.max(...trio.map((card) => cardHeight(card.rows.length, dayRowH)));
      if (y + tallest > pageH - margin - 20) newPage();
      trio.forEach((card, offset) => {
        drawCard({
          x: margin + offset * (dayCardW + gap), top: y, w: dayCardW, title: card.title,
          head: shortHead('Day'), rows: card.rows, fontSize: dayFont, rowH: dayRowH, firstColW: 26, height: tallest, shadeRows: card.shadeRows
        });
      });
      y += tallest + gap;
    }
  }

  // OWNER REQUEST (Dec 9 2026): break the note onto its own lines at Completed,
  // ISP/ISD, Failed, Returns, AH (P/D) and Total, leaving the housekeeping sentences on one
  // last line. The owner's wording is kept exactly as he wrote it.
  const noteParts = [
    'Completed: Counts successfully delivered patient deliveries, NOT the inter-store pickups or drop-offs.',
    'ISP/ISD(P/D): Are the completed Inter-Store Pickups (ISP) / Inter-Store Drop-Offs (ISD), read from the delivery ID and counted outside the completed figure.',
    'Failed: Counts failed patient deliveries.',
    'Returns: Are patient deliveries returned to the store after an unsuccessfull delivery.',
    'AH(P/D): Are the After-Hours Pickups / After-Hours patient deliveries, counted outside the completed figure for drivers being called back more then an hour after they have already left the store or on a non regular delivery day.',
    'Total: The Completed + ISP/ISD + Failed + Returns + AH.',
    'A blank cell is zero. Shaded rows are Saturdays and Sundays. Blue rows are Stat Holidays.',
  ];
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.5);
  doc.setTextColor(...MUTED);
  const noteLines = noteParts.flatMap((part) => doc.splitTextToSize(part, usable));
  if (y + noteLines.length * 9 > pageH - margin) newPage();
  doc.text(noteLines, margin, y + 8);

  return doc;
};

export default buildMetricsReportPdf;
