import React, { useEffect, useState } from 'react';
import { Loader2, RefreshCw } from 'lucide-react';
import { base44 } from '@/api/base44Client';
import { haversineKm } from '@/components/utils/geoUtils';
import { updatePatientLocal } from '@/components/utils/entityMutations';
import { isDriver, isAdmin } from '@/components/utils/userRoles';
import { toast } from 'sonner';

/**
 * Refresh distance from store (owner spec Nov 6 2026; moved to the Store label
 * row Dec 1 2026 so it sits beside the "Distance from store" badge):
 *
 *  Measures the REAL road distance between the assigned store's GPS and the
 *  patient's GPS with the same Google call the new-patient address lookup uses
 *  (getGoogleDrivingDistance), NOT crow flies, and SAVES it on the patient
 *  record (distance_from_store). On the edit delivery form it additionally
 *  clears that stop's extra kilometre override, but ONLY when the new distance
 *  is GREATER than the override already stored there — a refresh may never
 *  shrink paid km.
 *
 * LIMIT (owner spec Nov 7 2026): a DRIVER may refresh a given delivery + delivery
 * date only ONCE. Every refresh writes a KmRefreshLog row (delivery_id +
 * delivery_date + who + old/new km), and a driver is blocked as soon as a row
 * exists for that pair, on any device. Owner / admin / dispatcher are unlimited —
 * the log is still written so the owner can audit who moved a distance.
 */

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

