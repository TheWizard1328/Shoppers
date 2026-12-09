import { jsPDF } from 'jspdf';
import html2canvas from 'html2canvas';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const num = (value) => Number(value || 0).toLocaleString('en-CA');

const storeMonthRow = (rawMetrics, month, store) => {
  const rows = rawMetrics?.storeDataByMonth?.[month] || [];
  return rows.find((row) => row.storeId === store.id || row.abbreviation === store.abbreviation) || null;
};

const counts = (row) => {
  const returned = Number(row?.returned || 0);
  const afterHours = Number(row?.afterHours || 0);
  const pickups = row?.afterHoursPickups != null ? Number(row.afterHoursPickups) : afterHours;
  const deliveries = Number(row?.afterHoursDeliveries || 0);
  const completed = Math.max(0, Number(row?.completed || 0) - returned);
  const failed = Number(row?.failed || 0);
  return { completed, failed, returned, afterHours, pickups, deliveries, total: completed + failed + returned + afterHours };
};

const monthCounts = (rawMetrics, month, store) => counts(storeMonthRow(rawMetrics, month, store));

const dayRows = (rawMetrics, month, store) => (rawMetrics?.dailyStoreData?.[month]?.[store.id] || []).
slice().
sort((a, b) => (a.day || 0) - (b.day || 0));

const addTotals = (list) => list.reduce((acc, item) => ({
  completed: acc.completed + item.completed,
  failed: acc.failed + item.failed,
  returned: acc.returned + item.returned,
  afterHours: acc.afterHours + item.afterHours,
  pickups: acc.pickups + item.pickups,
  deliveries: acc.deliveries + item.deliveries,
  total: acc.total + item.total
}), { completed: 0, failed: 0, returned: 0, afterHours: 0, pickups: 0, deliveries: 0, total: 0 });

const cellRow = (label, c, bold = false) => `<tr${bold ? ' class="tot"' : ''}><td>${label}</td><td>${num(c.completed)}</td><td>${num(c.failed)}</td><td>${num(c.returned)}</td><td>${num(c.pickups)}/${num(c.deliveries)}</td><td>${num(c.total)}</td></tr>`;

const tableHead = '<thead><tr><th>Completed</th><th>Failed</th><th>Returns</th><th>After Hrs (P/D)</th><th>Total</th></tr></thead>';

const STYLE = `
<style>
.rpt { width: 900px; background:#fff; font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif; color:#0f172a; }
.rpt h1 { font-size:22px; margin:0 0 3px; font-weight:700; }
.rpt .sub { color:#64748b; font-size:11px; line-height:1.45; margin-bottom:4px; }
.rpt h2 { font-size:13px; margin:14px 0 6px; padding-bottom:3px; border-bottom:2px solid #0f172a; }
.rpt h3 { font-size:11px; margin:0 0 4px; font-weight:600; }
.rpt table { width:100%; border-collapse:collapse; font-size:10px; }
.rpt th, .rpt td { border:1px solid #cbd5e1; padding:3px 6px; text-align:right; }
.rpt th { background:#f1f5f9; font-weight:600; }
.rpt td:first-child, .rpt th:first-child { text-align:left; }
.rpt tr.tot td { font-weight:700; background:#f8fafc; }
.rpt .grid { display:grid; grid-template-columns:1fr 1fr; gap:10px; }
.rpt .card { border:1px solid #e2e8f0; border-radius:6px; padding:7px 8px; }
.rpt .day table { font-size:9px; }
.rpt .day th, .rpt .day td { padding:2px 5px; }
</style>`;

