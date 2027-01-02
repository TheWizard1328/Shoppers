/**
 * Offline Mutations Manager
 * Handles local-first writes for Patient, Delivery, and AppUser entities
 */

import { offlineDB } from './offlineDatabase';
import { connectionMonitor } from './connectionMonitor';
import { hasPendingEntityMutation } from './pendingEntityMutations';
import { Patient } from '@/entities/Patient';
import { Delivery } from '@/entities/Delivery';
import { AppUser } from '@/entities/AppUser';
import { City } from '@/entities/City';
import { Store } from '@/entities/Store';
import { Company } from '@/entities/Company';
import { getOfflineStoreName } from './offlineEntityRegistry';
import { sanitizeDeliveryPayload, sanitizeDeliveryPayloads } from './deliveryPayloadSanitizer';
import { ensureDeliveryIdentity, stripIdentityFromUpdate } from './deliveryIdentity';
import {
  createGenericEntityLocal,
  updateGenericEntityLocal,
  deleteGenericEntityLocal
} from './offlineGenericMutations';
import { getLocalTimestamp } from './localTimeHelper';
import { markDeleted } from './deletedDeliveryRegistry';
import { isInterStoreDelivery } from '@/components/utils/interStoreDisplayName';

const normalizeComparableValue = (value) => {
  if (Array.isArray(value)) return JSON.stringify(value);
  if (value && typeof value === 'object') return JSON.stringify(value);
  return value;
};

const FORCE_DELIVERY_UPDATE_FIELDS = new Set(['arrival_time', 'actual_delivery_time', 'transport_mode', 'delivery_time_start', 'delivery_time_end', 'after_hours_pickup']);

// ── COMPLETION TIME GUARD (owner report, Dec 12 2026) ────────────────────────
// "clicked the start button and it seems to not be using the most recent
//  finished stop but instead it is using the stop before the last finished stop"
// Root cause was NOT the origin pick: pickPolylineOrigin takes the finished stop
// with the highest stop_order, and StopOrderManager renumbers by
// actual_delivery_time. A SECOND completion of an already-finished stop rewrote
// its completion time LATER than the stop the driver had just finished (Sharuk
// 2026-12-12: Jacqueline Williams completed 11:50, re-completed 12:13 at an
// address 9 km away, so she was renumbered above Somia Siffledeen at 12:12 and
// the current leg was anchored 9 km back at her door).
// actual_delivery_time and arrival_time are FORCE fields, so they bypassed every
// guard. A COMPLETION ACTION can no longer push a finished stop's time later: on
// an already-terminal row that already holds a time, a later value is dropped and
// the first completion wins. Moving it EARLIER still works, and a restart blanks
// the time, so a genuine re-completion after a restart is unaffected.
// A MANUAL EDIT IS NEVER JUDGED (owner directive Dec 12 2026): "so a manual edit
// should bypass this check" and "regardless if the time is after or before". The
// form, bulk edit and admin corrections all pass straight through, because the
// guard only runs for a writer that sets options.isCompletionAction.
const COMPLETION_TIME_FIELDS = new Set(['actual_delivery_time', 'arrival_time']);
const TERMINAL_FOR_COMPLETION = new Set(['completed', 'failed', 'cancelled']);

// Time-of-day in minutes, tolerant of both shapes these fields arrive in:
// '2026-12-12T12:13:00' (app writes) and a bare '11:46' (legacy writes).
const completionTimeMinutes = (v) => {
  const m = String(v ?? '').match(/(\d{1,2}):(\d{2})/);
  if (!m) return null;
  const mins = Number(m[1]) * 60 + Number(m[2]);
  return Number.isFinite(mins) ? mins : null;
};

export const hasStopOrderChanged = (previousDelivery = {}, nextDelivery = {}) => {
  const previousStopOrder = previousDelivery?.stop_order ?? null;
  const nextStopOrder = nextDelivery?.stop_order ?? previousStopOrder;
  return normalizeComparableValue(previousStopOrder) !== normalizeComparableValue(nextStopOrder);
};

const getMeaningfulDeliveryUpdates = async (existingDelivery, updates = {}, options = {}) => {
  // UPDATE payloads are partial: never mint identity here (see stripIdentityFromUpdate).
  const sanitizedUpdates = await sanitizeDeliveryPayload(stripIdentityFromUpdate(updates, existingDelivery), { stampIdentity: false });
  return Object.entries(sanitizedUpdates).reduce((acc, [key, value]) => {
    // Completion time is write-once forward on a finished stop (see guard above).
    // ONLY a completion action is judged here. A manual edit (the delivery form,
    // a bulk edit, an admin correction) passes through in BOTH directions — owner
    // directive Dec 12 2026: "so a manual edit should bypass this check" and
    // "regardless if the time is after or before". The payload cannot tell them
    // apart (the edit form sends the same fields, including the transport mode),
    // so the completion paths declare themselves through options.
    if (options?.isCompletionAction === true && COMPLETION_TIME_FIELDS.has(key)) {
      const _existingStatus = String(existingDelivery?.status || '').toLowerCase();
      const _existingValue = existingDelivery?.[key];
      const _hasExisting = _existingValue !== undefined && _existingValue !== null && String(_existingValue).trim() !== '';
      const _existingMin = completionTimeMinutes(_existingValue);
      const _incomingMin = completionTimeMinutes(value);
      if (TERMINAL_FOR_COMPLETION.has(_existingStatus) && _hasExisting
          && _existingMin !== null && _incomingMin !== null && _incomingMin > _existingMin) {
        console.warn('[COMPLETION-TIME-GUARD] kept the first completion time — a finished stop cannot be pushed later by a second completion', {
          deliveryId: existingDelivery?.id,
          field: key,
          kept: _existingValue,
          dropped: value,
          status: _existingStatus,
        });
        return acc;
      }
    }
    // Force-update fields always pass through (explicit user intent)
    if (FORCE_DELIVERY_UPDATE_FIELDS.has(key)) {
      // OWNER RULE (Nov 25 2026) enforced at the gateway: a stop that was
      // TRANSFERRED to another date and is already in hand keeps a BLANK
      // start/end. Any writer that tries to put a window back on it is dropped
      // here, so no path (save, future-route sync, optimizer, stale tab) can
      // refill it. Clearing to '' is always allowed.
      // IMPORTANT: judge the MERGED record, not the stored one — on the save that
      // performs the move the stored row still carries the OLD date (today), so
      // checking existingDelivery alone let the refill through.
      const _mergedDate = String(sanitizedUpdates?.delivery_date ?? existingDelivery?.delivery_date ?? '');
      const _mergedStatus = String(sanitizedUpdates?.status ?? existingDelivery?.status ?? '').toLowerCase();
      const _mergedNotes = String(sanitizedUpdates?.delivery_notes ?? existingDelivery?.delivery_notes ?? '');
      // OWNER RULE (Dec 16 2026) retires the Nov 25 blank-window rule: a
      // transferred stop now keeps the start time resolved for it (5 minutes
      // after the assigned driver's first pickup), so this gateway no longer
      // drops a window written to it. The diagnostic below stays.
      // DIAGNOSTIC (Nov 25 2026): name the writer that puts a start/end back on
      // a delivery dated other than today.
      if ((key === 'delivery_time_start' || key === 'delivery_time_end') && value
          && String(existingDelivery?.delivery_date || '') !== new Date().toLocaleDateString('en-CA', { timeZone: 'America/Edmonton' })) {
        console.warn('[WINDOW-WRITE]', key, '=', value, 'on', existingDelivery?.id, existingDelivery?.delivery_date, new Error().stack);
      }
      acc[key] = value;
      return acc;
    }
    const currentValue = existingDelivery?.[key];
    const isBlankString = typeof value === 'string' && value.trim() === '' && (currentValue === undefined || currentValue === null || currentValue === '');
    if (isBlankString) return acc;
    if (normalizeComparableValue(currentValue) === normalizeComparableValue(value)) return acc;
    acc[key] = value;
    return acc;
  }, {});
};