export default function DistanceRefreshBadge({
  patient = null,
  store = null,
  delivery = null,
  currentUser = null,
  disabled = false,
  onDistanceUpdated,
  onPaidKmOverrideCleared,
  onError,
  className = '',
}) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [usedHere, setUsedHere] = useState(false);   // used in THIS session
  const [usedBefore, setUsedBefore] = useState(false); // already logged on the server
  const refreshLimitApplies = !!delivery?.id && isDriver(currentUser) && !isAdmin(currentUser);
  // PAYROLL GATE (owner direction Dec 9 2026): a driver may still refresh a stop
  // on a finished delivery or a finished route — what closes the door is the
  // PAYROLL for that stop's pay period being finalized. Until the period is
  // finalized (draft, or no record yet) the spinner stays available, once per
  // delivery. A finalized period freezes the km the driver was paid on.
  const [payrollFinalized, setPayrollFinalized] = useState(false);
  const [payrollChecked, setPayrollChecked] = useState(false);
  const deliveryDateStr = String(delivery?.delivery_date || '');
  const payrollDriverId = String(delivery?.driver_id || '');
  useEffect(() => {
    let cancelled = false;
    if (!refreshLimitApplies || !deliveryDateStr || !payrollDriverId) {
      setPayrollFinalized(false);
      setPayrollChecked(true);
      return undefined;
    }
    (async () => {
      let finalized = false;
      try {
        const rows = await base44.entities.Payroll.filter({
          driver_id: payrollDriverId,
          pay_period_start: { $lte: deliveryDateStr },
          pay_period_end: { $gte: deliveryDateStr },
        });
        const period = Array.isArray(rows) ? rows[0] : null;
        const status = String(period?.status || 'draft').toLowerCase();
        finalized = !!period && status !== 'draft';
      } catch {
        // A failed payroll lookup must never block a legitimate refresh.
        finalized = false;
      }
      if (!cancelled) { setPayrollFinalized(finalized); setPayrollChecked(true); }
    })();
    return () => { cancelled = true; };
  }, [refreshLimitApplies, deliveryDateStr, payrollDriverId]);

  const refreshLocked = refreshLimitApplies && (usedHere || usedBefore || payrollFinalized);
  const lockReason = payrollFinalized
    ? 'Payroll for this period is finalized — the distance cannot be changed'
    : 'Distance already updated for this delivery — one refresh per delivery';

  useEffect(() => {
    let cancelled = false;
    if (!delivery?.id || !refreshLimitApplies) { setUsedBefore(false); return undefined; }
    (async () => {
      try {
        const rows = await base44.entities.KmRefreshLog.filter({
          delivery_id: String(delivery.id),
          delivery_date: String(delivery.delivery_date || ''),
        });
        if (!cancelled) setUsedBefore(Array.isArray(rows) && rows.length > 0);
      } catch {
        // A failed lookup must never block a legitimate refresh.
        if (!cancelled) setUsedBefore(false);
      }
    })();
    return () => { cancelled = true; };
  }, [delivery?.id, delivery?.delivery_date, refreshLimitApplies]);

  const patientLat = num(patient?.latitude);
  const patientLng = num(patient?.longitude);
  const storeLat = num(store?.latitude);
  const storeLng = num(store?.longitude);
  const hasBothSides = patientLat !== null && patientLng !== null && storeLat !== null && storeLng !== null;

  const handleRefresh = async () => {
    if (disabled || busy) return;
    // ATTEMPT LOG (owner direction Dec 9 2026): every tap leaves one warn line so
    // a "nothing happened" report can be traced instead of guessed. console.log
    // is stripped in prod; warn reaches RemoteLogEntry.
    const _attempt = (outcome) => {
      try {
        console.warn(`[DistanceRefresh] ${outcome} delivery=${delivery?.id || '-'} date=${deliveryDateStr || '-'} status=${delivery?.status || '-'} role=${isAdmin(currentUser) ? 'admin' : isDriver(currentUser) ? 'driver' : 'other'} usedBefore=${usedBefore} usedHere=${usedHere} payrollFinalized=${payrollFinalized} payrollChecked=${payrollChecked} hasGps=${hasBothSides}`);
      } catch (_) { /* logging must never break the tap */ }
    };
    if (refreshLocked) {
      _attempt('blocked');
      setProblem(lockReason);
      toast.error(lockReason);
      onError?.(lockReason);
      return;
    }
    const previousKm = num(patient?.distance_from_store);
    if (!hasBothSides) {
      _attempt('blocked-no-gps');
      setProblem('No patient or store GPS yet — set the address first');
      toast.error('This patient or store has no GPS coordinates yet — set the address first.');
      onError?.('This patient has no GPS coordinates yet — set the address first.');
      return;
    }
    _attempt('started');
    setBusy(true);
    setProblem('');
    try {
      let km = null;
      try {
        const res = await base44.functions.invoke('getGoogleDrivingDistance', {
          originLat: storeLat,
          originLng: storeLng,
          destLat: patientLat,
          destLng: patientLng,
        });
        const driving = res?.data?.distance_km ?? res?.distance_km;
        if (Number.isFinite(Number(driving)) && Number(driving) > 0) km = Number(driving);
      } catch (e) {
        // Google unavailable (key/quota/offline).
      }
      // NO CROW-FLIES FALLBACK (owner report Dec 9 2026): this used to save the
      // straight-line distance when Google was unreachable, which replaced a real
      // road distance with the crow-flies number AND burned the driver's single
      // refresh on it. A refresh must only ever write a real road distance; if the
      // service is unreachable nothing changes and the driver is told.
      if (km === null) {
        _attempt('blocked-no-road-distance');
        const msg = 'Could not reach the distance service — nothing changed, try again';
        setProblem(msg);
        toast.error(msg);
        onError?.(msg);
        setBusy(false);
        return;
      }

      const rounded = Math.round(km * 100) / 100;

      // 1. Save on the patient record (distance_from_store is what payroll reads).
      if (patient?.id) {
        await updatePatientLocal(patient.id, { distance_from_store: rounded });
      }
      onDistanceUpdated?.(rounded);

      // 2. Log the refresh (one per delivery + date for drivers; audit trail for
      // everyone else). Never blocks the save if the log write fails.
      try {
        await base44.entities.KmRefreshLog.create({
          delivery_id: delivery?.id ? String(delivery.id) : '',
          delivery_date: String(delivery?.delivery_date || ''),
          patient_id: patient?.id ? String(patient.id) : '',
          user_id: currentUser?.id ? String(currentUser.id) : '',
          user_name: currentUser?.full_name || currentUser?.user_name || '',
          old_km: previousKm === null ? undefined : previousKm,
          new_km: rounded,
          refreshed_at: new Date().toISOString(),
        });
        if (refreshLimitApplies) setUsedHere(true);
      _attempt(`saved ${previousKm}->${rounded}`);
      } catch (logErr) {
        console.warn('[DistanceRefreshBadge] refresh log failed:', logErr?.message);
      }

      // 3. Extra km override: clear only when the new distance is BIGGER.
      if (delivery) {
        const storedOverride = num(delivery.paid_km_override) || 0;
        if (rounded > storedOverride) onPaidKmOverrideCleared?.(rounded);
      }
    } catch (err) {
      console.warn('[DistanceRefreshBadge] distance refresh failed:', err?.message);
      setProblem('Distance refresh failed — check the connection and retry');
      onError?.('Distance refresh failed. Check the device connection and try again.');
    } finally {
      setBusy(false);
    }
  };

  const roundBase =
    'inline-flex items-center justify-center h-6 w-6 shrink-0 rounded-full border transition-colors select-none';
  // index.css gives EVERY button a 44px min-height (touch targets). This is
  // meant to be a 24px round chip, so the rule is neutralised inline — an inline
  // style is the only thing that beats it without !important games elsewhere.
  // pointerEvents auto (owner direction Dec 9 2026): the delivery form wraps the
  // Store/Status/Time card in pointer-events-none for non-admins once a stop is
  // completed/failed/cancelled, which silently swallowed every driver tap on this
  // chip. A child with pointer-events auto is clickable again inside that card, so
  // a finished stop can still re-measure (payroll permitting) and, when refused,
  // says why instead of doing nothing.
  const roundStyle = { minHeight: 0, minWidth: 0, padding: 0, height: 24, width: 24, flex: '0 0 auto', pointerEvents: 'auto' };
  const enabledCls =
    'bg-emerald-100 text-emerald-700 border-emerald-300 hover:bg-emerald-200 dark:bg-emerald-900/40 dark:text-emerald-300 dark:border-emerald-700 dark:hover:bg-emerald-900/70';
  const disabledCls =
    'bg-slate-100 text-slate-400 border-slate-200 dark:bg-slate-800 dark:text-slate-500 dark:border-slate-700 cursor-not-allowed opacity-60';

  return (
    <button
      type="button"
      onClick={handleRefresh}
      disabled={disabled || busy}
      title={problem || (refreshLocked
        ? lockReason
        : hasBothSides
          ? 'Re-measure the real driving distance between the store and this patient, then save it'
          : 'Patient GPS missing — the distance cannot be measured yet')}
      aria-label="Refresh distance from store"
      style={roundStyle}
      className={`${roundBase} ${disabled || busy || !hasBothSides || refreshLocked ? disabledCls : enabledCls} ${problem ? 'ring-1 ring-red-400 border-red-300 dark:ring-red-600' : ''} ${className}`}>
      {busy
        ? <Loader2 className="w-3.5 h-3.5 animate-spin" />
        : <RefreshCw className="w-3.5 h-3.5" />}
    </button>
  );
}