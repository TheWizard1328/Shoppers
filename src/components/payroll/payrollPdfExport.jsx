import { jsPDF } from 'jspdf';
import { toast } from 'sonner';
import { getPeriodNetAmount, sumDeductionAmounts } from './payrollSummaryCalculations';
import { edmontonTodayKey } from '@/components/utils/albertaTime';

/**
 * Save a jsPDF document and OPEN it: APK → save to Downloads + launch the
 * device viewer; mobile browser/PWA → open in the browser's PDF viewer;
 * desktop → standard save-to-file window.
 *
 * Why: jsPDF's doc.save() triggers an <a download> click on a blob: URL.
 * That works fine in a desktop browser, but Android's WebView download
 * listener (used by the APK) only accepts http/https URIs and rejects
 * blob: URIs outright — the driver sees "Download failed to start: Can
 * only download HTTP/HTTPS URIs: blob:...". navigator.share() with a
 * File object bypasses the download listener entirely (it's a share
 * intent, not a browser download), so it works reliably in the APK
 * WebView and in mobile browsers. Desktop/browsers without file-share
 * support keep using the normal blob download.
 */
// Exported so the separate summary-range PDF reuses the exact same APK / PWA /
// desktop save path (see payrollSummaryRangePdf.jsx). No behaviour change here.
export async function savePdfCrossPlatform(doc, filename) {
  // ── APK path (native Android shell) ─────────────────────────────────────
  // Capacitor's WebView has NO navigator.share (so the Web Share fallback
  // below never runs there) and its DownloadManager rejects blob: URIs —
  // which is exactly the "Can only download HTTP/HTTPS URIs: blob:..."
  // error drivers saw. The APK exposes window.AndroidNative.saveBase64File
  // (MainActivity.java), which writes the file straight into the device's
  // Downloads folder via MediaStore — no download listener involved.
  if (typeof window !== 'undefined' && window.AndroidNative) {
    // Old APK (pre-320) has the AndroidNative bridge but no saveBase64File.
    // Blob download is guaranteed broken in the APK, so say so instead of
    // failing silently with the confusing DownloadManager error.
    if (typeof window.AndroidNative.saveBase64File !== 'function') {
      toast.error('Please update the RxDeliver app — this version cannot save PDFs.');
      return;
    }

    try {
      const blob = doc.output('blob');
      const base64 = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => {
          try { resolve(String(reader.result).split(',')[1] || ''); }
          catch (e) { reject(e); }
        };
        reader.onerror = reject;
        reader.readAsDataURL(blob);
      });

      const raw = window.AndroidNative.saveBase64File(base64, filename, 'application/pdf');
      const result = JSON.parse(raw || '{}');
      if (result.success) {
        // Save confirmed — open the PDF straight away in the device's
        // viewer app (ACTION_VIEW on the saved MediaStore URI, with a
        // read grant). No share sheet, no extra button.
        const savedUri = result.uri || '';
        if (savedUri && typeof window.AndroidNative.openSavedFile === 'function') {
          try {
            const openRaw = window.AndroidNative.openSavedFile(savedUri, 'application/pdf');
            const openRes = JSON.parse(openRaw || '{}');
            if (!openRes?.success) {
              // Saved fine — the viewer launch just failed (e.g. no PDF app).
              toast.error(`Saved to Downloads, but: ${openRes?.error || 'could not open the PDF'}`);
            }
          } catch (_) {
            toast.error('Saved to Downloads, but could not open the PDF');
          }
        } else {
          // APK predates the openSavedFile bridge — the PDF is safe in
          // Downloads; guide the user to the update that adds auto-open.
          toast('Saved to Downloads', {
            duration: 12000,
            description: 'Update the app (blue arrow in settings) to auto-open PDFs',
          });
        }
        return;
      }
      toast.error(`PDF save failed: ${result.error || 'unknown native error'}`);
      return;
    } catch (apkErr) {
      console.error('[payrollPdfExport] APK save path failed:', apkErr?.message);
      toast.error(`PDF save failed: ${apkErr?.message || 'native bridge error'}`);
      return;
    }
  }

  // ── Mobile browser / PWA path — open the PDF in the browser's built-in
  // viewer (no share sheet). The viewer itself offers save/share options.
  // UA-gated to phone/tablet browsers so Windows laptops and Surface-style
  // touch PCs keep the desktop save-window behavior.
  try {
    const isMobileUA = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
    if (isMobileUA) {
      const blob = doc.output('blob');
      const url = URL.createObjectURL(blob);
      const opened = window.open(url, '_blank');
      if (!opened) {
        // Popup blocked — anchor click fallback (usually allowed for
        // recently-activated tabs).
        const a = document.createElement('a');
        a.href = url;
        a.target = '_blank';
        a.rel = 'noopener';
        document.body.appendChild(a);
        a.click();
        a.remove();
      }
      // Give the viewer time to load the blob before freeing it.
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      return;
    }
  } catch (err) {
    console.warn('[payrollPdfExport] open-in-viewer failed, falling back to direct download:', err);
  }
  // Desktop browsers — save-to-file window
  doc.save(filename);
}

