import { formatCurrency } from '@/components/utils/currencyFormat';
import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { Card, CardContent, CardHeader, CardTitle, CardDescription, CardFooter } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { BarChart3, DollarSign, Store, Package, RefreshCw, Loader2, Share2, Calendar } from 'lucide-react';
import { jsPDF } from 'jspdf';
import { base44 } from '@/api/base44Client';
import { format } from 'date-fns';
import { edmontonTodayKey } from '@/components/utils/albertaTime';

const MONTH_NAMES = [
'January', 'February', 'March', 'April', 'May', 'June',
'July', 'August', 'September', 'October', 'November', 'December'];


const getMonthRange = (year, month) => {
  const monthStart = `${year}-${String(month).padStart(2, '0')}-01`;
  const lastDay = new Date(year, month, 0).getDate();
  const monthEnd = `${year}-${String(month).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
  return { monthStart, monthEnd };
};

const getPreviousDate = (dateStr) => {
  const date = new Date(`${String(dateStr).slice(0, 10)}T00:00:00`);
  if (Number.isNaN(date.getTime())) return null;
  date.setDate(date.getDate() - 1);
  return edmontonTodayKey(date);
};

// Safe date formatter for fee-period values. `app_fee_history.effective_date`
// can be missing or already carry a time (e.g. "2026-11-08T00:00:00.000Z");
// appending "T00:00:00" to that produces an Invalid Date and date-fns `format`
// throws a RangeError that crashed the whole metrics panel. Returns '' when the
// value cannot be parsed so the cell falls back to its placeholder.
const formatFeeDate = (dateStr, pattern = 'MMM d, yyyy') => {
  if (!dateStr) return '';
  const dateOnly = typeof dateStr === 'string' ? dateStr.slice(0, 10) : dateStr;
  const date = new Date(`${dateOnly}T00:00:00`);
  return Number.isNaN(date.getTime()) ? '' : format(date, pattern);
};

const getFeePeriodForMonth = (store, year, month) => {
  if (!store?.app_fee_history?.length) {
    return store?.pays_app_fees ? getMonthRange(year, month) : null;
  }

  const { monthStart, monthEnd } = getMonthRange(year, month);
  const sortedHistory = [...store.app_fee_history]
    .filter((entry) => entry?.effective_date)
    .sort((a, b) => String(a.effective_date).localeCompare(String(b.effective_date)));

  for (let i = 0; i < sortedHistory.length; i++) {
    const entry = sortedHistory[i];
    if (!entry?.pays_app_fees) continue;

    const nextEntry = sortedHistory[i + 1];
    const periodStart = entry.effective_date;
    const periodEnd = nextEntry ? getPreviousDate(nextEntry.effective_date) : null;
    const overlapsMonth = periodStart <= monthEnd && (!periodEnd || periodEnd >= monthStart);

    if (overlapsMonth) {
      return { start: periodStart, end: periodEnd };
    }
  }

  return null;
};

// Nov 8 2026: the flex height chain alone kept letting these tables run past the
// bottom edge (the shell height is not definite on every chrome mode), so measure
// the card's real top edge and cap it to the viewport instead of guessing a calc().
function useViewportFit() {
  // Callback ref, not useRef: the measured node only mounts AFTER data loads
  // (loading / empty branches render first), so an effect keyed on mount never
  // saw it and the height was never applied. That is why the list would not
  // scroll (owner report Nov 8 2026).
  const [el, setEl] = React.useState(null);
  const [maxH, setMaxH] = React.useState(null);
  React.useEffect(() => {
    if (!el) return undefined;
    const compute = () => {
      const top = el.getBoundingClientRect().top;
      // Hidden tab (display:none) reports top 0 - keep the last good value.
      if (top < 40) return;
      setMaxH(Math.max(220, Math.round(window.innerHeight - top - 16)));
    };
    compute();
    window.addEventListener('resize', compute);
    window.addEventListener('orientationchange', compute);
    const t = setTimeout(compute, 300);
    return () => {
      window.removeEventListener('resize', compute);
      window.removeEventListener('orientationchange', compute);
      clearTimeout(t);
    };
  }, [el]);
  return [setEl, maxH];
}

export default function StoreMetricsPanel() {
  const [cardRef, cardMaxH] = useViewportFit();
  const [metricsResponse, setMetricsResponse] = useState(null);
  const [isLoading, setIsLoading] = useState(true);
  // Nov 8 2026: this panel kept sending a null city, and the shared function now
  // REJECTS a null/'all' city with HTTP 400 ("City selection is required"), so
  // every load failed and the panel silently rendered zeros. It now owns a city
  // picker (defaulting to the signed-in user's own city) and shows the real
  // error instead of an empty table.
  const [cities, setCities] = useState([]);
  const [cityId, setCityId] = useState('');
  const [loadError, setLoadError] = useState(null);
  const [selectedYear, setSelectedYear] = useState(new Date().getFullYear().toString());
  const [selectedMonth, setSelectedMonth] = useState((new Date().getMonth() + 1).toString());
  const [availableYears] = useState(() => {
    const currentYear = new Date().getFullYear();
    return [currentYear, currentYear - 1, currentYear - 2];
  });

  // Resolve the city list + a sensible default (the user's own city first).
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [cityRows, me] = await Promise.all([
          base44.entities.City.list('sort_order', 200).catch(() => []),
          base44.auth.me().catch(() => null)
        ]);
        const list = (cityRows || []).filter(Boolean);
        let preferred = '';
        if (me?.id) {
          const rows = await base44.entities.AppUser.filter({ user_id: me.id }).catch(() => []);
          const mine = rows?.[0];
          preferred = mine?.city_id || (Array.isArray(mine?.city_ids) ? mine.city_ids[0] : '') || '';
        }
        if (!list.some((c) => c.id === preferred)) {
          preferred = list[0]?.id || '';
        }
        if (cancelled) return;
        setCities(list);
        setCityId(preferred);
        if (!preferred) {
          setLoadError('No cities are available, so store metrics cannot be loaded.');
          setIsLoading(false);
        }
      } catch (e) {
        if (!cancelled) {
          setLoadError(e?.message || 'Could not load the city list.');
          setIsLoading(false);
        }
      }
    })();
    return () => { cancelled = true; };
  }, []);

  const loadMetrics = useCallback(async (forceFresh = false) => {
    if (!cityId) { setIsLoading(false); return; }
    setIsLoading(true);
    setLoadError(null);
    try {
      const response = await base44.functions.invoke('getAdminMetricsAndPayrollData', {
        // OWNER REPORT (Dec 24 2026): "Admin metrics seems to only be synced to
        // Dec 16 and it is Dec 24 today. After sitting on the Admin Metrics page
        // for several minutes it still did not sync." A refresh now asks the
        // server to re-gather instead of re-reading its cache.
        forceRefreshCurrentYear: forceFresh === true,
        adminMetricsYear: parseInt(selectedYear, 10),
        adminMetricsCityId: cityId,
        // Oct 15: paged single-month payroll — this panel only reads the
        // year-wide refs (stores/appUsers); full-year responses exceed the
        // platform's function response limit (500).
        payrollYear: parseInt(selectedYear, 10),
        payrollCityId: cityId,
        payrollPaginationMode: 'paged',
        payrollPageMonths: [new Date().getMonth() + 1]
      });

      const data = response?.data || response;
      if (data?.error) {
        setLoadError(String(data.error));
        setMetricsResponse(null);
      } else {
        setMetricsResponse(data);
      }
    } catch (error) {
      const serverMsg = error?.response?.data?.error || error?.message || 'Unknown error';
      console.error('Failed to load store metrics:', serverMsg);
      setLoadError(serverMsg);
      setMetricsResponse(null);
    } finally {
      setIsLoading(false);
    }
  }, [selectedYear, cityId]);

  useEffect(() => {
    loadMetrics(false);
  }, [loadMetrics]);

  // Keep the panel current while it is open: coming back to the tab re-gathers,
  // and a visible panel refreshes itself every 90 seconds. Before this, only the
  // refresh button could bring in the rest of the month.
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    // A plain load is enough: the server rebuilds the current month whenever its
    // stored summary is more than a minute old, so opening the page (or coming
    // back to it) updates the numbers without forcing a full-year re-gather on
    // every tick. Only the refresh button forces the whole year.
    const onFocus = () => { if (!document.hidden) loadMetrics(false); };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    const timer = setInterval(() => { if (!document.hidden) loadMetrics(false); }, 90 * 1000);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
      clearInterval(timer);
    };
  }, [loadMetrics]);

  // Shared CAD formatter (scan item 4, Nov 21 2026): this used to format USD.
  const formatCurrencyLocal = formatCurrency;

  const metrics = useMemo(() => {
    const adminMetrics = metricsResponse?.adminMetrics;
    const payrollData = metricsResponse?.payrollData;
    if (!adminMetrics) return null;

    const monthNumber = parseInt(selectedMonth, 10);
    const appFeeRate = adminMetrics.storeFeeTotals?.app_fee_rate || 0;
    const monthStoreRows = adminMetrics.monthlyStoreData?.[monthNumber] || [];
    const monthStoreMap = new Map(monthStoreRows.map((row) => [row.storeId, row]));
    const baseStores = payrollData?.stores?.length ? payrollData.stores : monthStoreRows.map((row) => ({
      id: row.storeId,
      name: row.name,
      abbreviation: row.abbreviation,
      pays_app_fees: (row.fees || 0) > 0,
      app_fee_history: []
    }));

    const stores = [...baseStores].map((store) => {
      const row = monthStoreMap.get(store.id) || {};
      const totalDeliveries = (row.completed || 0) + (row.failed || 0) + (row.afterHours || 0);
      const billableWhilePaying = appFeeRate > 0 ? Number(((row.fees || 0) / appFeeRate).toFixed(2)) : 0;

      return {
        store_id: store.id,
        store_name: store.name,
        store_abbreviation: store.abbreviation,
        sort_order: store.sort_order,
        pays_app_fees: !!store.pays_app_fees,
        current_fee_period: getFeePeriodForMonth(store, parseInt(selectedYear, 10), monthNumber),
        total_deliveries: totalDeliveries,
        billable_deliveries: totalDeliveries,
        billable_while_paying: billableWhilePaying,
        total_fees_owed: row.fees || 0
      };
    }).sort((a, b) => {
      if (a.pays_app_fees && !b.pays_app_fees) return -1;
      if (!a.pays_app_fees && b.pays_app_fees) return 1;
      const sortOrderDiff = (a.sort_order ?? Infinity) - (b.sort_order ?? Infinity);
      if (sortOrderDiff !== 0) return sortOrderDiff;
      return (a.store_name || '').localeCompare(b.store_name || '');
    });

    return {
      stores,
      totals: {
        stores_paying_fees: stores.filter((store) => store.pays_app_fees).length,
        total_stores: stores.length,
        total_billable_deliveries: stores.reduce((sum, store) => sum + (store.billable_deliveries || 0), 0),
        total_billable_while_paying: stores.reduce((sum, store) => sum + (store.billable_while_paying || 0), 0),
        app_fee_rate: appFeeRate,
        total_fees_owed: stores.reduce((sum, store) => sum + (store.total_fees_owed || 0), 0)
      }
    };
  }, [metricsResponse, selectedMonth, selectedYear]);

  const exportToPDF = () => {
    if (!metrics?.stores?.length) return;

    const sortedStores = [...metrics.stores];
    const doc = new jsPDF('landscape');
    const pageWidth = doc.internal.pageSize.getWidth();
    const pageHeight = doc.internal.pageSize.getHeight();
    const margin = 15;

    doc.setFontSize(18);
    doc.setFont('helvetica', 'bold');
    doc.text(`Store App Fee Metrics - ${MONTH_NAMES[parseInt(selectedMonth, 10) - 1]} ${selectedYear}`, margin, 20);

    doc.setFontSize(10);
    doc.setFont('helvetica', 'normal');
    doc.text(`Generated: ${format(new Date(), 'MMM dd, yyyy h:mm a')}`, margin, 28);

    doc.setFontSize(11);
    doc.setFont('helvetica', 'bold');
    const summaryY = 38;
    doc.text(`Stores Paying Fees: ${metrics.totals.stores_paying_fees} / ${metrics.totals.total_stores}`, margin, summaryY);
    doc.text(`Billable Deliveries: ${metrics.totals.total_billable_while_paying}`, margin + 80, summaryY);
    doc.text(`Fee Rate: ${formatCurrencyLocal(metrics.totals.app_fee_rate)}`, margin + 160, summaryY);
    doc.text(`Total Fees Owed: ${formatCurrencyLocal(metrics.totals.total_fees_owed)}`, margin + 220, summaryY);

    const headers = ['Store', 'Status', 'Fee Period', 'Total', 'Billable', 'Billable (Paying)', 'Fees Owed'];
    const colWidths = [55, 30, 60, 25, 25, 40, 35];
    let startX = margin;
    let y = 50;

    doc.setFillColor(241, 245, 249);
    doc.rect(margin, y - 5, pageWidth - margin * 2, 10, 'F');
    doc.setFontSize(9);
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(51, 65, 85);

    headers.forEach((header, i) => {
      doc.text(header, startX, y);
      startX += colWidths[i];
    });

    y += 12;
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(0, 0, 0);
    doc.setFontSize(8);

    sortedStores.forEach((store, idx) => {
      if (y > pageHeight - 25) {
        doc.addPage();
        y = 20;
      }

      if (store.pays_app_fees) {
        doc.setFillColor(254, 252, 232);
        doc.rect(margin, y - 4, pageWidth - margin * 2, 8, 'F');
      } else if (idx % 2 === 0) {
        doc.setFillColor(248, 250, 252);
        doc.rect(margin, y - 4, pageWidth - margin * 2, 8, 'F');
      }

      startX = margin;
      doc.text((store.store_name || '').substring(0, 25), startX, y);
      startX += colWidths[0];
      doc.text(store.pays_app_fees ? 'Paying' : 'Not Paying', startX, y);
      startX += colWidths[1];

      const feePeriod = store.current_fee_period ?
      `${formatFeeDate(store.current_fee_period.start, 'MMM dd, yyyy') || '—'} → ${store.current_fee_period.end ? formatFeeDate(store.current_fee_period.end, 'MMM dd, yyyy') || '—' : 'Present'}` :
      '—';
      doc.text(feePeriod.substring(0, 28), startX, y);
      startX += colWidths[2];

      doc.text(String(store.total_deliveries || 0), startX, y);
      startX += colWidths[3];
      doc.text(String(store.billable_deliveries || 0), startX, y);
      startX += colWidths[4];
      doc.text(String(store.billable_while_paying || 0), startX, y);
      startX += colWidths[5];

      doc.setFont('helvetica', 'bold');
      doc.text(formatCurrencyLocal(store.total_fees_owed), startX, y);
      doc.setFont('helvetica', 'normal');

      y += 8;
    });

    y += 4;
    doc.setFillColor(226, 232, 240);
    doc.rect(margin, y - 4, pageWidth - margin * 2, 10, 'F');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9);

    startX = margin;
    doc.text('TOTAL', startX, y);
    startX += colWidths[0];
    doc.text(`${metrics.totals.stores_paying_fees} stores`, startX, y);
    startX += colWidths[1] + colWidths[2] + colWidths[3];
    doc.text(String(metrics.totals.total_billable_deliveries || 0), startX, y);
    startX += colWidths[4];
    doc.text(String(metrics.totals.total_billable_while_paying || 0), startX, y);
    startX += colWidths[5];
    doc.setTextColor(5, 150, 105);
    doc.text(formatCurrencyLocal(metrics.totals.total_fees_owed), startX, y);

    doc.save(`store_metrics_${selectedYear}_${selectedMonth}.pdf`);
  };

  if (isLoading) {
    return (
      <Card>
        <CardContent className="flex items-center justify-center py-12">
          <Loader2 className="w-6 h-6 animate-spin text-emerald-500 mr-2 dark:text-emerald-400" />
          <span className="text-slate-600 dark:text-slate-400">Loading store metrics...</span>
        </CardContent>
      </Card>);

  }

  return (
    <div className="w-full flex-1 min-h-0 flex flex-col space-y-3">
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <Card>
          <CardContent className="px-3 py-3">
            <div className="flex items-center gap-3">
              <div className="p-3 rounded-lg bg-blue-100 dark:bg-blue-950">
                <Store className="w-6 h-6 text-blue-600 dark:text-blue-400" />
              </div>
              <div>
                <p className="text-sm text-slate-500 dark:text-slate-400">Stores Paying Fees</p>
                <p className="text-lg md:text-2xl font-bold text-slate-900 dark:text-slate-100">
                  {metrics?.totals?.stores_paying_fees || 0} / {metrics?.totals?.total_stores || 0}
                </p>
              </div>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="px-3 py-3">
            <div className="flex items-center gap-3">
              <div className="p-3 rounded-lg bg-emerald-100 dark:bg-emerald-950">
                <Package className="w-6 h-6 text-emerald-600 dark:text-emerald-400" />
              </div>
              <div>
                <p className="text-sm text-slate-500 dark:text-slate-400">Billable Deliveries</p>
                <p className="text-lg md:text-2xl font-bold text-slate-900 dark:text-slate-100">
                  {metrics?.totals?.total_billable_while_paying || 0}
                </p>
              </div>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="px-3 py-3">
            <div className="flex items-center gap-3">
              <div className="p-3 rounded-lg bg-amber-100 dark:bg-amber-950">
                <DollarSign className="w-6 h-6 text-amber-600 dark:text-amber-400" />
              </div>
              <div>
                <p className="text-sm text-slate-500 dark:text-slate-400">Fee Rate</p>
                <p className="text-lg md:text-2xl font-bold text-slate-900 dark:text-slate-100">
                  {formatCurrencyLocal(metrics?.totals?.app_fee_rate || 0)}
                </p>
              </div>
            </div>
          </CardContent>
        </Card>

        <Card className="bg-emerald-50 border-emerald-200 dark:bg-emerald-950 dark:border-emerald-800">
          <CardContent className="px-3 py-3">
            <div className="flex items-center gap-3">
              <div className="p-3 rounded-lg bg-emerald-500 dark:bg-emerald-600">
                <DollarSign className="w-6 h-6 text-white" />
              </div>
              <div>
                <p className="text-sm text-emerald-700 dark:text-emerald-300">Total Fees Owed</p>
                <p className="text-lg md:text-2xl font-bold text-emerald-900 dark:text-emerald-50">
                  {formatCurrencyLocal(metrics?.totals?.total_fees_owed || 0)}
                </p>
              </div>
            </div>
          </CardContent>
        </Card>
      </div>

      <Card ref={cardRef} style={{ maxHeight: cardMaxH ? `${cardMaxH}px` : undefined }} className="flex flex-col flex-1 min-h-0 overflow-hidden">
        <CardHeader className="px-3 py-2 flex flex-col space-y-1.5 shrink-0">
          <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
            <div>
              <CardTitle className="flex items-center gap-2">
                <BarChart3 className="w-5 h-5" />
                Store App Fee Metrics
              </CardTitle>
              <CardDescription>
                Monthly breakdown of deliveries and fees using the shared admin metrics dataset
              </CardDescription>
            </div>
            <div className="flex items-center gap-2 overflow-x-auto whitespace-nowrap pb-1">
              <Select value={cityId} onValueChange={setCityId}>
                <SelectTrigger className="w-40 shrink-0">
                  <SelectValue placeholder="Select city" />
                </SelectTrigger>
                <SelectContent>
                  {cities.map((c) =>
                  <SelectItem key={c.id} value={c.id}>{c.name}</SelectItem>
                  )}
                </SelectContent>
              </Select>

              <Select value={selectedYear} onValueChange={setSelectedYear}>
                <SelectTrigger className="w-24 shrink-0">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {availableYears.map((year) =>
                  <SelectItem key={year} value={year.toString()}>{year}</SelectItem>
                  )}
                </SelectContent>
              </Select>

              <Select value={selectedMonth} onValueChange={setSelectedMonth}>
                <SelectTrigger className="w-24 shrink-0">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {MONTH_NAMES.map((month, idx) =>
                  <SelectItem key={idx + 1} value={(idx + 1).toString()}>{month}</SelectItem>
                  )}
                </SelectContent>
              </Select>

              <Button variant="outline" size="icon" onClick={() => loadMetrics(true)} disabled={isLoading} aria-label="Refresh metrics" title="Refresh metrics" className="shrink-0">
                <RefreshCw className={`w-4 h-4 ${isLoading ? 'animate-spin' : ''}`} />
              </Button>

              <Button variant="outline" size="icon" onClick={exportToPDF} disabled={!metrics?.stores?.length} aria-label="Share PDF" title="Share PDF" className="shrink-0">
                <Share2 className="w-4 h-4" />
              </Button>
            </div>
          </div>
        </CardHeader>
        <CardContent className="flex-1 min-h-0 overflow-hidden p-0">
          {loadError &&
          <div className="mx-3 mt-3 rounded-md border border-red-300 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-800 dark:bg-red-950 dark:text-red-300">
              Could not load store metrics: {loadError}
            </div>
          }
          <div className="px-3 py-3 h-full overflow-x-auto overflow-y-auto">
            {metrics?.stores?.length > 0 ?
            <div className="border rounded-lg overflow-hidden">
                <Table>
                  <TableHeader className="sticky top-0 z-10 bg-slate-50 dark:bg-slate-800">
                    <TableRow className="bg-slate-50 dark:bg-slate-800">
                      <TableHead className="font-semibold">Store</TableHead>
                      <TableHead className="font-semibold text-center">Status</TableHead>
                      <TableHead className="font-semibold">Fee Period</TableHead>
                      <TableHead className="font-semibold text-right">Total Deliveries</TableHead>
                      <TableHead className="font-semibold text-right">Billable</TableHead>
                      <TableHead className="font-semibold text-right">Billable While Paying</TableHead>
                      <TableHead className="font-semibold text-right">Fees Owed</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {metrics.stores.map((store) =>
                  <TableRow key={store.store_id} className={store.pays_app_fees ? 'bg-amber-50 dark:bg-amber-950/50' : ''}>
                        <TableCell>
                          <div className="flex flex-col">
                            <span className="font-medium text-slate-900 dark:text-slate-100">{store.store_name}</span>
                            {store.store_abbreviation &&
                        <span className="text-xs text-slate-500 dark:text-slate-400">{store.store_abbreviation}</span>
                        }
                          </div>
                        </TableCell>
                        <TableCell className="text-center">
                          {store.pays_app_fees ?
                      <Badge className="bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-100">
                              <DollarSign className="w-3 h-3 mr-1" />
                              Paying Fees
                            </Badge> :

                      <Badge variant="secondary">Not Paying</Badge>
                      }
                        </TableCell>
                        <TableCell>
                          {store.current_fee_period ?
                      <div className="flex items-center gap-1 text-xs text-slate-600 dark:text-slate-400">
                              <Calendar className="w-3 h-3" />
                              {formatFeeDate(store.current_fee_period.start) || '—'}
                              <span className="mx-1">→</span>
                              {store.current_fee_period.end ?
                        formatFeeDate(store.current_fee_period.end) || '—' :
                        'Present'}
                            </div> :

                      <span className="text-xs text-slate-400 dark:text-slate-400">—</span>
                      }
                        </TableCell>
                        <TableCell className="text-right font-mono">{store.total_deliveries}</TableCell>
                        <TableCell className="text-right font-mono">{store.billable_deliveries}</TableCell>
                        <TableCell className="text-right font-mono font-semibold">{store.billable_while_paying}</TableCell>
                        <TableCell className="text-right font-mono font-semibold text-emerald-700 dark:text-emerald-300">
                          {formatCurrencyLocal(store.total_fees_owed)}
                        </TableCell>
                      </TableRow>
                  )}
                    <TableRow className="bg-slate-100 dark:bg-slate-800 font-semibold">
                      <TableCell>TOTAL</TableCell>
                      <TableCell className="text-center">
                        <Badge variant="outline">{metrics.totals.stores_paying_fees} stores</Badge>
                      </TableCell>
                      <TableCell></TableCell>
                      <TableCell className="text-right font-mono">—</TableCell>
                      <TableCell className="text-right font-mono">{metrics.totals.total_billable_deliveries}</TableCell>
                      <TableCell className="text-right font-mono">{metrics.totals.total_billable_while_paying}</TableCell>
                      <TableCell className="text-right font-mono text-emerald-700 dark:text-emerald-300 text-lg">
                        {formatCurrencyLocal(metrics.totals.total_fees_owed)}
                      </TableCell>
                    </TableRow>
                  </TableBody>
                </Table>
              </div> :

            <div className="text-center py-12 text-slate-500 dark:text-slate-400">
                No store data available for {MONTH_NAMES[parseInt(selectedMonth, 10) - 1]} {selectedYear}
              </div>
            }
          </div>
        </CardContent>
        <CardFooter className="px-6 py-3 flex items-center shrink-0 justify-between">
          <span className="text-xs text-slate-500 dark:text-slate-400">Showing {metrics?.stores?.length || 0} stores</span>
          <span className="text-xs text-slate-400 dark:text-slate-400">Scroll to view more</span>
        </CardFooter>
      </Card>
    </div>);

}