// Listeners for UI updates
let mutationListeners = [];
let mutationsPaused = false; // CRITICAL: Pause mutations during route optimization

/**
 * Pause offline mutations (during route optimization)
 */
export const pauseOfflineMutations = () => {
  mutationsPaused = true;
};

/**
 * Resume offline mutations
 */
export const resumeOfflineMutations = () => {
  mutationsPaused = false;
};

/**
 * Check if offline mutations are paused
 */
export const areOfflineMutationsPaused = () => mutationsPaused;

/**
 * Subscribe to mutation events
 */
export const subscribeMutations = (callback) => {
  mutationListeners.push(callback);
  return () => {
    mutationListeners = mutationListeners.filter(cb => cb !== callback);
  };
};

/**
 * Notify all listeners of a mutation
 */
export const notifyMutation = (mutation) => {
  // CRITICAL: Don't notify if mutations are paused
  if (mutationsPaused) {
    return;
  }

  mutationListeners.forEach(callback => {
    try {
      callback(mutation);
    } catch (error) {
      console.error('Error in mutation listener:', error);
    }
  });
};

/**
 * Pause smart refresh manager before mutation
 */
const pauseSmartRefresh = async () => {
  try {
    const { smartRefreshManager } = await import('./smartRefreshManager');
    smartRefreshManager.pause();
  } catch (error) {
    console.warn('⚠️ [OfflineMutations] Failed to pause smart refresh:', error);
  }
};

/**
 * Restart smart refresh after mutation completes
 * This resumes AND resets all timers to force immediate refresh
 */
const restartSmartRefresh = async () => {
  try {
    const { smartRefreshManager } = await import('./smartRefreshManager');
    smartRefreshManager.restart();
  } catch (error) {
    console.warn('⚠️ [OfflineMutations] Failed to restart smart refresh:', error);
  }
};

/**
 * Create a new Patient (local-first)
 */