/**
 * Export payroll data to PDF
 */
export async function exportPayrollPdf({
  currentPeriod, selectedDriverId, selectedCityId, payPeriod, payrollData,
  deliveries, patients, stores, cities, currentUser,
  grandTotalAllDrivers, grandTotalTax, grandTotalDeductions, grandTotalGross,
  driverEdits, calculateAppFeeAmount, extraAppFeePercent, otherAppFeePercent, isPeriodEndOfMonth,
  driversWithDeliveries, appFeesPerDelivery
}) {
  if (!currentPeriod) return;

  const formatDate = (date) => date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  const MONTH_NAMES = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

  const start = currentPeriod.start;
  const end = currentPeriod.end;
  const year = end.getFullYear();
  const startMonth = MONTH_NAMES[start.getMonth()];
  const endMonth = MONTH_NAMES[end.getMonth()];
  const startDay = String(start.getDate()).padStart(2, '0');
  const endDay = String(end.getDate()).padStart(2, '0');

  const datePart = start.getMonth() === end.getMonth()
    ? `${year} ${startMonth} ${startDay}-${endDay}`
    : `${year} ${startMonth} ${startDay}-${endMonth} ${endDay}`;

  // Human-friendly pay-cycle label for the filename (weekly → 'Weekly', etc.)
  const CYCLE_LABELS = { weekly: 'Weekly', biweekly: 'Bi-Weekly', semimonthly: 'Semi-Monthly', monthly: 'Monthly' };
  const cycleLabel = CYCLE_LABELS[String(payPeriod || '').toLowerCase()] || 'Weekly';

  let filenameContext = '';
  if (selectedDriverId && selectedDriverId !== 'all') {
    const driver = payrollData.find((d) => d.driver.id === selectedDriverId)?.driver;
    filenameContext = driver?.user_name || driver?.full_name || 'Driver';
  } else if (driversWithDeliveries?.length === 1) {
    // 'All Drivers' selected but only one driver actually has deliveries —
    // name the file after that driver instead of the city.
    const d = driversWithDeliveries[0].driver;
    filenameContext = d?.user_name || d?.full_name || 'Driver';
  } else {
    const city = cities?.find((c) => c.id === selectedCityId);
    filenameContext = city?.name || 'All';
  }

  const filename = `${datePart}-${cycleLabel}-${filenameContext}.pdf`;
  const isSingleDriver = selectedDriverId && selectedDriverId !== 'all';

  // Helper: build store data maps
  const buildStoreDataMaps = (storeList, dates, driverFilter) => {
    const storeDataMap = {};
    const oversizedMap = {};
    dates.forEach((date) => {
      const dateKey = edmontonTodayKey(date);
      storeDataMap[dateKey] = {};
      oversizedMap[dateKey] = {};
      storeList.forEach((store) => {
        storeDataMap[dateKey][store.id] = 0;
        oversizedMap[dateKey][store.id] = 0;
      });
    });

    deliveries.forEach((d) => {
      if (!d || !d.delivery_date || !d.store_id) return;
      if (driverFilter && d.driver_id !== driverFilter) return;
      const validStatus = d.status === 'completed' || d.status === 'failed' || d.status === 'cancelled' && d.after_hours_pickup;
      if (!validStatus) return;
      if (!d.patient_id && !d.after_hours_pickup) return;
      const date = new Date(d.delivery_date + 'T00:00:00');
      if (date < currentPeriod.start || date > currentPeriod.end) return;

      if (storeDataMap[d.delivery_date]?.[d.store_id] !== undefined) {
        storeDataMap[d.delivery_date][d.store_id]++;
        if (d.oversized) oversizedMap[d.delivery_date][d.store_id]++;
      }
    });
    return { storeDataMap, oversizedMap };
  };

  // Helper: get period dates array
  const getDatesArray = () => {
    const dates = [];
    let currentDate = new Date(currentPeriod.start);
    while (currentDate <= currentPeriod.end) {
      dates.push(new Date(currentDate));
      currentDate.setDate(currentDate.getDate() + 1);
    }
    return dates;
  };

  // Helper: get active sorted stores
  const getActiveStores = (storesList) => {
    const sorted = [...storesList].sort((a, b) => (a.sort_order ?? Infinity) - (b.sort_order ?? Infinity));
    return sorted.filter((s) => s.status !== 'inactive');
  };

  // Helper: filter to stores with data
  const filterStoresToData = (activeStores, dates, storeDataMap) => {
    const withData = activeStores.filter((store) =>
      dates.some((date) => storeDataMap[edmontonTodayKey(date)]?.[store.id] > 0)
    );
    return withData.length > 0 ? withData : activeStores;
  };

  // Helper: render grid on doc
  const renderGrid = (doc, displayStores, dates, storeDataMap, oversizedMap, startY, leftMargin, dayColWidth, storeColWidth, totalColWidth, rowHeight) => {
    const gridLineEnd = leftMargin + dayColWidth + displayStores.length * storeColWidth + totalColWidth;

    doc.setFontSize(7);
    doc.setFont('helvetica', 'bold');
    doc.text('Day', leftMargin + dayColWidth / 2, startY + 4, { align: 'center' });
    displayStores.forEach((store, i) => {
      const x = leftMargin + dayColWidth + i * storeColWidth;
      const abbr = store.abbreviation || store.name?.substring(0, 2) || '??';
      doc.text(abbr, x + storeColWidth / 2, startY + 4, { align: 'center' });
    });
    doc.text('Tot', leftMargin + dayColWidth + displayStores.length * storeColWidth + totalColWidth / 2, startY + 4, { align: 'center' });

    doc.setDrawColor(100, 100, 100);
    doc.line(leftMargin, startY + rowHeight + 1, gridLineEnd, startY + rowHeight + 1);

    doc.setFont('helvetica', 'normal');
    let gridY = startY + rowHeight + 5;
    const storeTotals = {};
    displayStores.forEach((store) => { storeTotals[store.id] = 0; });
    let grandTotal = 0;

    dates.forEach((date) => {
      const dateKey = edmontonTodayKey(date);
      const dayNum = date.getDate().toString();
      const isWeekend = date.getDay() === 0 || date.getDay() === 6;

      if (isWeekend) {
        doc.setFillColor(240, 240, 240);
        doc.rect(leftMargin, gridY - 4, gridLineEnd - leftMargin, rowHeight, 'F');
      }

      doc.setFont('helvetica', 'normal');
      doc.text(dayNum, leftMargin + dayColWidth / 2, gridY, { align: 'center' });

      let dayTotal = 0;
      displayStores.forEach((store, i) => {
        const count = storeDataMap[dateKey]?.[store.id] || 0;
        const osCount = oversizedMap[dateKey]?.[store.id] || 0;
        dayTotal += count;
        storeTotals[store.id] += count;
        const x = leftMargin + dayColWidth + i * storeColWidth;
        if (count > 0) {
          const plusSigns = osCount > 0 ? '+'.repeat(osCount) : '';
          doc.text(count.toString() + plusSigns, x + storeColWidth / 2, gridY, { align: 'center' });
        }
      });

      grandTotal += dayTotal;
      doc.setFont('helvetica', 'bold');
      if (dayTotal > 0) {
        doc.text(dayTotal.toString(), leftMargin + dayColWidth + displayStores.length * storeColWidth + totalColWidth / 2, gridY, { align: 'center' });
      }
      doc.setFont('helvetica', 'normal');
      gridY += rowHeight;
    });

    // Totals row
    doc.setDrawColor(100, 100, 100);
    doc.line(leftMargin, gridY - 2, gridLineEnd, gridY - 2);
    gridY += 3;

    doc.setFont('helvetica', 'bold');
    doc.text('Tot', leftMargin + dayColWidth / 2, gridY, { align: 'center' });
    displayStores.forEach((store, i) => {
      const total = storeTotals[store.id];
      const x = leftMargin + dayColWidth + i * storeColWidth;
      if (total > 0) doc.text(total.toString(), x + storeColWidth / 2, gridY, { align: 'center' });
    });
    doc.text(grandTotal.toString(), leftMargin + dayColWidth + displayStores.length * storeColWidth + totalColWidth / 2, gridY, { align: 'center' });

    // Vertical dividers
    doc.setDrawColor(150, 150, 150);
    doc.line(leftMargin + dayColWidth, startY + rowHeight + 1, leftMargin + dayColWidth, gridY + 2);
    doc.line(leftMargin + dayColWidth + displayStores.length * storeColWidth, startY + rowHeight + 1, leftMargin + dayColWidth + displayStores.length * storeColWidth, gridY + 2);

    // Box
    doc.setDrawColor(100, 100, 100);
    doc.rect(leftMargin - 1, startY, gridLineEnd - leftMargin + 2, gridY - startY + 3);

    return gridY;
  };

  const dates = getDatesArray();
  const activeStores = getActiveStores(stores);

  const getDriverPeriodValues = (driverData) => {
    const edit = driverEdits?.[driverData.driver.id] || {};
    const deductions = edit.deductions || driverData.deductionsArray || [];
    const bonusPay = edit.bonusPay || 0;
    const appFeePercent = Number(edit.appFeePercent || 0);
    const appFeeAmount = isPeriodEndOfMonth ? (edit.appFeeAmount || calculateAppFeeAmount(driverData.driver.id, edit.appFeePercent || 0)) : 0;
    return {
      deductions,
      deductionsTotal: sumDeductionAmounts(deductions),
      bonusPay,
      appFeePercent,
      appFeeAmount,
      netPay: getPeriodNetAmount({
        grandTotal: driverData.grandTotal || 0,
        taxAmount: driverData.taxAmount || 0,
        bonusPay,
        deductions,
        appFeeAmount
      })
    };
  };

  if (isSingleDriver) {
    const doc = new jsPDF({ orientation: 'landscape' });
    const leftMargin = 14;
    let y = 15;

    const driverData = payrollData.find((d) => d.driver.id === selectedDriverId);
    if (!driverData) return;
    const periodValues = getDriverPeriodValues(driverData);

    doc.setFontSize(14);
    doc.setFont('helvetica', 'bold');
    doc.text(`${driverData.driver.user_name || driverData.driver.full_name} - Payroll Report`, leftMargin, y);
    y += 7;
    doc.setFontSize(9);
    doc.setFont('helvetica', 'normal');
    doc.text(`${currentPeriod.label} | ${formatDate(currentPeriod.start)} - ${formatDate(currentPeriod.end)}`, leftMargin, y);
    y += 8;

    const { storeDataMap, oversizedMap } = buildStoreDataMaps(activeStores, dates, selectedDriverId);
    const displayStores = filterStoresToData(activeStores, dates, storeDataMap);

    const gridWidth = 140;
    const dayColWidth = 12;
    const storeColWidth = Math.min(12, (gridWidth - dayColWidth - 18) / Math.max(displayStores.length, 1));
    const totalColWidth = 12;
    const rowHeight = 5;

    const gridY = renderGrid(doc, displayStores, dates, storeDataMap, oversizedMap, y, leftMargin, dayColWidth, storeColWidth, totalColWidth, rowHeight);

    // Pay breakdown below grid
    y = gridY + 10;
    const rightColStart = leftMargin;
    const col1_rowTitles = rightColStart;
    const col2_payRates = rightColStart + 24;
    const col3_calcTotals = rightColStart + 64;
    const divider1 = col3_calcTotals + 17;
    const col4_ytdCounts = divider1 + 3;
    const col5_ytdTotals = col4_ytdCounts + 17;
    const rightMargin = col5_ytdTotals + 21;

    doc.setFontSize(10);
    doc.setFont('helvetica', 'bold');
    doc.text('Pay Breakdown', rightColStart, y);
    y += 5;
    const boxTop = y - 2;

    doc.setFontSize(7);
    const periodCenterX = (col1_rowTitles + col3_calcTotals + 28) / 2;
    const ytdCenterX = (divider1 + 5 + rightMargin) / 2;
    doc.text('Period', periodCenterX, y, { align: 'center' });
    doc.text('YTD', ytdCenterX, y, { align: 'center' });
    y += 1;
    doc.setDrawColor(100, 100, 100);
    doc.line(rightColStart, y, rightMargin, y);
    y += 4;
    const breakdownStartY = y;

    doc.setFontSize(8);
    doc.setFont('helvetica', 'normal');
    const lineHeight = 4.5;

    // YTD calculations
    const ytdDeliveries = deliveries.filter((d) => {
      if (!d || d.driver_id !== selectedDriverId) return false;
      const validStatus = d.status === 'completed' || d.status === 'failed' || d.status === 'cancelled' && d.after_hours_pickup;
      if (!validStatus) return false;
      if (!d.patient_id && !d.after_hours_pickup) return false;
      const deliveryDate = new Date(d.delivery_date + 'T00:00:00');
      const yearStart = new Date(currentPeriod.start.getFullYear(), 0, 1);
      return deliveryDate >= yearStart && deliveryDate <= currentPeriod.end;
    });

    const ytdTotalDeliveries = ytdDeliveries.length;
    // After Hours: deliveries get 2x base, pickups get 1x (normally 0)
    const ytdAhDeliveries = ytdDeliveries.filter((d) => d.after_hours_pickup && (d.patient_id || String(d.delivery_id || '').toUpperCase().startsWith('IS')));
    const ytdAhPickups = ytdDeliveries.filter((d) => d.after_hours_pickup && !d.patient_id && !String(d.delivery_id || '').toUpperCase().startsWith('IS'));
    const ytdNormalDeliveries = ytdDeliveries.filter((d) => !d.after_hours_pickup && (d.patient_id || String(d.delivery_id || '').toUpperCase().startsWith('IS')));
    const ytdTotalBasePay = (ytdNormalDeliveries.length + ytdAhDeliveries.length * 2 + ytdAhPickups.length) * driverData.payRate;
    const ytdExtraKm = ytdDeliveries.reduce((sum, d) => {
      const patient = patients.find((p) => p?.id === d.patient_id);
      if (!patient?.distance_from_store) return sum;
      const distance = d.paid_km_override ?? patient.distance_from_store;
      return sum + Math.max(0, distance - driverData.extraKmLimit);
    }, 0);
    const ytdExtraKmPay = ytdExtraKm * driverData.extraKmRate;
    const ytdOversizedCount = ytdDeliveries.filter((d) => d.oversized).length;
    const ytdOversizedPay = ytdOversizedCount * driverData.oversizedRate;
    const ytdGrossPay = ytdTotalBasePay + ytdExtraKmPay + ytdOversizedPay;
    const ytdFailedCount = ytdDeliveries.filter((d) => d.status === 'failed').length;
    const ytdReturnsCount = ytdDeliveries.filter((d) => d.status === 'cancelled' && d.after_hours_pickup).length;

    // Delivery Rate
    doc.text('Delivery Rate:', col1_rowTitles, y);
    doc.text(`$${driverData.payRate.toFixed(2)} x ${driverData.totalDeliveries}`, col2_payRates, y);
    doc.text('=$', col3_calcTotals, y);
    doc.text(driverData.totalBasePay.toFixed(2), col3_calcTotals + 15, y, { align: 'right' });
    doc.text(`${ytdTotalDeliveries}`, col4_ytdCounts, y);
    doc.text('=$', col5_ytdTotals, y);
    doc.text(ytdTotalBasePay.toFixed(2), rightMargin - 2, y, { align: 'right' });
    y += lineHeight;

    // Extra KM
    doc.text('Extra KM:', col1_rowTitles, y);
    doc.text(`$${driverData.extraKmRate.toFixed(3)}/km (>${driverData.extraKmLimit}km) x ${driverData.totalExtraKm.toFixed(2)} km`, col2_payRates, y);
    doc.text('=$', col3_calcTotals, y);
    doc.text(driverData.totalExtraKmPay.toFixed(2), col3_calcTotals + 15, y, { align: 'right' });
    doc.text(`${ytdExtraKm.toFixed(2)} km`, col4_ytdCounts, y);
    doc.text('=$', col5_ytdTotals, y);
    doc.text(ytdExtraKmPay.toFixed(2), rightMargin - 2, y, { align: 'right' });
    y += lineHeight;

    // Oversized
    doc.text('Oversized:', col1_rowTitles, y);
    doc.text(`$${driverData.oversizedRate.toFixed(2)} x ${driverData.oversizedCount}`, col2_payRates, y);
    doc.text('=$', col3_calcTotals, y);
    doc.text(driverData.totalOversizedPay.toFixed(2), col3_calcTotals + 15, y, { align: 'right' });
    doc.text(`${ytdOversizedCount}`, col4_ytdCounts, y);
    doc.text('=$', col5_ytdTotals, y);
    doc.text(ytdOversizedPay.toFixed(2), rightMargin - 2, y, { align: 'right' });
    y += lineHeight + 1;

    doc.setDrawColor(150, 150, 150);
    doc.line(divider1, breakdownStartY, divider1, y);
    doc.setDrawColor(100, 100, 100);
    doc.line(rightColStart, y, rightMargin, y);
    y += 5;

    // Pay Summary
    const summaryStartY = y;
    doc.setFont('helvetica', 'bold');
    doc.text('Pay Summary:', col1_rowTitles, y);
    doc.setFont('helvetica', 'normal');
    y += lineHeight;

    const hasDeductions = (driverData.taxAmount || 0) > 0 || periodValues.deductionsTotal > 0 || periodValues.bonusPay > 0 || periodValues.appFeeAmount > 0;
    if (hasDeductions) {
      doc.text('Net Pay:', col1_rowTitles, y);
      doc.text('=$', col3_calcTotals, y);
      doc.text(driverData.grandTotal.toFixed(2), col3_calcTotals + 15, y, { align: 'right' });
      doc.text('=$', col5_ytdTotals, y);
      doc.text(ytdGrossPay.toFixed(2), rightMargin - 2, y, { align: 'right' });
      y += lineHeight;

      if (driverData.taxAmount > 0) {
        doc.text(`Tax (${(driverData.taxRate * 100).toFixed(0)}% ${driverData.provinceCode || ''}):`, col1_rowTitles, y);
        doc.text('$', col3_calcTotals + 1, y);
        doc.text(driverData.taxAmount.toFixed(2), col3_calcTotals + 15, y, { align: 'right' });
        y += lineHeight;
      }
      if (periodValues.deductionsTotal > 0) {
        doc.text('Deductions:', col1_rowTitles, y);
        doc.text('-$', col3_calcTotals, y);
        doc.text(periodValues.deductionsTotal.toFixed(2), col3_calcTotals + 15, y, { align: 'right' });
        y += lineHeight;
        if (periodValues.deductions?.length > 0) {
          const deductionLabelX = col1_rowTitles + 1;
          const deductionAmountX = col3_calcTotals - 14;
          doc.setFontSize(7);
          periodValues.deductions.forEach((ded) => {
            doc.text(`• ${ded.name}:`, deductionLabelX, y);
            doc.text('-$', deductionAmountX, y);
            doc.text(ded.amount.toFixed(2), deductionAmountX + 15, y, { align: 'right' });
            y += 3.5;
          });
          doc.setFontSize(8);
        }
      }
      if (periodValues.bonusPay > 0) {
        doc.text('Bonus:', col1_rowTitles, y);
        doc.text('+$', col3_calcTotals, y);
        doc.text(periodValues.bonusPay.toFixed(2), col3_calcTotals + 15, y, { align: 'right' });
        y += lineHeight;
      }
      if (periodValues.appFeeAmount > 0) {
        doc.text(periodValues.appFeePercent > 0 ? `App Fee Cut (${periodValues.appFeePercent.toFixed(1).replace(/\.0$/, '')}%):` : 'App Fee Cut:', col1_rowTitles, y);
        doc.text('+$', col3_calcTotals, y);
        doc.text(periodValues.appFeeAmount.toFixed(2), col3_calcTotals + 15, y, { align: 'right' });
        y += lineHeight;
      }
      y += 1;
    }

    doc.setFont('helvetica', 'bold');
    doc.text('Gross Pay:', col1_rowTitles, y);
    doc.text('=$', col3_calcTotals, y);
    doc.text(periodValues.netPay.toFixed(2), col3_calcTotals + 15, y, { align: 'right' });
    doc.text('=$', col5_ytdTotals, y);
    doc.text(ytdGrossPay.toFixed(2), rightMargin - 2, y, { align: 'right' });
    y += lineHeight;

    doc.setDrawColor(150, 150, 150);
    doc.line(divider1, summaryStartY - 5, divider1, y);

    y += 1;
    doc.setDrawColor(100, 100, 100);
    doc.rect(rightColStart - 1, boxTop, rightMargin - rightColStart + 2, y - boxTop);
    doc.line(rightColStart, y, rightMargin, y);
    y += 4;

    const failedReturnsStartY = y - 4;
    doc.setFont('helvetica', 'normal');
    doc.text('Failed:', col1_rowTitles, y);
    doc.text(`${driverData.failedCount}`, col3_calcTotals + 15, y, { align: 'right' });
    doc.text(`${ytdFailedCount}`, rightMargin - 2, y, { align: 'right' });
    y += lineHeight;
    doc.text('Returns:', col1_rowTitles, y);
    doc.text(`${driverData.storeReturnCount || 0}`, col3_calcTotals + 15, y, { align: 'right' });
    doc.text(`${ytdReturnsCount}`, rightMargin - 2, y, { align: 'right' });
    y += lineHeight;

    doc.setDrawColor(150, 150, 150);
    doc.line(divider1, failedReturnsStartY, divider1, y);
    doc.setDrawColor(100, 100, 100);
    doc.rect(rightColStart - 1, failedReturnsStartY, rightMargin - rightColStart + 2, y - failedReturnsStartY);

    await savePdfCrossPlatform(doc, filename);
    return;
  }

  // Multi-driver view
  const doc = new jsPDF({ orientation: 'landscape' });
  const pageWidth = doc.internal.pageSize.getWidth();
  const leftMargin = 14;

  doc.setFontSize(16);
  doc.setFont('helvetica', 'bold');
  doc.text('Deliveries by Store', leftMargin, 15);
  doc.setFontSize(10);
  doc.setFont('helvetica', 'normal');
  doc.text(`${currentPeriod.label} | ${formatDate(currentPeriod.start)} - ${formatDate(currentPeriod.end)}`, leftMargin, 22);

  const { storeDataMap, oversizedMap } = buildStoreDataMaps(activeStores, dates, selectedDriverId !== 'all' ? selectedDriverId : null);
  const displayStores = filterStoresToData(activeStores, dates, storeDataMap);

  const tableTop = 30;
  const rowHeight = 6;
  const dayColWidth = 15;
  const storeColWidth = Math.min(14, (pageWidth - leftMargin * 2 - dayColWidth - 22) / Math.max(displayStores.length, 1));
  const totalColWidth = 14;

  const gridBottom = renderGrid(doc, displayStores, dates, storeDataMap, oversizedMap, tableTop, leftMargin, dayColWidth, storeColWidth, totalColWidth, rowHeight);

  // ── Payroll summaries flow straight on from the grid ─────────────────────
  // OWNER REPORT (Dec 3 2026): the store grid sat alone on a landscape page with
  // roughly 70mm of empty paper under it, the summaries only began on a fresh
  // portrait page, and the last driver block ran past the bottom edge and was
  // clipped. The summaries now start immediately under the grid on the same
  // page, and every block reserves its own height (plus the totals block when it
  // is the last thing drawn) before anything is written, so a name can never
  // land on the page edge again.
  const pageHeight = doc.internal.pageSize.getHeight();
  const rightCol = pageWidth - 14;
  const bottomLimit = pageHeight - 14;
  const colA = 14, colB = 84, colC = 164;
  const moneyX = rightCol - 46;
  let y = gridBottom + 12;

  // One-line heading: the period/cycle info rides beside the title so the first
  // driver block still fits under the grid instead of being pushed to page 2.
  const renderSummaryHeading = (continuation) => {
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(continuation ? 11 : 13);
    const title = continuation ? 'Driver Payroll Report (continued)' : 'Driver Payroll Report';
    doc.text(title, 14, y);
    if (!continuation) {
      const titleWidth = doc.getTextWidth(title);
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(8.5);
      doc.text(`${currentPeriod.label} | ${formatDate(currentPeriod.start)} - ${formatDate(currentPeriod.end)} | ${payPeriod.charAt(0).toUpperCase() + payPeriod.slice(1)}`, 14 + titleWidth + 5, y);
    }
    y += continuation ? 7 : 8;
  };

  renderSummaryHeading(false);

  const summaryDrivers = payrollData.filter((data) => data.totalDeliveries > 0);
  const showTotals = payrollData.length > 1;
  const totalBonus = driversWithDeliveries.reduce((sum, d) => sum + getDriverPeriodValues(d).bonusPay, 0);
  const totalAppFee = driversWithDeliveries.reduce((sum, d) => sum + getDriverPeriodValues(d).appFeeAmount, 0);
  const totalsHeight = 30 + (totalBonus > 0 ? 4.5 : 0) + (totalAppFee > 0 ? 4.5 : 0);
  const totalNet = driversWithDeliveries.reduce((sum, d) => sum + getDriverPeriodValues(d).netPay, 0);

  summaryDrivers.forEach((data, idx) => {
    const periodValues = getDriverPeriodValues(data);
    const extras = (periodValues.bonusPay > 0 ? 1 : 0) + (periodValues.appFeeAmount > 0 ? 1 : 0);
    const blockHeight = 28 + extras * 4.5;
    const reserve = (showTotals && idx === summaryDrivers.length - 1) ? totalsHeight : 0;
    if (y + blockHeight + reserve > bottomLimit) {
      doc.addPage();
      y = 20;
      renderSummaryHeading(true);
    }

    const blockTop = y;
    const driverName = data.driver.user_name || data.driver.full_name;
    doc.setFontSize(11); doc.setFont('helvetica', 'bold');
    doc.text(driverName, colA, y); y += 6;
    doc.setFontSize(8.5); doc.setFont('helvetica', 'normal');
    doc.text(`Rate: $${data.payRate.toFixed(2)}`, colA, y);
    doc.text(`KM Rate: $${data.extraKmRate.toFixed(3)}/km`, colB, y);
    doc.text(`OS Rate: $${data.oversizedRate.toFixed(2)}`, colC, y); y += 4.5;
    doc.text(`Del: ${data.totalDeliveries} = $${data.totalBasePay.toFixed(2)}`, colA, y);
    doc.text(`KM: ${data.totalExtraKm.toFixed(2)} = $${data.totalExtraKmPay.toFixed(2)}`, colB, y);
    doc.text(`OS: ${data.oversizedCount} = $${data.totalOversizedPay.toFixed(2)}`, colC, y); y += 4.5;
    doc.text(`Failed: ${data.failedCount}`, colA, y);
    doc.text(`Store Returns: ${data.storeReturnCount || 0}`, colB, y); y += 6;

    // Money column, top-aligned with the driver name
    let my = blockTop;
    doc.setFontSize(8.5); doc.setFont('helvetica', 'normal');
    doc.text('Gross:', moneyX, my); doc.text(`$${(data.grandTotal || 0).toFixed(2)}`, rightCol, my, { align: 'right' }); my += 4.5;
    doc.text('Tax:', moneyX, my); doc.text(`$${(data.taxAmount || 0).toFixed(2)}`, rightCol, my, { align: 'right' }); my += 4.5;
    doc.text('Deductions:', moneyX, my); doc.text(`-$${periodValues.deductionsTotal.toFixed(2)}`, rightCol, my, { align: 'right' }); my += 4.5;
    if (periodValues.bonusPay > 0) {
      doc.text('Bonus:', moneyX, my); doc.text(`+$${periodValues.bonusPay.toFixed(2)}`, rightCol, my, { align: 'right' }); my += 4.5;
    }
    if (periodValues.appFeeAmount > 0) {
      const pctLabel = periodValues.appFeePercent > 0 ? ` (${periodValues.appFeePercent.toFixed(1).replace(/\.0$/, '')}%)` : '';
      doc.text(`App Fee Cut${pctLabel}:`, moneyX, my); doc.text(`+$${periodValues.appFeeAmount.toFixed(2)}`, rightCol, my, { align: 'right' }); my += 4.5;
    }
    doc.setFont('helvetica', 'bold'); doc.setFontSize(10);
    doc.text('Net:', moneyX, my); doc.text(`$${periodValues.netPay.toFixed(2)}`, rightCol, my, { align: 'right' });

    y = Math.max(y, my + 4);
    doc.setDrawColor(200, 200, 200); doc.line(14, y, rightCol, y); y += 7;
  });

  if (showTotals) {
    if (y + totalsHeight > bottomLimit) {
      doc.addPage();
      y = 20;
      renderSummaryHeading(true);
    }
    doc.setFontSize(12); doc.setFont('helvetica', 'bold');
    doc.text('Total Payroll (All Drivers)', 14, y);
    doc.setFontSize(9); doc.setFont('helvetica', 'normal');
    doc.text(`Gross: $${grandTotalAllDrivers.toFixed(2)}`, rightCol, y, { align: 'right' }); y += 4.5;
    doc.text(`Tax: $${grandTotalTax.toFixed(2)}`, rightCol, y, { align: 'right' }); y += 4.5;
    doc.text(`Deductions: $${grandTotalDeductions.toFixed(2)}`, rightCol, y, { align: 'right' }); y += 4.5;
    if (totalBonus > 0) { doc.text(`Bonus: $${totalBonus.toFixed(2)}`, rightCol, y, { align: 'right' }); y += 4.5; }
    if (totalAppFee > 0) { doc.text(`App Fee Cut: $${totalAppFee.toFixed(2)}`, rightCol, y, { align: 'right' }); y += 4.5; }
    doc.setFont('helvetica', 'bold'); doc.setFontSize(12);
    doc.text(`Net: $${totalNet.toFixed(2)}`, rightCol, y, { align: 'right' });
  }

  await savePdfCrossPlatform(doc, filename);
}