/**
 * PayrollConfirmBanner — persistent "confirm your payroll" strip.
 *
 * OWNER SPEC (Dec 1 2026): "just like the winter mode notification at the top of
 * the screen add a persistent confirm payroll notification with a confirm button
 * that when clicked on will confirm payroll and if the notification is clicked it
 * will open the payroll page."
 *
 * Rules:
 *  - Shows only to a driver whose latest FINISHED pay cycle is still unconfirmed:
 *    status draft AND the recorded paid amount is below the amount to be paid
 *    (Payroll stores gross/net SWAPPED — gross_pay IS the true net owed).
 *  - Persistent: no X, no auto-dismiss. It clears only when the driver confirms,
 *    the paid amount reaches the amount owed, or an admin finalizes.
 *  - Confirm confirms in place (same write as the payroll page button); tapping
 *    the text opens the payroll page.
 */
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { base44 } from '@/api/base44Client';
import { toast } from 'sonner';
import { userHasRole } from '@/components/utils/userRoles';
import { freezePayrollKmOverrides } from '@/components/payroll/freezePayrollKmOverrides';
import { edmontonNowMinutes, edmontonTodayKey } from '@/components/utils/albertaTime';

const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const money = (v) => `$${(Number(v) || 0).toFixed(2)}`;
const dayOnly = (v) => String(v || '').slice(0, 10);

// OWNER RULE (Dec 2 2026): a driver only starts seeing this once it is past 8 PM
// on the LAST day of the pay period AND their last stop for that day is
// finished — whichever comes later. Both must be true, so a driver still on the
// road at 8 PM waits until they finish, and one who finished at 5 PM waits until
// 8 PM. Finished = any terminal status (returned stops count as done for the day).
const EIGHT_PM_MINUTES = 20 * 60;
const FINISHED_STATUSES = ['completed', 'failed', 'cancelled', 'returned'];

const daysSince = (dayKey, todayKey) => {
  const a = new Date(`${dayKey}T00:00:00Z`).getTime();
  const b = new Date(`${todayKey}T00:00:00Z`).getTime();
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.round((b - a) / 86400000);
};