export const createPatientLocal = async (patientData) => {
  // CRITICAL: Check if mutations are paused
  if (mutationsPaused) {
    throw new Error('Mutations are paused during route optimization');
  }

  // CRITICAL: Pause smart refresh during mutation
  const { smartRefreshManager } = await import('./smartRefreshManager');
  smartRefreshManager.pause();

  try {
    
    // Generate temporary ID if not provided
    const tempId = patientData.id || `temp_patient_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    const localPatient = {
      ...patientData,
      id: tempId,
      created_date: new Date().toISOString(),
      updated_date: new Date().toISOString(),
      _isLocal: true // Mark as locally created
    };

    // Save to local IndexedDB
    await offlineDB.bulkSave(offlineDB.STORES.PATIENTS, [localPatient]);

    
    // CRITICAL: Notify listeners IMMEDIATELY for instant UI update
    notifyMutation({ 
      type: 'create', 
      entity: 'Patient', 
      id: tempId,
      data: localPatient 
    });
    const pendingMutationId = await offlineDB.addPendingMutation({
      operation: 'create', entity: 'Patient', recordId: tempId, payload: patientData,
      notBefore: connectionMonitor.canAttemptNetwork() ? Date.now() + 30000 : 0
    });

    if (!connectionMonitor.canAttemptNetwork()) {
      smartRefreshManager.restart();
      return localPatient;
    }

    // Try immediate backend sync
    let backendPatient = null;
    try {
      const { base44 } = await import('@/api/base44Client');
      backendPatient = await base44.entities.Patient.create(patientData);
    } catch (error) {
      console.warn('⚠️ [Sync] Patient create failed; durable create retained:', error.message);
      smartRefreshManager.restart();
      return localPatient;
    }
    // Backend create SUCCEEDED — never return the temp-id record (the caller
    // links the new delivery's patient_id to this return value; a temp id
    // orphans the delivery as an "Unknown" stop with no map marker).
    try {
      await offlineDB.removePendingMutation(pendingMutationId);
    } catch (_) {}
    try {
      // CRITICAL: Remove temp record from IndexedDB
      const db = await offlineDB.openDatabase();
      const transaction = db.transaction([offlineDB.STORES.PATIENTS], 'readwrite');
      const store = transaction.objectStore(offlineDB.STORES.PATIENTS);
      await new Promise((resolve, reject) => {
        const request = store.delete(tempId);
        request.onsuccess = () => resolve();
        request.onerror = () => reject(request.error);
      });
      
      // Add real backend record to IndexedDB
      await offlineDB.bulkSave(offlineDB.STORES.PATIENTS, [backendPatient]);
    } catch (error) {
      console.warn('⚠️ [Sync] Patient create: IDB bookkeeping failed (real record still returned):', error.message);
    }
    
    try {
      const { recordTempPatientId } = await import('./tempPatientIdMap');
      recordTempPatientId(tempId, backendPatient.id);
    } catch (_) {}

    // Notify listeners to replace temp with real record
    notifyMutation({ 
      type: 'replace', 
      entity: 'Patient', 
      oldId: tempId,
      newId: backendPatient.id,
      data: backendPatient 
    });
    
    // CRITICAL: Restart smart refresh after sync (not resume)
    smartRefreshManager.restart();
    return backendPatient;
  } catch (error) {
    console.error('❌ [OfflineMutations] Failed to create patient locally:', error);
    // CRITICAL: Restart smart refresh on error
    const { smartRefreshManager } = await import('./smartRefreshManager');
    smartRefreshManager.restart();
    throw error;
  }
};

/**
 * Update a Patient (local-first)
 */
export const updatePatientLocal = async (patientId, updates, options = {}) => {
  // CRITICAL: Check if mutations are paused
  if (mutationsPaused) {
    throw new Error('Mutations are paused during route optimization');
  }

  // CRITICAL: Register pending update BEFORE anything else to protect from smart refresh
  try {
    const { smartRefreshManager } = await import('./smartRefreshManager');
    smartRefreshManager.registerPendingPatientUpdate(patientId);
  } catch (error) {
    console.warn('⚠️ [OfflineMutations] Failed to register pending patient update:', error);
  }

  // CRITICAL: Pause smart refresh during mutation
  const { smartRefreshManager } = await import('./smartRefreshManager');
  smartRefreshManager.pause();

  try {
    
    // Get current patient from IndexedDB — targeted getById, NOT getAll.
    // (Sep 23 2026) getAll(PATIENTS) read every patient record on every patient
    // update — with delivery_history-laden patient records this full-table read
    // was one of the top IDB timeouts of the Sep 23 sluggishness incident
    // ("getAll(patients) failed: IDB getAll(patients) timed out after 6000ms"
    // across all devices), and it surfaced to users as "Failed to update
    // patient locally" during delivery-form saves.
    const existingPatient = await offlineDB.getById(offlineDB.STORES.PATIENTS, patientId);
    if (!existingPatient) {
      throw new Error(`Patient ${patientId} not found in local database`);
    }

    // ── GPS WRITE AUDIT (owner spec Nov 9 2026) ────────────────────────────
    // Patient markers were moving with no address change and no user action,
    // and nothing recorded who wrote the coordinates. Every coordinate change
    // now leaves one RemoteLogEntry line with old -> new plus the caller stack,
    // so the guilty writer can be named instead of guessed. Read-only noise
    // otherwise; it never blocks or alters the write.
    try {
      const hasLat = updates && Object.prototype.hasOwnProperty.call(updates, 'latitude');
      const hasLng = updates && Object.prototype.hasOwnProperty.call(updates, 'longitude');
      // OWNER SPEC (Nov 9 2026): log EVERY coordinate change, user-driven or not.
      // The source tag says whether a person did it (stop card GPS / crosshair =
      // 'user') or a background path did it ('unknown'), so an accidental press
      // can be told apart from a silent jump.
      const source = String(options?.source || 'unknown');
      if (hasLat || hasLng) {
        const oldLat = Number(existingPatient?.latitude);
        const oldLng = Number(existingPatient?.longitude);
        const newLat = hasLat ? Number(updates.latitude) : oldLat;
        const newLng = hasLng ? Number(updates.longitude) : oldLng;
        if (newLat !== oldLat || newLng !== oldLng) {
          const caller = (new Error().stack || '')
            .split('\n').slice(2, 6).map((l) => l.trim().replace(/^at /, '')).join(' <- ').slice(0, 500);
          import('./remoteLogger').then(({ remoteLogger }) => remoteLogger.warn(
            `[PATIENT_GPS_WRITE] ${patientId} ${existingPatient?.full_name || ''} old=${oldLat},${oldLng} new=${newLat},${newLng} source=${source} address="${existingPatient?.address || ''}" caller=${caller}`
          )).catch(() => {});
        }
      }
    } catch (_) { /* audit must never break a patient write */ }

    // ── DISTANCE WRITE AUDIT (owner report Dec 9 2026) ─────────────────────
    // A stop's road distance kept reverting to its old crow-flies number and
    // nothing recorded who wrote it. Every distance_from_store change now leaves
    // one RemoteLogEntry line with old -> new plus the caller stack.
    try {
      if (updates && Object.prototype.hasOwnProperty.call(updates, 'distance_from_store')) {
        const oldKm = Number(existingPatient?.distance_from_store);
        const newKm = Number(updates.distance_from_store);
        if (!Number.isFinite(oldKm) || !Number.isFinite(newKm) || oldKm !== newKm) {
          const caller = (new Error().stack || '')
            .split('\n').slice(2, 6).map((l) => l.trim().replace(/^at /, '')).join(' <- ').slice(0, 400);
          import('./remoteLogger').then(({ remoteLogger }) => remoteLogger.warn(
            `[PATIENT_DISTANCE_WRITE] ${patientId} ${existingPatient?.full_name || ''} old=${Number.isFinite(oldKm) ? oldKm : 'none'} new=${Number.isFinite(newKm) ? newKm : 'none'} source=${String(options?.source || 'unknown')} caller=${caller}`
          )).catch(() => {});
        }
      }
    } catch (_) { /* audit must never break a patient write */ }

    // ── GPS CHANGE LOG (owner spec Nov 9 2026) ──────────────────────────
    // One PatientGPSLog row per coordinate move, whoever wrote it.
    if (String(options?.source || '') === 'user' && Object.prototype.hasOwnProperty.call(updates || {}, 'latitude')) {
      import('./patientGpsWatcher').then(({ stampGpsIntent }) => stampGpsIntent(options?.action || 'user_gps_update')).catch(() => {});
    }
    import('./patientGpsWatcher').then(({ logPatientGpsChange }) => logPatientGpsChange({
      existing: existingPatient,
      patient: { ...existingPatient, ...(updates || {}) },
      source: String(options?.source || '') || undefined,
      action: options?.action || options?.gpsAction || undefined,
    })).catch(() => {});

    // Apply updates
    const updatedPatient = {
      ...existingPatient,
      ...updates,
      updated_date: new Date().toISOString()
    };

    // HISTORY CAP GUARD (Nov 13 2026): this path uploads the WHOLE local record,
    // so a record that already held 40+ entries re-saved all 40+ on any unrelated
    // edit (the "boosted back up to the full amount" report). Cap every time.
    if (Array.isArray(updatedPatient.delivery_history)) {
      const { capHistory } = await import('./patientHistoryUtils');
      updatedPatient.delivery_history = capHistory(updatedPatient.delivery_history);
    }

    // Save to local IndexedDB
    await offlineDB.bulkSave(offlineDB.STORES.PATIENTS, [updatedPatient]);

    
    // CRITICAL: Notify listeners IMMEDIATELY for instant UI update
    notifyMutation({ 
      type: 'update', 
      entity: 'Patient', 
      id: patientId,
      data: updatedPatient 
    });

    // OWNER REPORT (Dec 23 2026): "I clicked Update GPS with the cross hairs here
    // and it updated the marker GPS to here" — while the pin stayed drawn at the
    // old spot. The record really moved: two PatientGPSLog rows 17s apart, both
    // user/crosshair, 41 m then 2 m, and the pin sat ~43 m from the crosshair on
    // screen. A local patient write only reached the offlineMutations bus, which
    // no React consumer listens to, and the server echo that WOULD refresh the
    // dashboard's patient list is deliberately suppressed for local writes
    // (window.__localPatientWrites) — so the marker kept the pre-write record
    // until some unrelated refresh. Store and InterStore pickups had this same
    // bug fixed on Nov 20 2026 with their own window events, but a patient marker
    // is built from the patients ARRAY, so the record itself has to reach state.
    // Pushing it onto the realtime bus is what AppDataContext already consumes,
    // so the list (and every marker built from it) updates at once. Same record,
    // merged into state: no extra server write, no echo.
    import('./realtimeSync')
      .then(({ broadcastMutation }) => broadcastMutation('Patient', 'update', patientId, updatedPatient))
      .catch(() => { /* marker refresh is best-effort; the write already landed */ });

    // Queue before networking, then attempt a non-blocking immediate upload.
    // Patient editing must remain responsive in dead zones and weak signal.
    const pendingMutationId = await offlineDB.addPendingMutation({
      operation: 'update',
      entity: 'Patient',
      recordId: patientId,
      payload: updates,
      notBefore: connectionMonitor.canAttemptNetwork() ? Date.now() + 30000 : 0
    });

    // UPLOAD ONLY THE PATCH (owner report Dec 9 2026): this used to push the
    // WHOLE merged local record, so any device holding a stale patient copy
    // (old crow-flies distance, old notes, old flags) silently reverted whatever
    // another device had just written. That is how a stop's road distance kept
    // falling back to its crow-flies number with no distance computation involved
    // — a delivery completion re-uploads the patient from the driver's cache.
    // Same rule deliveries got in w270: never push fields this write did not touch.
    if (connectionMonitor.canAttemptNetwork()) {
      import('@/api/base44Client').then(({ base44 }) => {
        const patch = { ...(updates || {}), updated_date: updatedPatient.updated_date };
        base44.entities.Patient.update(patientId, patch)
          .then(() => offlineDB.removePendingMutation(pendingMutationId))
          .catch((error) => {
            console.warn('⚠️ [Sync] Patient upload failed; durable mutation retained:', error.message);
          });
      }).catch(() => {});
    }

    smartRefreshManager.restart();
    return updatedPatient;
  } catch (error) {
    console.error('❌ [OfflineMutations] Failed to update patient locally: patientId=' + patientId, (error && error.message) ? error.message : error);
    // CRITICAL: Restart smart refresh on error
    const { smartRefreshManager } = await import('./smartRefreshManager');
    smartRefreshManager.restart();
    throw error;
  }
};

/**
 * Delete a Patient (local-first)
 */
export const deletePatientLocal = async (patientId) => {
  // CRITICAL: Check if mutations are paused
  if (mutationsPaused) {
    throw new Error('Mutations are paused during route optimization');
  }

  // CRITICAL: Pause smart refresh during mutation
  const { smartRefreshManager } = await import('./smartRefreshManager');
  smartRefreshManager.pause();

  try {

    // Remove from local IndexedDB
    const db = await offlineDB.openDatabase();
    const transaction = db.transaction([offlineDB.STORES.PATIENTS], 'readwrite');
    const store = transaction.objectStore(offlineDB.STORES.PATIENTS);
    
    await new Promise((resolve, reject) => {
      const request = store.delete(patientId);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });

    
    // CRITICAL: Notify listeners IMMEDIATELY for instant UI update
    notifyMutation({ 
      type: 'delete', 
      entity: 'Patient', 
      id: patientId,
      data: null 
    });

    // Try immediate backend sync
    try {
      const { base44 } = await import('@/api/base44Client');
      await base44.entities.Patient.delete(patientId);
      
      // CRITICAL: Restart smart refresh after sync (not resume)
      smartRefreshManager.restart();
    } catch (error) {
      // CRITICAL: Ignore 404 errors - record doesn't exist on backend (was local-only or already deleted)
      if (error.response?.status === 404 || error.message?.includes('404') || error.message?.includes('not found')) {
        smartRefreshManager.restart();
      } else {
        console.warn('⚠️ [Sync] Immediate sync failed, queuing for later:', error.message);
        // Queue for backend sync if immediate sync fails
        await offlineDB.addPendingMutation({
          operation: 'delete',
          entity: 'Patient',
          recordId: patientId
        });
        // CRITICAL: Restart smart refresh even if queued
        smartRefreshManager.restart();
      }
    }
    
    return true;
  } catch (error) {
    console.error('❌ [OfflineMutations] Failed to delete patient locally:', error);
    // CRITICAL: Restart smart refresh on error
    const { smartRefreshManager } = await import('./smartRefreshManager');
    smartRefreshManager.restart();
    throw error;
  }
};

/**
 * Create a new Delivery (local-first)
 */
export const createDeliveryLocal = async (deliveryData) => {
  // CRITICAL: Check if mutations are paused
  if (mutationsPaused) {
    throw new Error('Mutations are paused during route optimization');
  }

  // CRITICAL: Pause smart refresh during mutation
  const { smartRefreshManager } = await import('./smartRefreshManager');
  smartRefreshManager.pause();

  try {

    const sourceDelivery = deliveryData?._isBatchSave && Array.isArray(deliveryData?._stagedDeliveries)
      ? deliveryData._stagedDeliveries[0]
      : deliveryData;

    if (!sourceDelivery?.delivery_date) {
      throw new Error('Missing delivery_date');
    }

    const sanitizedDeliveryData = await sanitizeDeliveryPayload(sourceDelivery);
    // Identity guard: never let a stop reach IDB/server with a blank
    // delivery_id or company_id (owner report Nov 7 2026).
    const normalizedDeliveryData = ensureDeliveryIdentity(sanitizedDeliveryData);

    // Generate temporary ID if not provided
    const tempId = normalizedDeliveryData.id || `temp_delivery_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    const localDelivery = {
      ...normalizedDeliveryData,
      id: tempId,
      created_date: getLocalTimestamp(),
      updated_date: getLocalTimestamp(),
      _isLocal: true // Mark as locally created
    };

    // Save to local IndexedDB
    await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, [localDelivery]);

    
    // CRITICAL: Notify listeners IMMEDIATELY for instant UI update
    notifyMutation({ 
      type: 'create', 
      entity: 'Delivery', 
      id: tempId,
      data: localDelivery 
    });
    const pendingMutationId = await offlineDB.addPendingMutation({
      operation: 'create', entity: 'Delivery', recordId: tempId, payload: normalizedDeliveryData,
      notBefore: connectionMonitor.canAttemptNetwork() ? Date.now() + 30000 : 0
    });

    if (!connectionMonitor.canAttemptNetwork()) {
      smartRefreshManager.restart();
      return localDelivery;
    }

    // Try immediate backend sync
    try {
      const { base44 } = await import('@/api/base44Client');
      const backendDelivery = await base44.entities.Delivery.create(normalizedDeliveryData);
      await offlineDB.removePendingMutation(pendingMutationId);
      
      // CRITICAL: Remove temp record from IndexedDB
      const db = await offlineDB.openDatabase();
      const transaction = db.transaction([offlineDB.STORES.DELIVERIES], 'readwrite');
      const store = transaction.objectStore(offlineDB.STORES.DELIVERIES);
      await new Promise((resolve, reject) => {
        const request = store.delete(tempId);
        request.onsuccess = () => resolve();
        request.onerror = () => reject(request.error);
      });
      
      // Add real backend record to IndexedDB
      await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, [backendDelivery]);
      
      // Notify listeners to replace temp with real record
      notifyMutation({ 
        type: 'replace', 
        entity: 'Delivery', 
        oldId: tempId,
        newId: backendDelivery.id,
        data: backendDelivery 
      });
      
      
      // CRITICAL: Restart smart refresh after sync (not resume)
      smartRefreshManager.restart();
      return backendDelivery;
    } catch (error) {
      console.warn('⚠️ [Sync] Delivery create failed; durable create retained:', error.message);
      smartRefreshManager.restart();
    }
    
    return localDelivery;
  } catch (error) {
    console.error('❌ [OfflineMutations] Failed to create delivery locally:', error);
    // CRITICAL: Restart smart refresh on error
    const { smartRefreshManager } = await import('./smartRefreshManager');
    smartRefreshManager.restart();
    throw error;
  }
};

