import { offlineDB } from './offlineDatabase';
import { getOfflineStoreName, OFFLINE_SYNC_ENTITY_CLIENTS } from './offlineEntityRegistry';
import { getSyncPaused } from './offlineSyncState';
import { isDeleted, isDeletedByContent } from './deletedDeliveryRegistry';
import { base44 } from '@/api/base44Client';
import { sanitizeAppUserMutationPayload, hasPendingDriverStatusMutation } from './pendingAppUserMutations';
import { invalidateEntityCache } from './dataSyncCoordinator';
import { recordTempPatientId, resolveTempPatientId } from './tempPatientIdMap';

// Terminal (finished) delivery statuses — see TERMINAL_STATUSES unification.
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled']);

const getMutationEntityClient = (entityName) => OFFLINE_SYNC_ENTITY_CLIENTS[entityName] || null;

let deferredReplayTimer = null;

// ── RETRY CAP (owner directive Oct 21 2026: 'retries need max attempts, not
// just time frames — retry loops are bogging down phones; most catch up via
// user interactions anyway'). A failed mutation now gets AT MOST 3 attempts
// with growing delays (30s -> 120s; 60s for rate-limits), then it is
// ABANDONED (removed from the pending queue with a warn). Previously a
// poisoned mutation retried on EVERY sync cycle forever, and the deferred
// replay timer re-processed due mutations 100ms after each failure — a
// tight retry loop hammering the shared API pool and the main thread.
const MAX_MUTATION_RETRIES = 3;
// Owner report Nov 6 2026: a duty-status change (on_duty / on_break / off_duty)
// was abandoned after 3 failed attempts during a 429 storm, so DriverDailyActivity
// never recorded the break and the time had to be fixed by hand. Duty status is
// payroll data, so it keeps retrying far longer than ordinary mutations.
const DRIVER_STATUS_MAX_RETRIES = 10;
// OWNER (Jan 1 2027): "if we are using an offline first path for the app then we
// should not be getting any rate limits. We read and write offline first then sync
// with the online." A driver's payroll confirmation is payroll data exactly like a
// duty-status change, and losing it means the driver is chased for a payroll he
// already confirmed — so a queued Payroll write is never abandoned after 3 tries.
const PAYROLL_MAX_RETRIES = 10;
const _recordMutationFailure = async (mutation, isRateLimit = false) => {
  const attempt = (mutation?.retryCount || 0) + 1;
  const maxAttempts = mutation?.driverStatusTransition
    ? DRIVER_STATUS_MAX_RETRIES
    : mutation?.entity === 'Payroll'
      ? PAYROLL_MAX_RETRIES
      : MAX_MUTATION_RETRIES;
  if (attempt >= maxAttempts) {
    console.warn(`⚠️ [OfflineSync] abandoning mutation ${mutation?.entity}:${mutation?.recordId} after ${attempt} attempts — user actions will re-apply any still-needed change`);
    await offlineDB.removePendingMutation(mutation.mutationId).catch(() => {});
    return 'abandoned';
  }
  const delayMs = isRateLimit ? 60 * 1000 : (attempt === 1 ? 30 * 1000 : 120 * 1000);
  await offlineDB.updateMutationRetry(mutation.mutationId, attempt, Date.now() + delayMs).catch(() => {});
  return 'retry';
};

const scheduleDeferredReplay = (mutations = []) => {
  if (!mutations.length || typeof window === 'undefined') return;
  const now = Date.now();
  const hasDueMutation = mutations.some((mutation) => !mutation?.notBefore || Number(mutation.notBefore) <= now);
  const futureTimes = mutations
    .map((mutation) => Number(mutation?.notBefore || 0))
    .filter((time) => time > now);
  const delay = hasDueMutation
    ? 100
    : Math.max(100, Math.min(...futureTimes) - now + 100);
  if (deferredReplayTimer) clearTimeout(deferredReplayTimer);
  deferredReplayTimer = setTimeout(() => {
    deferredReplayTimer = null;
    processPendingMutationsInternal().catch(() => {});
  }, delay);
};

