import { useState, useEffect, useRef } from 'react';
import { offlineDB } from '@/components/utils/offlineDatabase';
import { base44 } from '@/api/base44Client';
import { globalFilters } from '@/components/utils/globalFilters';
import { userHasRole } from '@/components/utils/userRoles';
import { ensurePrimaryContactCompanyIds } from '@/components/utils/companyScope';
import { edmontonTodayKey } from '@/components/utils/albertaTime';
import { getPayableAmount } from '@/components/payroll/payrollAmounts';

/**
 * Hook that resolves the gross_pay badge amount for the selected driver
 * based on the dashboard's selected date and the driver's pay cycle type.
 * Reads from offline DB first; falls back to API only on cache miss.
 */
// A forced (network) payroll read is pointless more than once every two minutes:
// smartRefreshComplete, pullToSyncComplete and the payroll events all fired on the
// same refresh cycle, so one cycle could cost three Payroll GETs. That traffic
// counted against the 210 requests/60s per-caller limit and showed up as a
// RATE LIMIT toast on Payroll (Nov 14 2026).
const FORCED_FETCH_MIN_INTERVAL_MS = 120000;

// OWNER REPORT (Jan 1 2027): the badge dropped to 2087.07 the moment the payroll
// page opened. With the page fetching January while it displayed the Dec cycle,
// the page could not find the real record and wrote a fresh, partial one, and a
// fresh timestamp beat the real row. Rank a COMPLETE record (one that carries the
// payable amount, or the full money set) above an incomplete one, then by time.
const _payrollRowRank = (row) => {
  if (!row) return -1;
  const hasPayable = row.payable_amount !== undefined && row.payable_amount !== null;
  const hasFullSet = row.bonus_pay !== undefined && row.app_fee_amount !== undefined;
  return (hasPayable ? 2 : 0) + (hasFullSet ? 1 : 0);
};
const _newestPayrollRow = (rows) => (rows || [])
  .filter(Boolean)
  .sort((a, b) => {
    const rank = _payrollRowRank(b) - _payrollRowRank(a);
    if (rank !== 0) return rank;
    return new Date(b.updated_date || b.created_date || 0) - new Date(a.updated_date || a.created_date || 0);
  })[0] || null;

