import { jsPDF } from 'jspdf';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const num = (value) => Number(value || 0).toLocaleString('en-CA');

const storeMonthRow = (rawMetrics, month, store) => {
  const rows = rawMetrics?.storeDataByMonth?.[month] || [];
  return rows.find((row) => row.storeId === store.id || row.abbreviation === store.abbreviation) || null;
};

const storeMonthCounts = (rawMetrics, month, store) => {
  const row = storeMonthRow(rawMetrics, month, store);
  const returned = Number(row?.returned || 0);
  const completed = Math.max(0, Number(row?.completed || 0) - returned);
  return { completed, failed: Number(row?.failed || 0), returned, afterHours: Number(row?.afterHours || 0) };
};

const storeDayRows = (rawMetrics, month, store) => {
  const rows = rawMetrics?.dailyStoreData?.[month]?.[store.id] || [];
  return rows.slice().sort((a, b) => (a.day || 0) - (b.day || 0));
};

/**
 * Statistics PDF for Admin Metrics share (owner request Dec 9 2026).
 * Mirrors the printed Sherwood Park report: totals, month by month per store and a
 * daily breakdown per store per month, scoped to whatever the page is showing.
 */
export const buildMetricsReportPdf = ({ year, stores = [], rawMetrics, month = null, cityName = '' }) => {
  const doc = new jsPDF({ unit: 'pt', format: 'letter' });
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 36;
  const usable = pageWidth - margin * 2;
  let y = margin;

  const ensureSpace = (needed) => {
    if (y + needed > pageHeight - margin) {
      doc.addPage();
      y = margin;
    }
  };

  const heading = (text) => {
    ensureSpace(30);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(11);
    doc.text(text, margin, y);
    y += 4;
    doc.setDrawColor(15, 23, 42);
    doc.setLineWidth(1.2);
    doc.line(margin, y, margin + usable, y);
    y += 12;
  };

  // columns: [{ label, width, align }]
  const table = (columns, rows, options = {}) => {
    const rowHeight = options.rowHeight || 15;
    const fontSize = options.fontSize || 8;
    ensureSpace(rowHeight * Math.min(rows.length + 1, 6));
    const drawHeader = () => {
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(fontSize);
      doc.setFillColor(241, 245, 249);
      doc.rect(margin, y - rowHeight + 4, usable, rowHeight, 'F');
      let x = margin;
      columns.forEach((col) => {
        const text = col.label;
        if (col.align === 'left') doc.text(text, x + 4, y);
        else doc.text(text, x + col.width - 4, y, { align: 'right' });
        x += col.width;
      });
      doc.setDrawColor(203, 213, 225);
      doc.setLineWidth(0.6);
      doc.rect(margin, y - rowHeight + 4, usable, rowHeight);
      y += rowHeight;
    };
    drawHeader();
    rows.forEach((row) => {
      if (y + rowHeight > pageHeight - margin) {
        doc.addPage();
        y = margin;
        drawHeader();
      }
      doc.setFont('helvetica', row.bold ? 'bold' : 'normal');
      doc.setFontSize(fontSize);
      if (row.bold) {
        doc.setFillColor(248, 250, 252);
        doc.rect(margin, y - rowHeight + 4, usable, rowHeight, 'F');
      }
      let x = margin;
      row.cells.forEach((cell, index) => {
        const col = columns[index];
        if (col.align === 'left') doc.text(String(cell), x + 4, y);
        else doc.text(String(cell), x + col.width - 4, y, { align: 'right' });
        x += col.width;
      });
      doc.setDrawColor(226, 232, 240);
      doc.setLineWidth(0.5);
      doc.rect(margin, y - rowHeight + 4, usable, rowHeight);
      y += rowHeight;
    });
    y += 10;
  };

  const labelWidth = usable - 4 * 70;
  const statusColumns = [
    { label: 'Store', width: labelWidth, align: 'left' },
    { label: 'Completed', width: 70, align: 'right' },
    { label: 'Failed', width: 70, align: 'right' },
    { label: 'Returns', width: 70, align: 'right' },
    { label: 'After Hrs', width: 70, align: 'right' }
  ];

  const scopeLabel = stores.length === 1 ? stores[0].name : `${stores.length} stores`;
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(18);
  doc.text(`Delivery statistics ${year}`, margin, y + 4);
  y += 20;
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.setTextColor(100, 116, 139);
  doc.text(
    `${cityName ? cityName + ' - ' : ''}${stores.map((store) => `${store.name} (${store.abbreviation})`).join(', ') || scopeLabel}${month ? ` - ${MONTHS[month - 1]}` : ' - full year'}`,
    margin,
    y
  );
  doc.text('Completed excludes returns. After Hours Pickups sit outside the completed figure.', margin, y + 11);
  doc.setTextColor(15, 23, 42);
  y += 28;

  heading(month ? `${MONTHS[month - 1]} ${year} totals` : `${year} totals`);
  const totalRows = stores.map((store) => {
    const months = month ? [month] : Array.from({ length: 12 }, (_, index) => index + 1);
    const sum = months.reduce((acc, m) => {
      const counts = storeMonthCounts(rawMetrics, m, store);
      acc.completed += counts.completed;
      acc.failed += counts.failed;
      acc.returned += counts.returned;
      acc.afterHours += counts.afterHours;
      return acc;
    }, { completed: 0, failed: 0, returned: 0, afterHours: 0 });
    return { cells: [`${store.name} (${store.abbreviation})`, num(sum.completed), num(sum.failed), num(sum.returned), num(sum.afterHours)] };
  });
  if (stores.length > 1) {
    const grand = totalRows.reduce((acc, row) => {
      ['completed', 'failed', 'returned', 'afterHours'].forEach((key, index) => {
        acc[index] += Number(String(row.cells[index + 1]).replace(/,/g, '')) || 0;
      });
      return acc;
    }, [0, 0, 0, 0]);
    totalRows.push({ bold: true, cells: ['Both stores', num(grand[0]), num(grand[1]), num(grand[2]), num(grand[3])] });
  }
  table(statusColumns, totalRows);

  const monthList = month ? [month] : Array.from({ length: 12 }, (_, index) => index + 1);
  if (monthList.length > 1) {
    heading('Month by month');
    stores.forEach((store) => {
      ensureSpace(24);
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(9);
      doc.text(`${store.name} (${store.abbreviation})`, margin, y);
      y += 6;
      const rows = monthList.map((m) => {
        const counts = storeMonthCounts(rawMetrics, m, store);
        return { cells: [MONTHS[m - 1], num(counts.completed), num(counts.failed), num(counts.returned), num(counts.afterHours)] };
      });
      const sum = monthList.reduce((acc, m) => {
        const counts = storeMonthCounts(rawMetrics, m, store);
        acc.completed += counts.completed;
        acc.failed += counts.failed;
        acc.returned += counts.returned;
        acc.afterHours += counts.afterHours;
        return acc;
      }, { completed: 0, failed: 0, returned: 0, afterHours: 0 });
      rows.push({ bold: true, cells: ['Total', num(sum.completed), num(sum.failed), num(sum.returned), num(sum.afterHours)] });
      table(statusColumns, rows);
    });
  }

  heading('Daily breakdown');
  const dayColumns = [
    { label: 'Day', width: labelWidth, align: 'left' },
    { label: 'Completed', width: 70, align: 'right' },
    { label: 'Failed', width: 70, align: 'right' },
    { label: 'Returns', width: 70, align: 'right' },
    { label: 'After Hrs', width: 70, align: 'right' }
  ];
  stores.forEach((store) => {
    monthList.forEach((m) => {
      const days = storeDayRows(rawMetrics, m, store).filter((row) => (row.completed || 0) + (row.failed || 0) + (row.returned || 0) + (row.afterHours || 0) > 0);
      if (!days.length) return;
      ensureSpace(40);
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(9);
      doc.text(`${store.abbreviation} - ${MONTHS[m - 1]} ${year}`, margin, y);
      y += 6;
      const rows = days.map((row) => {
        const returned = Number(row.returned || 0);
        return {
          cells: [
            `Day ${row.day}`,
            num(Math.max(0, Number(row.completed || 0) - returned)),
            num(row.failed),
            num(returned),
            num(row.afterHours)
          ]
        };
      });
      const totals = days.reduce((acc, row) => {
        const returned = Number(row.returned || 0);
        acc.completed += Math.max(0, Number(row.completed || 0) - returned);
        acc.failed += Number(row.failed || 0);
        acc.returned += returned;
        acc.afterHours += Number(row.afterHours || 0);
        return acc;
      }, { completed: 0, failed: 0, returned: 0, afterHours: 0 });
      rows.push({ bold: true, cells: ['Total', num(totals.completed), num(totals.failed), num(totals.returned), num(totals.afterHours)] });
      table(dayColumns, rows, { rowHeight: 13, fontSize: 7.5 });
    });
  });

  return doc;
};

export default buildMetricsReportPdf;
