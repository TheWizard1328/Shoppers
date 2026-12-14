/**
 * Unified Entity Mutations Manager
 * 
 * Handles ALL entity writes in the app:
 * - Patient & Delivery: Local-first (IndexedDB + Backend + UI update + Broadcast)
 * - All other entities: Backend + UI update + Broadcast
 * 
 * This centralizes the mutation logic so that every entity change:
 * 1. Updates the backend
 * 2. Updates local state/UI immediately
 * 3. Broadcasts to other devices
 */

import { base44 } from '@/api/base44Client';
import { ensureDeliveryIdentity, stripIdentityFromUpdate } from './deliveryIdentity';
import { offlineDB } from './offlineDatabase';
import { connectionMonitor } from './connectionMonitor';
import { hasPendingEntityMutation } from './pendingEntityMutations';
import { isDeleted, filterDeleted } from './deletedDeliveryRegistry';
import { applyDeviationReset, applyMoveReset, isStopMoved, MOVED_STOP_RESET } from './deviationResetOnMove';
import { removeDeliverySquareCod } from './squareCodSync';

// ========================================
// UTILITY: Sanitize actual_delivery_time
// ========================================

/**
 * Removes timezone offsets from actual_delivery_time string
 * Converts "2025-01-15T14:30:00-07:00" to "2025-01-15T14:30:00"
 */
const sanitizeActualDeliveryTime = (timeString) => {
  if (!timeString || typeof timeString !== 'string') return timeString;
  
  // Remove timezone offsets: -07:00, +05:00, Z, etc.
  return timeString.replace(/([+-]\d{2}:?\d{2}|Z)$/, '');
};

/**
 * Sanitizes delivery data before saving
 * Ensures actual_delivery_time has no timezone offset
 */
const sanitizeDeliveryData = (deliveryData) => {
  if (!deliveryData) return deliveryData;

  const source = deliveryData._isBatchSave && Array.isArray(deliveryData._stagedDeliveries) && deliveryData._stagedDeliveries.length === 1
    ? deliveryData._stagedDeliveries[0]
    : deliveryData;

  const sanitized = { ...source };
  delete sanitized._isBatchSave;
  delete sanitized._stagedDeliveries;
  delete sanitized._originalDriverId;
  delete sanitized._driverWasChanged;
  delete sanitized._tempId;
  delete sanitized.isNew;
  delete sanitized.latitude;
  delete sanitized.longitude;
  delete sanitized.store_name;
  delete sanitized.store_abbreviation;
  delete sanitized.distanceFromStore;
  delete sanitized.delivery_address;
  delete sanitized.patient_name;
  delete sanitized.patient_phone;
  delete sanitized.store_phone;
  delete sanitized.cod_amount;
  delete sanitized.cod_payment_type;

  if (sanitized.actual_delivery_time) {
    sanitized.actual_delivery_time = sanitizeActualDeliveryTime(sanitized.actual_delivery_time);
  }

  return sanitized;
};

// Lazy load broadcastMutation / pause helpers to avoid circular dependency issues
const broadcastMutation = async (entity, action, id, data, ids = null) => {
  // In batch silent mode, skip per-record broadcasts. Batch caller fires one bulk event.
  if (isBatchSilentMode) return;
  try {
    const { broadcastMutation: broadcast } = await import('./realtimeSync');
    return broadcast(entity, action, id, data, ids);
  } catch (error) {
    console.warn('[EntityMutations] Could not broadcast mutation:', error.message);
  }
};

const pauseRealtime = async () => {
  try {
    const { pauseRealtimeSync } = await import('./realtimeSync');
    pauseRealtimeSync();
  } catch {}
};

const resumeRealtime = async () => {
  try {
    const { resumeRealtimeSync } = await import('./realtimeSync');
    resumeRealtimeSync();
  } catch {}
};

const emitImmediateRealtimeCreate = async (entity, record) => {
  if (!record?.id) return;
  try {
    const { cityFilteredRealtimeSync } = await import('./cityFilteredRealtimeSync');
    cityFilteredRealtimeSync.notifySubscribers(entity, 'create', record);
  } catch (error) {
    console.warn('[EntityMutations] Could not emit immediate realtime create:', error.message);
  }
};


const refreshOfflineEntitySnapshots = async (entityName, record = null) => {
  try {
    if (entityName === 'Patient') {
      const allPatients = await offlineDB.getAll(offlineDB.STORES.PATIENTS);
      await offlineDB.updateCacheSnapshot('Patient', allPatients || [], { scopeKey: 'global', syncType: 'mutation' });
      return;
    }

    if (entityName === 'Delivery') {
      // Oct 16 2026 (owner rule): after EVERY delivery mutation this re-read the
      // ENTIRE multi-month store and hashed it twice for the cache snapshots —
      // the single biggest post-change IDB cost. The date-scoped snapshot now
      // reads ONLY that date slice (delivery_date index); the global snapshot
      // (an aggregate staleness heuristic) is debounced to once per 60s.
      const deliveryDate = record?.delivery_date;
      if (deliveryDate) {
        const dateRows = await offlineDB.getByDate(offlineDB.STORES.DELIVERIES, deliveryDate);
        await offlineDB.updateCacheSnapshot('Delivery', dateRows || [], { scopeKey: `date:${deliveryDate}`, syncType: 'mutation' });
      }
      // IDB-FIRST (Oct 22 2026): the once-per-60s GLOBAL snapshot re-read and
      // re-hashed the ENTIRE delivery store (20k+ records decrypted) after
      // mutations. Nothing validates a Delivery 'global' scope (all consumers
      // use date:<date> scopes) — removed entirely.
    }
  } catch (error) {
    console.warn('[EntityMutations] Failed to refresh offline cache snapshot:', error.message);
  }
};

let creatorAppUserPromise = null;
const getCurrentCreatorAppUserId = async () => {
  if (!creatorAppUserPromise) {
    creatorAppUserPromise = (async () => {
      const me = await base44.auth.me();
      if (!me?.id) return null;
      const appUsers = await base44.entities.AppUser.filter({ user_id: me.id }, '-updated_date', 1);
      return appUsers?.[0]?.id || null;
    })().catch(() => null);
  }
  return creatorAppUserPromise;
};

// ========================================
// LISTENERS & STATE
// ========================================

let mutationListeners = [];
let mutationsPaused = false;
let isBatchFormSaving = false; // CRITICAL: Track if Add To Route form is batch saving
let isBatchSilentMode = false; // CRITICAL: Suppress ALL per-record UI notifications during a batch save

/**
 * Pause all mutations (during route optimization)
 */
export const pauseMutations = () => {
  console.log('⏸️ [EntityMutations] Paused');
  mutationsPaused = true;
};

/**
 * Resume mutations
 */
export const resumeMutations = () => {
  console.log('▶️ [EntityMutations] Resumed');
  mutationsPaused = false;
};

/**
 * Check if mutations are paused
 */
export const areMutationsPaused = () => mutationsPaused;

/**
 * Set batch form saving state (prevents SmartRefresh spam during batch operations)
 */
export const setBatchFormSaving = (isSaving) => {
  console.log(`${isSaving ? '🔒' : '🔓'} [EntityMutations] Batch form saving: ${isSaving}`);
  isBatchFormSaving = isSaving;
};

/**
 * Check if batch form is saving
 */
export const isBatchFormSavingActive = () => isBatchFormSaving;

/**
 * Enter batch silent mode — all per-record notifyMutation / broadcastMutation / smartRefresh
 * calls are suppressed. A single bulk broadcast is made at the end by the caller.
 */
export const enterBatchSilentMode = () => {
  isBatchSilentMode = true;
  isBatchFormSaving = true;
  console.log('🔇 [EntityMutations] Batch silent mode ON — suppressing per-record UI updates');
};

/**
 * Exit batch silent mode and re-enable per-record broadcasts.
 */
export const exitBatchSilentMode = () => {
  isBatchSilentMode = false;
  isBatchFormSaving = false;
  console.log('🔊 [EntityMutations] Batch silent mode OFF — per-record UI updates restored');
};

/**
 * Subscribe to mutation events for UI updates
 * Callback receives: { type, entity, id, data, oldId?, newId? }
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
const notifyMutation = (mutation) => {
  if (mutationsPaused) {
    console.log('⏸️ [EntityMutations] Notification skipped - mutations paused');
    return;
  }
  // In batch silent mode, skip per-record UI notifications entirely.
  // The batch caller is responsible for a single bulk update at the end.
  if (isBatchSilentMode) return;

  mutationListeners.forEach(callback => {
    try {
      callback(mutation);
    } catch (error) {
      console.error('Error in mutation listener:', error);
    }
  });
};

// Broadcast functionality removed

/**
 * Pause smart refresh manager before mutation
 */