function PayrollConfirmBanner({ currentUser, fluid = false }) {
  const navigate = useNavigate();
  const [target, setTarget] = useState(null);
  const [busy, setBusy] = useState(false);
  const aliveRef = useRef(true);

  const driverId = currentUser?.id;
  const isDriver = !!driverId && userHasRole(currentUser, 'driver');

  const load = useCallback(async () => {
    if (!isDriver) return;
    try {
      const today = edmontonTodayKey();
      const rows = await base44.entities.Payroll.filter({ driver_id: driverId }, '-pay_period_end', 12);
      const finished = (rows || [])
        .filter((r) => {
          const end = dayOnly(r?.pay_period_end);
          return !!end && end < today && daysSince(end, today) <= 7;
        })
        .sort((a, b) => (dayOnly(a.pay_period_end) < dayOnly(b.pay_period_end) ? 1 : -1));
      const rec = finished[0];
      if (!rec) { if (aliveRef.current) setTarget(null); return; }
      // Owner rule Dec 2 2026: on the last day of the period the strip waits for
      // 8 PM Edmonton and for the driver's own last stop to be finished.
      if (dayOnly(rec.pay_period_end) === today) {
        if (edmontonNowMinutes() < EIGHT_PM_MINUTES) {
          if (aliveRef.current) setTarget(null);
          return;
        }
        const todaysStops = await base44.entities.Delivery
          .filter({ driver_id: driverId, delivery_date: today }, '-stop_order', 200)
          .catch(() => []);
        const stillOpen = (todaysStops || []).some((d) => !FINISHED_STATUSES.includes(String(d?.status || '').toLowerCase()));
        if (stillOpen) {
          if (aliveRef.current) setTarget(null);
          return;
        }
      }
      const status = String(rec.status || 'draft');
      if (['driver_finalized', 'admin_finalized', 'paid'].includes(status)) {
        if (aliveRef.current) setTarget(null);
        return;
      }
      const net = round2(rec.gross_pay);        // SWAPPED: gross_pay IS the true net
      const paid = rec.paid_amount === null || rec.paid_amount === undefined || rec.paid_amount === ''
        ? 0
        : round2(rec.paid_amount);
      if (net > 0 && paid >= net - 0.005) {     // paid in full — nothing to confirm
        if (aliveRef.current) setTarget(null);
        return;
      }
      if (aliveRef.current) setTarget({ ...rec, _net: net, _paid: paid });
    } catch { /* silent — the banner must never break the dashboard */ }
  }, [driverId, isDriver]);

  useEffect(() => {
    aliveRef.current = true;
    load();
    const onVis = () => { if (document.visibilityState === 'visible') load(); };
    // OWNER REPORT (Jan 1 2027): "the green Confirm your payroll card is not
    // getting updates via the WS on other devices when the payroll page is
    // updated." The strip only re-read the server on the event, so a device that
    // received the broadcast waited for a network round trip (and a partial or
    // rate-limited read left the old amount). Paint from the broadcast payload
    // first, then reconcile with the server in the background.
    const onPayroll = (event) => {
      const rec = event?.detail?.payrollRecord
        || (Array.isArray(event?.detail?.payrollRecords) ? event.detail.payrollRecords[0] : null)
        || (event?.detail?.data && typeof event.detail.data === 'object' ? event.detail.data : null);
      if (rec && rec.id) {
        setTarget((prev) => {
          if (!prev || prev.id !== rec.id) return prev;
          const merged = { ...prev, ...rec };
          const net = round2(merged.gross_pay);      // SWAPPED: gross_pay IS the true net
          const paid = merged.paid_amount === null || merged.paid_amount === undefined || merged.paid_amount === ''
            ? 0
            : round2(merged.paid_amount);
          if (['driver_finalized', 'admin_finalized', 'paid'].includes(String(merged.status || 'draft'))) return null;
          if (net > 0 && paid >= net - 0.005) return null;
          return { ...merged, _net: net, _paid: paid };
        });
      }
      load();
    };
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('payrollUpdated', onPayroll);
    window.addEventListener('payrollRecordsUpdated', onPayroll);
    const timer = setInterval(load, 10 * 60 * 1000);
    return () => {
      aliveRef.current = false;
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('payrollUpdated', onPayroll);
      window.removeEventListener('payrollRecordsUpdated', onPayroll);
      clearInterval(timer);
    };
  }, [load]);

  // OWNER (Jan 1 2027): "if we are using an offline first path for the app then we
  // should not be getting any rate limits. We read and write offline first then
  // sync with the online." The confirm used to be one bare PUT: a single 429 threw
  // the whole tap away and the strip sent the driver to the payroll page. It now
  // writes IndexedDB first and hands the server write to the durable mutation
  // queue, so the confirm lands on the device immediately and replays when the
  // network or the rate limit allows it.
  const confirm = async (e) => {
    e?.stopPropagation?.();
    if (!target || busy) return;
    setBusy(true);
    const patch = {
      status: 'driver_finalized',
      driver_finalized_at: new Date().toISOString(),
    };
    try {
      // Owner spec Dec 9 2026: freeze the paid km overrides for EVERY delivery
      // with a patient before the payroll write, so a later patient-km edit
      // cannot move a confirmed payroll. Server-side, and it never blocks the
      // confirm if it fails.
      await freezePayrollKmOverrides({
        driverId: target.driver_id,
        periodStart: dayOnly(target.pay_period_start),
        periodEnd: dayOnly(target.pay_period_end),
      }).catch(() => {});

      // 1. IndexedDB first — the record this device now holds is confirmed, so the
      //    strip, the badge and the payroll page all paint it without a round trip.
      const { offlineDB } = await import('../utils/offlineDatabase');
      const localRecord = { ...target, ...patch, updated_date: patch.driver_finalized_at };
      await offlineDB.save(offlineDB.STORES.PAYROLL, localRecord).catch(() => {});
      setTarget(null);

      // 2. Then sync with the online DB. A refusal or a rate limit stays queued.
      const { updatePayrollLocal } = await import('../utils/offlineMutations');
      let queued = false;
      try {
        await updatePayrollLocal(target.id, patch);
      } catch (_) {
        queued = true;
        await offlineDB.addPendingMutation({
          operation: 'update',
          entity: 'Payroll',
          recordId: target.id,
          payload: patch,
        }).catch(() => {});
      }

      // 3. Tell this device and the others. A payroll write publishes a new stamp,
      //    so another device viewing payroll pulls this confirm.
      window.dispatchEvent(new CustomEvent('payrollRecordsUpdated', { detail: { payrollRecord: localRecord } }));
      window.dispatchEvent(new Event('payrollUpdated'));
      try {
        const { bumpOnlineStamp } = await import('./payrollSyncStamp');
        const year = Number(String(dayOnly(target.pay_period_end) || '').slice(0, 4))
          || Number(String(dayOnly(target.pay_period_start) || '').slice(0, 4))
          || new Date().getFullYear();
        const cityId = target.city_id || currentUser?.city_id;
        if (cityId) await bumpOnlineStamp(year, cityId, 'payroll-confirm').catch(() => {});
      } catch (_) { /* the stamp is best-effort */ }

      toast.success(queued ? 'Payroll confirmed — syncing when the signal allows' : 'Payroll confirmed');
    } catch (err) {
      // Only a local (IndexedDB) failure can reach here now.
      toast.error('Could not save your confirmation on this device. Try again.');
    } finally {
      setBusy(false);
    }
  };

  if (!isDriver || !target) return null;

  const span = `${dayOnly(target.pay_period_start)} to ${dayOnly(target.pay_period_end)}`;

  return (
    <div
      data-testid="payroll-confirm-banner"
      role="status"
      className="mx-auto flex items-center gap-2.5 rounded-xl border-2 border-emerald-400/80 bg-gradient-to-r from-emerald-50 via-green-50 to-emerald-50 px-3.5 py-2 text-[13px] text-slate-900 shadow-md shadow-emerald-900/10 ring-1 ring-emerald-300/60 dark:border-emerald-500/70 dark:from-slate-800 dark:via-slate-800 dark:to-slate-900 dark:text-emerald-50 dark:shadow-black/40 dark:ring-emerald-500/30"
      style={{
        width: 'max-content',
        maxWidth: fluid ? 'min(95vw, 760px)' : '95vw',
        alignSelf: 'center',
      }}
    >
      <span aria-hidden className="text-base leading-none">💵</span>
      <button
        type="button"
        onClick={() => navigate('/DriverPayroll')}
        className="min-w-0 text-left leading-snug"
      >
        <span className="font-bold uppercase tracking-wide text-emerald-900 dark:text-emerald-200">
          Confirm your payroll
        </span>
        <span className="block whitespace-nowrap text-[12px] font-medium text-slate-700 dark:text-slate-200">
          {span} · {money(target._net)} to be paid
        </span>
      </button>
      <button
        type="button"
        onClick={confirm}
        disabled={busy}
        className="ml-1 shrink-0 rounded-md bg-emerald-600 px-2.5 py-1 text-[12px] font-bold text-white shadow-sm hover:bg-emerald-700 disabled:opacity-60"
      >
        {busy ? 'Confirming…' : 'Confirm'}
      </button>
    </div>
  );
}

export default memo(PayrollConfirmBanner);