export function usePayrollBadge(currentUser, appUsers, dataLoaded) {
  const [currentPayrollGrossPay, setCurrentPayrollGrossPay] = useState(null);
  const lastNetworkFetchRef = useRef(0);

  // OWNER REQUEST (Jan 1 2027): "the sidebar driver payroll badge needs the same WS
  // updates as the Confirm Your Payroll card does. because it currently waits till
  // the refresh manager updates it." A Payroll websocket event now repaints the
  // badge straight from the broadcast record, so the sidebar follows the payroll
  // page (and any other device) instead of waiting for a refresh cycle. Only a
  // COMPLETE record paints: realtimeSync forwards partial payroll payloads
  // (total_deliveries + gross_pay) and those must never overwrite the amount.
  useEffect(() => {
    if (!currentUser || !dataLoaded) return;

    const isCompletePayrollRecord = (r) => !!r && r.bonus_pay !== undefined && r.app_fee_amount !== undefined &&
      ((r.payable_amount !== undefined && r.payable_amount !== null) || (r.gross_pay !== undefined && r.gross_pay !== null));

    const targetDriverId = () => {
      const viewerIsDriver = userHasRole(currentUser, 'driver') && !userHasRole(currentUser, 'admin');
      if (viewerIsDriver) return currentUser.id;
      const picked = globalFilters.getSelectedDriverId();
      return picked && picked !== 'all' ? picked : null;
    };

    const onPayrollEvent = (event) => {
      const rec = event?.detail?.data || event?.detail?.record;
      if (!isCompletePayrollRecord(rec)) return;
      const selectedDate = globalFilters.getSelectedDate() || edmontonTodayKey();
      if (!(rec.pay_period_start <= selectedDate && rec.pay_period_end >= selectedDate)) return;
      const target = targetDriverId();
      // A company-primary admin's badge is the whole company: leave that path to
      // its own forced refresh rather than paint one driver's row.
      if (!target || rec.driver_id !== target) return;
      const amount = getPayableAmount(rec);
      if (amount === null || amount === undefined || Number.isNaN(Number(amount))) return;
      setCurrentPayrollGrossPay(Number(amount));
      offlineDB.save(offlineDB.STORES.PAYROLL, rec).catch(() => {});
    };

    window.addEventListener('payrollUpdated', onPayrollEvent);
    window.addEventListener('payrollRecordsUpdated', onPayrollEvent);
    return () => {
      window.removeEventListener('payrollUpdated', onPayrollEvent);
      window.removeEventListener('payrollRecordsUpdated', onPayrollEvent);
    };
  }, [currentUser, dataLoaded]);

  useEffect(() => {
    if (!currentUser || !dataLoaded) return;

    const fetchPayroll = async (forceFresh = false) => {
      // Use the dashboard's selected date (not today) to find the correct pay period
      const selectedDate = globalFilters.getSelectedDate() || edmontonTodayKey();

      // ── COMPANY PRIMARY CONTACT (owner directive Dec 15 2026) ──────────────
      // "If an Admin is also the Company Primary contact then that user should be
      // seeing the total payroll for all of that companies drivers on the Sidebar
      // Payroll link badge." An admin who is the company's primary contact gets the
      // WHOLE company's current pay period, never one driver's slice.
      const isAdminViewer = userHasRole(currentUser, 'admin');
      if (isAdminViewer) {
        let primaryCompanyIds = null;
        try { primaryCompanyIds = await ensurePrimaryContactCompanyIds(currentUser); } catch (_) { primaryCompanyIds = null; }
        if (primaryCompanyIds && primaryCompanyIds.size > 0) {
          // OWNER REPORT (Dec 24 2026): "the side bar is wrong with the missing
          // bonus and app fees" — the badge read $1,765.90 while Payroll showed
          // $1,325.65, a $440.25 gap. gross_pay is NOT the raw delivery pay here:
          // PayrollSummaryCard writes gross_pay = getPeriodNetAmount(...), which is
          // base + tax - deductions + bonus + app fee. net_pay is the raw base.
          // Adding bonus_pay and app_fee_amount again double-counted both, so the
          // badge must read the payable amount alone — through the shared helper,
          // which prefers the correctly named payable_amount and falls back to the
          // legacy gross_pay so a cached row still reads right.
          const sumRow = (p) => getPayableAmount(p);
          const inPeriod = (p) => p && primaryCompanyIds.has(String(p.company_id || '')) &&
            p.pay_period_start <= selectedDate && p.pay_period_end >= selectedDate;
          let rows = [];
          try {
            const cached = await offlineDB.getAll(offlineDB.STORES.PAYROLL).catch(() => []);
            rows = (cached || []).filter(inPeriod);
          } catch (_) { rows = []; }
          if (rows.length === 0 && forceFresh) {
            const fetched = await Promise.all(
              [...primaryCompanyIds].map((id) => base44.entities.Payroll.filter({ company_id: id }).catch(() => []))
            );
            const flat = fetched.flat().filter(Boolean);
            if (flat.length > 0) await offlineDB.bulkSave(offlineDB.STORES.PAYROLL, flat).catch(() => {});
            rows = flat.filter(inPeriod);
          }
          // A company with no payroll rows for the period shows no badge at all,
          // exactly like a single driver with no record.
          setCurrentPayrollGrossPay(rows.length > 0 ? rows.reduce((sum, p) => sum + sumRow(p), 0) : null);
          return;
        }
      }

      // Determine which driver to show payroll for
      const did = userHasRole(currentUser, 'driver') && !userHasRole(currentUser, 'admin')
        ? currentUser.id
        : (globalFilters.getSelectedDriverId() !== 'all' ? globalFilters.getSelectedDriverId() : null);

      if (!did) {
        setCurrentPayrollGrossPay(null);
        return;
      }

      try {
        if (!forceFresh) {
          // 1. Try offline DB first
          // OWNER SPEC (Nov 30 2026): the badge only needs THIS driver's pay
          // period, so read it by index instead of getAll(payroll). The full
          // store scan was one of the two 6s IDB timeouts on dashboard boot.
          // OWNER REPORT (Jan 1 2027): "the side bar badge drops again to 2087.07"
          // for Robert while the card and the record both read 2936.12. The
          // server keeps ONE row per driver+period (the page deletes duplicates),
          // but a deleted duplicate stays in this device's IDB for ever, and
          // getPayrollForDriverPeriod returned the FIRST index hit — so the badge
          // painted the ghost until a forced read replaced it, then the next
          // non-forced read painted the ghost again. Pick the newest row instead.
          const matches = (await offlineDB.getByIndex(offlineDB.STORES.PAYROLL, 'driver_id', String(did)).catch(() => [])) || [];
          const match = _newestPayrollRow((matches || [])
            .filter((p) => p && p.pay_period_start <= selectedDate && p.pay_period_end >= selectedDate));
          if (match) {
            // OWNER SPEC (Oct 26 2026): a matched pay period with $0 (or negative)
            // must STILL show — the old `|| null` zero-eater hid the badge for $0.
            const total = getPayableAmount(match);
            setCurrentPayrollGrossPay(total);
            return;
          }
        }

        // 2. Fetch fresh from API and update offline cache — at most once every
        // two minutes even when several refresh events land together.
        if (forceFresh && (Date.now() - lastNetworkFetchRef.current) < FORCED_FETCH_MIN_INTERVAL_MS) return;
        lastNetworkFetchRef.current = Date.now();
        const ps = await base44.entities.Payroll.filter({ driver_id: did });
        if (ps && ps.length > 0) {
          await offlineDB.bulkSave(offlineDB.STORES.PAYROLL, ps);
        }
        const inPeriodRows = (ps || []).filter(p =>
          p.pay_period_start <= selectedDate && p.pay_period_end >= selectedDate
        );
        const c = _newestPayrollRow(inPeriodRows);
        setCurrentPayrollGrossPay(c ? getPayableAmount(c) : null);
        // A forced read is the authority: drop any local row for this period the
        // server no longer has, so the next IDB-first paint cannot show a ghost.
        if (c) {
          try {
            const serverIds = new Set((ps || []).map((p) => String(p.id)));
            const local = (await offlineDB.getByIndex(offlineDB.STORES.PAYROLL, 'driver_id', String(did)).catch(() => [])) || [];
            for (const row of local) {
              if (!row || serverIds.has(String(row.id))) continue;
              if (row.pay_period_start <= selectedDate && row.pay_period_end >= selectedDate) {
                await offlineDB.deleteRecord(offlineDB.STORES.PAYROLL, row.id).catch(() => {});
              }
            }
          } catch (_) { /* IDB cleanup is best-effort */ }
        }
      } catch {
        setCurrentPayrollGrossPay(null);
      }
    };

    const handleForceFresh = () => fetchPayroll(true);

    // NOTE: the filter handler used to pass the EVENT to fetchPayroll as its
    // first argument, which read as `forceFresh = true` and forced a network read
    // on every filter change. Explicit wrapper keeps that on the IDB path.
    const handleFiltersChanged = () => fetchPayroll(false);

    fetchPayroll();
    window.addEventListener('globalFiltersChanged', handleFiltersChanged);
    window.addEventListener('payrollUpdated', handleForceFresh);
    window.addEventListener('payrollRecordsUpdated', handleForceFresh);
    window.addEventListener('pullToSyncComplete', handleForceFresh);
    window.addEventListener('smartRefreshComplete', handleForceFresh);
    return () => {
      window.removeEventListener('globalFiltersChanged', handleFiltersChanged);
      window.removeEventListener('payrollUpdated', handleForceFresh);
      window.removeEventListener('payrollRecordsUpdated', handleForceFresh);
      window.removeEventListener('pullToSyncComplete', handleForceFresh);
      window.removeEventListener('smartRefreshComplete', handleForceFresh);
    };
  }, [currentUser, dataLoaded, appUsers]);

  return currentPayrollGrossPay;
}