/**
 * Update a Delivery (local-first)
 * @param {string} deliveryId - The delivery ID to update
 * @param {object} updates - The fields to update
 * @param {object} options - Options: { skipSmartRefresh: boolean }
 */
const normalizePickupSlot = (value) => {
  const slot = String(value || '').trim().toUpperCase();
  return slot === 'AM' || slot === 'PM' ? slot : null;
};

export const updateDeliveryLocal = async (deliveryId, updates, options = {}) => {
  const { skipSmartRefresh = false, isBatchOperation = false, skipPickupSlotCascade = false } = options;
  // Flag ownership (owner direction Nov 12 2026): whoever sets isNextDelivery
  // owns the repair. Stamp it here, the one gateway every client write passes
  // through, so the claim travels with the flag to every other device.
  if (updates && updates.isNextDelivery === true) {
    try {
      const { stampNextFlagOwner, maySetNextFlag } = await import('./nextFlagOwnership');
      // OWNER RULE (Nov 23 2026): only a driver's device or an admin device may
      // SET the flag. A dispatcher (store) dashboard may read and clear it, but
      // never set it — that is what kept restoring stale next stops. The one
      // exception is creating the default pickups on an empty driver route,
      // which passes allowDefaultPickup.
      if (!maySetNextFlag({ allowDefaultPickup: options.allowDefaultPickup === true })) {
        const { isNextDelivery, next_flag_owner, ...rest } = updates;
        console.warn('[OfflineMutations] isNextDelivery set blocked — dispatcher device may not set the flag', { deliveryId });
        updates = rest;
      } else {
        updates = stampNextFlagOwner(updates);
      }
    } catch (_) { /* stamping is best-effort; the flag write still goes out */ }
  }
  console.warn('[OfflineMutations][updateDeliveryLocal] incoming', { deliveryId, updates, options });

  // OWNER (Jan 1 2027): a finished stop changes payroll, so the completing device
  // publishes a new payroll sync token and every payroll page showing that city
  // pulls once. Fire and forget — the completion path never waits on the stamp.
  if (updates && ['completed', 'failed', 'cancelled', 'returned'].includes(updates.status)) {
    import('@/components/payroll/payrollSyncStamp')
      .then(({ bumpPayrollStampForStop }) => bumpPayrollStampForStop(null, updates.actual_delivery_time || null))
      .catch(() => { /* the stamp is best-effort; the quiet sync still covers it */ });
  }

  // OWNER SPEC (Jan 2 2027): a COD is money on a card, so the app reads Square
  // when one is entered as pending/in transit (does the swipe exist yet?) and
  // again 3 minutes after one finishes (did the collection land?). Fire and
  // forget, lazily imported, throttled inside the module - the completion path
  // never waits on a Square read.
  if (updates && (updates.status || updates.cod_total_amount_required != null)) {
    import('@/components/square/squareLiveVerify')
      .then(({ verifyCodEntered, verifyCodFinished }) => {
        const merged = { ...(updates || {}) };
        if (['pending', 'in_transit'].includes(String(merged.status || ''))) verifyCodEntered(merged);
        if (['completed', 'failed'].includes(String(merged.status || ''))) verifyCodFinished(merged);
      })
      .catch(() => { /* a missed read is covered by the 5-minute heartbeat */ });
  }

  // NOTE: updateDeliveryLocal intentionally bypasses the mutationsPaused check.
  // Driver actions (completing stops, status updates) are time-sensitive and must
  // always proceed even during route optimization. Route optimization only pauses
  // bulk/structural mutations (create, delete, batch).

  // CRITICAL: Pause smart refresh during mutation (unless skipped or in batch operation)
  let smartRefreshManager = null;
  if (!skipSmartRefresh && !isBatchOperation) {
    const module = await import('./smartRefreshManager');
    smartRefreshManager = module.smartRefreshManager;
    smartRefreshManager.pause();
  }

  try {
    
    // Get current delivery from IndexedDB — O(1) getById instead of O(n) getAll + find
    const existingDelivery = await offlineDB.getById(offlineDB.STORES.DELIVERIES, deliveryId);

    // Owner rule Oct 30 2026: deviation waypoints belong to one leg on one date
    // for one driver. Moving the stop to another date or driver clears them.
    if (existingDelivery && updates) {
      try {
        const { applyMoveReset, isStopMoved } = await import('./deviationResetOnMove');
        if (isStopMoved(existingDelivery, updates)) {
          updates = applyMoveReset(existingDelivery, updates);
          console.log('[OfflineMutations] stop moved to a new date/driver — cleared polyline + deviation_waypoints', deliveryId);
        }
      } catch (_) { /* helper unavailable: leave payload untouched */ }
    }
    
    // AM/PM RECONCILE (owner rule Nov 9 2026): before any write, make the delivery's
    // slot agree with the pickup it belongs to. A record kept puid=AM while
    // ampm_deliveries said PM, and every save rewrote the stale PM, so the field
    // never changed, no WS event carried a change, and the staged panel stood still.
    // EXCEPTION (owner report Nov 14 2026): the reconcile is for PATIENT stops,
    // which must follow their pickup. When the row being written IS the pickup,
    // its own AM/PM edit is the source of truth — the lookup below matched the
    // pickup against itself and silently rewrote the new slot back to the old
    // one, so "Update Pickup" never changed anything.
    const targetIsPickupRow = !!existingDelivery && !existingDelivery.patient_id;
    if (!targetIsPickupRow && updates && typeof updates === 'object' && existingDelivery) {
      try {
        const pool = [ ...(Array.isArray(window.__appDeliveries) ? window.__appDeliveries : []), existingDelivery ];
        const storeId = updates.store_id || existingDelivery.store_id;
        const date = updates.delivery_date || existingDelivery.delivery_date;
        const driverId = updates.driver_id ?? existingDelivery.driver_id;
        const puid = updates.puid || existingDelivery.puid;
        const pickups = pool.filter((d) => d && !d.patient_id && d.store_id === storeId
          && d.delivery_date === date && String(d.driver_id || '') === String(driverId || '')
          && !['cancelled', 'failed'].includes(d.status));
        const byPuid = puid ? pickups.find((p) => (p.stop_id || p.puid) === puid) : null;
        const sole = !byPuid && pickups.length === 1 ? pickups[0] : null;
        const chosen = byPuid || sole;
        if (chosen && chosen.ampm_deliveries) {
          if (updates.ampm_deliveries !== chosen.ampm_deliveries) {
            console.warn('[OfflineMutations] ampm reconcile', { deliveryId, from: updates.ampm_deliveries, to: chosen.ampm_deliveries, pickup: chosen.stop_id });
            updates.ampm_deliveries = chosen.ampm_deliveries;
          }
          if (chosen.stop_id && updates.puid !== chosen.stop_id) updates.puid = chosen.stop_id;
        }
      } catch (_) { /* pickups unavailable: keep the requested slot */ }
    }

    // CRITICAL: If delivery not in IndexedDB, update backend FIRST, then add to IndexedDB
    if (!existingDelivery) {

      try {
        // The server record already owns its identity — never let a partial
        // payload mint a new DID- id over it.
        const meaningfulUpdates = await sanitizeDeliveryPayload(stripIdentityFromUpdate(updates, null), { stampIdentity: false });
        if (Object.keys(meaningfulUpdates).length === 0) {
          return null;
        }
        // Update backend immediately
        const { base44 } = await import('@/api/base44Client');
        const backendDelivery = await base44.entities.Delivery.update(deliveryId, meaningfulUpdates);
        // NOTE: When not in IDB we don't have a full record to merge — meaningfulUpdates is the best we have.

        // Broadcast to other tabs/clients
        window.dispatchEvent(new CustomEvent('deliveryUpdated', {
          detail: { deliveryId, updates: meaningfulUpdates, source: 'updateDeliveryLocal' }
        }));

        // Add to IndexedDB
        await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, [backendDelivery]);

        // Notify listeners for UI update
        notifyMutation({ 
          type: 'update', 
          entity: 'Delivery', 
          id: deliveryId,
          data: backendDelivery 
        });

        // CRITICAL: Restart smart refresh after sync (unless skipped)
        if (!skipSmartRefresh && smartRefreshManager) {
          smartRefreshManager.restart();
        }

        return backendDelivery;
      } catch (error) {
        // CRITICAL: Handle case where delivery was deleted from backend
        if (error.message?.includes('not found') || error.message?.includes('404')) {
          console.warn('⚠️ [OfflineMutations] Delivery no longer exists in backend:', deliveryId);
          // Notify listeners to remove from UI
          notifyMutation({ 
            type: 'delete', 
            entity: 'Delivery', 
            id: deliveryId,
            data: null 
          });
          // CRITICAL: Restart smart refresh on error
          if (!skipSmartRefresh && smartRefreshManager) {
            smartRefreshManager.restart();
          }
          return null;
        }
        // CRITICAL: Restart smart refresh on error
        if (!skipSmartRefresh && smartRefreshManager) {
          smartRefreshManager.restart();
        }
        throw error;
      }
    }

    const meaningfulUpdates = await getMeaningfulDeliveryUpdates(existingDelivery, updates, options);
    if (Object.keys(meaningfulUpdates).length === 0) {
      return existingDelivery;
    }

    if ('actual_delivery_time' in meaningfulUpdates || 'arrival_time' in meaningfulUpdates) {
      console.warn('[OfflineMutations][Retro] meaningful updates', {
        deliveryId,
        existing_actual_delivery_time: existingDelivery?.actual_delivery_time || null,
        existing_arrival_time: existingDelivery?.arrival_time || null,
        incoming_actual_delivery_time: updates?.actual_delivery_time || null,
        incoming_arrival_time: updates?.arrival_time || null,
        meaningful_actual_delivery_time: meaningfulUpdates?.actual_delivery_time || null,
        meaningful_arrival_time: meaningfulUpdates?.arrival_time || null
      });
    }

    // Apply updates
    const updatedDelivery = {
      ...existingDelivery,
      ...meaningfulUpdates,
      updated_date: getLocalTimestamp()
    };
    const stopOrderChanged = hasStopOrderChanged(existingDelivery, updatedDelivery);

    if ('actual_delivery_time' in updatedDelivery || 'arrival_time' in updatedDelivery) {
      console.warn('[OfflineMutations][Retro] saving locally', {
        deliveryId,
        saved_actual_delivery_time: updatedDelivery?.actual_delivery_time || null,
        saved_arrival_time: updatedDelivery?.arrival_time || null,
        updated_date: updatedDelivery?.updated_date || null
      });
    }

    // Save to local IndexedDB FIRST
    await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, [updatedDelivery]);

    // CRITICAL: Notify listeners with only changed fields to avoid false downstream updates
    notifyMutation({ 
      type: 'update', 
      entity: 'Delivery', 
      id: deliveryId,
      data: {
        ...meaningfulUpdates,
        updated_date: updatedDelivery.updated_date,
        _polylineStructuralChange: stopOrderChanged
      }
    });

    // --- Fire-and-forget payroll recalculation on qualifying status changes ---
    const newStatus = meaningfulUpdates.status;
    const oldStatus = existingDelivery?.status;
    if (newStatus && newStatus !== oldStatus) {
      const FINISHED = new Set(['completed', 'failed', 'cancelled']);
      const ACTIVE   = new Set(['in_transit', 'en_route']);
      const isPickup = !existingDelivery?.patient_id && !isInterStoreDelivery(existingDelivery?.delivery_id);
      const isAfterHoursPickup = isPickup && existingDelivery?.after_hours_pickup === true;
      const isDelivery = !!existingDelivery?.patient_id;

      // Rule 1: status → completed/failed/cancelled
      //   - deliveries: always fire
      //   - pickups: only if after_hours_pickup = true
      const rule1 = FINISHED.has(newStatus) && (isDelivery || isAfterHoursPickup);

      // Rule 2: status was completed/failed/cancelled → now in_transit/en_route
      //   - deliveries: always fire
      //   - pickups: only if after_hours_pickup = true
      const rule2 = FINISHED.has(oldStatus) && ACTIVE.has(newStatus) && (isDelivery || isAfterHoursPickup);

      // Rule 3: status was anything except staged → now pending
      //   - deliveries: always fire
      //   - pickups: only if after_hours_pickup = true
      const rule3 = newStatus === 'pending' && oldStatus !== 'staged' && (isDelivery || isAfterHoursPickup);

      if (rule1 || rule2 || rule3) {
        const driverId = existingDelivery?.driver_id || meaningfulUpdates?.driver_id;
        if (driverId) {
          import('@/api/base44Client').then(({ base44 }) => {
            base44.functions.invoke('calculateDriverPayroll', {
              data: { ...existingDelivery, ...meaningfulUpdates },
              event: { type: 'update' }
            }).catch(() => {/* fire and forget — ignore errors */});
          });
        }
      }
    }

    // --- Fire-and-forget patient delivery_history stamp on a terminal transition ---
    // OWNER REPORT (Dec 23 2026): "we are still having issues with the delivery
    // history getting updated when stops are finished." Measured on that day: 56
    // of the 78 patient stops finished had NO delivery_history entry, because the
    // stop-card Complete path never touched the patient record — only the status
    // dropdown, batch save and return stamp did. This is the gateway every client
    // delivery write passes through, so stamping here covers the stop card, the
    // tap-and-hold fail, bulk status changes and any queued replay, all idempotent
    // by delivery id. Fire-and-forget: completion latency is unchanged.
    if (newStatus && newStatus !== oldStatus && existingDelivery?.patient_id
        && (newStatus === 'completed' || newStatus === 'failed')) {
      import('./patientHistoryStamp').then(({ stampPatientHistoryForTerminalDelivery }) =>
        stampPatientHistoryForTerminalDelivery({
          patientId: existingDelivery.patient_id,
          deliveryId,
          deliveryDate: updatedDelivery.delivery_date || existingDelivery.delivery_date,
          actualDeliveryTime: updatedDelivery.actual_delivery_time
            || updatedDelivery.completion_time
            || existingDelivery.actual_delivery_time
            || getLocalTimestamp(),
          status: newStatus,
        })
      ).catch(() => { /* history stamp is best-effort, never blocks the stop */ });
    }

    // Queue BEFORE networking. This closes the weak-signal window where the
    // SDK request could hang while a stale pull overwrote the local stop.
    const isStatusMutation = ('status' in meaningfulUpdates) || ('actual_delivery_time' in meaningfulUpdates);
    const queuedPayload = isStatusMutation
      ? { ...meaningfulUpdates, _userInitiated: true }
      : meaningfulUpdates;
    const pendingMutationId = await offlineDB.addPendingMutation({
      operation: 'update',
      entity: 'Delivery',
      recordId: deliveryId,
      payload: queuedPayload,
      _userInitiated: isStatusMutation,
      notBefore: !isBatchOperation && connectionMonitor.canAttemptNetwork() ? Date.now() + 30000 : 0,
    });

    // Batch writes and weak/offline connections are replayed by the ordered
    // reconnect processor. Never wait on a doomed network request.
    if (!isBatchOperation && connectionMonitor.canAttemptNetwork()) {
      // CRITICAL (owner report Nov 20 2026: "3 of my 5 completed Beverly deliveries
      // are suddenly incomplete and Pending"). This used to push the WHOLE merged
      // local record (updatedDelivery) to the server. Any device holding a stale
      // IndexedDB copy — typically a store dashboard that never saw the completion —
      // then reverted real work: a flag-only guard write shipped its old copy and
      // the stop went back to 'pending' with actual_delivery_time, arrival_time and
      // the POD signature wiped. Send ONLY the diff this write actually intends.
      const serverPatch = { ...meaningfulUpdates, updated_date: updatedDelivery.updated_date };
      import('@/api/base44Client').then(({ base44 }) => {
        base44.entities.Delivery.update(deliveryId, serverPatch)
          .then(async () => {
            // A write that lands proves the record is alive again: only a SUCCESS
            // may clear the dead mark (owner report Nov 26 2026).
            import('./deadEntityGuard').then(({ clearEntityDead }) => clearEntityDead(deliveryId)).catch(() => {});
            await offlineDB.removePendingMutation(pendingMutationId);
            if (!(await hasPendingEntityMutation('Delivery', deliveryId))) {
              window.dispatchEvent(new CustomEvent('deliveryUpdated', {
                detail: { deliveryId, updates: meaningfulUpdates, source: 'updateDeliveryLocal' }
              }));
            }
          })
          .catch(async (error) => {
            // 404 "Entity Delivery ... not found" is terminal, not transient: the
            // record is gone, so retaining the mutation retried a dead write
            // forever (owner report Nov 22 2026). Drop it and the local row.
            const { isEntityNotFoundError, dropDeadEntityMutation, clearEntityDead } = await import('./deadEntityGuard');
            if (isEntityNotFoundError(error)) {
              await dropDeadEntityMutation({ entity: 'Delivery', id: deliveryId, mutationId: pendingMutationId });
              return;
            }
            // NEVER clear the dead mark on a failure (owner report Nov 26 2026):
            // a device that was merely offline used to un-mark a genuinely
            // deleted stop, so the next guard pass picked it again, 404'd and
            // re-queued the write — the 44-an-hour ghost churn.
            console.warn('[Sync] Background sync failed; durable mutation retained:', error.message);
          });
      }).catch(() => {});
    }

    // ── PICKUP AM/PM CASCADE (owner spec Nov 14 2026) ──────────────────────
    // "This change should also affect all the stops that same date with the
    // same PUID." The pickup owns the slot for its PUID family, so every stop
    // hanging off it on that date follows the new AM/PM. Runs after the
    // pickup's own write so the pickup is already correct, and is skipped for
    // the cascade's own child writes (skipPickupSlotCascade) to stop recursion.
    const pickupSlotChanged = targetIsPickupRow
      && !!normalizePickupSlot(updatedDelivery?.ampm_deliveries)
      && normalizePickupSlot(updatedDelivery?.ampm_deliveries) !== normalizePickupSlot(existingDelivery?.ampm_deliveries);
    if (pickupSlotChanged && !skipPickupSlotCascade) {
      try {
        const { cascadePickupSlotChange } = await import('./pickupSlotCascade');
        await cascadePickupSlotChange({
          pickup: updatedDelivery,
          previousSlot: existingDelivery?.ampm_deliveries || null,
          newSlot: updatedDelivery.ampm_deliveries,
          updateDeliveryLocal
        });
      } catch (error) {
        console.warn('[OfflineMutations] Pickup slot cascade failed:', error?.message || error);
      }
    }

    // CRITICAL: NO restart during batch operations - caller handles it once at the end
    // Only restart if explicitly not batch and not skipped
    if (!isBatchOperation && !skipSmartRefresh && smartRefreshManager) {
      smartRefreshManager.restart();
    }
    
    return updatedDelivery;
  } catch (error) {
    console.error('❌ [OfflineMutations] Failed to update delivery:', error);
    // CRITICAL: Restart smart refresh on error (unless in batch operation)
    if (!skipSmartRefresh && !isBatchOperation && smartRefreshManager) {
      smartRefreshManager.restart();
    }
    throw error;
  }
};