const pauseSmartRefresh = async () => {
  try {
    const { smartRefreshManager } = await import('./smartRefreshManager');
    smartRefreshManager.pause();
  } catch (error) {
    console.warn('⚠️ [EntityMutations] Failed to pause smart refresh:', error);
  }
};

/**
 * Restart smart refresh after mutation
 */
const restartSmartRefresh = async () => {
  // CRITICAL: Skip restart if batch form is saving or in silent mode
  if (isBatchFormSaving || isBatchSilentMode) {
    console.log('⏭️ [EntityMutations] Skipping SmartRefresh restart - batch save active');
    return;
  }
  
  try {
    const { smartRefreshManager } = await import('./smartRefreshManager');
    smartRefreshManager.restart();
  } catch (error) {
    console.warn('⚠️ [EntityMutations] Failed to restart smart refresh:', error);
  }
};

// ========================================
// OFFLINE-ENABLED ENTITIES (Patient, Delivery)
// ========================================

/**
 * Create a Patient (local-first)
 */
export const createPatient = async (patientData, options = {}) => {
  if (mutationsPaused) throw new Error('Mutations are paused');
  await pauseSmartRefresh();

  try {
    // Generate temp ID
    const tempId = `temp_patient_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    const localPatient = {
      ...patientData,
      id: tempId,
      created_date: new Date().toISOString(),
      updated_date: new Date().toISOString(),
      _isLocal: true
    };

    // Save to IndexedDB
    await offlineDB.bulkSave(offlineDB.STORES.PATIENTS, [localPatient]);
    
    // Notify UI immediately
    notifyMutation({ type: 'create', entity: 'Patient', id: tempId, data: localPatient });
    const pendingMutationId = await offlineDB.addPendingMutation({
      operation: 'create', entity: 'Patient', recordId: tempId, payload: patientData,
      notBefore: connectionMonitor.canAttemptNetwork() ? Date.now() + 30000 : 0
    });

    if (!connectionMonitor.canAttemptNetwork()) {
      await restartSmartRefresh();
      return localPatient;
    }

    // Sync to backend
    let backendPatient = null;
    try {
      backendPatient = await base44.entities.Patient.create(patientData);
    } catch (error) {
      console.warn('⚠️ [EntityMutations] Patient create failed; durable create retained:', error.message);
      await restartSmartRefresh();
      return localPatient;
    }
    // The record EXISTS server-side now — every failure below is local
    // bookkeeping. NEVER fall back to the temp-id record here: the caller
    // (Add to Route quick-create) links the new delivery's patient_id to
    // whatever this function returns. Returning the temp record after a
    // successful backend create orphans that delivery ("Unknown" stop card,
    // no map marker) forever, because the queued create later syncs the
    // patient under its REAL id. (Oct 6 2026 fix.)
    try {
      await offlineDB.removePendingMutation(pendingMutationId);
    } catch (error) {
      console.warn('⚠️ [EntityMutations] Patient create: failed to remove pending mutation (will self-heal on drain):', error.message);
    }
    try {
      // Replace temp with real in IndexedDB
      const db = await offlineDB.openDatabase();
      const tx = db.transaction([offlineDB.STORES.PATIENTS], 'readwrite');
      await new Promise((resolve, reject) => {
        const req = tx.objectStore(offlineDB.STORES.PATIENTS).delete(tempId);
        req.onsuccess = resolve;
        req.onerror = () => reject(req.error);
      });
      await offlineDB.bulkSave(offlineDB.STORES.PATIENTS, [backendPatient]);
    } catch (error) {
      console.warn('⚠️ [EntityMutations] Patient create: IDB bookkeeping failed (real record still returned):', error.message);
    }
    refreshOfflineEntitySnapshots('Patient', backendPatient);

    // Persist the temp→real mapping (queued offline deliveries created after
    // this patient may still reference the temp id).
    try {
      const { recordTempPatientId } = await import('./tempPatientIdMap');
      recordTempPatientId(tempId, backendPatient.id);
    } catch (_) {}

    // Notify UI to replace temp with real
    notifyMutation({ type: 'replace', entity: 'Patient', oldId: tempId, newId: backendPatient.id, data: backendPatient });

    // Broadcast to other devices
    broadcastMutation('Patient', 'create', backendPatient.id, backendPatient);

    await restartSmartRefresh();
    return backendPatient;
  } catch (error) {
    await restartSmartRefresh();
    throw error;
  }
};

/**
 * Update a Patient (local-first with guaranteed cache refresh)
 */
export const updatePatient = async (patientId, updates, options = {}) => {
  if (mutationsPaused) throw new Error('Mutations are paused');

  await pauseSmartRefresh();
  await pauseRealtime();

  try {
    const existing = await offlineDB.getById(offlineDB.STORES.PATIENTS, patientId).catch(() => null);

    // ─── STEP 1: OPTIMISTIC UI UPDATE WITH THE MERGED RECORD ───────────────
    // OWNER BUG (Dec 7 2026): this used to fire BEFORE the existing row was read
    // and carried only the partial patch, { id, ...updates }. Any consumer that
    // replaced its copy instead of merging then lost store_id, status and
    // full_name, so the row fell out of the store, city and status filters on the
    // Patient Database and the patient looked like it had vanished from the whole
    // database until the next refresh manager sync put the full record back.
    // The merge below is one targeted IDB getById, which this function already
    // paid for two lines later, so nothing gets slower.
    const optimisticRecord = existing
      ? { ...existing, ...updates, updated_date: new Date().toISOString() }
      : { id: patientId, ...updates };
    notifyMutation({ type: 'update', entity: 'Patient', id: patientId, data: optimisticRecord });

    if (!existing) {
      // Not in IndexedDB - update backend directly, then sync to local
      try {
        // HISTORY CAP GUARD (Nov 13 2026): never ship more than 20 history rows.
        const { capHistory } = await import('./patientHistoryUtils');
        const directPayload = { id: patientId, ...updates };
        if (Array.isArray(directPayload.delivery_history)) directPayload.delivery_history = capHistory(directPayload.delivery_history);
        const backendPatient = await base44.entities.Patient.update(patientId, directPayload);
        offlineDB.bulkSave(offlineDB.STORES.PATIENTS, [backendPatient]).catch(() => {});
        import('./dataManager').then(({ updateCache }) => updateCache('Patient', patientId, backendPatient));
        notifyMutation({ type: 'update', entity: 'Patient', id: patientId, data: backendPatient });
        await resumeRealtime();
        await restartSmartRefresh();
        return backendPatient;
      } catch (error) {
        if (error.message?.includes('not found') || error.message?.includes('404') || error.response?.status === 404) {
          notifyMutation({ type: 'delete', entity: 'Patient', id: patientId, data: null });
          await resumeRealtime();
          await restartSmartRefresh();
          return null;
        }
        throw error;
      }
    }

    // ─── STEP 2: Persist to IDB (after UI already updated) ──────────────────
    const updated = { ...existing, ...updates, updated_date: new Date().toISOString() };
    // HISTORY CAP GUARD (Nov 13 2026): this record is uploaded whole, so an
    // over-cap array copied out of IDB would be re-persisted forever.
    if (Array.isArray(updated.delivery_history)) {
      const { capHistory } = await import('./patientHistoryUtils');
      updated.delivery_history = capHistory(updated.delivery_history);
    }
    // GPS CHANGE LOG (owner spec Nov 9 2026): entity path writes too.
    import('./patientGpsWatcher').then(({ logPatientGpsChange }) => logPatientGpsChange({ existing, patient: updated })).catch(() => {});

    await offlineDB.bulkSave(offlineDB.STORES.PATIENTS, [updated]);

    // ─── STEP 3: Queue first, then upload without blocking the editor ──────
    const pendingMutationId = await offlineDB.addPendingMutation({
      operation: 'update', entity: 'Patient', recordId: patientId, payload: updates,
      notBefore: connectionMonitor.canAttemptNetwork() ? Date.now() + 30000 : 0
    });

    if (connectionMonitor.canAttemptNetwork()) {
      base44.entities.Patient.update(patientId, updated)
        .then(async (backendPatient) => {
          await offlineDB.removePendingMutation(pendingMutationId);
          if (await hasPendingEntityMutation('Patient', patientId)) return;
          await offlineDB.bulkSave(offlineDB.STORES.PATIENTS, [backendPatient]);
          refreshOfflineEntitySnapshots('Patient', backendPatient).catch(() => {});
          import('./dataManager').then(({ updateCache }) => updateCache('Patient', patientId, backendPatient));
          notifyMutation({ type: 'update', entity: 'Patient', id: patientId, data: backendPatient });
          window.dispatchEvent(new CustomEvent('patientUpdated', { detail: { patientId, updates: backendPatient } }));
          broadcastMutation('Patient', 'update', patientId, backendPatient);
        })
        .catch((error) => {
          console.warn('⚠️ [EntityMutations] Patient upload failed; durable mutation retained:', error.message);
        });
    }

    await resumeRealtime();
    await restartSmartRefresh();
    return updated;
  } catch (error) {
    await resumeRealtime();
    await restartSmartRefresh();
    throw error;
  }
};

/**
 * Delete a Patient (local-first)
 */
export const deletePatient = async (patientId, options = {}) => {
  if (mutationsPaused) throw new Error('Mutations are paused');
  await pauseSmartRefresh();

  try {
    // Remove from IndexedDB
    const db = await offlineDB.openDatabase();
    const tx = db.transaction([offlineDB.STORES.PATIENTS], 'readwrite');
    await new Promise((resolve, reject) => {
      const req = tx.objectStore(offlineDB.STORES.PATIENTS).delete(patientId);
      req.onsuccess = resolve;
      req.onerror = () => reject(req.error);
    });

    // Notify UI immediately
    notifyMutation({ type: 'delete', entity: 'Patient', id: patientId, data: null });

    // CRITICAL: Remove deleted patient from all caches and forms immediately
    const { removeDeletedFromCache, invalidate } = await import('./dataManager');
    removeDeletedFromCache('Patient', [patientId]);
    invalidate('Patient');
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('patientDeleted', {
        detail: { patientId }
      }));
    }

    // Sync to backend
    try {
      await base44.entities.Patient.delete(patientId);
      
      // CRITICAL: Mark as deleted in smart refresh to prevent resurrection
      const { smartRefreshManager } = await import('./smartRefreshManager');
      smartRefreshManager.deletedPatientIds.add(patientId);
      
      // Broadcast to other devices
      broadcastMutation('Patient', 'delete', patientId, null);
    } catch (error) {
      if (error.message?.includes('not found') || error.message?.includes('404') || error.response?.status === 404) {
        const { smartRefreshManager } = await import('./smartRefreshManager');
        smartRefreshManager.deletedPatientIds.add(patientId);
      } else {
        console.warn('⚠️ [EntityMutations] Patient delete sync failed, queuing:', error.message);
        await offlineDB.addPendingMutation({ operation: 'delete', entity: 'Patient', recordId: patientId });
      }
    }

    await refreshOfflineEntitySnapshots('Patient');
    await restartSmartRefresh();
    return true;
  } catch (error) {
    await restartSmartRefresh();
    throw error;
  }
};

/**
 * Create a Delivery (local-first with guaranteed cache refresh)
 */
export const createDelivery = async (deliveryData, options = {}) => {
  if (mutationsPaused) throw new Error('Mutations are paused');
  await pauseSmartRefresh();

  try {
    // CRITICAL: Sanitize actual_delivery_time before saving
    // TEMP-ID GUARD (owner report Dec 14 2026): a single stop created while the
    // patient's create was still queued carried `temp_patient_*` as its
    // patient_id and shipped it to the server, leaving a "Unknown patient"
    // pending stop on Mathew's SouthPoint route that nobody could open or
    // finish. batchCreateDeliveries has resolved temp ids since Oct 6 2026;
    // this single-create path never did. Resolve here too, and never let a temp
    // id reach the server: if it still cannot be resolved, keep the stop local
    // and let the offline drain remap it once the patient exists.
    const { resolveTempPatientId } = await import('./tempPatientIdMap');
    const resolveTempPatient = (data) => {
      const clean = sanitizeDeliveryData(data);
      if (clean?.patient_id && String(clean.patient_id).startsWith('temp_patient_')) {
        const resolved = resolveTempPatientId(clean.patient_id);
        if (resolved !== clean.patient_id) {
          console.log(`🔗 [EntityMutations] createDelivery: resolved temp patient id → ${resolved}`);
          clean.patient_id = resolved;
        }
      }
      return clean;
    };
    let sanitizedData = resolveTempPatient(deliveryData);
    const creatorAppUserId = await getCurrentCreatorAppUserId();
    const payloadWithCreator = ensureDeliveryIdentity({
      ...sanitizedData,
      created_by_app_user_id: sanitizedData.created_by_app_user_id || creatorAppUserId || ''
    });
    
    const tempId = `temp_delivery_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    const localDelivery = {
      ...payloadWithCreator,
      id: tempId,
      created_date: new Date().toISOString(),
      updated_date: new Date().toISOString(),
      _isLocal: true
    };

    // STEP 1: Save to IndexedDB with temp ID
    await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, [localDelivery]);
    notifyMutation({ type: 'create', entity: 'Delivery', id: tempId, data: localDelivery });
    const pendingMutationId = await offlineDB.addPendingMutation({
      operation: 'create', entity: 'Delivery', recordId: tempId, payload: payloadWithCreator,
      notBefore: connectionMonitor.canAttemptNetwork() ? Date.now() + 30000 : 0
    });

    if (!connectionMonitor.canAttemptNetwork()) {
      await restartSmartRefresh();
      return localDelivery;
    }

    // ONLINE RACE: the patient create is queued even while online, so this
    // create can outrun it. Force ONE drain (creates the queued patient,
    // records the temp→real mapping, remaps orphans) and resolve again.
    if (String(payloadWithCreator?.patient_id || '').startsWith('temp_patient_')) {
      try {
        const { processPendingMutations } = await import('./offlineSync');
        await processPendingMutations();
        sanitizedData = resolveTempPatient(payloadWithCreator);
      } catch (drainErr) {
        console.warn('⚠️ [EntityMutations] createDelivery: pre-drain for queued patients failed:', drainErr?.message || drainErr);
      }
    }
    if (String(sanitizedData?.patient_id || '').startsWith('temp_patient_')) {
      // Still unresolved: the patient does not exist server-side yet. Keep the
      // stop local (its queued create is already registered) so the drain can
      // remap and post it later. A temp id must never be written to the server.
      console.warn('⏳ [EntityMutations] createDelivery: patient still temp, keeping stop local until the patient syncs:', sanitizedData.patient_id);
      await restartSmartRefresh();
      return localDelivery;
    }
    if (sanitizedData?.patient_id !== payloadWithCreator?.patient_id) {
      payloadWithCreator.patient_id = sanitizedData.patient_id;
      await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, [{ ...localDelivery, patient_id: sanitizedData.patient_id }]);
    }

    try {
      // STEP 2: Create on backend (with creator attached)
      const backendDelivery = await base44.entities.Delivery.create(payloadWithCreator);
      await offlineDB.removePendingMutation(pendingMutationId);
      console.log('☁️ [EntityMutations] Backend created:', backendDelivery.id);

      // CRITICAL: Track real ID immediately so the WS echo for this create is suppressed.
      // Without this, the echo arrives as a 'create' event and adds a duplicate to React
      // state alongside the temp record that notifyMutation already rendered.
      if (backendDelivery?.id) {
        if (!window.__localDeliveryWrites) window.__localDeliveryWrites = new Map();
        window.__localDeliveryWrites.set(backendDelivery.id, Date.now());
      }
      
      // STEP 3: Replace temp with real in IndexedDB
      const db = await offlineDB.openDatabase();
      const tx = db.transaction([offlineDB.STORES.DELIVERIES], 'readwrite');
      await new Promise((resolve, reject) => {
        const req = tx.objectStore(offlineDB.STORES.DELIVERIES).delete(tempId);
        req.onsuccess = resolve;
        req.onerror = () => reject(req.error);
      });
      await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, [backendDelivery]);
      await refreshOfflineEntitySnapshots('Delivery', backendDelivery);
      // OWNER SPEC (Oct 23 2026): creating a PENDING/staged stop must NEVER trigger
      // route optimization or polyline generation — pending stops are not part of the
      // active route until the driver accepts them (owner report: a dispatcher added 2
      // pending stops and the in-transit driver's current leg got its road polyline
      // replaced by a straight line after the store PC's HERE call failed mid-regen).
      // Only stops created DIRECTLY as active (en_route pickup, in_transit InterStore,
      // manually in-transit delivery) may optimize immediately.
      const isActiveStopStatus = (status) => ['in_transit', 'en_route'].includes(String(status || '').toLowerCase());
      if (!options?.deferPolylineRefresh && backendDelivery?.driver_id && backendDelivery?.delivery_date
          && isActiveStopStatus(backendDelivery.status)) {
        const { performRouteOptimization } = await import('@/components/utils/routeOptimizationCoordinator');
        await performRouteOptimization({
          driverId: backendDelivery.driver_id,
          deliveryDate: backendDelivery.delivery_date,
          preserveExistingOrder: true,
          bypassDriverStatus: true,
          source: 'entity_mutation_create',
        }).catch(() => null);
      }
      
      // STEP 4: CRITICAL - Update cache directly (will be added via notifyMutation)
      // For creates, the cache will be updated through the mutation listener
      console.log('⚡ [EntityMutations] Created Delivery, cache will update via listener');
      
      // STEP 5: Notify UI to replace temp with real
      // Also swap temp→real in window.__appDeliveries so subsequent IDB snapshot reads
      // (e.g. for WS echo fullReplacementData) never see a stale temp record.
      if (typeof window !== 'undefined' && Array.isArray(window.__appDeliveries)) {
        // CRITICAL: If this delivery was deleted while the create was syncing,
        // don't swap it into the cache. The temp ID should stay (or be removed).
        if (isDeleted(backendDelivery.id) || isDeleted(tempId)) {
          console.log(`🛡️ [EntityMutations] Skipping temp→real swap for deleted delivery ${tempId} → ${backendDelivery.id}`);
          window.__appDeliveries = window.__appDeliveries.filter(d => d?.id !== tempId);
        } else {
          window.__appDeliveries = window.__appDeliveries.map(d =>
            d?.id === tempId ? { ...backendDelivery } : d
          );
        }
      }
      notifyMutation({ type: 'replace', entity: 'Delivery', oldId: tempId, newId: backendDelivery.id, data: backendDelivery });
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('offlineMutationRecordReplaced', {
          detail: {
            entity: 'Delivery',
            oldId: tempId,
            record: backendDelivery
          }
        }));
      }
      
      // Broadcast to other devices (WS echo self-suppression already registered above)
      await broadcastMutation('Delivery', 'create', backendDelivery.id, backendDelivery);
      await emitImmediateRealtimeCreate('Delivery', backendDelivery);
      
      await restartSmartRefresh();
      return backendDelivery;
    } catch (error) {
      console.warn('⚠️ [EntityMutations] Delivery sync failed; durable create retained:', error.message);
      await restartSmartRefresh();
      return localDelivery;
    }
  } catch (error) {
    await restartSmartRefresh();
    throw error;
  }
};