export const processPendingMutationsInternal = async () => {
  if (getSyncPaused()) return { success: true, skipped: true };

  let allMutations = await offlineDB.getPendingMutations();
  const now = Date.now();

  // STALE PURGE (audit item 5): piggybacks on the getAll we already paid for —
  // zero extra reads. Drops mutations older than 48h in one bulk transaction
  // so a storm-built backlog (1,000+ records) can't keep inflating every pass.
  const purged = await offlineDB.purgeStalePendingMutations(allMutations).catch(() => 0);
  if (purged > 0) {
    allMutations = allMutations.filter((m) => {
      const ts = Number(m?.timestamp) || Date.parse(m?.createdAt) || 0;
      return !(ts > 0 && ts < now - 48 * 60 * 60 * 1000);
    });
  }

  const mutations = allMutations.filter((mutation) => !mutation?.notBefore || Number(mutation.notBefore) <= now);
  if (mutations.length === 0) {
    scheduleDeferredReplay(allMutations);
    return { success: true, processed: 0, deferred: allMutations.length };
  }

  const BATCH_SIZE = 50;
  const batch = mutations.slice(0, BATCH_SIZE);

  console.log(`🔄 [OfflineSync] Processing ${batch.length} of ${mutations.length} pending mutations...`);

  const creates = batch.filter(m => m.operation === 'create');
  const updates = batch.filter(m => m.operation === 'update');
  const deletes = batch.filter(m => m.operation === 'delete');

  // ── COALESCE UPDATE MUTATIONS (owner report Oct 30 2026) ──────────────────
  // The phone showed repeated 429 'entity_update' balloons while driving: the
  // queue holds ONE mutation PER FIELD (a start writes status + arrival_time,
  // a reorder writes stop_order + isNextDelivery + tracking_number for several
  // stops), and every one of them replayed as its own Delivery.update — dozens
  // of writes for what is really one record edit. Updates are now merged per
  // entity+record before replay: later values win, one write per record, and
  // every merged mutation id is cleared on success.
  const coalescedUpdates = (() => {
    const groups = new Map();
    const passthrough = [];
    for (const m of updates) {
      if (!m.recordId || String(m.recordId).startsWith('temp_')) { passthrough.push(m); continue; }
      const key = `${m.entity}|${m.recordId}`;
      const existing = groups.get(key);
      if (!existing) {
        groups.set(key, {
          ...m,
          payload: { ...(m.payload || {}) },
          _mergedIds: [m.mutationId],
        });
      } else {
        Object.assign(existing.payload, m.payload || {});
        existing._mergedIds.push(m.mutationId);
        if (!existing.driverStatusTransition && m.driverStatusTransition) {
          existing.driverStatusTransition = m.driverStatusTransition;
        }
      }
    }
    const merged = [...groups.values(), ...passthrough];
    if (merged.length < updates.length) {
      console.log(`🧩 [OfflineSync] Coalesced ${updates.length} update mutation(s) into ${merged.length} record write(s)`);
    }
    return merged;
  })();

  let successCount = 0;
  let failCount = 0;
  const failedMutationIds = []
  const _rateLimitedDeleteIds = new Set();;

  if (deletes.length > 0) {
    const deletePromises = deletes.map(mutation => {
      if (mutation.recordId?.startsWith('temp_')) {
        return Promise.resolve({ success: true, skip: true });
      }

      const Entity = getMutationEntityClient(mutation.entity);
      if (!Entity) {
        return Promise.resolve({ success: true, skip: true, mutationId: mutation.mutationId });
      }
      return Entity.delete(mutation.recordId)
        .then(() => ({ success: true, mutationId: mutation.mutationId }))
        .catch(deleteError => {
          if (deleteError.response?.status === 404 || deleteError.message?.includes('404') || deleteError.message?.includes('not found')) {
            return { success: true, mutationId: mutation.mutationId };
          }
          if (deleteError.response?.status === 429) {
            return { success: false, mutationId: mutation.mutationId, error: deleteError, retryCount: mutation.retryCount || 0, isRateLimit: true };
          }
          return { success: false, mutationId: mutation.mutationId, error: deleteError, retryCount: mutation.retryCount || 0 };
        });
    });

    const deleteResults = await Promise.all(deletePromises);
    const offlineDeletePromises = [];
    for (const result of deleteResults) {
      if (result.success && result.mutationId) {
        const mutation = deletes.find(m => m.mutationId === result.mutationId);
        if (mutation) {
          offlineDeletePromises.push(offlineDB.removePendingMutation(result.mutationId));
          const storeName = getOfflineStoreName(offlineDB, mutation.entity);
          if (storeName && !mutation.recordId?.startsWith('temp_')) {
            offlineDeletePromises.push(offlineDB.deleteRecord(storeName, mutation.recordId));
          }
        }
        successCount++;
      } else if (result.success && result.skip) {
        const mutation = deletes.find(m => m.mutationId === result.mutationId || !m.recordId?.startsWith('temp_'));
        if (mutation?.mutationId) {
          offlineDeletePromises.push(offlineDB.removePendingMutation(mutation.mutationId));
        }
        successCount++;
      } else {
        failCount++;
        failedMutationIds.push(result.mutationId);
        if (result.isRateLimit) _rateLimitedDeleteIds.add(result.mutationId);
      }
    }

    if (offlineDeletePromises.length > 0) {
      await Promise.all(offlineDeletePromises);
    }

    for (const failedMutationId of failedMutationIds) {
      const mutation = deletes.find(m => m.mutationId === failedMutationId);
      if (mutation) {
        await _recordMutationFailure(mutation, _rateLimitedDeleteIds.has(failedMutationId));
      }
    }
  }

  for (const mutation of [...creates, ...coalescedUpdates]) {
    if (getSyncPaused()) break;

    try {
      const Entity = getMutationEntityClient(mutation.entity);
      if (!Entity) {
        await offlineDB.removePendingMutation(mutation.mutationId);
        successCount++;
        continue;
      }
      const deliveryPayload = mutation.entity === 'Delivery' ? (() => {
        const source = mutation.payload?._isBatchSave && Array.isArray(mutation.payload?._stagedDeliveries)
          ? mutation.payload._stagedDeliveries[0]
          : mutation.payload;
        if (!source) return source;
        // A queued delivery may reference a temp patient id created offline.
        // Resolve it to the real id before the payload reaches the server.
        if (source.patient_id && String(source.patient_id).startsWith('temp_patient_')) {
          const resolvedPid = resolveTempPatientId(source.patient_id);
          if (resolvedPid !== source.patient_id) {
            source.patient_id = resolvedPid;
            console.log(`🔗 [OfflineSync] Delivery payload: resolved temp patient id → ${resolvedPid}`);
          }
        }
        const {
          _isBatchSave,
          _stagedDeliveries,
          _originalDriverId,
          _driverWasChanged,
          _tempId,
          _userInitiated,
          isNew,
          latitude,
          longitude,
          store_name,
          store_abbreviation,
          distanceFromStore,
          delivery_address,
          patient_name,
          patient_phone,
          store_phone,
          cod_amount,
          cod_payment_type,
          ...cleaned
        } = source;
        return cleaned;
      })() : mutation.payload;

      // delivery_date guard applies to CREATES only (a create without a date is
      // genuinely invalid). UPDATE mutations are partial diffs by design — e.g.
      // a bulk-edit status change queues only { status } — and were being
      // silently discarded here, permanently losing the change server-side.
      if (mutation.entity === 'Delivery' && mutation.operation === 'create' && !deliveryPayload?.delivery_date) {
        console.warn(`⚠️ [OfflineSync] Removing invalid queued Delivery mutation ${mutation.mutationId} - missing delivery_date`);
        await offlineDB.removePendingMutation(mutation.mutationId);
        successCount++;
        continue;
      }
      if (mutation.entity === 'Delivery' && mutation.operation === 'update' && !deliveryPayload?.delivery_date) {
        console.warn(`⚠️ [OfflineSync] Flushing partial Delivery update mutation ${mutation.mutationId} (no delivery_date — valid partial diff) fields: ${Object.keys(deliveryPayload || {}).join(',')}`);
      }

      // OWNER REPORT (Nov 27 2026): the bad leg kept coming BACK. A queued
      // offline update mutation captured the old leg (encoded_polyline +
      // polyline_from_order) before an optimization; when it replayed minutes
      // later it overwrote the freshly drawn leg and its stamp, so stop 29 kept
      // drawing from a Londonderry pending stop instead of the pickup. Leg
      // geometry is derived data the optimizer always redraws: never replay it.
      if (mutation.entity === 'Delivery' && mutation.operation === 'update' && deliveryPayload) {
        const _LEG_FIELDS = ['encoded_polyline', 'polyline_from_order', 'polyline_saved_at', 'PolylineUpdated'];
        const _hadLeg = _LEG_FIELDS.some((k) => k in deliveryPayload);
        if (_hadLeg) {
          _LEG_FIELDS.forEach((k) => { delete deliveryPayload[k]; });
          const _meaningful = Object.keys(deliveryPayload)
            .filter((k) => !k.startsWith('_') && k !== 'updated_date');
          if (_meaningful.length === 0) {
            await offlineDB.removePendingMutation(mutation.mutationId);
            successCount++;
            console.warn(`[OfflineSync] Dropped stale leg-only mutation ${mutation.mutationId} — the optimizer owns polyline geometry`);
            continue;
          }
          console.warn(`[OfflineSync] Stripped stale leg geometry from queued mutation ${mutation.mutationId} (${_meaningful.join(',')}) — a replayed old leg would overwrite the fresh one`);
        }
      }

      if (mutation.operation === 'create') {
        // CRITICAL: Guard against resurrecting a deleted delivery via a stale
        // create mutation. If the mutation's record ID or content signature
        // matches a recently deleted delivery, discard the mutation instead
        // of replaying it. This prevents the "reappearing pickup" bug where a
        // device's offline create queue replays after the delivery was deleted
        // by another device.
        if (mutation.entity === 'Delivery') {
          if (mutation.recordId && isDeleted(mutation.recordId)) {
            console.log(`🛡️ [OfflineSync] Discarding create mutation for deleted delivery ${mutation.recordId}`);
            await offlineDB.removePendingMutation(mutation.mutationId);
            successCount++;
            continue;
          }
          if (isDeletedByContent(deliveryPayload)) {
            console.log(`🛡️ [OfflineSync] Discarding create mutation — content matches recently deleted delivery`);
            await offlineDB.removePendingMutation(mutation.mutationId);
            successCount++;
            continue;
          }
        }
        const createdRecord = await Entity.create(mutation.entity === 'Delivery' ? deliveryPayload : mutation.payload);
        const storeName = getOfflineStoreName(offlineDB, mutation.entity);
        if (storeName) {
          if (mutation.recordId?.startsWith('temp_')) {
            await offlineDB.deleteRecord(storeName, mutation.recordId);
          }
          await offlineDB.bulkSave(storeName, [createdRecord]);
        }
        // CRITICAL (Oct 6 2026): when a queued PATIENT create syncs, deliveries
        // created while offline may still reference the temp patient id
        // (delivery.patient_id = temp_patient_...). Without a remap those stops
        // render "Unknown" with no map marker forever — the patient exists in
        // the DB under its real id. Remap IDB + server now.
        if (mutation.entity === 'Patient' && mutation.recordId?.startsWith('temp_') && createdRecord?.id) {
          // Persist the temp→real mapping so queued Delivery payloads created
          // while offline (which still carry the temp patient id) resolve on drain.
          recordTempPatientId(mutation.recordId, createdRecord.id);
          try {
            const allDeliveries = await offlineDB.getAll(offlineDB.STORES.DELIVERIES);
            const orphans = (allDeliveries || []).filter((d) => d && d.patient_id === mutation.recordId);
            for (const orphan of orphans) {
              const patched = { ...orphan, patient_id: createdRecord.id };
              await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, [patched]);
              try {
                const entityClient = getMutationEntityClient('Delivery');
                if (entityClient?.update) await entityClient.update(orphan.id, { patient_id: createdRecord.id });
                else await base44.entities.Delivery.update(orphan.id, { patient_id: createdRecord.id });
              } catch (dbErr) {
                console.warn('⚠️ [OfflineSync] Patient remap: server delivery update failed for', orphan.id, dbErr?.message || dbErr);
              }
            }
            if (orphans.length > 0) {
              console.log(`🔗 [OfflineSync] Remapped ${orphans.length} delivery/deliveries from temp patient ${mutation.recordId} → ${createdRecord.id}`);
              window.dispatchEvent(new CustomEvent('deliveriesUpdated', {
                detail: { triggeredBy: 'patient_temp_id_remap', fullReplacement: false }
              }));
            }
          } catch (remapErr) {
            console.warn('⚠️ [OfflineSync] Patient temp-id delivery remap failed:', remapErr?.message || remapErr);
          }
        }
        if (typeof window !== 'undefined' && mutation.recordId?.startsWith('temp_')) {
          window.dispatchEvent(new CustomEvent('offlineMutationRecordReplaced', {
            detail: {
              entity: mutation.entity,
              oldId: mutation.recordId,
              record: createdRecord
            }
          }));
        }
      } else if (mutation.operation === 'update') {
        // CRITICAL: Skip update mutations for deleted deliveries.
        if (mutation.entity === 'Delivery' && mutation.recordId && isDeleted(mutation.recordId)) {
          console.log(`🛡️ [OfflineSync] Discarding update mutation for deleted delivery ${mutation.recordId}`);
          await offlineDB.removePendingMutation(mutation.mutationId);
          successCount++;
          continue;
        }

        let finalPayload = mutation.entity === 'Delivery'
          ? deliveryPayload
          : mutation.entity === 'AppUser'
            ? sanitizeAppUserMutationPayload(mutation.payload)
            : mutation.payload;

        // ── TERMINAL-REVERT GUARD v2 (owner directive Oct 15 2026) ─────────────
        // Rule: a queued replay can arrive MINUTES after capture — by then the
        // stop may have been completed/failed/cancelled (on this device or
        // another). NO replay may flip a terminal stop back to an active
        // status — including _userInitiated replays. The Sep 4 guard exempted
        // user-initiated mutations, but Start/accept notes are ALSO
        // user-initiated: a Start note queued during a rate-limit failure
        // ({status:'in_transit', arrival_time} with NO actual_delivery_time
        // field) replayed after the completion and reverted the stop — owner
        // report Oct 15 (Robert stop 26 reverted 2 min after completion,
        // Sharuk stop 12 reverted 18s after). The ONLY replay that may
        // downgrade a terminal record is a deliberate restart, which ALWAYS
        // carries actual_delivery_time in the payload (cleared to null by the
        // restart writer) — that explicit field is the discriminator.
        if (
          mutation.entity === 'Delivery' &&
          typeof finalPayload?.status === 'string' &&
          !TERMINAL_STATUSES.has(finalPayload.status) &&
          !('actual_delivery_time' in finalPayload)
        ) {
          let shouldStrip = false;
          try {
            const serverRec = await Entity.get(mutation.recordId);
            if (serverRec && TERMINAL_STATUSES.has(String(serverRec.status || ''))) shouldStrip = true;
          } catch (_) { /* server fetch failed — fall through to local IDB check */ }
          if (!shouldStrip) {
            try {
              const localRec = await offlineDB.getById(offlineDB.STORES.DELIVERIES, mutation.recordId);
              if (localRec && TERMINAL_STATUSES.has(String(localRec.status || '')) && localRec.actual_delivery_time) shouldStrip = true;
            } catch (_) { /* local read failed — fail open on this leg */ }
          }
          if (shouldStrip) {
            console.log(`🛡️ [OfflineSync] Stripping stale active-status replay for ${mutation.recordId} — stop is already finished (wanted '${finalPayload.status}')`);
            const { status: _s, actual_delivery_time: _t, arrival_time: _a, ...restPayload } = finalPayload;
            finalPayload = restPayload;
            if (Object.keys(finalPayload).length === 0) {
              // Nothing left to write — drop the mutation instead of sending a no-op.
              await offlineDB.removePendingMutation(mutation.mutationId);
              successCount++;
              continue;
            }
          }
        }

        // ── STALE-MOVE GUARD (owner report Nov 26 2026) ──────────────────────
        // "the transferred delivery keeps moving then returning back to its
        // original date... then out of no where it transfers on its own — like a
        // delayed mutation record that caught up." A queued Delivery update
        // captured BEFORE a transfer still carries the old delivery_date (and the
        // window it had then). Replaying it moved the stop back, made it vanish
        // from the new date, or re-applied the patient window after the clear.
        // Once a record is marked transferred, a queued replay may not touch its
        // date or its windows — the transfer owns those.
        if (mutation.entity === 'Delivery' && finalPayload && typeof finalPayload === 'object') {
          const touchesMove = ('delivery_date' in finalPayload) || ('delivery_time_start' in finalPayload)
            || ('delivery_time_end' in finalPayload) || ('time_window_start' in finalPayload)
            || ('time_window_end' in finalPayload) || ('delivery_time_eta' in finalPayload);
          if (touchesMove) {
            try {
              const localRec = await offlineDB.getById(offlineDB.STORES.DELIVERIES, mutation.recordId);
              const localTransferred = String(localRec?.delivery_notes || '').includes('Delivery Transferred');
              const dateMoved = localRec && String(localRec.delivery_date || '') !== String(finalPayload.delivery_date || localRec.delivery_date || '');
              const windowCleared = localRec && !String(localRec.delivery_time_start || '').trim()
                && !!String(finalPayload.delivery_time_start || '').trim();
              if (localTransferred && (dateMoved || windowCleared)) {
                const { delivery_date: _d, delivery_time_start: _s, delivery_time_end: _e,
                  time_window_start: _ws, time_window_end: _we, delivery_time_eta: _eta, ...rest } = finalPayload;
                finalPayload = rest;
                console.log(`🛡️ [OfflineSync] Dropped stale date/window fields from queued replay for ${mutation.recordId} (transfer owns the move)`);
                if (Object.keys(finalPayload).length === 0) {
                  await offlineDB.removePendingMutation(mutation.mutationId);
                  successCount++;
                  continue;
                }
              }
            } catch (_) { /* local read failed — fail open */ }
          }
        }

        await Entity.update(mutation.recordId, finalPayload);

        // Driver status changes have backend side effects beyond AppUser.update:
        // duty-segment recording, device ownership, tracking state and next-stop
        // handling. Replay those only after the queued entity update succeeds.
        if (mutation.entity === 'AppUser' && mutation.driverStatusTransition) {
          await base44.functions.invoke('setDriverStatus', {
            ...mutation.driverStatusTransition,
            source: mutation.driverStatusTransition?.source || 'offline_replay',
          });
          invalidateEntityCache('AppUser');
        }
      }

      // Coalesced groups clear EVERY mutation id they absorbed.
      for (const _mid of (mutation._mergedIds && mutation._mergedIds.length ? mutation._mergedIds : [mutation.mutationId])) {
        await offlineDB.removePendingMutation(_mid);
      }
      invalidateEntityCache(mutation.entity);
      if (mutation.entity === 'AppUser' && mutation.driverStatusTransition && typeof window !== 'undefined') {
        const hasPendingStatus = await hasPendingDriverStatusMutation(mutation.recordId);
        window.dispatchEvent(new CustomEvent('offlineDriverStatusSynced', {
          detail: {
            appUserId: mutation.recordId,
            userId: mutation.driverStatusTransition.targetUserId,
            status: mutation.driverStatusTransition.newStatus,
            hasPendingStatus,
          }
        }));
      }
      successCount++;
      await new Promise(r => setTimeout(r, 500));
    } catch (error) {
      if (error.response?.status === 404 || error.message?.includes('404') || error.message?.includes('not found')) {
        console.log(`⏭️ [OfflineSync] Removing mutation for deleted record: ${mutation.recordId} (${mutation.entity})`);
        await offlineDB.removePendingMutation(mutation.mutationId);
        successCount++;
        continue;
      }

      // Capped retry with delay (Oct 21): a rate-limit no longer BLOCKS the
      // whole processor 30s per mutation — the mutation gets a 60s notBefore
      // stamp and the loop moves on to the next one.
      const _outcome = await _recordMutationFailure(mutation, error.response?.status === 429);
      failCount++;
    }
  }

  const remainingMutations = await offlineDB.getPendingMutations();
  scheduleDeferredReplay(remainingMutations);
  return { success: failCount === 0, processed: successCount, failed: failCount, remaining: remainingMutations.length };
};