/**
 * Delete a Delivery (local-first)
 * CRITICAL: Ensures both offline DB AND online entity are deleted together with mutations tracked
 */
export const deleteDeliveryLocal = async (deliveryId) => {
  // CRITICAL: Check if mutations are paused
  if (mutationsPaused) {
    throw new Error('Mutations are paused during route optimization');
  }

  // CRITICAL: Pause smart refresh during mutation
  const { smartRefreshManager } = await import('./smartRefreshManager');
  smartRefreshManager.pause();

  try {

    // CRITICAL: Register this delete in window.__localDeliveryWrites so the incoming
    // WebSocket delete echo is suppressed. Without this, the WS echo goes through the
    // full realtimeSync pipeline — re-reading from IDB (where the delete may have
    // already committed, making it a no-op) but potentially racing with a refresh
    // cycle that re-inserts the delivery into the UI.
    if (typeof window !== 'undefined') {
      if (!window.__localDeliveryWrites) window.__localDeliveryWrites = new Map();
      window.__localDeliveryWrites.set(deliveryId, Date.now());
    }

    // CRITICAL: Register this delete in the deleted-delivery registry BEFORE
    // the actual delete completes. This ensures that even if a WS echo or
    // another device's stale cache merge races with the delete, the delivery
    // cannot be resurrected in this device's IDB or window.__appDeliveries.
    // Fetch the existing record first for content signature matching.
    let existingForRegistry = null;
    try {
      existingForRegistry = await offlineDB.getById(offlineDB.STORES.DELIVERIES, deliveryId);
    } catch (_) { /* non-critical */ }
    markDeleted(deliveryId, existingForRegistry);

    // Step 1: CRITICAL - Delete from BOTH offline DB AND backend simultaneously
    const offlineDeletePromise = (async () => {
      try {
        const existing = await offlineDB.getById(offlineDB.STORES.DELIVERIES, deliveryId);
        if (!existing) {
          return { success: true, wasMissing: true };
        }

        // Square COD cleanup: the reconciler removes the catalog item by delivery id
        // (deletion mode — the record is going away, so no DB read needed).
        if (Number(existing.cod_total_amount_required || 0) > 0) {
          try {
            const { removeDeliverySquareCod } = await import('./squareCodSync');
            removeDeliverySquareCod(deliveryId, 'delivery_deleted');
          } catch (_) { /* fire-and-forget */ }
        }

        const db = await offlineDB.openDatabase();
        const transaction = db.transaction([offlineDB.STORES.DELIVERIES], 'readwrite');
        const store = transaction.objectStore(offlineDB.STORES.DELIVERIES);

        await new Promise((resolve, reject) => {
          const request = store.delete(deliveryId);
          request.onsuccess = () => resolve();
          request.onerror = () => reject(request.error);
        });

        return { success: true };
      } catch (error) {
        const isMissingOffline = String(error?.message || '').toLowerCase().includes('not found') || String(error?.message || '').toLowerCase().includes('no record');
        if (isMissingOffline) {
          return { success: true, wasMissing: true };
        }
        throw error;
      }
    })();

    const backendDeletePromise = (async () => {
      try {
        const { base44 } = await import('@/api/base44Client');
        await base44.entities.Delivery.delete(deliveryId);
        return { success: true };
      } catch (error) {
        // CRITICAL: Ignore 404 errors - record doesn't exist on backend (was local-only or already deleted)
        if (error.response?.status === 404 || error.message?.includes('404') || error.message?.includes('not found')) {
          return { success: true, was404: true };
        }
        // CRITICAL: Return error but don't throw - we need to queue mutation
        return { success: false, error };
      }
    })();

    // Execute both operations in parallel
    const [, backendResult] = await Promise.all([offlineDeletePromise, backendDeletePromise]);


    // Step 2: CRITICAL - Handle backend sync result and queue mutation if needed
    if (backendResult.success) {
    } else {
      console.warn('⚠️ [Sync] Backend deletion failed, queuing mutation for retry:', backendResult.error?.message);
      // CRITICAL: Queue mutation so it retries later
      await offlineDB.addPendingMutation({
        operation: 'delete',
        entity: 'Delivery',
        recordId: deliveryId
      });
    }

    // Step 3: CRITICAL - Notify listeners AFTER both DB operations complete
    notifyMutation({ 
      type: 'delete', 
      entity: 'Delivery', 
      id: deliveryId,
      data: null 
    });
    window.dispatchEvent(new CustomEvent('deliveryUpdated', {
      detail: {
        deliveryId,
        updates: null,
        source: 'deleteDeliveryLocal',
        deleted: true
      }
    }));

    // CRITICAL: Restart smart refresh after all operations complete
    smartRefreshManager.restart();
    
    return true;
  } catch (error) {
    console.error('❌ [OfflineMutations] Failed to delete delivery locally:', error);
    // CRITICAL: Ensure mutation is queued even on error
    try {
      await offlineDB.addPendingMutation({
        operation: 'delete',
        entity: 'Delivery',
        recordId: deliveryId
      });
    } catch (queueError) {
      console.error('❌ [OfflineMutations] Failed to queue mutation:', queueError);
    }
    
    // CRITICAL: Restart smart refresh on error
    smartRefreshManager.restart();
    throw error;
  }
};