/**
 * Update a Delivery (local-first with guaranteed cache refresh)
 */
export const updateDelivery = async (deliveryId, updates, options = {}) => {
  // silentServer (owner report Nov 3 2026): write the record with SERVICE ROLE
  // (zero WebSocket broadcasts) and let ONE end-of-action route_commit marker
  // carry the change to other devices. Used by transfers, where the move + the
  // optimizer commit used to reach the receiving device as 3-5 separate renders.
  const { skipSmartRefresh = false, isBatchOperation = false, silentServer = false } = options;

  // Flag ownership (owner direction Nov 12 2026): a write that SETS the flag
  // records which device set it, so only that device repairs it later.
  if (updates && updates.isNextDelivery === true && !updates.next_flag_owner) {
    try {
      const { buildFlagOwnerStamp } = await import('./nextFlagOwnership');
      updates = { ...updates, next_flag_owner: buildFlagOwnerStamp() };
    } catch (_) { /* best-effort */ }
  }

  if (mutationsPaused) throw new Error('Mutations are paused');
  
  // CRITICAL: Sanitize actual_delivery_time before updating
  // Identity guard: an update may never replace delivery_id (owner report
  // Nov 18 2026 — partial payloads were flipping ISD/ISP ids to DID).
  const sanitizedUpdates = stripIdentityFromUpdate(
    sanitizeDeliveryData(updates),
    (Array.isArray(window.__appDeliveries) ? window.__appDeliveries.find((d) => d?.id === deliveryId) : null)
  );
  
  // CRITICAL: Skip ALL SmartRefresh operations during batch
  const shouldManageSmartRefresh = !skipSmartRefresh && !isBatchOperation;

  // ─── STEP 1: INSTANT optimistic UI update from in-memory state ──────────
  // Use window.__appDeliveries (Layout's current state mirror) so we never
  // have to wait for an IDB read before the UI responds.
  // CRITICAL: If this delivery is in the deleted registry, return null —
  // don't allow a stale cache hit to resurrect it.
  if (isDeleted(deliveryId)) {
    console.log(`🛡️ [EntityMutations] updateDeliveryLocal: delivery ${deliveryId} is in deleted registry, returning null`);
    return null;
  }
  const inMemory = Array.isArray(window.__appDeliveries)
    ? window.__appDeliveries.find(d => d?.id === deliveryId)
    : null;

  // OWNER RULE (Nov 25 2026): a stop TRANSFERRED TO ANOTHER DATE takes that
  // date's windows — the patient's own window wins outright, otherwise 5 minutes
  // after the driver's first stop that date (or the store pickup, whichever is
  // later) — never the times the record was carrying from the old date.
  try {
    const { hasDateChange, applyDateTransferWindows } = await import('./dateTransferWindows');
    // The stop is not always in the state mirror (another driver's date being
    // written from a bulk edit) — fall back to the cached record so a date move
    // is never missed.
    let existingForMove = inMemory;
    if (!existingForMove) {
      try { existingForMove = await offlineDB.getById(offlineDB.STORES.DELIVERIES, deliveryId); } catch (_) { existingForMove = null; }
    }
    if (hasDateChange(existingForMove, sanitizedUpdates)) {
      const windowFix = await applyDateTransferWindows({ existing: existingForMove, updates: sanitizedUpdates });
      if (windowFix) {
        Object.assign(sanitizedUpdates, windowFix);
        console.log('[EntityMutations] date transfer — windows resolved (blank unless the target is today)', deliveryId, windowFix.delivery_time_start);
      }
    }
  } catch (error) {
    console.warn('[EntityMutations] date-transfer window resolve failed:', error?.message || error);
  }

  // Owner rule Oct 30 2026 + Nov 2 2026: a stop moved to another date or driver
  // must not carry the old leg — deviation waypoints AND the polyline state are
  // cleared before the move lands.
  const moveCheckedUpdates = applyMoveReset(inMemory, sanitizedUpdates);
  if (moveCheckedUpdates !== sanitizedUpdates) {
    Object.assign(sanitizedUpdates, moveCheckedUpdates);
    console.log('[EntityMutations] stop moved to a new date/driver — cleared polyline + deviation_waypoints', deliveryId);
  }
  const optimistic = inMemory
    ? { ...inMemory, ...sanitizedUpdates, updated_date: new Date().toISOString() }
    : { id: deliveryId, ...sanitizedUpdates, updated_date: new Date().toISOString() };

  notifyMutation({ type: 'update', entity: 'Delivery', id: deliveryId, data: optimistic });

  if (shouldManageSmartRefresh) await pauseSmartRefresh();

  try {
    // ─── STEP 2: Persist to IDB (async, after UI already updated) ──────────
    const existing = await offlineDB.getById(offlineDB.STORES.DELIVERIES, deliveryId);
    if (isStopMoved(inMemory || existing, sanitizedUpdates)) {
      Object.keys(MOVED_STOP_RESET).forEach((field) => {
        if (!Object.prototype.hasOwnProperty.call(sanitizedUpdates, field)) {
          sanitizedUpdates[field] = MOVED_STOP_RESET[field];
        }
      });
    }
    const toStore = existing
      ? { ...existing, ...sanitizedUpdates, updated_date: new Date().toISOString() }
      : optimistic;
    await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, [toStore]); // fire-and-forget

    // ─── STEP 3: Queue before networking, then upload asynchronously ─────
    const statusMutation = ('status' in sanitizedUpdates) || ('actual_delivery_time' in sanitizedUpdates);
    const queuedPayload = statusMutation
      ? { ...sanitizedUpdates, _userInitiated: true }
      : sanitizedUpdates;
    const pendingMutationId = await offlineDB.addPendingMutation({
      operation: 'update', entity: 'Delivery', recordId: deliveryId,
      payload: queuedPayload, _userInitiated: statusMutation,
      notBefore: connectionMonitor.canAttemptNetwork() ? Date.now() + 30000 : 0,
    });

    if (connectionMonitor.canAttemptNetwork() && silentServer) {
      // SILENT SERVER WRITE: no WS broadcast. The caller fires the single
      // route_commit marker that tells receivers to fetch the route once.
      import('./routeCommitMarker')
        .then(({ commitDeliveryUpdatesSilently }) => commitDeliveryUpdatesSilently([{ id: deliveryId, data: toStore }]))
        .then(() => {
          refreshOfflineEntitySnapshots('Delivery', toStore).catch(() => {});
          import('./dataManager').then(({ updateCache }) => updateCache('Delivery', deliveryId, toStore));
        })
        .catch((error) => {
          console.warn('⚠️ [EntityMutations] Silent delivery write failed:', error?.message || error);
          base44.entities.Delivery.update(deliveryId, toStore).catch(() => {});
        });
    } else if (connectionMonitor.canAttemptNetwork()) {
      base44.entities.Delivery.update(deliveryId, toStore)
        .then(async (backendDelivery) => {
          await offlineDB.removePendingMutation(pendingMutationId);
          if (await hasPendingEntityMutation('Delivery', deliveryId)) return;
          // STALE-RESPONSE GUARD (owner report, Oct 16 2026): the update
          // response can trail the fields we JUST wrote (read-your-writes lag
          // under load) — the deviation regen's new polyline was re-clobbered
          // on the triggering device by a response that omitted it, and the
          // 15s echo suppression then blocked the WS correction until the
          // next refresh cycle (other devices were fine via WS). Merge the
          // response OVER our just-written toStore and fall back to toStore —
          // NEVER the pre-write record — for the heavy routing fields; skip
          // the local re-apply entirely when the response timestamp is older
          // than what we just wrote.
          const bdTs = backendDelivery?.updated_date ? Date.parse(backendDelivery.updated_date) : NaN;
          const myTs = Date.parse(toStore.updated_date);
          const responseIsStale = Number.isFinite(bdTs) && Number.isFinite(myTs) && bdTs < myTs;
          const deliveryToStore = responseIsStale
            ? toStore
            : {
                ...toStore,
                ...(backendDelivery || {}),
                encoded_polyline: backendDelivery?.encoded_polyline ?? toStore.encoded_polyline,
                estimated_distance_km: backendDelivery?.estimated_distance_km ?? toStore.estimated_distance_km,
                estimated_duration_minutes: backendDelivery?.estimated_duration_minutes ?? toStore.estimated_duration_minutes
              };
          await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, [deliveryToStore]);
          import('./deadEntityGuard').then(({ clearEntityDead }) => clearEntityDead(deliveryId)).catch(() => {});
          refreshOfflineEntitySnapshots('Delivery', deliveryToStore).catch(() => {});
          import('./dataManager').then(({ updateCache }) => updateCache('Delivery', deliveryId, deliveryToStore));
          notifyMutation({ type: 'update', entity: 'Delivery', id: deliveryId, data: deliveryToStore });
          broadcastMutation('Delivery', 'update', deliveryId, deliveryToStore);
        })
        .catch(async (error) => {
          // Same rule as the background path: a 404 means the record no longer
          // exists, so stop retrying it (owner report Nov 22 2026).
          const { isEntityNotFoundError, dropDeadEntityMutation, clearEntityDead } = await import('./deadEntityGuard');
          if (isEntityNotFoundError(error)) {
            await dropDeadEntityMutation({ entity: 'Delivery', id: deliveryId });
            return;
          }
          // Same rule as the background path: only a SUCCESS clears the dead mark.
          console.warn('⚠️ [EntityMutations] Delivery upload failed; durable mutation retained:', error.message);
        });
    }

    // CRITICAL: Do NOT restart SmartRefresh after a simple delivery update.
    // The optimistic notifyMutation already updated the local UI instantly.
    // restartSmartRefresh() triggers a full server re-fetch cycle which causes
    // the 10-second local UI lag the user observes. SmartRefresh will run on
    // its own natural interval to reconcile other devices.
    if (shouldManageSmartRefresh) {
      const { smartRefreshManager } = await import('./smartRefreshManager');
      smartRefreshManager.resume(); // resume polling without forcing an immediate re-fetch
    }
    return optimistic;
  } catch (error) {
    if (shouldManageSmartRefresh) await restartSmartRefresh();
    throw error;
  }
};

