import { format } from 'date-fns';
import { generateUniqueSID, acceptStampStart } from "@/components/dashboard/DashboardHelpers";
import { batchCreateDeliveriesLocal, updateDeliveryLocal, enterBatchSilentMode, exitBatchSilentMode } from "@/components/utils/entityMutations";
import { base44 } from "@/api/base44Client";
import { syncCodCardSpendMarks } from '@/components/square/codCardSpendMarkSync';
import { determineAMPMFromTime } from '@/components/utils/ampmUtils';
import {
  resolvePickupBaseNumbering,
  parsePickupTrackingNumber,
  getNextPickupTrackingNumber
} from './pickupBaseNumbering';
import { calculateDistanceKmSafe as calculateDistance } from '@/components/utils/geoUtils';
import { resolveDeliveryCompanyId, mintDeliveryIdForPayload } from '@/components/utils/deliveryIdentity';

export const handleBatchSaveDelivery = async ({
  deliveryData,
  drivers,
  deliveries,
  patients,
  stores,
  currentUser,
  selectedDate,
  invalidate,
  updateDeliveriesLocally,
  refreshData,
  setShowDeliveryForm,
  setEditingDelivery,
  hasAutoSelectedRef,
  invalidateDeliveriesForDate
}) => {
  const stagedDeliveries = deliveryData._stagedDeliveries;
  const ensuredPickupRecords = Array.isArray(deliveryData._ensuredPickups) ? deliveryData._ensuredPickups.filter(Boolean) : [];
  console.log('[AddToRoute] handleBatchSaveDelivery:start', {
    stagedCount: stagedDeliveries?.length || 0,
    ensuredPickupCount: ensuredPickupRecords.length,
    stagedSnapshot: (stagedDeliveries || []).map((delivery) => ({
      id: delivery?.id || null,
      tempId: delivery?._tempId || null,
      patient_id: delivery?.patient_id || null,
      store_id: delivery?.store_id || null,
      driver_id: delivery?.driver_id || null,
      status: delivery?.status || null,
      puid: delivery?.puid || null,
      tracking_number: delivery?.tracking_number || null
    }))
  });
  const allCreatedDeliveries = [];
  const allUpdatedDeliveries = [];
  const createdPickupRecords = [];
  const createdDeliveryMap = new Map();
  const currentAppUserId = currentUser?.id || currentUser?.app_user_id || null;

  if (!stagedDeliveries || stagedDeliveries.length === 0) {
    console.warn('[AddToRoute] ⚠️ No staged deliveries found!');
    // OWNER FIX (Nov 30 2026): Done must resequence the pending TR#s from their
    // pickups even when the form added or edited nothing — the early return used
    // to skip the whole resequence.
    try {
      const { resequencePendingTrackingNumbers } = await import('@/components/utils/recalculateTrackingNumbersLocal');
      const _u = await resequencePendingTrackingNumbers({
        deliveryDate: deliveryData?.delivery_date || deliveryData?.deliveryDate || format(selectedDate, 'yyyy-MM-dd'),
        driverId: deliveryData?.driver_id || '',
        user: currentUser,
        stores,
        patients,
        updateDeliveriesLocally,
        updateDeliveryLocal,
        fallbackDeliveries: [],
      });
      console.log('[AddToRoute] Done (no staged stops) TR resequence:', Array.isArray(_u) ? _u.length : 0, 'updates');
    } catch (err) {
      console.warn('[AddToRoute] Done TR resequence failed:', err?.message || err);
    }
    setShowDeliveryForm(false);
    setEditingDelivery(null);
    return { createdDeliveries: [] };
  }

  // CRITICAL: Enter silent mode for the entire batch — suppresses per-record notifyMutation,
  // broadcastMutation, and SmartRefresh restarts. A single deliveriesUpdated event fires at the end.
  enterBatchSilentMode();
  let _realtimePauseModule = null;
  try {
    _realtimePauseModule = await import('@/components/utils/realtimeSync');
    _realtimePauseModule.pauseRealtimeSync();
  } catch (_) {}

  const deliveriesByGroup = {};
  stagedDeliveries.forEach((delivery) => {
    if (!delivery) return;

    const driverId = delivery.driver_id && delivery.driver_id.trim() !== '' ? delivery.driver_id : 'unassigned';
    const date = delivery.delivery_date || format(selectedDate, 'yyyy-MM-dd');
    const key = `${driverId}_${date}`;
    if (!deliveriesByGroup[key]) {
      deliveriesByGroup[key] = [];
    }
    deliveriesByGroup[key].push(delivery);
  });

  for (const [groupKey, driverDeliveries] of Object.entries(deliveriesByGroup)) {
    const driverId = groupKey.split('_')[0];
    const deliveryDate = driverDeliveries[0].delivery_date || format(selectedDate, 'yyyy-MM-dd');

    // Allow 'unassigned' driverId to proceed

    const driver = drivers.find((d) => d && d.id === driverId);
    if (!driver && driverId !== 'unassigned') {
      console.warn(`[AddToRoute] ⚠️ Driver not found: ${driverId}`);
      continue;
    }

    const isDriverAssignedToSlot = (store, slotPrefix) => {
      if (!driver) return false; // Skip slot checks for unassigned
      const enabledField = `${slotPrefix}_enabled`;
      if (!store[enabledField]) return false;

      const idField = `${slotPrefix}_driver_id`;
      const nameField = `${slotPrefix}_driver`;

      if (store[idField] && driver.id) return store[idField] === driver.id;
      if (store[nameField] && driver.user_name) {
        return store[nameField].toLowerCase().trim() === driver.user_name.toLowerCase().trim();
      }
      return false;
    };

    const allDeliveriesForDate = (deliveries || []).filter((delivery) => {
      if (!delivery) return false;
      return delivery.delivery_date === deliveryDate;
    });
    const driverDeliveriesForDate = allDeliveriesForDate.filter((delivery) => {
      if (!delivery) return false;
      if (driverId === 'unassigned') return !delivery.driver_id; // Match unassigned
      return delivery.driver_id === driverId;
    });

    const stopsToProcess = [];
    const ensuredPickupMap = new Map(
      ensuredPickupRecords
        .filter((pickup) => pickup && !pickup.patient_id)
        .map((pickup) => [`${pickup.store_id}__${pickup.delivery_date}__${pickup.driver_id || ''}__${pickup.ampm_deliveries || 'AM'}`, pickup])
    );

    for (const existingDelivery of driverDeliveriesForDate) {
      if (!existingDelivery) continue;

      const enriched = { ...existingDelivery, isNew: false };

      if (existingDelivery.patient_id) {
        const existingPatient = patients.find((p) => p.id === existingDelivery.patient_id);
        if (existingPatient?.latitude && existingPatient?.longitude) {
          enriched.latitude = existingPatient.latitude;
          enriched.longitude = existingPatient.longitude;
        }
      } else {
        const existingStore = stores.find((s) => s.id === existingDelivery.store_id);
        if (existingStore?.latitude && existingStore?.longitude) {
          enriched.latitude = existingStore.latitude;
          enriched.longitude = existingStore.longitude;
        }
      }

      stopsToProcess.push(enriched);
    }

    const dateObj = new Date(deliveryDate + 'T00:00:00');
    const dayOfWeek = dateObj.getDay();
    const isSaturday = dayOfWeek === 6;
    const isSunday = dayOfWeek === 0;

    const specialStoreNames = ['Lakeland Ridge', 'Sherwood Pk Mall', 'SouthPoint', 'WestPark'];

    for (const newDelivery of driverDeliveries) {
      if (!newDelivery) continue;

      const patient = patients.find((p) => p && p.id === newDelivery.patient_id) || null;
      const deliveryStore = stores.find((s) => s && s.id === newDelivery.store_id) || null;

      // CRITICAL: For special stores, create pickup on-demand when first delivery is added
      // CRITICAL: Use the status from DeliveryForm (already converted from 'Staged' to 'pending' or 'in_transit')
      // Do NOT override with hardcoded 'pending' - respect what DeliveryForm sent
      // Reliable ISP/ISD detection: covers both non-patient ISP/ISD stops and patient ISP/ISD deliveries
      const isInterStoreTransfer = !!(
        newDelivery?._interstore_source_id ||
        String(newDelivery?.delivery_id || '').toUpperCase().startsWith('ISP-') ||
        String(newDelivery?.delivery_id || '').toUpperCase().startsWith('ISD-')
      );
      const now = new Date();
      const currentLocalTime = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

      stopsToProcess.push({
        isNew: true,
        ...newDelivery,
        status: isInterStoreTransfer ? 'in_transit' : (newDelivery.status || 'pending'),
        delivery_time_start: isInterStoreTransfer ? currentLocalTime : newDelivery.delivery_time_start,
        latitude: patient?.latitude ?? newDelivery.latitude,
        longitude: patient?.longitude ?? newDelivery.longitude,
        extra_time: newDelivery.extra_time || 5
      });

    }

    for (const stop of stopsToProcess) {
      if (!stop || !stop.isNew) continue;
      if (!stop.patient_id) {
        if (!stop.stop_id) {
          stop.stop_id = generateUniqueSID(allDeliveriesForDate);
        }
        stop.puid = stop.stop_id;
      }
    }

    for (const stop of stopsToProcess) {
      if (!stop || !stop.isNew || !stop.patient_id) continue;
      const resolvedAmpm = stop.ampm_deliveries || determineAMPMFromTime(stop.delivery_time_start || '10:00');
      const ensuredPickup = ensuredPickupMap.get(`${stop.store_id}__${stop.delivery_date}__${driverId === 'unassigned' ? '' : driverId}__${resolvedAmpm}`);
      stop.ampm_deliveries = ensuredPickup?.ampm_deliveries || resolvedAmpm;

      if (ensuredPickup?.stop_id) {
        stop.puid = ensuredPickup.stop_id;
        continue;
      }

      const correspondingPickup = stopsToProcess.find((p) =>
      p && !p.patient_id && p.store_id === stop.store_id &&
      p.ampm_deliveries === stop.ampm_deliveries && p.stop_id
      );
      if (correspondingPickup) {
        stop.puid = correspondingPickup.stop_id;
      } else {
        const fallbackPickup = stopsToProcess.find((p) =>
        p && !p.patient_id && p.store_id === stop.store_id && p.stop_id
        );
        if (fallbackPickup) {
          stop.puid = fallbackPickup.stop_id;
          stop.ampm_deliveries = fallbackPickup.ampm_deliveries || stop.ampm_deliveries;
        } else {
          console.warn(`[AddToRoute]   ⚠️ No matching pickup found for ${stop.patient_name || stop.patient_id}`);
        }
      }
    }

    for (const stop of stopsToProcess) {
      if (!stop) continue;

      if (stop.patient_id !== null) {
        const stopPatient = patients.find((p) => p.id === stop.patient_id);

        // Window rules (confirmed Sep 4 2026): a patient's OWN window if present.
        // OWNER RULE (Nov 25 2026): the patient window is only stamped onto a
        // delivery dated TODAY; any other date keeps its own (blank) window.
        // OWNER RULE (Dec 17 2026): accepting stamps every remaining blank window
        // with the ACCEPT TIME + 5 MINUTES — never the pickup's slot start, ETA or
        // end time, whatever that pickup's window says. That pickup-derived
        // fallback is what split Mathew's Meadows PM batch between 5:05 and the
        // clock on Dec 17. No hardcoded '10:00' fallback.
        const _stopToday = String(stop.delivery_date || '') === new Date().toLocaleDateString('en-CA', { timeZone: 'America/Edmonton' });
        if (_stopToday && !stop.delivery_time_start && stopPatient?.time_window_start) {
          stop.delivery_time_start = stopPatient.time_window_start;
        } else if (_stopToday && !stop.delivery_time_start) {
          stop.delivery_time_start = acceptStampStart();
        }

        if (_stopToday && !stop.delivery_time_end && stopPatient?.time_window_end) {
          stop.delivery_time_end = stopPatient.time_window_end;
        }

        stop.time_window_start = stop.delivery_time_start;
        stop.time_window_end = stop.delivery_time_end || '';
        // DISABLED: No longer auto-assign 9:00 PM default - leave blank if patient has no time window
      }
    }

    const optimizedRoute = [...stopsToProcess];
    for (const stop of optimizedRoute) {
      if (!stop || stop.patient_id === null) continue;
      const stopPatient = patients.find((p) => p.id === stop.patient_id);
      // Start-time assignment happens in the first pass above (patient window,
      // else the accept time + 5). This pass only fills a missing end from the
      // patient window and syncs the mirror fields.
      if (!stop.delivery_time_end && stopPatient?.time_window_end) {
        stop.delivery_time_end = stopPatient.time_window_end;
      }
      stop.time_window_start = stop.delivery_time_start;
      stop.time_window_end = stop.delivery_time_end || '';
    }

    // First, set AM/PM on all pickups based on their scheduled time
    for (const stop of optimizedRoute) {
      if (!stop) continue;

      if (stop.patient_id === null && stop.delivery_time_start) {
        const ampm = determineAMPMFromTime(stop.delivery_time_start);
        stop.ampm_deliveries = ampm;
        if (!stop.puid && stop.stop_id) {
          stop.puid = stop.stop_id;
        }
      }
    }

    // Then, set AM/PM on all deliveries based on their PICKUP's time slot (not their own time)
    for (const stop of optimizedRoute) {
      if (!stop) continue;

      if (stop.patient_id !== null) {
        // OWNER REPORT (Nov 8 2026): an AM <-> PM pickup change made on the edit form
        // was silently reverted because this pass grabbed the FIRST pickup for the
        // store, ignoring the slot just chosen. Match the stop's own pickup first
        // (puid), then the pickup for its chosen slot, and only then fall back.
        const storePickups = optimizedRoute.filter((p) => p && !p.patient_id && p.store_id === stop.store_id);
        const correspondingPickup =
          (stop.puid ? storePickups.find((p) => (p.stop_id || p.puid) === stop.puid) : null) ||
          (stop.ampm_deliveries ? storePickups.find((p) => (p.ampm_deliveries || 'AM') === stop.ampm_deliveries) : null) ||
          storePickups[0];

        if (correspondingPickup && correspondingPickup.ampm_deliveries) {
          // Use the pickup's AM/PM designation, not the delivery's own time - but never
          // clobber a slot the user picked when we only fell back to an unrelated pickup.
          const matchedByChoice =
            (stop.puid && (correspondingPickup.stop_id || correspondingPickup.puid) === stop.puid) ||
            (!stop.ampm_deliveries || (correspondingPickup.ampm_deliveries || 'AM') === stop.ampm_deliveries);
          if (matchedByChoice || !stop.ampm_deliveries) {
            stop.ampm_deliveries = correspondingPickup.ampm_deliveries;
          }
          if (!stop.puid && correspondingPickup.stop_id) {
            stop.puid = correspondingPickup.stop_id;
          }
        } else {
          // Fallback: if no pickup found, determine from delivery time
          const ampm = determineAMPMFromTime(stop.delivery_time_start);
          stop.ampm_deliveries = ampm;
          console.warn(`[AddToRoute]   ⚠️ No pickup found for ${patients.find((pt) => pt.id === stop.patient_id)?.full_name}, using delivery time for AM/PM`);
        }
      }
    }

    // Shared implementation lives in pickupBaseNumbering.jsx (one source of truth).

    // ── PICKUP CONTAINERS CREATED IN THIS SAVE (owner fix Nov 15 2026) ────────
    // handleBatchSave ensures the pickup container (ensurePickupForDelivery /
    // ensureDefaultPickupsForDriver) BEFORE calling this handler, but those rows
    // were never part of the pool this numbering pass reads: a pickup created
    // seconds earlier was invisible, storePickupTRMap had no base for its
    // store+slot, and every stop added in that save fell through to TR#99
    // ("No pickup found for delivery ... using TR#99").
    // resolvePickupBaseNumbering merges this batch's pickups with the persisted
    // ones so a new stop inherits its pickup slot and base (00, 20, 40 ...).
    const {
      storePickupTRMap,
      pickupTrackingPool,
      ensuredPickupTRUpdates
    } = resolvePickupBaseNumbering({
      routePickups: driverDeliveriesForDate || [],
      ensuredPickups: ensuredPickupRecords || [],
      driverId,
      deliveryDate
    });

    for (const stop of optimizedRoute) {
      if (!stop || !stop.isNew || stop.patient_id !== null) continue;
      const mapKey = `${stop.store_id}-${stop.ampm_deliveries || 'AM'}`;
      const existingTR = parsePickupTrackingNumber(stop.tracking_number);
      if (existingTR !== null && existingTR >= 0) {
        storePickupTRMap[mapKey] = existingTR;
        pickupTrackingPool.push({ tracking_number: String(existingTR).padStart(2, '0') });
        continue;
      }
      if (storePickupTRMap[mapKey] !== undefined) {
        stop.tracking_number = String(storePickupTRMap[mapKey]).padStart(2, '0');
        continue;
      }
      const nextPickupTR = getNextPickupTrackingNumber(pickupTrackingPool);
      stop.tracking_number = nextPickupTR;
      storePickupTRMap[mapKey] = parsePickupTrackingNumber(nextPickupTR);
      pickupTrackingPool.push({ tracking_number: nextPickupTR });
    }

    const newDeliveryCountsBySlot = {};

    for (const stop of optimizedRoute) {
      if (!stop || !stop.isNew || stop.patient_id === null) continue;

      const mapKey = `${stop.store_id}-${stop.ampm_deliveries || 'AM'}`;
      const pickupBaseTR = storePickupTRMap[mapKey];

      if (pickupBaseTR !== undefined) {
        const newCount = newDeliveryCountsBySlot[mapKey] || 0;
        stop.tracking_number = String(pickupBaseTR + newCount + 1).padStart(2, '0');
        newDeliveryCountsBySlot[mapKey] = newCount + 1;
      } else {
        stop.tracking_number = '99';
        console.warn(`[AddToRoute]     No pickup found for delivery (${mapKey}), using TR#99`);
      }
    }

    const deliveriesToCreate = [];
    const deliveriesToUpdate = [];

    // Sole-pickup rule (owner report Nov 9 2026): when a store has exactly ONE pickup
    // for this driver/date, every delivery on it must carry that pickup's slot.
    const solePickupByKey = new Map();
    for (const p of optimizedRoute) {
      if (!p || p.patient_id || p.is_cycling_marker) continue;
      const key = `${p.store_id}__${p.delivery_date}__${p.driver_id || ''}`;
      solePickupByKey.set(key, solePickupByKey.has(key) ? null : p);
    }
    for (const stop of optimizedRoute) {
      if (!stop || !stop.patient_id) continue;
      const sole = solePickupByKey.get(`${stop.store_id}__${stop.delivery_date}__${stop.driver_id || ''}`);
      if (sole && sole.ampm_deliveries) {
        stop.ampm_deliveries = sole.ampm_deliveries;
        if (sole.stop_id) stop.puid = sole.stop_id;
      }
    }

    for (let i = 0; i < optimizedRoute.length; i++) {
      const stop = optimizedRoute[i];
      if (!stop) continue; // Defensive check

      const stopPatient = patients.find((p) => p && p.id === stop.patient_id);
      const stopStore = stores.find((s) => s && s.id === stop.store_id);

      if (!stop.stop_id) {
        stop.stop_id = generateUniqueSID(allDeliveriesForDate);
      }

      // CRITICAL: Generate delivery_id for new stops
      // Never mint DID- for an inter-store leg (owner rule Nov 17 2026) — the id
      // prefix is what marks a stop as paid ISD/ISP everywhere downstream.
      const deliveryId = stop.delivery_id || mintDeliveryIdForPayload(stop);
      const dispatcherId = stop.dispatcher_id || currentUser?.id || null;
      const createdByAppUserId = stop.created_by_app_user_id || currentAppUserId || null;

      const payload = {
        delivery_id: deliveryId,
        company_id: resolveDeliveryCompanyId(currentUser),
        dispatcher_id: dispatcherId,
        created_by_app_user_id: createdByAppUserId,
        patient_id: stop.patient_id || null,
        store_id: stop.store_id,
        driver_id: driverId === 'unassigned' ? null : driverId,
        driver_name: driver ? (driver.user_name || driver.full_name) : '',
        delivery_date: stop.delivery_date,
        delivery_time_start: stop.delivery_time_start,
        delivery_time_end: stop.delivery_time_end,
        delivery_time_eta: stop.estimated_arrival || stop.delivery_time_start,
        time_window_start: stop.time_window_start || stop.delivery_time_start,
        time_window_end: stop.time_window_end || stop.delivery_time_end,
        status: stop.patient_id ? stop.status : (stop.status || 'en_route'),
        stop_id: stop.stop_id,
        puid: stop.patient_id ? (stop.puid || null) : stop.stop_id,
        stop_order: stop.isNew ? (stop.stop_order ?? null) : stop.stop_order,
        tracking_number: stop.tracking_number,
        delivery_notes: stop.delivery_notes || '',
        patient_name: stop.patient_id ? stop.patient_name || stopPatient?.full_name || '' : '',
        patient_phone: stop.patient_id ? stop.patient_phone || stopPatient?.phone || '' : '',
        store_phone: stop.store_phone || stopStore?.phone || '',
        cod_payments: stop.cod_payments || null,
        cod_total_amount_required: stop.cod_total_amount_required || 0,
        barcode_values: Array.isArray(stop.barcode_values) ? stop.barcode_values : [], receipt_barcode_values: Array.isArray(stop.receipt_barcode_values) ? stop.receipt_barcode_values : [],
        ampm_deliveries: stop.ampm_deliveries,
        finished_leg_transport_mode: stop.finished_leg_transport_mode || 'driving',
        prescription_number: stop.prescription_number || '',
        delivery_instructions: stop.delivery_instructions || '',
        unit_number: stop.unit_number || '',
        mailbox_ok: stop.mailbox_ok || false,
        call_upon_arrival: stop.call_upon_arrival || false,
        ring_bell: stop.ring_bell || false,
        dont_ring_bell: stop.dont_ring_bell || false,
        back_door: stop.back_door || false,
        signature_needed: stop.signature_needed || false,
        fridge_item: stop.fridge_item || false,
        oversized: stop.oversized || false,
        // Square card badge (owner request Dec 24 2026): green Card Spend is the default.
        cod_card_spend_expected: stop.cod_card_spend_expected !== false,
        // Care Pro per-delivery envelope count — must be persisted on initial save so it
        // survives for dispatchers/drivers when the pending delivery is reloaded later.
        cp_envelopes: Number.isFinite(Number(stop.cp_envelopes)) ? Number(stop.cp_envelopes) : 0,
        extra_time: stop.extra_time || 5,
        first_delivery: stop.first_delivery || false,
        // Cycling marker fields — preserved only when stop is a cycling marker
        ...(stop.is_cycling_marker ? {
          is_cycling_marker: true,
          cycling_latitude: stop.cycling_latitude ?? null,
          cycling_longitude: stop.cycling_longitude ?? null,
          transport_mode: stop.transport_mode ?? ((stop.delivery_notes || '').toLowerCase().includes('start') ? 'driving' : 'cycling'),
        } : {}),
      };

      if (stop.isNew) {
        deliveriesToCreate.push(payload);
      } else if (stop._wasEdited) {
        const { stop_order, ...payloadWithoutStopOrder } = payload;
        deliveriesToUpdate.push({ id: stop.id, updates: payloadWithoutStopOrder });
      }
    }

    const newEnsuredPickupsToCreate = ensuredPickupRecords.filter((pickup) => {
      if (!pickup || pickup.patient_id) return false;
      return !pickup.id;
    });

    const deliveriesToCreateFiltered = deliveriesToCreate.filter((delivery) => {
      if (delivery?.patient_id) return true;
      return !delivery?.id;
    });

    const combinedCreates = [...newEnsuredPickupsToCreate, ...deliveriesToCreateFiltered];
    console.log('[AddToRoute] handleBatchSaveDelivery:combinedCreates', combinedCreates.map((delivery) => ({
      patient_id: delivery?.patient_id || null,
      store_id: delivery?.store_id || null,
      driver_id: delivery?.driver_id || null,
      status: delivery?.status || null,
      puid: delivery?.puid || null,
      tracking_number: delivery?.tracking_number || null
    })));
    const createdDeliveries = combinedCreates.length > 0 ? await batchCreateDeliveriesLocal(combinedCreates) : [];
    console.log('[AddToRoute] handleBatchSaveDelivery:createdDeliveries', createdDeliveries.map((delivery) => ({
      id: delivery?.id || null,
      patient_id: delivery?.patient_id || null,
      store_id: delivery?.store_id || null,
      driver_id: delivery?.driver_id || null,
      status: delivery?.status || null,
      puid: delivery?.puid || null,
      tracking_number: delivery?.tracking_number || null
    })));

    createdDeliveries.forEach((delivery) => {
      if (!delivery?.patient_id && delivery?.store_id && delivery?.delivery_date) {
        createdDeliveryMap.set(`pickup__${delivery.store_id}__${delivery.delivery_date}__${delivery.driver_id || ''}__${delivery.ampm_deliveries || ''}`, delivery);
      }
      if (delivery?.patient_id) {
        createdDeliveryMap.set(`patient__${delivery.patient_id}__${delivery.delivery_date}__${delivery.driver_id || ''}`, delivery);
      }
    });

    createdPickupRecords.push(...createdDeliveries.filter((delivery) => !delivery?.patient_id));
    allCreatedDeliveries.push(...createdDeliveries.filter((delivery) => !!delivery?.patient_id));

    if (deliveriesToUpdate.length > 0) {
      for (const { id, updates } of deliveriesToUpdate) {
        if (!id || !updates) continue;
        const updated = await updateDeliveryLocal(id, updates);
        if (updated) allUpdatedDeliveries.push(updated);
      }
    }

    // Pickup rows that were given a base in the numbering pass above (see the
    // ensured-pickup block). Keep the record in step with the numbers its
    // deliveries just received.
    if (ensuredPickupTRUpdates.length > 0) {
      for (const { id, updates } of ensuredPickupTRUpdates) {
        if (!id || !updates) continue;
        const updated = await updateDeliveryLocal(id, updates).catch(() => null);
        if (updated) allUpdatedDeliveries.push(updated);
      }
    }


  }

  // CRITICAL: Always exit silent mode after the batch loop — even if an error occurred above
  exitBatchSilentMode();
  try {
    if (_realtimePauseModule?.resumeRealtimeSync) _realtimePauseModule.resumeRealtimeSync();
    else {
      const { resumeRealtimeSync } = await import('@/components/utils/realtimeSync');
      resumeRealtimeSync();
    }
  } catch (_) {}

  invalidate('Delivery');

  const batchDeliveryDate = stagedDeliveries[0]?.delivery_date || format(selectedDate, 'yyyy-MM-dd');
  const batchDriverId = stagedDeliveries[0]?.driver_id;

  // Use the locally created/updated deliveries to update UI immediately
  const resolvedEnsuredPickups = (ensuredPickupRecords || []).map((delivery) => {
    const resolved = createdDeliveryMap.get(`pickup__${delivery?.store_id}__${delivery?.delivery_date}__${delivery?.driver_id || ''}__${delivery?.ampm_deliveries || ''}`);
    const merged = resolved || delivery;
    return !merged?.patient_id && merged?.stop_id ? { ...merged, puid: merged.puid || merged.stop_id } : merged;
  });

  const allProcessedDeliveries = Array.from(new Map([...allCreatedDeliveries, ...createdPickupRecords, ...resolvedEnsuredPickups, ...allUpdatedDeliveries].filter(Boolean).map((delivery) => [delivery.id, delivery])).values());

  // SQUARE BALANCES LINK (owner request Dec 24 2026): every stop saved here that
  // carries a COD hands its card badge choice to the Square Balances page, in ONE
  // batch (one marks read, one write) after the records land. Without this the
  // pill stayed on Card Spend and the card totals kept deducting a COD the form
  // had already marked Not Swiped.
  try {
    const codMarkEntries = allProcessedDeliveries
      .filter((d) => d?.id)
      .map((d) => ({
        deliveryId: d.id,
        cardSpend: Number(d?.cod_total_amount_required || 0) > 0 ? d?.cod_card_spend_expected !== false : null,
      }));
    if (codMarkEntries.length) syncCodCardSpendMarks(codMarkEntries, currentUser?.id).catch(() => {});
  } catch (_) { /* never block the batch save */ }
  console.log('[AddToRoute] handleBatchSaveDelivery:allProcessedDeliveries', allProcessedDeliveries.map((delivery) => ({
    id: delivery?.id || null,
    patient_id: delivery?.patient_id || null,
    store_id: delivery?.store_id || null,
    driver_id: delivery?.driver_id || null,
    status: delivery?.status || null,
    puid: delivery?.puid || null,
    tracking_number: delivery?.tracking_number || null
  })));
  
  if (updateDeliveriesLocally && allProcessedDeliveries.length > 0) {
    updateDeliveriesLocally(allProcessedDeliveries, false); // Merge instead of replace
  }

  // suppressOptimization=true: new pending stops from the "Add to Route" form must NOT
  // trigger ETA recalculation or re-optimization. Optimization only runs when the
  // dispatcher/driver explicitly clicks "Assign All", "Accept All", or the manual re-optimize FAB.
  window.dispatchEvent(new CustomEvent('deliveriesUpdated', {
    detail: { immediate: true, freshDeliveries: allProcessedDeliveries, deliveryDate: batchDeliveryDate, driverId: batchDriverId, triggeredBy: 'batchSaveImmediate', suppressOptimization: true }
  }));
  window.dispatchEvent(new CustomEvent('refreshDeliveryStats'));
  setShowDeliveryForm(false);
  setEditingDelivery(null);
  hasAutoSelectedRef.current = false;

  // CRITICAL: Do NOT call refreshData() here — it triggers a full reload that races with
  // the WebSocket echo for each newly-created delivery, causing triplicated UI entries.
  // The deliveriesUpdated event above (batchSaveImmediate) already merges the new records
  // into the Layout state. The WebSocket echo will arrive shortly after and be deduplicated
  // by realtimeSync's completion lockout. A full reload is unnecessary and harmful here.

  // Owner request (Nov 9 2026): Done must resequence every TR# for the same
  // Store + Date + Driver by distance from store, from the complete saved set.
  try {
    const { resequencePendingTrackingNumbers } = await import('@/components/utils/recalculateTrackingNumbersLocal');
    // OWNER FIX (Nov 30 2026): Done only read the IDB pool, so the stops it had
    // just created were often not in it yet and nothing was renumbered. The
    // complete saved set from this batch is now handed in as the fallback pool.
    const _trUpdates = await resequencePendingTrackingNumbers({
      deliveryDate: batchDeliveryDate,
      driverId: batchDriverId,
      user: currentUser,
      stores,
      patients,
      updateDeliveriesLocally,
      updateDeliveryLocal,
      fallbackDeliveries: allProcessedDeliveries,
    });
    console.log('[AddToRoute] Done TR resequence:', Array.isArray(_trUpdates) ? _trUpdates.length : 0, 'updates');
  } catch (err) {
    console.warn('[AddToRoute] Done TR resequence failed:', err?.message || err);
  }

  // Return the created patient deliveries (with real IDs) so the caller can wire the
  // "Acknowledge" push-notification action button with valid delivery_ids. Without this,
  // newly-created stops carry only _tempId at notify time and the SW can't call the
  // handleNotificationAction backend → no acknowledgement reply message is ever created.
  return { createdDeliveries: allCreatedDeliveries };
};