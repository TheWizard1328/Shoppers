// Redeployed on 2026-03-28
import { createClientFromRequest } from 'npm:@base44/sdk@0.8.6';

const isNotFoundError = (error) => error?.status === 404 || error?.response?.status === 404 || String(error?.message || '').toLowerCase().includes('not found');

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();

    if (!user) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { driverId, deliveryDate } = await req.json();

    if (!driverId || !deliveryDate) {
      return Response.json({ error: 'Missing required fields' }, { status: 400 });
    }

    // CRITICAL: Get AppUser record to fetch driver's pay rates
    const appUserRecords = await base44.entities.AppUser.filter({ user_id: driverId }).catch((error) => {
      if (isNotFoundError(error)) return [];
      throw error;
    });
    const appUser = appUserRecords?.[0];

    console.log('👤 [Payroll Stats] Looking up driver:', appUser?.user_name || 'NOT FOUND', 'for date:', deliveryDate);

    if (!appUser) {
      return Response.json({ 
        success: false, 
        error: 'Driver not found',
        totalPay: 0,
        totalKm: 0,
        totalExtraKm: 0,
        totalTimeOnDuty: '00:00',
        extraKmLimit: 0
      });
    }

    // Get driver's current pay rates
    const payRatePerDelivery = appUser.pay_rate_per_delivery || 0;
    const extraKmRate = appUser.extra_km_rate || 0;
    const extraKmLimit = appUser.extra_km_limit || 0;
    const oversizedRate = appUser.oversized_item_rate || 0;

    // Get all deliveries for this driver on this date
    const deliveries = await base44.entities.Delivery.filter({
      driver_id: driverId,
      delivery_date: deliveryDate
    });

    console.log('📋 [Payroll Stats] Found', deliveries.length, 'deliveries for', appUser.user_name);
    if (deliveries.length > 0) {
      console.log('📋 [Payroll Stats] Sample deliveries:', deliveries.slice(0, 5).map(d => ({ 
        delivery_date: d.delivery_date, 
        driver_name: d.driver_name,
        actual_time: d.actual_delivery_time,
        status: d.status,
        patient: d.patient_name 
      })));
    }

    // Calculate stats
    const finishedStatuses = ['completed', 'failed', 'cancelled'];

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

    // CRITICAL: Fetch all patients to get distance_from_store and return addresses
    const allPatients = await base44.entities.Patient.list();
    const patientMap = new Map(allPatients.map(p => [p.id, p]));
    const isPatientReturn = (delivery) => {
      if (!delivery?.patient_id) return false;
      const patient = patientMap.get(delivery.patient_id);
      return String(patient?.address || '').toUpperCase().includes('(RTN)');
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

    // Count completed deliveries
    // CRITICAL: Patient deliveries count when completed OR failed
    // ISD/ISP inter-store deliveries are also driver-payable (completed or failed)
    // Pickups count ONLY when they have after_hours_pickup = true AND (completed OR cancelled)
    // N/C (no_charge) deliveries are still counted as deliveries — they keep
    // oversized and extra km pay — only the BASE delivery pay is excluded.
    const completedPatientDeliveries = deliveries.filter(d => 
      (d.patient_id || isInterStore(d)) && ((d.status === 'completed' || d.status === 'failed') || (d.status === 'cancelled' && (isPatientReturn(d) || isInterStorePickupLeg(d))))
    );

    const completedAfterHoursPickups = deliveries.filter(d => 
      !d.patient_id && !isInterStore(d) && d.after_hours_pickup === true && (d.status === 'completed' || d.status === 'cancelled')
    );

    const completedDeliveries = [...completedPatientDeliveries, ...completedAfterHoursPickups];
    // OWNER RULE Nov 3 2026 — DELIVERY UNITS: an after-hours DELIVERY is paid at
    // 2x base, so it counts as TWO deliveries; after-hours pickups count as one.
    const afterHoursDeliveryUnitCount = completedPatientDeliveries.filter(d => d.after_hours_pickup === true).length;
    const payableDeliveryUnits = completedDeliveries.length + afterHoursDeliveryUnitCount;

    // Count oversized deliveries
    const oversizedCount = completedDeliveries.filter(d => d.oversized === true).length;

    // Sort completed deliveries by stop_order to process in sequence
    completedDeliveries.sort((a, b) => (a.stop_order || 0) - (b.stop_order || 0));

    // Helper: Calculate time difference between two stops in minutes
    const getTimeDifferenceMinutes = (delivery1, delivery2) => {
      const time1 = delivery1.actual_delivery_time 
        ? new Date(delivery1.actual_delivery_time)
        : delivery1.delivery_time_eta 
          ? new Date(`2000-01-01T${delivery1.delivery_time_eta}:00`)
          : delivery1.delivery_time_start 
            ? new Date(`2000-01-01T${delivery1.delivery_time_start}:00`)
            : null;
      
      const time2 = delivery2.actual_delivery_time 
        ? new Date(delivery2.actual_delivery_time)
        : delivery2.delivery_time_eta 
          ? new Date(`2000-01-01T${delivery2.delivery_time_eta}:00`)
          : delivery2.delivery_time_start 
            ? new Date(`2000-01-01T${delivery2.delivery_time_start}:00`)
            : null;
      
      if (!time1 || !time2) return 0;
      
      return Math.abs(time2 - time1) / (1000 * 60); // Convert to minutes
    };

    // Calculate total kilometers and extra kilometers per delivery
    // CRITICAL: Exclude segments with > 90 minute gaps
    let totalKm = 0;
    let totalExtraKm = 0;

    completedDeliveries.forEach((d, index) => {
      // Check if this segment should be excluded (gap > 90 min from previous stop)
      if (index > 0) {
        const prevDelivery = completedDeliveries[index - 1];
        const timeDiffMinutes = getTimeDifferenceMinutes(prevDelivery, d);
        
        if (timeDiffMinutes > 90) {
          console.log(`⏭️ Excluding segment from stats - ${timeDiffMinutes.toFixed(0)} min gap exceeds 90 min threshold`);
          return; // Skip this delivery's distance from totals
        }
      }
      
      // Total km = actual distance traveled (travel_dist)
      totalKm += (d.travel_dist || 0);

      // N/C deliveries still earn extra km — do not skip them here.

      // Extra km = based on paid_km_override or patient.distance_from_store
      let paidDistance = 0;

      // OWNER RULE Oct 31 2026: patient km first, positive override replaces it.
      const _ovrKm = Number(d.paid_km_override) || 0;
      paidDistance = _ovrKm > 0
        ? _ovrKm
        : (d.patient_id ? (Number(patientMap.get(d.patient_id)?.distance_from_store) || 0) : 0);

      // Extra km: if paid distance > limit, add the excess
      if (paidDistance > extraKmLimit) {
        totalExtraKm += (paidDistance - extraKmLimit);
      }
    });

    // Calculate total pay
    // Base delivery pay excludes N/C deliveries; oversized and extra km
    // (computed above) already include N/C deliveries.
    // After Hours: deliveries (patient/interstore) get 2x base, pickups get 1x (normally 0).
    const payableWeight = (d: any) => {
      if (d.no_charge) return 0;
      const isPickup = !d.patient_id && !isInterStore(d);
      if (d.after_hours_pickup) return isPickup ? 1 : 2;
      return isPickup ? 0 : 1;
    };
    const basePayableCount = completedDeliveries.reduce((sum, d) => sum + payableWeight(d), 0);
    const deliveryPay = basePayableCount * payRatePerDelivery;
    const extraKmPay = totalExtraKm * extraKmRate;
    const oversizedPay = oversizedCount * oversizedRate;
    const totalPay = deliveryPay + extraKmPay + oversizedPay;

    // Calculate time on duty
    // If route complete: first stop to last stop, minus breaks
    // If route in progress: first stop to now, minus breaks
    let totalTimeOnDuty = '00:00';

    // CRITICAL: Parse timestamps - strip timezone offsets like -0700 or Z
    // Timestamps should be stored without timezone info (local time only)
    const parseLocalTime = (isoString) => {
      const withoutTz = isoString.replace(/[Z]$/, '').replace(/[+-]\d{4}$/, '');
      return new Date(withoutTz);
    };

    // CRITICAL: Include ALL completed stops (patient deliveries AND pickups) for time calculation
    const completedWithTime = deliveries
      .filter(d => d.status === 'completed' && d.actual_delivery_time)
      .sort((a, b) => parseLocalTime(a.actual_delivery_time) - parseLocalTime(b.actual_delivery_time));

    if (completedWithTime.length > 0) {
      const firstStopTime = parseLocalTime(completedWithTime[0].actual_delivery_time);

      // Check if route is still in progress
      const hasActiveDeliveries = deliveries.some(d =>
        ['pending', 'in_transit', 'en_route'].includes(d.status)
      );

      // Use current local time if route in progress, otherwise last completed stop
      const endTime = hasActiveDeliveries
        ? new Date()
        : parseLocalTime(completedWithTime[completedWithTime.length - 1].actual_delivery_time);

      // Calculate duration in minutes
      const durationMinutes = Math.floor((endTime - firstStopTime) / (1000 * 60));

      // Auto-break: any gap greater than 60 minutes between completed stops is treated as break time
      let autoBreakGapMinutes = 0;
      for (let i = 0; i < completedWithTime.length - 1; i++) {
        const currentStopTime = parseLocalTime(completedWithTime[i].actual_delivery_time);
        const nextStopTime = parseLocalTime(completedWithTime[i + 1].actual_delivery_time);
        const gapMinutes = Math.floor((nextStopTime - currentStopTime) / (1000 * 60));
        if (gapMinutes > 60) {
          autoBreakGapMinutes += gapMinutes;
        }
      }

      // Get manual break time from DriverDailyActivity
      let breakTimeMinutes = 0;
      try {
        const activityRecords = await base44.entities.DriverDailyActivity.filter({
          driver_id: driverId,
          activity_date: deliveryDate
        }).catch((error) => {
          if (isNotFoundError(error)) return [];
          throw error;
        });

        if (activityRecords && activityRecords.length > 0) {
          breakTimeMinutes = activityRecords[0].total_break_time_minutes || 0;
        }
      } catch (error) {
        console.warn('Failed to fetch break time:', error);
      }

      // Subtract both manual break time and long stop-to-stop gaps
      const totalBreakMinutes = breakTimeMinutes + autoBreakGapMinutes;
      const workMinutes = Math.max(0, durationMinutes - totalBreakMinutes);

      // Format as HH:MM
      const hours = Math.floor(workMinutes / 60);
      const minutes = workMinutes % 60;
      totalTimeOnDuty = `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;

      console.log('⏰ Time on duty calculation:', {
        firstStop: firstStopTime.toISOString(),
        endTime: endTime.toISOString(),
        hasActiveDeliveries,
        durationMinutes,
        breakTimeMinutes,
        autoBreakGapMinutes,
        totalBreakMinutes,
        workMinutes,
        totalTimeOnDuty,
        completedCount: completedWithTime.length
      });
    }

    return Response.json({
      success: true,
      totalPay: totalPay,
      totalKm: totalKm,
      totalExtraKm: totalExtraKm,
      totalTimeOnDuty: totalTimeOnDuty,
      extraKmLimit: extraKmLimit,
      breakdown: {
        completedDeliveries: payableDeliveryUnits,
        deliveryPay: deliveryPay,
        extraKmPay: extraKmPay,
        oversizedCount: oversizedCount,
        oversizedPay: oversizedPay
      }
    });
  } catch (error) {
    console.error('Error in getDriverPayrollStats:', error);
    return Response.json({ 
      success: false, 
      error: error.message,
      totalPay: 0,
      totalKm: 0,
      totalExtraKm: 0,
      totalTimeOnDuty: '00:00',
      extraKmLimit: 0
    }, { status: 500 });
  }
});