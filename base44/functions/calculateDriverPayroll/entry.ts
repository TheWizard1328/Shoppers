import { createClientFromRequest } from 'npm:@base44/sdk@0.8.25';

/**
 * calculateDriverPayroll
 * 
 * Triggered by an entity automation whenever a Delivery status changes to or from
 * a "finished" state (completed, failed, cancelled) or an "active" state
 * (pending, in_transit, en_route).
 * 
 * Recalculates the driver's Payroll record for the pay period that contains
 * the delivery's date, using the same logic as getDriverPayrollStats.
 * 
 * Only updates Payroll records that are still in 'draft' status — finalized
 * records are left untouched.
 */

const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

// Determine the pay period date range for a given date and pay cycle type
const getPayPeriodRange = (deliveryDate, payCycleType) => {

// Logistics company that owns every RxDeliver stop (same constant as deliveryIdentity.jsx).
const LOGISTICS_COMPANY_ID = '69c753c2d8261cec3a2a2b81';
  const date = new Date(deliveryDate + 'T00:00:00');
  const year = date.getFullYear();
  const month = date.getMonth();
  const day = date.getDate();

  switch (payCycleType) {
    case 'weekly': {
      const dayOfWeek = date.getDay(); // 0=Sun
      const daysFromMonday = (dayOfWeek + 6) % 7;
      const monday = new Date(date);
      monday.setDate(day - daysFromMonday);
      const sunday = new Date(monday);
      sunday.setDate(monday.getDate() + 6);
      return {
        start: monday.toISOString().slice(0, 10),
        end: sunday.toISOString().slice(0, 10),
        type: 'weekly'
      };
    }
    case 'biweekly': {
      // Anchor: first Monday on or before Jan 1 of the year
      const jan1 = new Date(year, 0, 1);
      const jan1Day = jan1.getDay();
      const daysFromMonday = (jan1Day + 6) % 7;
      const anchor = new Date(year, 0, 1 - daysFromMonday);
      const msPerDay = 24 * 60 * 60 * 1000;
      const daysSinceAnchor = Math.floor((date - anchor) / msPerDay);
      const periodNumber = Math.floor(daysSinceAnchor / 14);
      const periodStart = new Date(anchor.getTime() + periodNumber * 14 * msPerDay);
      const periodEnd = new Date(periodStart.getTime() + 13 * msPerDay);
      return {
        start: periodStart.toISOString().slice(0, 10),
        end: periodEnd.toISOString().slice(0, 10),
        type: 'biweekly'
      };
    }
    case 'semimonthly': {
      if (day <= 15) {
        const end = new Date(year, month, 15);
        return {
          start: new Date(year, month, 1).toISOString().slice(0, 10),
          end: end.toISOString().slice(0, 10),
          type: 'semimonthly'
        };
      } else {
        const lastDay = new Date(year, month + 1, 0).getDate();
        return {
          start: new Date(year, month, 16).toISOString().slice(0, 10),
          end: new Date(year, month, lastDay).toISOString().slice(0, 10),
          type: 'semimonthly'
        };
      }
    }
    case 'monthly':
    default: {
      const lastDay = new Date(year, month + 1, 0).getDate();
      return {
        start: new Date(year, month, 1).toISOString().slice(0, 10),
        end: new Date(year, month, lastDay).toISOString().slice(0, 10),
        type: 'monthly'
      };
    }
  }
};

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);

    // Parse the entity automation payload
    const body = await req.json();
    const deliveryData = body?.data;
    const eventType = body?.event?.type;

    if (!deliveryData) {
      return Response.json({ success: false, error: 'No delivery data in payload' }, { status: 400 });
    }

    const driverId = deliveryData.driver_id;
    const deliveryDate = deliveryData.delivery_date;

    if (!driverId || !deliveryDate) {
      console.log('⏭️ [PayrollCalc] Skipping — no driver_id or delivery_date on record');
      return Response.json({ success: true, skipped: true, reason: 'no_driver_or_date' });
    }

    console.log(`🔄 [PayrollCalc] Triggered by ${eventType} on delivery ${deliveryData.id} — driver: ${driverId}, date: ${deliveryDate}, status: ${deliveryData.status}`);

    // Get driver's AppUser record for pay rates and pay cycle
    const appUserRecords = await base44.asServiceRole.entities.AppUser.filter({ user_id: driverId });
    const appUser = appUserRecords?.[0];

    if (!appUser) {
      console.log(`⚠️ [PayrollCalc] AppUser not found for driver_id: ${driverId}`);
      return Response.json({ success: false, error: 'Driver AppUser not found' });
    }

    const payCycleType = appUser.pay_cycle_type || 'monthly';
    const payRatePerDelivery = appUser.pay_rate_per_delivery || 0;
    const extraKmRate = appUser.extra_km_rate || 0;
    const extraKmLimit = appUser.extra_km_limit || 0;
    const oversizedRate = appUser.oversized_item_rate || 0;
    const afterHoursRate = appUser.after_hours_rate || 0;
    const gstHstEnabled = appUser.gst_hst_enabled || false;

    // Determine pay period
    const period = getPayPeriodRange(deliveryDate, payCycleType);
    console.log(`📅 [PayrollCalc] Pay period: ${period.start} → ${period.end} (${payCycleType})`);

    // Fetch all deliveries for this driver within the pay period
    const allDeliveries = await base44.asServiceRole.entities.Delivery.filter({ driver_id: driverId });
    const periodDeliveries = allDeliveries.filter(d =>
      d.delivery_date >= period.start && d.delivery_date <= period.end
    );

    console.log(`📋 [PayrollCalc] Found ${periodDeliveries.length} deliveries in pay period for driver ${appUser.user_name || driverId}`);

    // Fetch patients for distance_from_store calculations
    const allPatients = await base44.asServiceRole.entities.Patient.list();
    const patientMap = new Map(allPatients.map(p => [p.id, p]));

    const isPatientReturn = (delivery) => {
      if (!delivery?.patient_id) return false;
      const patient = patientMap.get(delivery.patient_id);
      return String(patient?.address || '').toUpperCase().includes('(RTN)');
    };

    // ISD/ISP inter-store deliveries are always counted as deliveries (never
    // pickups). The prefix alone is NOT reliable (owner report Nov 17 2026): the
    // transfer flow can rewrite delivery_id to a plain 'DID-...' value, which
    // silently dropped inter-store legs out of driver pay. Fall back to the
    // record's own inter-store markers, matching deliveryTypeUtils.
    const isInterStore = (d) => {
      const id = String(d?.delivery_id || '').toUpperCase();
      if (id.startsWith('ISD-') || id.startsWith('ISP-')) return true;
      const notes = String(d?.delivery_notes || '').toLowerCase();
      if (notes.includes('interstore') || notes.includes('inter-store') || notes.includes('inter store')) return true;
      return !!(d?.interstore_dest_id || d?._interstore_dest_id || d?.interstore_source_id || d?._interstore_source_id);
    };


    // OWNER RULE (Dec 22 2026): "a canceled interstore pickup also counts as a
    // paid delivery as though it was completed." The driver still drove to the
    // source store, so a cancelled PICKUP leg is payable exactly like a
    // completed one. Only the pickup leg counts: a cancelled transfer cancels
    // its paired drop-off too, and paying both would bill two deliveries for one
    // trip that never happened.
    const isInterStorePickupLeg = (d) => {
      if (!isInterStore(d)) return false;
      const id = String(d?.delivery_id || '').toUpperCase();
      if (id.startsWith('ISP-')) return true;
      if (id.startsWith('ISD-')) return false;
      const stopType = String(d?._interstore_stop_type || d?.interstore_stop_type || '').toLowerCase();
      if (stopType === 'pickup') return true;
      if (stopType === 'dropoff' || stopType === 'drop_off' || stopType === 'drop-off') return false;
      const hasSource = !!(d?.interstore_source_id || d?._interstore_source_id);
      const hasDest = !!(d?.interstore_dest_id || d?._interstore_dest_id);
      if (hasSource && !hasDest) return true;
      if (hasDest && !hasSource) return false;
      return /interstore\s*pick\s*-?\s*up|inter-store\s*pick\s*-?\s*up/.test(String(d?.delivery_notes || '').toLowerCase());
    };

    // --- Count countable deliveries (same logic as getDriverPayrollStats) ---
    // Patient deliveries: completed or failed (or cancelled if it's a return)
    // Also includes ISD/ISP inter-store deliveries (they have no patient_id but are payable)
    // N/C (no_charge) deliveries are still counted as deliveries — they keep
    // oversized and extra km pay — only the BASE delivery pay is excluded.
    const countablePatientDeliveries = periodDeliveries.filter(d =>
      (d.patient_id || isInterStore(d)) &&
      ((d.status === 'completed' || d.status === 'failed') ||
       (d.status === 'cancelled' && (isPatientReturn(d) || isInterStorePickupLeg(d))))
    );

    // After-hours pickups: no patient_id, NOT inter-store, after_hours_pickup=true, completed or cancelled
    const countableAfterHoursPickups = periodDeliveries.filter(d =>
      !d.patient_id && !isInterStore(d) && d.after_hours_pickup === true &&
      (d.status === 'completed' || d.status === 'cancelled')
    );

    const countableDeliveries = [...countablePatientDeliveries, ...countableAfterHoursPickups];
    countableDeliveries.sort((a, b) => (a.stop_order || 0) - (b.stop_order || 0));

    const oversizedCount = countableDeliveries.filter(d => d.oversized === true).length;
    const afterHoursCount = countableAfterHoursPickups.length;
    // OWNER RULE Nov 3 2026 — DELIVERY UNITS: an after-hours DELIVERY is paid at
    // 2x base, so it counts as TWO deliveries in every total. After-hours pickups
    // are already their own single delivery. This keeps the saved
    // Payroll.total_deliveries in step with the payroll summary cards.
    const afterHoursDeliveryUnitCount = countablePatientDeliveries.filter(d => d.after_hours_pickup === true).length;
    const payableDeliveryUnits = countableDeliveries.length + afterHoursDeliveryUnitCount;

    // --- Calculate extra km ---
    const getTimeDiffMinutes = (d1, d2) => {
      const t = (d) => d.actual_delivery_time
        ? new Date(d.actual_delivery_time.replace(/[Z]$/, '').replace(/[+-]\d{4}$/, ''))
        : d.delivery_time_eta
          ? new Date(`2000-01-01T${d.delivery_time_eta}:00`)
          : d.delivery_time_start
            ? new Date(`2000-01-01T${d.delivery_time_start}:00`)
            : null;
      const t1 = t(d1); const t2 = t(d2);
      if (!t1 || !t2) return 0;
      return Math.abs(t2 - t1) / 60000;
    };

    let totalExtraKm = 0;
    countableDeliveries.forEach((d, i) => {
      if (i > 0 && getTimeDiffMinutes(countableDeliveries[i - 1], d) > 90) return;
      // N/C deliveries still earn extra km — do not skip them here.
      let paidDistance = 0;
      // OWNER RULE Oct 31 2026: patient km first, positive override replaces it.
      const _overrideKm = Number(d.paid_km_override) || 0;
      const _patientKm = d.patient_id ? (Number(patientMap.get(d.patient_id)?.distance_from_store) || 0) : 0;
      if (_overrideKm > 0 || _patientKm > 0) paidDistance = _overrideKm > 0 ? _overrideKm : _patientKm;
      // ISD/ISP: paid_km_override is the only source (no patient record) — already handled above
      if (paidDistance > extraKmLimit) {
        totalExtraKm += (paidDistance - extraKmLimit);
      }
    });

    // --- Calculate gross pay ---
    // Base delivery pay excludes N/C deliveries; oversized and extra km
    // (computed above) already include N/C deliveries.
    // After Hours: deliveries (patient/interstore) get 2x base, pickups get 1x (normally 0).
    // Extra km and oversized are NOT doubled.
    const payableWeight = (d: any) => {
      if (d.no_charge) return 0;
      const isPickup = !d.patient_id && !isInterStore(d);
      if (d.after_hours_pickup) return isPickup ? 1 : 2;
      return isPickup ? 0 : 1;
    };
    const basePayableCount = countableDeliveries.reduce((sum, d) => sum + payableWeight(d), 0);
    const deliveryPay = basePayableCount * payRatePerDelivery;
    const extraKmPay = round2(totalExtraKm * extraKmRate);
    const oversizedPay = round2(oversizedCount * oversizedRate);
    const afterHoursPay = round2(afterHoursCount * afterHoursRate);
    const grossPay = round2(deliveryPay + extraKmPay + oversizedPay + afterHoursPay);

    // --- GST/HST ---
    const gstRate = 0.05;
    const taxAmount = gstHstEnabled ? round2(grossPay * gstRate) : 0;

    // --- Deductions (only applied when creating a new record; existing records keep their own) ---
    // A deduction applies to this pay period when its active range OVERLAPS the
    // period (inclusive). Using period.start as the reference silently excluded
    // one-time deductions whose start_date fell mid-period (e.g. a Aug 15 one-time
    // deduction was dropped from the Aug 1–31 monthly period because "Aug 1 < Aug 15").
    const normDate = (v) => (v ? String(v).slice(0, 10) : '');
    const allDriverDeductions = Array.isArray(appUser.deductions) ? appUser.deductions : [];
    const driverDeductions = allDriverDeductions.filter((d) => {
      const start = normDate(d?.start_date);
      const end = normDate(d?.end_date);
      if (start && period.end && start > period.end) return false;   // deduction starts after period ends
      if (end && period.start && end < period.start) return false;   // deduction ends before period starts
      return true;
    });
    const totalDeductions = round2(driverDeductions.reduce((sum, d) => sum + (Number(d.amount) || 0), 0));

    const netPay = round2(grossPay + taxAmount - totalDeductions);

    console.log(`💰 [PayrollCalc] Totals — deliveries: ${payableDeliveryUnits}, grossPay: $${grossPay}, extraKm: ${round2(totalExtraKm)}km, oversized: ${oversizedCount}, afterHours: ${afterHoursCount}, deductions: $${totalDeductions}`);

    // --- Find or create Payroll record ---
    const existingRecords = await base44.asServiceRole.entities.Payroll.filter({
      driver_id: driverId,
      pay_period_start: period.start,
      pay_period_end: period.end
    });

    const existingRecord = existingRecords?.[0];

    // Don't overwrite finalized records
    if (existingRecord && existingRecord.status !== 'draft') {
      console.log(`🔒 [PayrollCalc] Payroll record ${existingRecord.id} is ${existingRecord.status} — skipping update`);
      return Response.json({ success: true, skipped: true, reason: 'record_finalized', status: existingRecord.status });
    }

    const payrollFields = {
      total_deliveries: payableDeliveryUnits,
      total_extra_km: round2(totalExtraKm),
      total_oversized_deliveries: oversizedCount,
      total_after_hours_deliveries: afterHoursCount,
      gross_pay: grossPay,
      net_pay: netPay,
      // CORRECTLY NAMED COLUMNS (owner request Dec 24 2026). This function's
      // legacy names run the opposite way to PayrollSummaryCard's: here gross_pay
      // is the delivery pay and net_pay is the amount owed. payable_amount and
      // base_pay always mean the same thing on every row, whatever wrote it.
      payable_amount: netPay,
      base_pay: grossPay,
      tax_amount: taxAmount,
      pay_rate_per_delivery: round2(payRatePerDelivery),
      extra_km_rate: round2(extraKmRate),
      extra_km_limit: round2(extraKmLimit),
      oversized_item_rate: round2(oversizedRate),
      after_hours_rate: round2(afterHoursRate),
      gst_hst_enabled: gstHstEnabled,
    };

    let recordId;
    if (existingRecord) {
      // Preserve existing deductions on the record (admin may have adjusted them manually)
      // Recalculate net_pay using the record's existing deductions
      const existingDeductions = Array.isArray(existingRecord.deductions) ? existingRecord.deductions : driverDeductions;
      const existingTotalDeductions = round2(existingDeductions.reduce((sum, d) => sum + (Number(d.amount) || 0), 0));
      const updatedNetPay = round2(grossPay + taxAmount - existingTotalDeductions);
      await base44.asServiceRole.entities.Payroll.update(existingRecord.id, {
        ...payrollFields,
        net_pay: updatedNetPay,
        payable_amount: updatedNetPay,
        total_deductions: existingTotalDeductions,
      });
      recordId = existingRecord.id;
      console.log(`✅ [PayrollCalc] Updated Payroll record ${recordId} for driver ${appUser.user_name || driverId}`);
    } else if (countableDeliveries.length > 0) {
      // Only create a new record if there are actual deliveries to pay
      const cityId = appUser.city_id || (appUser.city_ids?.[0]) || null;
      const newRecord = await base44.asServiceRole.entities.Payroll.create({
        driver_id: driverId,
        // COMPANY (owner report Dec 2 2026): this create had no company_id at all, so a
        // payroll record made here was born blank. Take the driver's company, else the
        // logistics company that owns every stop.
        company_id: appUser.company_id || LOGISTICS_COMPANY_ID,
        city_id: cityId,
        pay_period_start: period.start,
        pay_period_end: period.end,
        pay_period_type: payCycleType,
        status: 'draft',
        deductions: driverDeductions,
        total_deductions: totalDeductions,
        ...payrollFields
      });
      recordId = newRecord.id;
      console.log(`✅ [PayrollCalc] Created new Payroll record ${recordId} for driver ${appUser.user_name || driverId}`);
    } else {
      console.log(`ℹ️ [PayrollCalc] No countable deliveries in period — skipping record creation`);
      return Response.json({ success: true, skipped: true, reason: 'no_countable_deliveries' });
    }

    return Response.json({
      success: true,
      recordId,
      driverId,
      period,
      totals: {
        deliveries: payableDeliveryUnits,
        grossPay,
        netPay,
        taxAmount,
        totalExtraKm: round2(totalExtraKm),
        oversizedCount,
        afterHoursCount
      }
    });

  } catch (error) {
    console.error('❌ [PayrollCalc] Error:', error.message);
    return Response.json({ success: false, error: error.message }, { status: 500 });
  }
});