/**
 * Delete a Delivery (local-first with guaranteed cache refresh)
 * CRITICAL: Skips if delivery doesn't exist in offline or online DB
 */
export const deleteDelivery = async (deliveryId, options = {}) => {
  if (mutationsPaused) throw new Error('Mutations are paused');

  // INSTANT UI update — fire immediately before any async work
  notifyMutation({ type: 'delete', entity: 'Delivery', id: deliveryId, data: null });
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('offlineDeliveriesDeleted', { detail: { deletedIds: [deliveryId] } }));
  }

  await pauseSmartRefresh();

  // [DeletePerf] stage timings — see useConfirmDelete for context.
  const __dp_t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const __dp = (label) => {
    try {
      const ms = Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - __dp_t0);
      console.warn(`[DeletePerf] entity id=${String(deliveryId).slice(0, 8)} stage=${label} at=${ms}ms`);
    } catch (_) {}
  };

  try {
    // STEP 1: Check if exists in IndexedDB and delete (by ID — no full scan)
    let existedOffline = false;
    let deletedDeliverySnapshot = null;
    try {
      const exists = await offlineDB.getById(offlineDB.STORES.DELIVERIES, deliveryId);
      if (exists) {
        deletedDeliverySnapshot = exists;
        await offlineDB.deleteRecord(offlineDB.STORES.DELIVERIES, deliveryId);
        existedOffline = true;
        console.log('💾 [EntityMutations] Deleted from IndexedDB:', deliveryId);
      }
    } catch (offlineError) {
      console.warn('⚠️ [EntityMutations] IndexedDB delete check failed:', offlineError.message);
    }

    __dp('idb_deleted');
    // STEP 2: Square COD cleanup + backend delete — parallel independent network calls
    const squareCodPromise = (deletedDeliverySnapshot && Number(deletedDeliverySnapshot.cod_total_amount_required || 0) > 0)
      ? Promise.resolve(removeDeliverySquareCod(deliveryId, 'delivery_deleted'))
      : Promise.resolve();

    let existedOnline = false;
    const backendDeletePromise = base44.entities.Delivery.delete(deliveryId)
      .then(() => { existedOnline = true; console.log('☁️ [EntityMutations] Backend deleted:', deliveryId); })
      .catch((error) => {
        if (error.message?.includes('not found') || error.message?.includes('404') || error.response?.status === 404) {
          console.log('⏭️ [EntityMutations] Not found in backend, skipping online delete:', deliveryId);
          return;
        }
        console.warn('⚠️ [EntityMutations] Delivery delete sync failed, queuing:', error.message);
        return offlineDB.addPendingMutation({ operation: 'delete', entity: 'Delivery', recordId: deliveryId });
      });

    await Promise.all([squareCodPromise, backendDeletePromise]);
    __dp('server_delete_done');

    // If delivery didn't exist in either DB, still remove it from UI/cache in case
    // it exists in React state but was already cleaned from both DBs.
    if (!existedOffline && !existedOnline) {
      console.log('⏭️ [EntityMutations] Delivery not found in offline or online DB — already removed from UI:', deliveryId);
      const { removeDeletedFromCache } = await import('./dataManager');
      removeDeletedFromCache('Delivery', [deliveryId]);
      const { smartRefreshManager } = await import('./smartRefreshManager');
      smartRefreshManager.deletedDeliveryIds.add(deliveryId);
      smartRefreshManager.resume();
      return true;
    }

    if (deletedDeliverySnapshot?.driver_id && deletedDeliverySnapshot?.delivery_date) {
      // Fire-and-forget: route rebuilds in background. Awaiting this HERE API call
      // was the single biggest blocker on the delete-pending path.
      import('@/components/utils/routeOptimizationCoordinator')
        .then(({ performRouteOptimization }) => performRouteOptimization({
          driverId: deletedDeliverySnapshot.driver_id,
          deliveryDate: deletedDeliverySnapshot.delivery_date,
          preserveExistingOrder: true,
          bypassDriverStatus: true,
          source: 'entity_mutation_delete',
        }))
        .catch(() => null);
    }

    // STEP 3: CRITICAL - Remove from cache (prevents deleted item from showing)
    const { removeDeletedFromCache } = await import('./dataManager');
    removeDeletedFromCache('Delivery', [deliveryId]);
    console.log('🗑️ [EntityMutations] Removed deleted delivery from all caches');
    
    // STEP 4: Mark as deleted in smart refresh + sessionStorage to prevent resurrection
    // SessionStorage survives component re-renders so sync cycles can't re-insert the stop.
    const { smartRefreshManager } = await import('./smartRefreshManager');
    smartRefreshManager.deletedDeliveryIds.add(deliveryId);
    try {
      const stored = JSON.parse(sessionStorage.getItem('__deletedDeliveryIds') || '[]');
      if (!stored.includes(deliveryId)) {
        stored.push(deliveryId);
        // Keep only the last 200 deleted IDs to avoid unbounded growth
        sessionStorage.setItem('__deletedDeliveryIds', JSON.stringify(stored.slice(-200)));
      }
    } catch { /* sessionStorage unavailable — in-memory set is sufficient */ }

    __dp('cache_cleanup_done');
    // STEP 5: Broadcast immediate delete so other devices update UI right away too
    await broadcastMutation('Delivery', 'delete', deliveryId, deletedDeliverySnapshot);
    __dp('broadcast_done');

    // CRITICAL: Do NOT restart SmartRefresh after delete — same pattern as updateDelivery.
    // restartSmartRefresh() triggers a full server re-fetch cycle which causes the UI lag
    // the user observes. The optimistic notifyMutation above already removed the delivery
    // from local state; SmartRefresh will reconcile on its own natural interval.
    const { smartRefreshManager: _srm } = await import('./smartRefreshManager');
    _srm.resume();
    return true;
  } catch (error) {
    const { smartRefreshManager: _srmErr } = await import('./smartRefreshManager');
    _srmErr.resume();
    throw error;
  }
};

