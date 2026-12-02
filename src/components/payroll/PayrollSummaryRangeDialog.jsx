import React, { useEffect, useMemo, useState } from 'react';
import { base44 } from '@/api/base44Client';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { FileText, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { edmontonTodayKey } from '@/components/utils/albertaTime';
import { exportPayrollSummaryRangePdf } from './payrollSummaryRangePdf';

/**
 * PAYROLL SUMMARY RANGE DIALOG (owner request Dec 2 2026)
 *
 * Prints ONLY the raw money values per pay period — gross, tax, deductions, app
 * fees, net — with no bonuses, no notes and no delivery graph. Completely
 * separate from the existing full payroll PDF.
 *
 * The range defaults to January 1 of the current year through the last FULL pay
 * period end. A driver only ever sees their own records; an admin can pick one
 * driver or print every driver (each gets their own heading).
 */

const keyFromDate = (d) => edmontonTodayKey(d);

const shiftDays = (key, days) => {
  const [y, m, d] = String(key).slice(0, 10).split('-').map(Number);
  const dt = new Date(y, (m || 1) - 1, d || 1);
  dt.setDate(dt.getDate() + days);
  return keyFromDate(dt);
};

export default function PayrollSummaryRangeDialog({
  open,
  onOpenChange,
  drivers = [],
  defaultDriverId = 'all',
  currentPeriod = null,
  canPickDriver = false,
}) {
  const today = useMemo(() => keyFromDate(new Date()), []);
  const defaultEnd = useMemo(() => {
    const periodEnd = currentPeriod?.end ? keyFromDate(currentPeriod.end) : null;
    if (periodEnd && periodEnd <= today) return periodEnd;
    const periodStart = currentPeriod?.start ? keyFromDate(currentPeriod.start) : null;
    if (periodStart) return shiftDays(periodStart, -1);
    return today;
  }, [currentPeriod, today]);
  const defaultStart = `${String(defaultEnd).slice(0, 4)}-01-01`;

  const [fromDate, setFromDate] = useState(defaultStart);
  const [toDate, setToDate] = useState(defaultEnd);
  const [driverId, setDriverId] = useState(defaultDriverId || 'all');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setFromDate(defaultStart);
    setToDate(defaultEnd);
    setDriverId(defaultDriverId || 'all');
  }, [open, defaultStart, defaultEnd, defaultDriverId]);

  const driverOptions = useMemo(
    () => (Array.isArray(drivers) ? drivers.filter((d) => d && d.id) : []),
    [drivers]
  );

  const selectedDriverName = useMemo(() => {
    if (driverId === 'all') return 'All Drivers';
    const found = driverOptions.find((d) => d.id === driverId);
    return found?.user_name || found?.full_name || 'Driver';
  }, [driverId, driverOptions]);

  const handlePrint = async () => {
    if (busy) return;
    if (!fromDate || !toDate) {
      toast.error('Pick both dates.');
      return;
    }
    if (fromDate > toDate) {
      toast.error('The start date must be before the end date.');
      return;
    }
    setBusy(true);
    try {
      const records = await base44.entities.Payroll.filter({
        pay_period_end: { $gte: fromDate, $lte: toDate },
      });
      const scoped = (Array.isArray(records) ? records : []).filter((r) => {
        if (!r || !r.pay_period_start || !r.pay_period_end) return false;
        if (driverId === 'all') return true;
        return String(r.driver_id) === String(driverId);
      });
      if (scoped.length === 0) {
        toast.error('No payroll records in that date range.');
        return;
      }
      await exportPayrollSummaryRangePdf({
        records: scoped,
        driverName: selectedDriverName,
        rangeStart: fromDate,
        rangeEnd: toDate,
        groupByDriver: driverId === 'all',
      });
      onOpenChange?.(false);
    } catch (error) {
      console.error('[PayrollSummaryRange] failed:', error);
      toast.error('Could not create the summary PDF. Please try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[430px]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <FileText className="w-5 h-5" />
            Payroll Summary PDF
          </DialogTitle>
          <DialogDescription>
            Gross, tax, deductions, app fees and net only — one section per pay period. No bonuses, no notes, no graph.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          {canPickDriver && driverOptions.length > 0 && (
            <div>
              <label className="text-xs font-semibold text-body-2">Driver</label>
              <select
                value={driverId}
                onChange={(e) => setDriverId(e.target.value)}
                className="mt-1 w-full h-9 rounded-md border px-2 text-sm bg-surface text-body dark:bg-slate-800 dark:text-slate-100 dark:border-slate-600"
                style={{ borderColor: 'var(--border-slate-300)' }}
              >
                <option value="all">All drivers</option>
                {driverOptions.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.user_name || d.full_name || 'Driver'}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-xs font-semibold text-body-2">From</label>
              <Input type="date" value={fromDate} onChange={(e) => setFromDate(e.target.value)} className="mt-1 h-9 dark:bg-slate-800 dark:text-slate-100 dark:border-slate-600" />
            </div>
            <div>
              <label className="text-xs font-semibold text-body-2">To</label>
              <Input type="date" value={toDate} onChange={(e) => setToDate(e.target.value)} className="mt-1 h-9 dark:bg-slate-800 dark:text-slate-100 dark:border-slate-600" />
            </div>
          </div>

          <p className="text-xs text-soft">
            Defaults to January 1 through the last full pay period end.
          </p>
        </div>

        {/* OWNER REPORT (Dec 2 2026, dark mode): the default primary button in
            this app's dark palette is near-white, which read as a big white box
            on the dark dialog, and the outline Cancel button inherited a pale
            border. Both are pinned to explicit dark-mode colours. */}
        <DialogFooter className="gap-2">
          <Button
            variant="outline"
            onClick={() => onOpenChange?.(false)}
            disabled={busy}
            className="dark:bg-slate-800 dark:text-slate-100 dark:border-slate-600 dark:hover:bg-slate-700">
            Cancel
          </Button>
          <Button
            onClick={handlePrint}
            disabled={busy}
            className="gap-2 bg-emerald-600 text-white hover:bg-emerald-700 dark:bg-emerald-600 dark:text-white dark:hover:bg-emerald-500">
            {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <FileText className="w-4 h-4" />}
            {busy ? 'Preparing...' : 'Print Summary'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