const buildBlocks = ({ year, stores, rawMetrics, month, cityName }) => {
  const monthList = month ? [month] : Array.from({ length: 12 }, (_, index) => index + 1);
  const blocks = [];

  const scopeNames = stores.map((store) => `${store.name} (${store.abbreviation})`).join(', ');
  blocks.push(`<div class="rpt">${STYLE}
    <h1>Delivery statistics ${year}</h1>
    <div class="sub">${cityName ? cityName + ' - ' : ''}${scopeNames}${month ? ` - ${MONTHS[month - 1]}` : ' - full year'}</div>
    <div class="sub">Completed excludes returns. After Hrs (P/D) is after-hours pickups / after-hours patient deliveries, counted outside completed.</div>
  </div>`);

  const totalRows = stores.map((store) => {
    const c = addTotals(monthList.map((m) => monthCounts(rawMetrics, m, store)));
    return cellRow(`${store.name} (${store.abbreviation})`, c);
  });
  if (stores.length > 1) {
    totalRows.push(cellRow('Both stores', addTotals(stores.map((store) => addTotals(monthList.map((m) => monthCounts(rawMetrics, m, store))))), true));
  }
  blocks.push(`<div class="rpt">${STYLE}<h2>${month ? `${MONTHS[month - 1]} ${year} totals` : `${year} totals`}</h2>
    <table><thead><tr><th>Store</th>${tableHead.replace('<thead><tr>', '').replace('</tr></thead>', '')}</tr></thead><tbody>${totalRows.join('')}</tbody></table>
  </div>`);

  if (monthList.length > 1) {
    stores.forEach((store) => {
      const rows = monthList.map((m) => cellRow(MONTHS[m - 1], monthCounts(rawMetrics, m, store)));
      rows.push(cellRow('Total', addTotals(monthList.map((m) => monthCounts(rawMetrics, m, store))), true));
      blocks.push(`<div class="rpt">${STYLE}<h2>Month by month - ${store.name} (${store.abbreviation})</h2>
        <table><thead><tr><th>Month</th>${tableHead.replace('<thead><tr>', '').replace('</tr></thead>', '')}</tr></thead><tbody>${rows.join('')}</tbody></table>
      </div>`);
    });
  }

  const dayCards = [];
  stores.forEach((store) => {
    monthList.forEach((m) => {
      const days = dayRows(rawMetrics, m, store).map((row) => ({ row, c: counts(row) })).
      filter((entry) => entry.c.total > 0);
      if (!days.length) return;
      const rows = days.map((entry) => cellRow(`Day ${entry.row.day}`, entry.c));
      rows.push(cellRow('Total', addTotals(days.map((entry) => entry.c)), true));
      dayCards.push(`<div class="card day"><h3>${store.abbreviation} - ${MONTHS[m - 1]} ${year}</h3>
        <table><thead><tr><th>Day</th>${tableHead.replace('<thead><tr>', '').replace('</tr></thead>', '')}</tr></thead><tbody>${rows.join('')}</tbody></table>
      </div>`);
    });
  });
  for (let i = 0; i < dayCards.length; i += 2) {
    blocks.push(`<div class="rpt">${STYLE}${i === 0 ? '<h2>Daily breakdown</h2>' : ''}<div class="grid">${dayCards.slice(i, i + 2).join('')}</div></div>`);
  }

  return blocks;
};

/**
 * Statistics PDF for Admin Metrics share (owner Dec 9 2026). Renders the same
 * styled report as the printed pack (totals, month by month, daily breakdown, with
 * a Total column and After Hrs (P/D)) and paginates it into a jsPDF document.
 */
export const buildMetricsReportPdf = async ({ year, stores = [], rawMetrics, month = null, cityName = '' }) => {
  const doc = new jsPDF({ unit: 'pt', format: 'letter' });
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 30;
  const contentWidth = pageWidth - margin * 2;
  let y = margin;

  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;left:-10000px;top:0;width:900px;background:#ffffff;z-index:-1;';
  document.body.appendChild(host);

  try {
    const blocks = buildBlocks({ year, stores, rawMetrics, month, cityName });
    for (const html of blocks) {
      host.innerHTML = html;
      const canvas = await html2canvas(host, { backgroundColor: '#ffffff', scale: 1.6, logging: false });
      if (!canvas.width) continue;
      const height = canvas.height * (contentWidth / canvas.width);
      if (y + height > pageHeight - margin && y > margin) {
        doc.addPage();
        y = margin;
      }
      doc.addImage(canvas.toDataURL('image/jpeg', 0.82), 'JPEG', margin, y, contentWidth, height);
      y += height + 10;
    }
  } finally {
    document.body.removeChild(host);
  }

  return doc;
};

export default buildMetricsReportPdf;