/**
 * Batch create deliveries (local-first with guaranteed cache refresh)
 */
export const batchCreateDeliveries = async (deliveriesData, options = {}) => {
  if (mutationsPaused) throw new Error('Mutations are paused');
  await pauseSmartRefresh();

  try {
    // CRITICAL: Sanitize all deliveries before saving
    // TEMP-ID GUARD (owner report Oct 19 2026): a delivery created while the
    // patient's server create was still queued carries `temp_patient_*` as its
    // patient_id. Sending that to the server poisons every later
    // Patient.filter({ id: { $in } }) batch ("id is not a valid record ID",
    // 400, whole sync batch dies on EVERY device). Resolve the temp id to the
    // real patient id if the mapping exists; otherwise (offline, no mapping
    // yet) leave it — the offline drain remaps it after the patient syncs.
    const { resolveTempPatientId } = await import('./tempPatientIdMap');
    const resolveList = (list) => list.map(d => {
      const clean = sanitizeDeliveryData(d);
      if (clean?.patient_id) {
        const resolved = resolveTempPatientId(clean.patient_id);
        if (resolved !== clean.patient_id) {
          console.log(`🔗 [EntityMutations] bulkCreate: resolved temp patient id → ${resolved}`);
          clean.patient_id = resolved;
        }
      }
      return clean;
    });
    let sanitizedDeliveriesData = resolveList(deliveriesData);
    // ONLINE RACE (root cause of the Oct 19 400s): the patient create is QUEUED
    // with a 30s delay even while online, so an immediate delivery create can
    // outrun it and ship the unmapped temp id to the server. When we're online
    // and a temp id is STILL unresolved, force ONE drain of the offline
    // mutation queue (creates the queued patient, records the mapping, remaps
    // orphan deliveries) and resolve again before the bulkCreate.
    const stillTemp = sanitizedDeliveriesData.some(d => String(d?.patient_id || '').startsWith('temp_patient_'));
    if (stillTemp && connectionMonitor.canAttemptNetwork()) {
      try {
        const { processPendingMutations } = await import('./offlineSync');
        await processPendingMutations();
        sanitizedDeliveriesData = resolveList(sanitizedDeliveriesData);
      } catch (drainErr) {
        console.warn('⚠️ [EntityMutations] bulkCreate: pre-drain for queued patients failed:', drainErr?.message || drainErr);
      }
    }
    const creatorAppUserId = await getCurrentCreatorAppUserId();
    const deliveriesWithCreator = sanitizedDeliveriesData.map(d => ensureDeliveryIdentity({
      ...d,
      created_by_app_user_id: d.created_by_app_user_id || creatorAppUserId || ''
    }));
    
    const localDeliveries = deliveriesWithCreator.map(d => ({
      ...d,
      id: `temp_delivery_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
      created_date: new Date().toISOString(),
      updated_date: new Date().toISOString(),
      _isLocal: true
    }));

    // STEP 1: Save to IndexedDB with temp IDs
    await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, localDeliveries);
    localDeliveries.forEach(d => notifyMutation({ type: 'create', entity: 'Delivery', id: d.id, data: d }));

    try {
      // STEP 2: Create on backend (with creator attached)
      const backendDeliveriesRaw = await base44.entities.Delivery.bulkCreate(deliveriesWithCreator);
      const backendDeliveries = (backendDeliveriesRaw || []).map((delivery) => (
        !delivery?.patient_id && delivery?.stop_id
          ? { ...delivery, puid: delivery.puid || delivery.stop_id }
          : delivery
      ));
      console.log(`☁️ [EntityMutations] Backend created ${backendDeliveries.length} deliveries`);
      
      // STEP 3: Replace temps with real in IndexedDB
      const db = await offlineDB.openDatabase();
      const tx = db.transaction([offlineDB.STORES.DELIVERIES], 'readwrite');
      const store = tx.objectStore(offlineDB.STORES.DELIVERIES);
      
      for (const local of localDeliveries) {
        await new Promise((resolve, reject) => {
          const req = store.delete(local.id);
          req.onsuccess = resolve;
          req.onerror = () => reject(req.error);
        });
      }
      
      await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, backendDeliveries);
      console.log(`💾 [EntityMutations] Updated IndexedDB with ${backendDeliveries.length} real deliveries`);
      
      await refreshOfflineEntitySnapshots('Delivery', backendDeliveries[0]);
      // OWNER SPEC (Oct 23 2026): a batch of PENDING/staged creations must NEVER
      // trigger route optimization or polyline generation — pending stops are not part
      // of the active route until the driver accepts them (owner report: dispatcher
      // added 2 pending stops and the in-transit driver's current leg got its road
      // polyline replaced by a straight line after the store PC's HERE call failed).
      // Optimize ONLY when at least one created stop is directly active
      // (en_route pickup, in_transit InterStore, manually in-transit delivery).
      const _isActiveStopStatus = (status) => ['in_transit', 'en_route'].includes(String(status || '').toLowerCase());
      const firstRouteDelivery = backendDeliveries.find((delivery) =>
        delivery?.driver_id && delivery?.delivery_date && _isActiveStopStatus(delivery.status)
      );
      if (firstRouteDelivery) {
        const { performRouteOptimization } = await import('@/components/utils/routeOptimizationCoordinator');
        const optDriverId = firstRouteDelivery.driver_id;
        const optDeliveryDate = firstRouteDelivery.delivery_date;

        // OWNER SPEC (Dec 9 2026): a stop added DIRECTLY as in transit must not walk
        // off with the next-delivery flag. Sequence, in this order:
        //   (1) clear the route's current isNextDelivery flag,
        //   (2) re-optimize from the driver's current / last known location,
        //   (3) give the flag to the FIRST stop in the resulting list.
        // Before this, the create run reached the engine with NO flag present and the
        // no-flag fallback promoted the brand-new in-transit stop — it is the only
        // non-pending stop on a route whose remaining work is still pending — so it
        // jumped the whole queue, and every later run then honoured that flag as "the
        // stop the driver is heading to".
        const _inTransitCreated = backendDeliveries.some((d) => String(d?.status || '').toLowerCase() === 'in_transit');
        // A driver on break / off duty deliberately holds an EMPTY next flag
        // (owner rule Nov 27 2026) — never promote one for him.
        let _dutyHolds = false;
        if (_inTransitCreated) {
          try {
            const _appUserRows = await offlineDB.getAll(offlineDB.STORES.APP_USERS).catch(() => []);
            const _rec = (_appUserRows || []).find((au) =>
              String(au?.user_id || '') === String(optDriverId) || String(au?.id || '') === String(optDriverId));
            const _status = String(_rec?.driver_status || '').toLowerCase();
            _dutyHolds = _status === 'on_break' || _status === 'off_duty';
          } catch (_) { _dutyHolds = false; }
        }
        const _contestForNextFlag = _inTransitCreated && !_dutyHolds;

        const _routeRows = _contestForNextFlag
          ? await offlineDB
            .getDeliveriesByDateRange?.(optDeliveryDate, optDeliveryDate)
            .then((rows) => (rows || []).filter((d) => d && d.driver_id === optDriverId && d.delivery_date === optDeliveryDate))
            .catch(() => null)
          : null;

        // (1) SWEEP the current flag so the pre-add order cannot lock position 1.
        let _sweptFlags = [];
        if (_contestForNextFlag) {
          _sweptFlags = (_routeRows || []).filter((d) => d && d.id && d.isNextDelivery === true);
          if (_sweptFlags.length) {
            await offlineDB.bulkSave(
              offlineDB.STORES.DELIVERIES,
              _sweptFlags.map((d) => ({ ...d, isNextDelivery: false, next_flag_owner: null }))
            ).catch(() => null);
            import('./routeCommitMarker')
              .then(({ commitDeliveryUpdatesSilently }) => commitDeliveryUpdatesSilently(
                _sweptFlags.map((d) => ({ id: d.id, data: { isNextDelivery: false, next_flag_owner: null } }))
              ))
              .catch(() => null);
            console.log(`[AddToRoute] in-transit add: swept the next flag off ${_sweptFlags.length} stop(s) before re-optimizing`);
          }
        }

        // (2) RE-OPTIMIZE. Contest mode hands the election back to the engine, which
        // gives position 1 to the first stop in the list rather than to the stop that
        // happens to be the only non-pending one.
        const _optResult = await performRouteOptimization({
          driverId: optDriverId,
          deliveryDate: optDeliveryDate,
          preserveExistingOrder: true,
          bypassDriverStatus: true,
          clearNextDeliveryLock: _contestForNextFlag,
          source: 'entity_mutation_bulk_create',
        }).catch(() => null);

        // (3) FIRST stop in the finished order owns the flag. Belt and braces on top of
        // the engine's own election, and it repairs a run that returned nothing.
        if (_contestForNextFlag) {
          const _fresh = Array.isArray(_optResult?.freshDeliveries) ? _optResult.freshDeliveries : [];
          const _incomplete = (_fresh.length ? _fresh : (_routeRows || []))
            .filter((d) => d && d.id && !['completed', 'failed', 'cancelled'].includes(String(d.status || '').toLowerCase()))
            .sort((a, b) => (Number(a.stop_order) || 99999) - (Number(b.stop_order) || 99999));
          // OWNER RULE (Dec 9 2026): with no flag set, the first stop the optimizer
          // produced owns the next slot — interstore or not. The interstore exemption
          // only protects a flag that already exists, and that one is never swept here
          // unless the owner is adding a stop as in transit.
          const _firstStop = _incomplete[0] || null;
          if (_firstStop) {
            const _losers = _incomplete.filter((d) => d.isNextDelivery === true && d.id !== _firstStop.id);
            await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, [
              { ..._firstStop, isNextDelivery: true },
              ..._losers.map((d) => ({ ...d, isNextDelivery: false, next_flag_owner: null })),
            ]).catch(() => null);
            if (_firstStop.isNextDelivery !== true || _losers.length) {
              import('./routeCommitMarker')
                .then(({ commitDeliveryUpdatesSilently }) => commitDeliveryUpdatesSilently([
                  { id: _firstStop.id, data: { isNextDelivery: true } },
                  ..._losers.map((d) => ({ id: d.id, data: { isNextDelivery: false, next_flag_owner: null } })),
                ]))
                .catch(() => null);
            }
            console.log(`[AddToRoute] in-transit add: next flag re-elected on ${_firstStop.stop_id || _firstStop.id} (order ${_firstStop.stop_order ?? '?'})`);
          } else if (_sweptFlags.length) {
            // Nothing to hand the flag to (the run returned nothing and the local read
            // failed): never leave the route without a next stop — put the swept flag
            // back where it was.
            await offlineDB.bulkSave(
              offlineDB.STORES.DELIVERIES,
              _sweptFlags.map((d) => ({ ...d, isNextDelivery: true }))
            ).catch(() => null);
            import('./routeCommitMarker')
              .then(({ commitDeliveryUpdatesSilently }) => commitDeliveryUpdatesSilently(
                _sweptFlags.map((d) => ({ id: d.id, data: { isNextDelivery: true } }))
              ))
              .catch(() => null);
            console.warn('[AddToRoute] in-transit add: no first stop to elect — restored the swept next flag');
          }
        }
      }

      // STEP 4: CRITICAL - Invalidate dataManager cache
      const { invalidate } = await import('./dataManager');
      invalidate('Delivery');
      console.log('🗑️ [EntityMutations] Invalidated Delivery cache after batch create');
      
      // STEP 5: Notify UI to replace temps with real
      for (const [i, backend] of backendDeliveries.entries()) {
        notifyMutation({ type: 'replace', entity: 'Delivery', oldId: localDeliveries[i].id, newId: backend.id, data: backend });
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('offlineMutationRecordReplaced', {
            detail: {
              entity: 'Delivery',
              oldId: localDeliveries[i].id,
              record: backend
            }
          }));
        }
      }
      
      // Broadcast to other devices
      for (const d of backendDeliveries) {
        await broadcastMutation('Delivery', 'create', d.id, d);
        await emitImmediateRealtimeCreate('Delivery', d);
      }
      
      await restartSmartRefresh();
      return backendDeliveries;
    } catch (error) {
      console.warn('⚠️ [EntityMutations] Batch delivery sync failed, queuing:', error.message);
      for (const d of localDeliveries) {
        await offlineDB.addPendingMutation({ operation: 'create', entity: 'Delivery', recordId: d.id, payload: d });
      }
      await restartSmartRefresh();
      return localDeliveries;
    }
  } catch (error) {
    await restartSmartRefresh();
    throw error;
  }
};

/**
 * Batch delete deliveries (local-first with guaranteed cache refresh)
 * CRITICAL: Skips deliveries that don't exist in offline or online DB
 */
export const batchDeleteDeliveries = async (deliveryIds, options = {}) => {
  if (mutationsPaused) throw new Error('Mutations are paused');
  await pauseSmartRefresh();

  try {
    console.log(`🗑️ [EntityMutations] Batch deleting ${deliveryIds.length} deliveries...`);
    
    // STEP 1: Check which deliveries exist in IndexedDB and delete them
    // Only the ids matter here, so read those keys instead of the whole store
    // (owner directive Dec 1 2026: no read-all on store/dispatcher paths).
    const offlineDeliveries = await offlineDB.getByIds(offlineDB.STORES.DELIVERIES, deliveryIds);
    const existingOfflineIds = new Set(offlineDeliveries.map(d => d.id));
    const idsToDeleteOffline = deliveryIds.filter(id => existingOfflineIds.has(id));
    
    console.log(`💾 [EntityMutations] Found ${idsToDeleteOffline.length} of ${deliveryIds.length} in IndexedDB`);
    
    if (idsToDeleteOffline.length > 0) {
      const db = await offlineDB.openDatabase();
      const tx = db.transaction([offlineDB.STORES.DELIVERIES], 'readwrite');
      const store = tx.objectStore(offlineDB.STORES.DELIVERIES);
      
      for (const id of idsToDeleteOffline) {
        await new Promise((resolve, reject) => {
          const req = store.delete(id);
          req.onsuccess = resolve;
          req.onerror = () => reject(req.error);
        });
      }
      console.log(`💾 [EntityMutations] Deleted ${idsToDeleteOffline.length} from IndexedDB`);
    }

    // Square COD cleanup: delete catalog items for any delivery with a COD amount
    const codDeliveries = offlineDeliveries.filter((d) => deliveryIds.includes(d.id) && Number(d?.cod_total_amount_required || 0) > 0);
    if (codDeliveries.length > 0) {
      console.log(`💳 [EntityMutations] Cleaning up ${codDeliveries.length} Square COD catalog items for batch delete`);
      await Promise.all(codDeliveries.map((d) => removeDeliverySquareCod(d.id, 'delivery_deleted')));
    }

    // STEP 2: Delete from backend (skip if not found)
    const deletedOnlineIds = [];
    const notFoundIds = [];
    
    for (const id of deliveryIds) {
      try {
        await base44.entities.Delivery.delete(id);
        deletedOnlineIds.push(id);
      } catch (error) {
        if (error.message?.includes('not found') || error.message?.includes('404') || error.response?.status === 404) {
          console.log('⏭️ [EntityMutations] Not found in backend, skipping:', id);
          notFoundIds.push(id);
        } else {
          console.warn('⚠️ [EntityMutations] Backend delete failed for', id, ':', error.message);
          await offlineDB.addPendingMutation({ operation: 'delete', entity: 'Delivery', recordId: id });
        }
      }
    }
    
    console.log(`☁️ [EntityMutations] Backend deleted ${deletedOnlineIds.length} deliveries (${notFoundIds.length} not found)`);

    // If nothing was deleted from either DB, still remove from UI/cache
    if (idsToDeleteOffline.length === 0 && deletedOnlineIds.length === 0) {
      console.log('⏭️ [EntityMutations] No deliveries found in offline or online DB — removing from UI anyway:', deliveryIds);
      const { removeDeletedFromCache } = await import('./dataManager');
      removeDeletedFromCache('Delivery', deliveryIds);
      const { smartRefreshManager } = await import('./smartRefreshManager');
      deliveryIds.forEach(id => smartRefreshManager.deletedDeliveryIds.add(id));
      notifyMutation({ type: 'batch_delete', entity: 'Delivery', ids: deliveryIds, data: null });
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('offlineDeliveriesDeleted', { detail: { deletedIds: deliveryIds } }));
      }
      await restartSmartRefresh();
      return true;
    }
    
    const firstDeletedDelivery = offlineDeliveries.find(d => idsToDeleteOffline.includes(d.id));
    if (firstDeletedDelivery?.driver_id && firstDeletedDelivery?.delivery_date) {
      const { performRouteOptimization } = await import('@/components/utils/routeOptimizationCoordinator');
      await performRouteOptimization({
        driverId: firstDeletedDelivery.driver_id,
        deliveryDate: firstDeletedDelivery.delivery_date,
        preserveExistingOrder: true,
        bypassDriverStatus: true,
        source: 'entity_mutation_bulk_delete',
      }).catch(() => null);
    }

    // STEP 3: CRITICAL - Remove deleted items from cache (prevents deleted items from showing)
    const { removeDeletedFromCache } = await import('./dataManager');
    removeDeletedFromCache('Delivery', deliveryIds);
    console.log('🗑️ [EntityMutations] Removed deleted deliveries from all caches');
    
    // STEP 4: Mark as deleted in smart refresh + sessionStorage to prevent resurrection
    const { smartRefreshManager } = await import('./smartRefreshManager');
    deliveryIds.forEach(id => smartRefreshManager.deletedDeliveryIds.add(id));
    try {
      const stored = JSON.parse(sessionStorage.getItem('__deletedDeliveryIds') || '[]');
      const merged = [...new Set([...stored, ...deliveryIds])];
      sessionStorage.setItem('__deletedDeliveryIds', JSON.stringify(merged.slice(-200)));
    } catch { /* sessionStorage unavailable */ }
    console.log(`🗑️ [EntityMutations] Marked ${deliveryIds.length} deliveries as deleted`);

    // STEP 5: Notify UI immediately on this device
    notifyMutation({ 
      type: 'batch_delete', 
      entity: 'Delivery', 
      ids: deliveryIds,
      data: null 
    });

    // STEP 6: Broadcast a single batch delete so other devices don't miss events under load
    await broadcastMutation('Delivery', 'batch_delete', null, null, deliveryIds);

    await restartSmartRefresh();
    return true;
  } catch (error) {
    await restartSmartRefresh();
    throw error;
  }
};

// ========================================
// ONLINE-ONLY ENTITIES (Store, City, AppUser, etc.)
// ========================================

/**
 * Generic create for online-only entities
 */
export const createEntity = async (entityName, data, options = {}) => {
  if (mutationsPaused) throw new Error('Mutations are paused');
  
  try {
    const result = await base44.entities[entityName].create(data);

    if (entityName === 'AppUser') {
      // Merge with existing offline record to preserve all fields (IndexedDB put replaces the entire record)
      const existingRecord = await offlineDB.getById(offlineDB.STORES.APP_USERS, result.id).catch(() => ({})) || {};
      await offlineDB.bulkSave(offlineDB.STORES.APP_USERS, [{ ...existingRecord, ...result }]);
    }

    notifyMutation({ type: 'create', entity: entityName, id: result.id, data: result });
    await broadcastMutation(entityName, 'create', result.id, result);
    return result;
  } catch (error) {
    console.error(`❌ [EntityMutations] Failed to create ${entityName}:`, error);
    throw error;
  }
};

/**
 * Generic update for online-only entities
 */
export const updateEntity = async (entityName, entityId, updates, options = {}) => {
  if (mutationsPaused) throw new Error('Mutations are paused');

  // INSTANT optimistic UI update — fire before any async work
  notifyMutation({ type: 'update', entity: entityName, id: entityId, data: { id: entityId, ...updates } });

  try {
    const result = await base44.entities[entityName].update(entityId, updates);

    if (entityName === 'AppUser') {
      const existingRecord = await offlineDB.getById(offlineDB.STORES.APP_USERS, entityId).catch(() => ({})) || {};
      offlineDB.bulkSave(offlineDB.STORES.APP_USERS, [{ ...existingRecord, ...result }]).catch(() => {});
    }

    // Second notify with authoritative backend data
    notifyMutation({ type: 'update', entity: entityName, id: entityId, data: result });
    await broadcastMutation(entityName, 'update', entityId, result);
    return result;
  } catch (error) {
    console.error(`❌ [EntityMutations] Failed to update ${entityName}:`, error);
    throw error;
  }
};

/**
 * Generic delete for online-only entities
 */
export const deleteEntity = async (entityName, entityId, options = {}) => {
  if (mutationsPaused) throw new Error('Mutations are paused');

  // INSTANT UI update before any async work
  notifyMutation({ type: 'delete', entity: entityName, id: entityId, data: null });

  try {
    if (entityName === 'AppUser') {
      offlineDB.deleteRecord(offlineDB.STORES.APP_USERS, entityId).catch(() => null);
    }

    await base44.entities[entityName].delete(entityId);
    await broadcastMutation(entityName, 'delete', entityId, null);
    return true;
  } catch (error) {
    console.error(`❌ [EntityMutations] Failed to delete ${entityName}:`, error);
    throw error;
  }
};

// ========================================
// CONVENIENCE EXPORTS FOR SPECIFIC ENTITIES
// ========================================

// Store mutations
export const createStore = (data, options) => createEntity('Store', data, options);
export const updateStore = (id, updates, options) => updateEntity('Store', id, updates, options);
export const deleteStore = (id, options) => deleteEntity('Store', id, options);

// City mutations
export const createCity = (data, options) => createEntity('City', data, options);
export const updateCity = (id, updates, options) => updateEntity('City', id, updates, options);
export const deleteCity = (id, options) => deleteEntity('City', id, options);

// AppUser mutations
export const createAppUser = (data, options) => createEntity('AppUser', data, options);
export const updateAppUser = (id, updates, options) => updateEntity('AppUser', id, updates, options);
export const deleteAppUser = (id, options) => deleteEntity('AppUser', id, options);

/**
 * Update AppUser with immediate UI refresh, offline sync, and real-time broadcast
 * CRITICAL: Dual-writes to both online AppUser entity AND offline DB
 * Used for driver status, location, and tracking changes
 */
export const localUpdateAppUser = async (appUserId, updates, options = {}) => {
  if (mutationsPaused) throw new Error('Mutations are paused');

  const existing = await offlineDB.getById(offlineDB.STORES.APP_USERS, appUserId).catch(() => null);
  const localRecord = {
    ...(existing || {}),
    ...updates,
    id: appUserId,
    updated_date: new Date().toISOString(),
  };
  await offlineDB.bulkSave(offlineDB.STORES.APP_USERS, [localRecord]);
  notifyMutation({ type: 'update', entity: 'AppUser', id: appUserId, data: localRecord });

  const pendingMutationId = await offlineDB.addPendingMutation({
    operation: 'update', entity: 'AppUser', recordId: appUserId, payload: updates,
    notBefore: connectionMonitor.canAttemptNetwork() ? Date.now() + 30000 : 0
  });

  if (connectionMonitor.canAttemptNetwork()) {
    base44.entities.AppUser.update(appUserId, updates)
      .then(async (result) => {
        await offlineDB.removePendingMutation(pendingMutationId);
        if (await hasPendingEntityMutation('AppUser', appUserId)) return;
        const latest = await offlineDB.getById(offlineDB.STORES.APP_USERS, appUserId).catch(() => ({}));
        const authoritative = { ...(latest || {}), ...result, ...updates, id: appUserId };
        await offlineDB.bulkSave(offlineDB.STORES.APP_USERS, [authoritative]);
        notifyMutation({ type: 'update', entity: 'AppUser', id: appUserId, data: authoritative });
        broadcastMutation('AppUser', 'update', appUserId, authoritative);
      })
      .catch((error) => {
        console.warn(`[EntityMutations] AppUser upload failed; durable mutation retained for ${appUserId}:`, error?.message);
      });
  }

  return localRecord;
};

// UserSettings mutations
export const createUserSettings = (data, options) => createEntity('UserSettings', data, options);
export const updateUserSettings = (id, updates, options) => updateEntity('UserSettings', id, updates, options);

// Message mutations
export const createMessage = (data, options) => createEntity('Message', data, options);
export const updateMessage = (id, updates, options) => updateEntity('Message', id, updates, options);
export const deleteMessage = (id, options) => deleteEntity('Message', id, options);

// ========================================
// LEGACY EXPORTS (for backward compatibility)
// ========================================

// Re-export with old names for backward compatibility
export {
  createPatient as createPatientLocal,
  updatePatient as updatePatientLocal,
  deletePatient as deletePatientLocal,
  createDelivery as createDeliveryLocal,
  updateDelivery as updateDeliveryLocal,
  deleteDelivery as deleteDeliveryLocal,
  batchCreateDeliveries as batchCreateDeliveriesLocal,
  batchDeleteDeliveries as batchDeleteDeliveriesLocal,
  pauseMutations as pauseOfflineMutations,
  resumeMutations as resumeOfflineMutations,
  areMutationsPaused as areOfflineMutationsPaused
};