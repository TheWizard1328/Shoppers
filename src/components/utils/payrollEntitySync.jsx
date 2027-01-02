/**
 * payrollEntitySync.js
 * 
 * Keeps the Payroll entity records in sync with the live-calculated payrollData values.
 * When deliveries change, the UI recalculates payrollData in real-time via useMemo,
 * but the persisted Payroll entity records can become stale. This module detects
 * drift and updates the entity so that the database always reflects what the UI shows.
 */
import { base44 } from '@/api/base44Client';
import { sumDeductionAmounts, getPeriodNetAmount } from '@/components/payroll/payrollSummaryCalculations';
import { applyRecurringOverrides } from '@/components/utils/deductionHelpers';
import { liveTotalsShrinkRecord } from '@/components/payroll/payrollCompleteness';

// Round currency values to 2 decimals
const round2 = (v) => Math.round((v || 0) * 100) / 100;

/**
 * Compare live-calculated payroll stats against the persisted Payroll record
 * and update the entity if any tracked field has drifted.
 *
 * @param {Array} payrollData - live-calculated driver payroll array from useMemo
 * @param {Function} getDriverPayrollRecord - fn(driverId) => record | undefined
 * @param {Function} onRecordsUpdated - callback after records are updated
 */
export async function syncPayrollRecordsWithLiveData(payrollData, getDriverPayrollRecord, onRecordsUpdated, options = {}) {
  // Owner Oct 30 2026: the payroll REFRESH must update a period's stored totals
  // even after the driver confirmed / the admin finalized it. Pass
  // { forceFinalized: true } from the manual-refresh path only — background
  // syncs keep the freeze so confirmed amounts can't drift on their own.
  const forceFinalized = options.forceFinalized === true;
  // OWNER FIX Dec 2 2026: gross_pay must hold the AMOUNT TO BE PAID (the UI Net
  // row), not grandTotal + tax - deductions with bonus and app fee left out. The
  // banner, the arrears job and the confirm dialog all read that one number, and
  // Robert's Nov 16-30 record sat at $2009.06 while the page showed $2725.17.
  if (!payrollData || payrollData.length === 0) return;

  const updatedRecords = [];

  const updatesToApply = [];

  for (const data of payrollData) {
    if (data.totalDeliveries === 0) continue;

    const record = getDriverPayrollRecord(data.driver.id);
    if (!record) continue; // No persisted record yet — auto-create handles this

    // 'paid' records are fully locked — skip everything.
    // 'draft' records sync ALL pay totals + the deductions snapshot.
    // 'driver_finalized' / 'admin_finalized' records keep their pay totals frozen
    // but STILL receive the deductions snapshot from AppUser.deductions — that's
    // the source of truth for recurring deductions, and admins add/adjust them
    // between driver-confirmation and admin-payment.
    const recordStatus = record.status || 'draft';
    if (recordStatus === 'paid') continue;
    // 'paid' stays fully locked. A forced (manual refresh) sync also rewrites
    // driver_finalized / admin_finalized totals; the background sync does not.
    const canSyncTotals = (recordStatus === 'draft') ||
      (forceFinalized && (recordStatus === 'driver_finalized' || recordStatus === 'admin_finalized'));
    const canSyncDeductions = true; // any non-paid status

    const updates = {};
    let hasDrift = false;

    // OWNER REPORT (Jan 1 2027): Robert's Dec 16-31 went from 306 deliveries
    // (gross 2,232.15, payable 2,999.57) to 228 (gross 1,617.87, payable 1,845.37)
    // because a refresh wrote the page's PARTIAL delivery read over the stored
    // record, and the summary PDF then printed the shrunken row. A sync may add to
    // a record's delivery-backed totals or correct them by a hair, but it may not
    // replace them with a smaller set: that is a thin read, not a real change.
    const liveIsShort = canSyncTotals && liveTotalsShrinkRecord(record, data);
    if (liveIsShort) {
      console.warn('[PayrollSync] refused to shrink delivery totals', {
        driver: data.driver?.user_name || data.driver?.id,
        stored: record.total_deliveries, live: data.totalDeliveries,
      });
    }

    if (canSyncTotals && !liveIsShort) {
      // IMPORTANT: paid_amount, bonus_pay, app_fee_amount, app_fee_percentage remain
      // user-editable and are NOT auto-synced.
      // deductions + total_deductions ARE synced to AppUser.deductions as the source
      // of truth — otherwise a newly-added recurring deduction on the driver's
      // AppUser would never propagate into existing draft Payroll records.
      // OWNER REPORT Dec 2 2026: "the App Fees and bonus values keep updating
      // then clearing ... the Bonus is trying to be calculated upon refresh and
      // is not being stored in the snapshot." Bonus and app fee are SNAPSHOT
      // values owned by the record, never re-derived here: a sync that ran
      // before the page had hydrated its edits read them as 0, wrote 0 back,
      // and the bonus flipped to $0 (Robert lost $208.51, Erin $65.77) while
      // gross_pay was recomputed from the zeroed bonus. They are read from the
      // record only, so a refresh can never wipe them.
      const liveBonusPay = round2(Number(record.bonus_pay) || 0);
      const liveAppFeeAmount = round2(Number(record.app_fee_amount) || 0);

      const liveValues = {
        total_deliveries: data.totalDeliveries,
        total_extra_km: round2(data.totalExtraKm),
        total_oversized_deliveries: data.oversizedCount,
        total_after_hours_deliveries: data.afterHoursCount || 0,
        // gross_pay = the true amount to be paid (the UI Net row)
        gross_pay: round2(getPeriodNetAmount({
          grandTotal: data.grandTotal || 0,
          taxAmount: data.taxAmount || 0,
          bonusPay: liveBonusPay,
          deductions: data.deductionsArray || [],
          appFeeAmount: liveAppFeeAmount,
        })),
        net_pay: round2(data.grandTotal),
        // Correctly named mirrors (owner request Dec 24 2026).
        payable_amount: round2(getPeriodNetAmount({
          grandTotal: data.grandTotal || 0,
          taxAmount: data.taxAmount || 0,
          bonusPay: liveBonusPay,
          deductions: data.deductionsArray || [],
          appFeeAmount: liveAppFeeAmount,
        })),
        base_pay: round2(data.grandTotal),
        tax_amount: round2(data.taxAmount),
        pay_rate_per_delivery: round2(data.payRate),
        extra_km_rate: round2(data.extraKmRate),
        extra_km_limit: round2(data.extraKmLimit),
        oversized_item_rate: round2(data.oversizedRate),
        gst_hst_enabled: data.gstHstEnabled || false,
      };

      for (const [key, liveVal] of Object.entries(liveValues)) {
        const storedVal = typeof liveVal === 'boolean' ? (record[key] || false) : round2(record[key]);
        if (liveVal !== storedVal) {
          updates[key] = liveVal;
          hasDrift = true;
        }
      }
    }

    // Sync the RECURRING deductions snapshot to AppUser.deductions (period-overlap
    // filtered) for any record that isn't 'paid'. One-time extras (is_one_time: true)
    // live ONLY on the Payroll record — they don't exist on AppUser at all, so they
    // can never appear in `data.deductionsArray` (the live-calculated recurring set).
    // BUG FIX: comparing the full stored list (recurring + one-time) against the
    // recurring-only live list always flagged one-time entries as "missing from
    // live" and wholesale-replaced `record.deductions` with the recurring set,
    // silently deleting every one-time deduction the moment this effect re-ran
    // (e.g. right after adding one). Now the drift check + rebuild only ever
    // touch the recurring subset and always re-append the preserved one-time ones.
    if (canSyncDeductions) {
      const storedDeductions = Array.isArray(record.deductions) ? record.deductions : [];
      // owner per-cycle overrides of recurring deductions hide the live entry
      const liveDeductions = applyRecurringOverrides(Array.isArray(data.deductionsArray) ? data.deductionsArray : [], storedDeductions);
      const storedOneTime = storedDeductions.filter((d) => d?.is_one_time);
      const storedRecurring = storedDeductions.filter((d) => !d?.is_one_time);
      const sameDeduction = (a, b) =>
        (a?.name || '') === (b?.name || '') && (round2(a?.amount) === round2(b?.amount)) &&
        (a?.start_date || '') === (b?.start_date || '') && (a?.end_date || '') === (b?.end_date || '');
      const liveHasNew =
        liveDeductions.some((d) => !storedRecurring.some((s) => sameDeduction(d, s)));
      const storedMissingLive =
        storedRecurring.some((s) => !liveDeductions.some((d) => sameDeduction(s, d)));
      const combinedLive = [...liveDeductions, ...storedOneTime];
      const liveTotal = round2(sumDeductionAmounts(combinedLive));
      const storedTotal = round2(record.total_deductions || 0);
      if (liveDeductions.length > 0 && (liveHasNew || storedMissingLive)) {
        updates.deductions = combinedLive;
        if (storedTotal !== liveTotal) {
          updates.total_deductions = liveTotal;
        }
        hasDrift = true;
      } else if (liveDeductions.length === 0 && storedRecurring.length > 0) {
        updates.deductions = storedOneTime;
        if (storedTotal !== round2(sumDeductionAmounts(storedOneTime))) {
          updates.total_deductions = round2(sumDeductionAmounts(storedOneTime));
        }
        hasDrift = true;
      } else if (liveDeductions.length > 0 && storedTotal !== liveTotal) {
        updates.total_deductions = liveTotal;
        hasDrift = true;
      }
    }

    // Patch missing company_id and wrong pay_period_type on existing draft records
    if (!record.company_id && data.driver?.company_id) {
      updates.company_id = data.driver.company_id;
      hasDrift = true;
    }
    const driverPayCycle = data.driver?.pay_cycle_type;
    if (driverPayCycle && record.pay_period_type !== driverPayCycle && record.status === 'draft') {
      updates.pay_period_type = driverPayCycle;
      hasDrift = true;
    }

    if (hasDrift) {
      updatesToApply.push({ data, record, updates });
    }
  }

  for (const item of updatesToApply) {
    try {
      await base44.entities.Payroll.update(item.record.id, item.updates);
      updatedRecords.push({ driverId: item.data.driver.id, recordId: item.record.id, updates: item.updates });
      console.log(`🔄 [PayrollSync] Updated record for ${item.data.driver.user_name || item.data.driver.id}:`, Object.keys(item.updates).join(', '));
    } catch (err) {
      console.warn(`⚠️ [PayrollSync] Failed to update record ${item.record.id}:`, err);
    }
  }

  if (updatedRecords.length > 0 && onRecordsUpdated) {
    onRecordsUpdated(updatedRecords);
  }

  return updatedRecords;
}