/**
 * Batch create multiple deliveries (local-first)
 */
export const batchCreateDeliveriesLocal = async (deliveriesData) => {
  // CRITICAL: Check if mutations are paused
  if (mutationsPaused) {
    throw new Error('Mutations are paused during route optimization');
  }

  // CRITICAL: Pause smart refresh during mutation
  const { smartRefreshManager } = await import('./smartRefreshManager');
  smartRefreshManager.pause();

  try {
    
    // Identity guard: bulk creates must carry delivery_id + company_id too.
    const stampedDeliveries = deliveriesData.map(d => ensureDeliveryIdentity(d));
    const localDeliveries = stampedDeliveries.map(d => ({
      ...d,
      id: d.id || `temp_delivery_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
      created_date: new Date().toISOString(),
      updated_date: new Date().toISOString(),
      _isLocal: true
    }));

    // Save all to local IndexedDB
    await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, localDeliveries);

    
    // CRITICAL: Notify listeners for each delivery for instant UI update
    localDeliveries.forEach(delivery => {
      notifyMutation({ 
        type: 'create', 
        entity: 'Delivery', 
        id: delivery.id,
        data: delivery 
      });
    });

    // Try immediate backend sync
    try {
      const { base44 } = await import('@/api/base44Client');
      const backendPayloads = (await sanitizeDeliveryPayloads(stampedDeliveries)).map(d => ensureDeliveryIdentity(d));
      const backendDeliveries = await base44.entities.Delivery.bulkCreate(backendPayloads);
      
      // CRITICAL: Remove all temp records from IndexedDB
      const db = await offlineDB.openDatabase();
      const transaction = db.transaction([offlineDB.STORES.DELIVERIES], 'readwrite');
      const store = transaction.objectStore(offlineDB.STORES.DELIVERIES);
      
      for (const localDelivery of localDeliveries) {
        await new Promise((resolve, reject) => {
          const request = store.delete(localDelivery.id);
          request.onsuccess = () => resolve();
          request.onerror = () => reject(request.error);
        });
      }
      
      // Add all real backend records to IndexedDB
      await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, backendDeliveries);
      
      // Notify listeners to replace temp records with real records
      backendDeliveries.forEach((backendDelivery, index) => {
        notifyMutation({ 
          type: 'replace', 
          entity: 'Delivery', 
          oldId: localDeliveries[index].id,
          newId: backendDelivery.id,
          data: backendDelivery 
        });
      });
      
      
      // CRITICAL: Restart smart refresh after sync (not resume)
      smartRefreshManager.restart();
      return backendDeliveries;
    } catch (error) {
      const isValidationError = error?.response?.status === 400 || error?.response?.status === 422 || /validation|invalid|schema|field|type/i.test(error?.message || '');

      if (isValidationError) {
        console.error('❌ [Sync] Bulk create rejected by backend validation:', error.message);
        for (const delivery of localDeliveries) {
          await offlineDB.deleteRecord(offlineDB.STORES.DELIVERIES, delivery.id).catch(() => null);
          notifyMutation({
            type: 'delete',
            entity: 'Delivery',
            id: delivery.id,
            data: null
          });
        }
        smartRefreshManager.restart();
        throw error;
      }

      console.warn('⚠️ [Sync] Immediate bulk sync failed, queuing for later:', error.message);
      for (const delivery of localDeliveries) {
        await offlineDB.addPendingMutation({
          operation: 'create',
          entity: 'Delivery',
          recordId: delivery.id,
          payload: await sanitizeDeliveryPayload(delivery)
        });
      }
      smartRefreshManager.restart();
    }
    
    return localDeliveries;
  } catch (error) {
    console.error('❌ [OfflineMutations] Failed to batch create deliveries locally:', error);
    // CRITICAL: Restart smart refresh on error
    const { smartRefreshManager } = await import('./smartRefreshManager');
    smartRefreshManager.restart();
    throw error;
  }
};

export const createCityLocal = (cityData) => createGenericEntityLocal({ entityName: 'City', entityData: cityData, mutationsPaused, notifyMutation });
export const updateCityLocal = (cityId, updates) => updateGenericEntityLocal({ entityName: 'City', recordId: cityId, updates, mutationsPaused, notifyMutation });
export const deleteCityLocal = (cityId) => deleteGenericEntityLocal({ entityName: 'City', recordId: cityId, mutationsPaused, notifyMutation });

export const createStoreLocal = (storeData) => createGenericEntityLocal({ entityName: 'Store', entityData: storeData, mutationsPaused, notifyMutation });
export const updateStoreLocal = (storeId, updates) => updateGenericEntityLocal({ entityName: 'Store', recordId: storeId, updates, mutationsPaused, notifyMutation });
// OWNER FEATURE (Oct 22 2026): Update GPS for InterStore stops — same durable local-first
// path as stores/patients (IDB write + mutation + server update with pending-mutation fallback).
export const updateInterStoreLocationLocal = (recordId, updates) => updateGenericEntityLocal({ entityName: 'InterStoreLocation', recordId, updates, mutationsPaused, notifyMutation });
export const deleteStoreLocal = (storeId) => deleteGenericEntityLocal({ entityName: 'Store', recordId: storeId, mutationsPaused, notifyMutation });

export const createCompanyLocal = (companyData) => createGenericEntityLocal({ entityName: 'Company', entityData: companyData, mutationsPaused, notifyMutation });
export const updateCompanyLocal = (companyId, updates) => updateGenericEntityLocal({ entityName: 'Company', recordId: companyId, updates, mutationsPaused, notifyMutation });
// OWNER (Jan 1 2027): "if we are using an offline first path for the app then we
// should not be getting any rate limits. We read and write offline first then sync
// with the online." Payroll writes go through the same durable path as stores and
// patients: IndexedDB first, then the server, and a refused or offline write stays
// in the pending queue and replays — a 429 can never lose a confirm.
export const updatePayrollLocal = (recordId, updates) => updateGenericEntityLocal({ entityName: 'Payroll', recordId, updates, mutationsPaused, notifyMutation });
export const deleteCompanyLocal = (companyId) => deleteGenericEntityLocal({ entityName: 'Company', recordId: companyId, mutationsPaused, notifyMutation });