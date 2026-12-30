/**
 * stopCardStartActions — extracted from useStopCardActions.jsx (Sep 6 2026).
 * Pure code movement, zero behavior change.
 *
 * Owns the "route-mutating" stop-card actions:
 *   - handleRetryDelivery: failed -> pending retry with fresh TR# group slot
 *   - restartCurrentDelivery: terminal -> in_transit restart (incl. duty-toggle)
 *   - handleStartAction: start / accept-single / start-pending-pickup paths
 *   - executeTerminalAction: shared terminal engine (complete / fail / cancel
 *     tails) — also consumed by the completion/failure handlers still living
 *     in useStopCardActions.
 */
import { ensureDefaultPickupsForDay } from '@/components/utils/transferStopPlacement';
import { useCallback } from "react";
import { restartStatusForDelivery } from '@/components/utils/deliveryTypeUtils';
import { clearPendingBreadcrumbsForDelivery, getPendingBreadcrumbsForDelivery } from './pendingBreadcrumbsStubs';
import { toast } from "sonner";
import { appendDatedNote, stampNoteLabel, retriedStampText, resolvePickupFloorStart } from './stopCardActionHelpers';
import { base44 } from "@/api/base44Client";
import { setDriverStatus } from "@/functions/setDriverStatus";
import { reopenDutyOnRestart } from "@/components/utils/reopenDutyOnRestart";
import { currentStartTimeString } from "@/components/utils/timeRoundingHelper";
import { locationTracker } from "../utils/locationTracker";
import { smartRefreshManager } from '../utils/smartRefreshManager';
import { syncDeliverySquareCod } from '../utils/squareCodSync';
import { createDeliveryLocal, updateDeliveryLocal, updatePatientLocal, pauseOfflineMutations, resumeOfflineMutations } from '../utils/offlineMutations';
import { fabControlEvents } from '../utils/fabControlEvents';
import { parseLocalTimestamp } from '../utils/timeRoundingHelper';
import { parseAnchorToMinutes, computeCascadeEtas } from '../utils/etaCascadeUtil';
import { generateUniqueSID } from '../dashboard/DashboardHelpers';
import { sweepDriverNextFlags, electFirstIncompleteNext, readDriverLocation, readDriverRoute as readDriverRouteForElect } from '@/components/utils/nextFlagReset';
import { buildRetryDelivery, resolveRetryPickupStopId, collapseExpandedStopCardsForDriver, getCurrentLocalTimeString, getDriverRouteDeliveries, getNextActiveDelivery, getNextTrackingNumberInGroup, incrementTrackingNumber, optimizeRouteAndApplyNextDelivery, refreshDriverRoute, reorderActiveRouteLocally, setAndCenterNextDelivery, syncDriverLocationToStop, waitForRouteTransitionSettle, withPausedDriverLocationPoller } from "./stopCardActionHelpers";
import { runWithDeliveryActionLock } from '../utils/deliveryActionLock';
import { pauseOfflineSync, resumeOfflineSync } from '../utils/offlineSync';
import { pauseRealtimeSync, resumeRealtimeSync } from '../utils/realtimeSync';
import { backgroundSyncManager } from '../utils/backgroundSyncManager';
import { performRouteOptimization } from '../utils/routeOptimizationCoordinator';
import { commitDeliveryUpdatesSilently, fireRouteCommitMarker } from '../utils/routeCommitMarker';
import { notifyDriverStarted, notifyDriverRetry } from "../utils/deliveryMessaging";
import { dispatchStopCardActionCollapse } from '../utils/stopCardCollapseManager';
import { lockDeliveryFields, unlockDeliveryFields } from '../utils/completionLockout';
import { START_ACTION_NAME } from './stopCardActionStatusHelpers';
import { getCyclingMarkerDisplayInfo } from '../utils/deliveryTypeUtils';
import { pickupFloorStart } from '../utils/returnDeliveryBuilder';
import { retryTrace, retryTraceRoute, retryRowSummary } from '@/components/utils/retryTrace';

export function useStopCardStartActions({
  // ── Route / context ──
  allDeliveries,
  appUsers,
  currentUser,
  currentDriverAppUser,
  delivery,
  displayName,
  drivers,
  patient,
  patients,
  store,
  stores,
  isPickup,
  userHasRole,
  params,
  // ── Config / helpers ──
  FINISHED_STATUSES,
  getCurrentLocalTime,
  localNowParts,
  shouldPreserveWindowTimesOnStart,
  updateDeliveriesLocally,
  forceRefreshDriverDeliveries,
  onDriverStatusChange,
  // ── Shared hook handlers ──
  blockCardToggle,
  collapseDriverStopCards,
  ensureDriverOnline,
  resetActionLocks,
  triggerCoolerLogIfNeeded,
  // ── Locks / flags ──
  startTapLockRef,
  isCompleting,
  isCurrentCardStartLocked,
  isFailing,
  isGlobalStartLocked,
  isProcessingBackground,
  isRestarting,
  isRetrying,
  isStarting,
  setIsEntityUpdating,
  setIsProcessingBackground,
  setIsRestarting,
  setIsRetrying,
  setIsStarting,
}) {
  const handleRetryDelivery = useCallback(async (e, options = {}) => {
    retryTrace('1. handleRetryDelivery called', {
      options,
      clickedToday: options?.targetDate || '(none)',
      failedId: delivery?.id,
      failedDate: delivery?.delivery_date,
      failedStatus: delivery?.status,
      patient: delivery?.patient_name || delivery?.patient_id,
      store: delivery?.store_id,
      driver: delivery?.driver_id,
      puid: delivery?.puid,
      stopId: delivery?.stop_id,
      start: delivery?.delivery_time_start,
      eta: delivery?.delivery_time_eta,
      trk: delivery?.tracking_number,
      notes: delivery?.delivery_notes,
    });
    if (e) blockCardToggle(e, { keepExpanded: true });
    // OWNER RULE (Nov 29 2026): the Retry confirm dialog chooses the day —
    // 'today' keeps it on today's route, 'tomorrow' moves it to tomorrow.
    const _pad2 = (n) => String(n).padStart(2, '0');
    const _d = new Date();
    if (options?.targetDate === 'tomorrow') _d.setDate(_d.getDate() + 1);
    const _retryTargetDate = options?.targetDate
      ? `${_d.getFullYear()}-${_pad2(_d.getMonth() + 1)}-${_pad2(_d.getDate())}`
      : null;
    retryTrace('2. target date resolved', {
      chosen: options?.targetDate || '(none)',
      retryTargetDate: _retryTargetDate,
      failedDate: delivery?.delivery_date,
    });
    const lockResult = await runWithDeliveryActionLock('retry_delivery', async () => {
      pauseOfflineSync('delivery_actions');
      fabControlEvents.deactivateFAB();
      setIsRetrying(true);
      setIsProcessingBackground(true);
      try {
        await withPausedDriverLocationPoller(async () => {
          await new Promise((resolve) => setTimeout(resolve, 50));
          const _plannedRetryDay = String(_retryTargetDate || delivery.delivery_date || '').slice(0, 10);
          const retryDraft = buildRetryDelivery(delivery, delivery.tracking_number, delivery.delivery_date, _retryTargetDate);
          const retryDate = retryDraft.delivery_date;
          const _retryDay = String(retryDate || '').slice(0, 10);
          const _isNewDate = !!_retryDay && _retryDay !== String(delivery.delivery_date || '').slice(0, 10);
          // OWNER REPORT (Nov 30 2026): a retry to another day was handed only
          // TODAY's loaded list, so the optimizer sequenced a ONE-stop route and
          // stamped an ETA of "now". Read the DESTINATION day's real route
          // (server truth merged with local rows) and use it for the pickup,
          // tracking number, stop order and the optimization itself.
          // Declared BEFORE the trace below: the trace reports its length, and
          // reading it first threw "Cannot access 'retryDateDeliveries' before
          // initialization" (temporal dead zone) and killed every Retry click.
          let retryDateDeliveries = (allDeliveries || []).filter((d) => d &&
            String(d.driver_id || '') === String(delivery.driver_id || '') &&
            String(d.delivery_date || '').slice(0, 10) === _retryDay);
          retryTrace('3. retry draft built', {
            draft: {
              delivery_date: retryDraft?.delivery_date,
              status: retryDraft?.status,
              puid: retryDraft?.puid,
              store_id: retryDraft?.store_id,
              driver_id: retryDraft?.driver_id,
              delivery_time_start: retryDraft?.delivery_time_start,
              delivery_time_eta: retryDraft?.delivery_time_eta,
              delivery_notes: retryDraft?.delivery_notes,
            },
            retryDate,
            isNewDate: _isNewDate,
            localDayRows: retryDateDeliveries.length,
          });
          if (_isNewDate) {
            try {
              const _srvRows = await base44.entities.Delivery.filter(
                { driver_id: delivery.driver_id, delivery_date: _retryDay }, '-created_date', 500
              );
              const _byId = new Map(retryDateDeliveries.map((d) => [String(d.id), d]));
              for (const _r of (_srvRows || [])) if (_r?.id) _byId.set(String(_r.id), _r);
              retryDateDeliveries = [..._byId.values()];
              retryTrace('4. destination-day route read from server', {
                day: _retryDay,
                rows: retryDateDeliveries.length,
                pickups: retryDateDeliveries.filter((d) => d && !d.patient_id).length,
              });
            } catch (_dayErr) {
              console.warn('⚠️ [Retry] destination-day route read failed:', _dayErr?.message || _dayErr);
              retryTrace('!! destination-day route read FAILED', { message: _dayErr?.message || String(_dayErr) });
            }
          }
          // OWNER RULE (Dec 16 2026): a retry onto a day with no stops gets the
          // driver's DEFAULT pickups created first, so the redelivery is fished
          // into a real pickup skeleton instead of landing as a one-stop orphan.
          if (_isNewDate) {
            try {
              const _defaults = await ensureDefaultPickupsForDay({
                targetDate: _retryDay,
                driverId: delivery.driver_id,
                driverName: delivery.driver_name,
                stores,
                allDeliveries: retryDateDeliveries,
                // OWNER RULE (Dec 18 2026): pickup locations with no patients yet
                // are skipped when the default pickups are generated.
                patients,
              });
              if (_defaults.created.length) {
                const _defById = new Map(retryDateDeliveries.map((d) => [String(d.id), d]));
                for (const _p of _defaults.created) if (_p?.id) _defById.set(String(_p.id), _p);
                retryDateDeliveries = [..._defById.values()];
              }
              retryTrace('4b. default pickups ensured for the retry day', {
                day: _retryDay,
                created: _defaults.created.length,
                existing: _defaults.existing.length,
                dayRows: retryDateDeliveries.length,
              });
            } catch (_dpErr) {
              console.warn('⚠️ [Retry] default pickup creation failed:', _dpErr?.message || _dpErr);
            }
          }
          // OWNER RULE (Nov 30 2026): when the retry moves to another date it
          // must point at a pickup (PUID) that exists on THAT date — an active
          // one if any are still open, else the first finished one. Nothing on
          // the new date yet -> ensure the driver's pickup is created for it.
          let _retryPuid = delivery.puid || delivery.stop_id || null;
          if (_isNewDate) {
            _retryPuid = resolveRetryPickupStopId({ delivery, retryDate: _retryDay, allDeliveries: retryDateDeliveries });
            if (!_retryPuid) {
              try {
                const _pickupRes = await base44.functions.invoke('ensurePickupForDelivery', {
                  storeId: delivery.store_id,
                  deliveryDate: _retryDay,
                  driverId: delivery.driver_id,
                  ...(delivery.ampm_deliveries ? { ampmDeliveries: delivery.ampm_deliveries } : {}),
                  allowCreateIfMissing: true
                });
                _retryPuid = _pickupRes?.data?.pickup?.stop_id || _pickupRes?.data?.pickup?.puid || null;
              } catch (_pickupErr) {
                console.warn('⚠️ [Retry] pickup lookup failed for', _retryDay, _pickupErr?.message || _pickupErr);
              }
            }
          }
          retryTrace('5. pickup / PUID resolved', {
            puid: _retryPuid,
            fromFailedStop: _retryPuid && String(_retryPuid) === String(delivery.puid || delivery.stop_id || ''),
            sameDayPickups: retryDateDeliveries.filter((d) => d && !d.patient_id)
              .map((d) => ({ sid: d.stop_id, start: d.delivery_time_start, status: d.status })),
          });
          // OWNER RULE (Nov 30 2026): a retry moved to another date sits right
          // behind its own pickup — floor its start at the pickup window + 5 so
          // the ETA ladder cannot drag it hours later (a blank start made the
          // chain treat it as unanchored and it landed before another store's
          // pickup instead).
          const _nowD = new Date();
          const _nowHHMM = `${String(_nowD.getHours()).padStart(2, '0')}:${String(_nowD.getMinutes()).padStart(2, '0')}`;
          // OWNER 4-PATH RULE (Nov 30 2026):
          //  Path 1 (same day) -> start NOW.
          //  Paths 2-4 -> the first pickup for the SAME STORE on the target date
          //  +5; when the day has no pickup rows, the driver's default pickups for
          //  that date (the store's own weekday window); when neither exists,
          //  10:00 or now, whichever is later.
          const _tenOrNow = (_nowHHMM > '10:00') ? _nowHHMM : '10:00';
          let _retryFloorStart = _nowHHMM;
          if (_isNewDate) {
            _retryFloorStart = resolvePickupFloorStart({
              storeId: delivery.store_id,
              dayDeliveries: retryDateDeliveries,
              store: (typeof store !== 'undefined' ? store : null)
            }) || _tenOrNow;
          }
          retryTrace('6. start time floor chosen', {
            now: _nowHHMM,
            tenOrNow: _tenOrNow,
            floorStart: _retryFloorStart,
            path: _isNewDate ? 'Paths 2-4 (pickup +5)' : 'Path 1 (start now)',
          });
          // Tracking numbers follow the DESTINATION day's route, not today's.
          const retryTrackingNumber = getNextTrackingNumberInGroup(
            delivery.tracking_number,
            retryDateDeliveries.length ? retryDateDeliveries : allDeliveries,
            delivery.driver_id,
            _retryDay || _plannedRetryDay
          );
          const newRetryDelivery = await createDeliveryLocal({
            ...retryDraft,
            stop_id: generateUniqueSID(retryDateDeliveries),
            puid: _retryPuid,
            ampm_deliveries: delivery.ampm_deliveries,
            tracking_number: String(retryTrackingNumber),
            delivery_time_start: _retryFloorStart,
            delivery_time_eta: _retryFloorStart,
            delivery_time_end: null,
            _skipPickupCreation: true
          });
          const retryDeliveryId = newRetryDelivery?.id || newRetryDelivery?.data?.id || null;
          // OWNER FIX (Nov 30 2026): the object handed to the optimizer is built
          // from the CREATED record. It used to spread retryDraft, which carries
          // the FAILED stop's puid/stop_id — the engine then anchored the retry to
          // yesterday's pickup (PsY), could not find it on today's route and
          // parked the retry at the tail (stop_order 12, ETA 09:55) even though
          // the saved record pointed at bSu with a 09:05 start.
          const _retryCreatedSid = newRetryDelivery?.stop_id || newRetryDelivery?.data?.stop_id || null;
          retryTrace('7. retry record created', {
            retryDeliveryId,
            trackingNumber: retryTrackingNumber,
            start: _retryFloorStart,
            eta: _retryFloorStart,
            puid: _retryPuid,
            store_id: delivery.store_id,
            date: retryDate,
            createFailed: !retryDeliveryId,
          });
          const highestStopOrder = retryDateDeliveries.reduce((max, item) => Math.max(max, Number(item?.stop_order || 0)), 0);
          if (retryDeliveryId) {
            await updateDeliveryLocal(retryDeliveryId, { stop_order: highestStopOrder + 1, isNextDelivery: false }, { skipSmartRefresh: true });
            await base44.entities.Delivery.update(retryDeliveryId, { stop_order: highestStopOrder + 1, isNextDelivery: false }).catch(() => null);
          }
            // OWNER FIX (Nov 30 2026): the stamp was written INSIDE the COD
            // branch, so a retry of a no-COD stop (Rhonda, Nov 29) never got a
            // [Retried] note at all. It now always writes.
            // OWNER RULE (Nov 29 2026): clicking Retry also stamps the FAILED
            // original's driver notes — "[RETRIED] [Nov 29, 26]" — so the
            // failed-delivery list can tell retried apart from untouched.
            // OWNER RULE (Nov 29 2026): the stamp names the retry day —
            // "[Retried] From Today" or "[Retried] From Nov 30, 26".
            // OWNER RULE (Nov 30 2026): the stamp follows the DAY THE USER CHOSE in the
            // dialog — a Tomorrow choice must read "[Retried] Tomorrow" even if the
            // created record's date resolves to today.
            const _stampTarget = options?.targetDate === 'tomorrow'
              ? _retryTargetDate
              : (_retryDay || _plannedRetryDay || null);
            const _retriedLine = retriedStampText(delivery.delivery_date, _stampTarget);
            const _baseFailedNotes = String(delivery.delivery_notes || '').trim();
            const _retryNoteStamp = _baseFailedNotes.includes('[Retried]') ? _baseFailedNotes : (_baseFailedNotes ? `${_baseFailedNotes}\n${_retriedLine}` : _retriedLine);
            retryTrace('8. stamp text for the FAILED stop', {
              stampTarget: _stampTarget,
              stampLine: _retriedLine,
              willWrite: _retryNoteStamp !== String(delivery.delivery_notes || '').trim(),
            });
            if (_retryNoteStamp !== String(delivery.delivery_notes || '').trim()) {
              const _notePatch = { delivery_notes: _retryNoteStamp };
              updateDeliveryLocal(delivery.id, _notePatch, { skipSmartRefresh: true }).catch(() => null);
              base44.entities.Delivery.update(delivery.id, _notePatch).catch(() => null);
            }
          retryTrace('9. COD handling', {
            codRequired: Number(delivery.cod_total_amount_required) || 0,
            branch: (delivery.cod_total_amount_required || 0) > 0 ? 'stamp COD on original + retry' : 'skipped (no COD)',
          });
          if ((delivery.cod_total_amount_required || 0) > 0) {
            // Original becomes terminal on retry — reconciler removes its item.
            syncDeliverySquareCod(delivery.id, { status: 'failed' });
            // Retry delivery is active with a COD — reconciler creates its item.
            if (retryDeliveryId && !isPickup) syncDeliverySquareCod(retryDeliveryId, { status: 'in_transit', cod_total_amount_required: delivery.cod_total_amount_required, patient_name: patient?.full_name || delivery.patient_name || '', delivery_date: retryDate, store_id: delivery.store_id });
            // SQUARE BALANCES (owner rule, Oct 8 2026): the RETRY delivery now
            // carries this COD — stamp the ORIGINAL so the balances math never
            // deducts the same amount twice (original + retry both 'failed'/
            // 'in_transit' would double-count the amount off the card).
            // cod_retried_at excludes the original from the Uncollected lists
            // and from computePendingCodDeduction; cod_retry_delivery_id is the
            // audit trail to the retry that owns the COD now.
            // OWNER RULE (Nov 27 2026): "upon clicking the Retry button the COD
            // amount to collect for the Failed delivery is cleared after the
            // retry delivery is created." The retry now owns the COD, so the
            // failed original is cleared to 0 (its amount is kept on
            // cod_retried_amount for audit) — otherwise the failed card keeps
            // advertising money to collect that the retry is already carrying.
            // OWNER RULE (Nov 30 2026): Retry no longer clears the failed
            // delivery's COD amount to collect — the failed stop keeps its
            // amount (the COD pages dedupe the same patient+amount instead).
            const _retryStamp = {
              cod_retried_at: new Date().toISOString(),
              ...(retryDeliveryId ? { cod_retry_delivery_id: retryDeliveryId } : {}),
              cod_retried_amount: Number(delivery.cod_total_amount_required) || 0
            };
            updateDeliveryLocal(delivery.id, _retryStamp, { skipSmartRefresh: true }).catch(() => null);
            base44.entities.Delivery.update(delivery.id, _retryStamp).catch(() => null);
          }
          // EVERY RETRY LINKS ITS ORIGINAL (owner rule Dec 29 2026). The COD
          // stamp above is gated on a COD, so a non-COD failure kept no durable
          // trace of its retry (only the "[Retried] Today" note), and the
          // failed-deliveries list could not tell a retried failure from an
          // abandoned one. retried_at / retry_delivery_id are written for all.
          {
            const _linkStamp = {
              retried_at: new Date().toISOString(),
              ...(retryDeliveryId ? { retry_delivery_id: retryDeliveryId } : {})
            };
            updateDeliveryLocal(delivery.id, _linkStamp, { skipSmartRefresh: true }).catch(() => null);
            base44.entities.Delivery.update(delivery.id, _linkStamp).catch(() => null);
          }
          await ensureDriverOnline();
          // Run the route optimizer + polyline generator on the RETRY delivery's date (retryDate),
          // NOT the original delivery's date or the driver's selected date. buildRetryDelivery
          // may set retryDate to today (if before 9pm) or keep the original date — we must optimize
          // whichever date the retry delivery was actually assigned to.
          window.dispatchEvent(new CustomEvent('routeOptimizationStarted', { detail: { source: 'retry', driverId: delivery.driver_id, deliveryDate: retryDate } }));
          try {
            // OWNER RULE (Nov 30 2026): the destination day's route must be
            // re-optimized with the SAME rules the manual optimize FAB uses —
            // the whole route for that driver+date (pickups included), the
            // configured engine, windows/start-floor rules, and planned
            // polylines for a future day's pending stops. Passing the route
            // list (with the brand-new retry in it) also stops the coordinator
            // from optimizing a stale server snapshot that lacks the retry.
            // OWNER RULE (Dec 10 2026): a retried stop must never inherit the
            // next flag and must never be pinned behind a stale flag holder.
            // Step 1 of three: clear every truthy isNextDelivery for this driver
            // on the retry's date, so the engine is free to elect.
            const { swept: _sweptRetryFlags } = await sweepDriverNextFlags({
              driverId: delivery.driver_id,
              deliveryDate: retryDate,
              rows: retryDateDeliveries,
            }).catch(() => ({ swept: [] }));
            const _sweptRetryIds = new Set((_sweptRetryFlags || []).map((f) => String(f.id)));
            const _retryRouteDeliveries = [
              ...(retryDateDeliveries || []).filter((d) => d && d.id !== retryDeliveryId)
                .map((d) => (_sweptRetryIds.has(String(d.id)) ? { ...d, isNextDelivery: false } : d)),
              ...(retryDeliveryId ? [{
                ...retryDraft,
                id: retryDeliveryId,
                delivery_date: retryDate,
                status: 'in_transit',
                stop_order: highestStopOrder + 1,
                // created-record truth: the failed stop's puid/stop_id must not leak in
                puid: _retryPuid,
                stop_id: _retryCreatedSid || generateUniqueSID(retryDateDeliveries),
                tracking_number: String(retryTrackingNumber),
                delivery_time_start: _retryFloorStart,
                delivery_time_eta: _retryFloorStart,
                delivery_time_end: null,
                patient_id: delivery.patient_id,
              }] : [])
            ];
            retryTrace('10. route list handed to the optimizer', {
              date: retryDate,
              rows: _retryRouteDeliveries.length,
              retryStopId: retryDeliveryId,
              retryStopStart: _retryFloorStart,
              pickups: _retryRouteDeliveries.filter((d) => d && !d.patient_id).length,
              inHand: _retryRouteDeliveries.filter((d) => d && ['en_route', 'in_transit'].includes(String(d.status || ''))).length,
              pending: _retryRouteDeliveries.filter((d) => d && String(d.status || '') === 'pending').length,
            });
            retryTraceRoute('10b. route BEFORE optimize', _retryRouteDeliveries);
            const retryCoordResult = await performRouteOptimization({
              driverId: delivery.driver_id,
              deliveryDate: retryDate,
              deliveries: _retryRouteDeliveries,
              patients: patients || null,
              stores: stores || null,
              appUsers: appUsers || null,
              source: 'retry',
              bypassDriverStatus: true,
              preserveExistingOrder: false,
              // OWNER RULE (Dec 10 2026) step 2: optimize from where the driver
              // actually is now, not from the theoretical route origin.
              currentLocation: await readDriverLocation(delivery.driver_id),
              clearNextDeliveryLock: true,
              awaitServerWrite: true,
              forceRegenerate: false,
              // OWNER RULE (Nov 30 2026): the new retry is an ACTIVE stop — it
              // sequences with the current active stops only; pending stops
              // have no bearing on its position.
              sequenceActiveOnly: true,
              // A retry moved to another day is a FUTURE route: its pending
              // stops need planned polylines too, exactly like the manual FAB.
              includePendingPolylines: !!_isNewDate,
            });
            retryTrace('11. optimizer result', {
              success: retryCoordResult?.success,
              skipped: retryCoordResult?.skipped,
              reason: retryCoordResult?.reason,
              freshRows: Array.isArray(retryCoordResult?.freshDeliveries) ? retryCoordResult.freshDeliveries.length : 0,
              engine: retryCoordResult?.engine || retryCoordResult?.usedEngine || null,
            });
            if (Array.isArray(retryCoordResult?.freshDeliveries) && retryCoordResult.freshDeliveries.length) {
              retryTraceRoute('11b. route AFTER optimize', retryCoordResult.freshDeliveries);
              const _mine = retryCoordResult.freshDeliveries.find((d) => String(d?.id) === String(retryDeliveryId));
              retryTrace('11c. THE RETRY STOP after optimize', retryRowSummary(_mine));
            }
            if (retryCoordResult?.success && Array.isArray(retryCoordResult.freshDeliveries) && retryCoordResult.freshDeliveries.length > 0) {
              updateDeliveriesLocally(retryCoordResult.freshDeliveries, false);
            }
            // OWNER RULE (Dec 10 2026) step 3: the FIRST INCOMPLETE stop in the
            // finished order owns the next flag.
            try {
              const _electRows = (Array.isArray(retryCoordResult?.freshDeliveries) && retryCoordResult.freshDeliveries.length)
                ? retryCoordResult.freshDeliveries
                : await readDriverRouteForElect(delivery.driver_id, retryDate);
              const _electResult = await electFirstIncompleteNext({ driverId: delivery.driver_id, deliveryDate: retryDate, rows: _electRows });
              // OWNER RULE (Dec 11 2026): "the stop that was next should have its
              // deviation points if any transferred to whichever stop becomes next
              // after the route optimization is done when a return, retry or
              // restart is created." The detours the driver actually drove belong
              // to the CURRENT leg, so they follow the flag off the stop that used
              // to own it. Non-blocking: a retry must never fail on this.
              try {
                const _prevRetryNext = (Array.isArray(_sweptRetryFlags) && _sweptRetryFlags.length) ? _sweptRetryFlags[0] : null;
                if (_prevRetryNext && _electResult?.nextStopId && String(_electResult.nextStopId) !== String(_prevRetryNext.id)) {
                  const { transferDeviationsToNext } = await import('@/components/utils/deviationTransferOnDelete');
                  const _xfer = await transferDeviationsToNext({
                    fromStop: _prevRetryNext,
                    driverId: delivery.driver_id,
                    deliveryDate: retryDate,
                    freshDeliveries: _electRows,
                    deliveries: _electRows,
                    currentLocation: await readDriverLocation(delivery.driver_id),
                    source: 'retry',
                    clearSource: true,
                  });
                  if (_xfer?.transferred) {
                    console.log(`[Retry] moved ${_xfer.transferred} deviation point(s) from ${_prevRetryNext.id} to ${_xfer.targetId}`);
                  }
                }
              } catch (_xferErr) {
                console.warn('[Retry] deviation transfer skipped:', _xferErr?.message || _xferErr);
              }
            } catch (_electErr) {
              console.warn('[Retry] next-flag election failed:', _electErr?.message || _electErr);
            }
            // The KITT bar is scoped to the date on screen, so a future-day run
            // is invisible there — tell the user it happened.
            if (_isNewDate && retryCoordResult?.success && !retryCoordResult?.skipped) {
              toast.success(`Route re-optimized for ${_retryDay}`);
            }
            window.dispatchEvent(new CustomEvent('deliveriesUpdated', { detail: { triggeredBy: 'retryOptimized', driverId: delivery.driver_id, deliveryDate: retryDate, alreadyOptimized: true, preserveLocalState: true, freshDeliveries: retryCoordResult?.freshDeliveries } }));
          } catch (retryOptErr) {
            console.warn('⚠️ [Retry] Route optimization failed:', retryOptErr?.message || retryOptErr);
            retryTrace('!! OPTIMIZE THREW', { message: retryOptErr?.message || String(retryOptErr) });
          } finally {
            window.dispatchEvent(new CustomEvent('routeOptimizationComplete', { detail: { source: 'retry', driverId: delivery.driver_id, deliveryDate: retryDate } }));
          }
          if (userHasRole(currentUser, 'driver')) await notifyDriverRetry({ driver: currentUser, patientName: isPickup ? `${store?.name || 'Store'} Pickup` : displayName, delivery, store, appUsers });
          dispatchStopCardActionCollapse();
        });
      } finally {
        resumeOfflineSync('delivery_actions');
        resetActionLocks(true);
      }
    });
    retryTrace('LOCK RESULT', lockResult);
    if (lockResult?.skipped) {
      retryTrace('!! RETRY ABORTED — delivery action lock skipped (another action is running)');
      return;
    }
    retryTrace('16. retry flow finished');
  }, [allDeliveries, appUsers, blockCardToggle, delivery, displayName, ensureDriverOnline, forceRefreshDriverDeliveries, isPickup, patient?.full_name, patients, resetActionLocks, setIsProcessingBackground, setIsRetrying, store, stores, updateDeliveriesLocally, userHasRole, currentUser]);

  const restartCurrentDelivery = useCallback(async () => {
    const lockResult = await runWithDeliveryActionLock('restart_delivery', async () => {
      pauseOfflineSync('delivery_actions');
      fabControlEvents.deactivateFAB();
      setIsRestarting(true);
      setIsEntityUpdating(true);
      setIsProcessingBackground(true);
      try {
        await withPausedDriverLocationPoller(async () => {
          await collapseDriverStopCards();
          await new Promise((resolve) => setTimeout(resolve, 100));

          // ── FRESH SERVER FETCH (Robert, Sep 4 2026) ─────────────────────────
          // Restart is a DIRECT user action and is allowed to flip a terminal
          // status back to in_transit/en_route — but it must start from the
          // server's truth, not a possibly-stale IDB snapshot (another device
          // may have completed/restarted this stop moments ago). Pull the
          // record first; on failure fall back to the local copy (restart
          // still proceeds — it is user-initiated).
          let restartDelivery = delivery;
          try {
            const freshRec = await base44.entities.Delivery.get(delivery.id);
            if (freshRec?.id) restartDelivery = { ...delivery, ...freshRec };
          } catch (_) {}

          const driverDeliveries = allDeliveries.filter((d) => d && d.driver_id === delivery.driver_id && d.delivery_date === delivery.delivery_date);
          const isInterStoreStop = !!(restartDelivery._interstore_source_id || restartDelivery._interstore_dest_id);
          // SHARED RULE (restartStatusForDelivery): only a real store pickup is
          // en_route; an inter-store stop (no patient_id) is in_transit. The old
          // inline test wrote 'en_route' for ISD/ISP restarts, leaving the stop in
          // a status its own Start path never produces.
          const newStatus = restartStatusForDelivery(restartDelivery);
          // ── OWNER DIRECTIVE (Oct 15 2026): MINIMAL restart for the MOST RECENT
          // finished stop (applies to regular AND retro timing). When the driver
          // restarts the stop they just finished, the route order, legs, and
          // remaining ETAs are all still correct — all that is needed is: clear
          // actual_delivery_time, flip status back to in_transit/en_route, and
          // make the restarted stop the ONLY isNextDelivery=true for the driver.
          // No route reorder, NO optimizer run (the next_delivery_sync full
          // optimization — server re-fetch, HERE sequencing, stop_order writeBatch,
          // polyline regen — is what made restarts heavy), no ETA rewrites.
          // Restarting an OLDER finished stop keeps the existing full path.
          const _finishTimeOf = (d) => {
            try { return d?.actual_delivery_time ? new Date(d.actual_delivery_time).getTime() : 0; } catch (_) { return 0; }
          };
          const _isMostRecentFinished = !driverDeliveries.some((d) =>
            d && d.id !== delivery.id && FINISHED_STATUSES.includes(d.status) &&
            _finishTimeOf(d) > _finishTimeOf(restartDelivery));
          let restartedRouteDeliveries;
          if (_isMostRecentFinished) {
            restartedRouteDeliveries = driverDeliveries.map((item) => {
              if (!item) return item;
              if (item.id === delivery.id) {
                // OWNER REPORT (Dec 16 2026): restarting a finished stop left its
                // arrival time on the record, so the card still looked arrived. A
                // restart clears BOTH the arrival and the completion time.
                return { ...item, status: newStatus, isNextDelivery: true, arrival_time: null, actual_delivery_time: null, delivery_notes: '', finished_leg_encoded_polyline: null, travel_dist: 0, PolylineUpdated: false };
              }
              if (item.isNextDelivery) return { ...item, isNextDelivery: false };
              return item; // untouched — the diff writer produces zero updates for it
            });
          } else {
            restartedRouteDeliveries = reorderActiveRouteLocally(driverDeliveries.map((item) => item?.id === delivery.id ? { ...item, status: newStatus, isNextDelivery: true, arrival_time: null, actual_delivery_time: null, delivery_notes: '', finished_leg_encoded_polyline: null, travel_dist: 0, PolylineUpdated: false } : { ...item, isNextDelivery: false }), delivery.id);
          }
          // Merge any fresh server fields into the restarted record before it
          // is persisted/broadcast (patient name, windows, polylines etc).
          if (restartDelivery !== delivery) {
            const _idx = restartedRouteDeliveries.findIndex((r) => r?.id === delivery.id);
            if (_idx !== -1) restartedRouteDeliveries[_idx] = { ...restartDelivery, ...restartedRouteDeliveries[_idx] };
          }
          // CRITICAL: Arm completionLockout field locks BEFORE any state/IDB/echo
          // merges run. Without an active lock, applyRealtimeMergeWithLockout falls
          // through to the GLOBAL terminal-stickiness guard, which vets the restart's
          // OWN optimistic write as a "stale payload resurrecting a just-terminal stop"
          // and forces status back to completed + isNextDelivery=false. The restart
          // then runs through every process (notifications, optimization, collapse)
          // while the record never flips — the "restart button not working" bug.
          // With the lock armed, the per-field rules use the expected values below
          // and the optimistic write plus its echoes pass through cleanly.
          lockDeliveryFields(delivery.id, ['status', 'isNextDelivery'], 60000, {
            status: newStatus,
            isNextDelivery: true,
          });
          const _prevFlagStop = restartedRouteDeliveries.find((item) =>
            item && item.id !== delivery.id && item.isNextDelivery === false &&
            (driverDeliveries.find((routeItem) => routeItem?.id === item.id)?.isNextDelivery || false) === true
          );
          if (_prevFlagStop?.id) {
            lockDeliveryFields(_prevFlagStop.id, ['isNextDelivery'], 60000, { isNextDelivery: false });
          }
          // OWNER RULE (Dec 11 2026): a restart moves the flag to the restarted
          // stop, so the stop that held it hands over the detours the driver
          // actually drove. Non-blocking: a restart must never fail on this.
          if (_prevFlagStop?.id && (Array.isArray(_prevFlagStop.deviation_waypoints) ? _prevFlagStop.deviation_waypoints.length : 0) > 0) {
            try {
              const { transferDeviationsToNext } = await import('@/components/utils/deviationTransferOnDelete');
              const _xfer = await transferDeviationsToNext({
                fromStop: _prevFlagStop,
                driverId: delivery.driver_id,
                deliveryDate: delivery.delivery_date,
                freshDeliveries: restartedRouteDeliveries,
                deliveries: restartedRouteDeliveries,
                currentLocation: await readDriverLocation(delivery.driver_id).catch(() => null),
                source: 'restart',
                clearSource: true,
              });
              if (_xfer?.transferred) {
                console.log(`[Restart] moved ${_xfer.transferred} deviation point(s) from ${_prevFlagStop.id} to ${_xfer.targetId}`);
              }
            } catch (_xferErr) {
              console.warn('[Restart] deviation transfer skipped:', _xferErr?.message || _xferErr);
            }
          }

          const _restartServerWrites = [];
          await Promise.all(restartedRouteDeliveries.filter((item) => item && (item.id === delivery.id || item.isNextDelivery === false)).map((item) => {
            const existingRouteItem = driverDeliveries.find((routeItem) => routeItem?.id === item.id);
            if (!existingRouteItem) return Promise.resolve(null);
            const updates = {};
            if (existingRouteItem.status !== item.status) updates.status = item.status;
            if ((existingRouteItem.isNextDelivery || false) !== (item.isNextDelivery || false)) updates.isNextDelivery = item.isNextDelivery || false;
            if ((existingRouteItem.actual_delivery_time || null) !== (item.actual_delivery_time || null)) updates.actual_delivery_time = item.actual_delivery_time ?? null;
            // OWNER REPORT (Dec 16 2026): clear the arrival time on a restart too.
            if ((existingRouteItem.arrival_time || null) !== (item.arrival_time || null)) updates.arrival_time = item.arrival_time ?? null;
            if ((existingRouteItem.delivery_notes || '') !== (item.delivery_notes || '')) updates.delivery_notes = item.delivery_notes || '';
            if ((existingRouteItem.finished_leg_encoded_polyline || null) !== (item.finished_leg_encoded_polyline || null)) updates.finished_leg_encoded_polyline = item.finished_leg_encoded_polyline || null;
            if ((existingRouteItem.PolylineUpdated || false) !== (item.PolylineUpdated || false)) updates.PolylineUpdated = item.PolylineUpdated || false;
            if (Object.keys(updates).length === 0) return Promise.resolve(null);
            // CRITICAL: AWAIT the direct server write for the restarted stop and the
            // previously-flagged stop. optimizeRouteAndApplyNextDelivery (below)
            // re-fetches the driver+date set from the SERVER and bulkSaves that array
            // over IDB/state via syncNextDeliveryFlagsLocally — with a fire-and-forget
            // write still mid-commit, the filter returns the pre-restart completed
            // record and reverts the restart seconds after it ran. (updateDeliveryLocal
            // queues its own full-record write in the background — that stays as is.)
            if (item.id === delivery.id || existingRouteItem.isNextDelivery) {
              _restartServerWrites.push(
                base44.entities.Delivery.update(item.id, updates).catch((err) => {
                  console.warn('⚠️ [Restart] Server write failed (continuing optimistically):', err?.message || err);
                  return null;
                })
              );
            }
            return updateDeliveryLocal(item.id, updates, { skipSmartRefresh: true });
          }));
          await Promise.all(_restartServerWrites);

          // OWNER DIRECTIVE (Nov 5 2026): restarting a stop for TODAY while the
          // driver is off duty must clear the clock-out time on the final
          // activity leg — the route is live again, so the day cannot stay
          // closed. Fire-and-forget: a duty-record failure must never block or
          // fail the restart itself. Applies to a driver restarting their own
          // stop AND an administrator restarting it for them, because it acts
          // on the delivery's driver, not the current user.
          reopenDutyOnRestart({ driverId: delivery.driver_id, deliveryDate: delivery.delivery_date })
            .catch((err) => console.warn('[Restart] Duty reopen skipped:', err?.message || err));

          if (updateDeliveriesLocally) {
            const restartedMap = new Map(restartedRouteDeliveries.filter(Boolean).map((d) => [d.id, d]));
            const updatedDeliveries = allDeliveries.map((d) => {
              if (!d || d.driver_id !== delivery.driver_id || d.delivery_date !== delivery.delivery_date) return d;
              if (restartedMap.has(d.id)) return restartedMap.get(d.id);
              if (d.id !== delivery.id && d.isNextDelivery) return { ...d, isNextDelivery: false };
              return d;
            });
            updateDeliveriesLocally(updatedDeliveries, true);
          }

          if ((delivery.cod_total_amount_required || 0) > 0 && !isPickup) syncDeliverySquareCod(delivery.id);

          // OWNER DIRECTIVE (Oct 15 2026): the restart path MUST recalculate
          // ETAs too. After a restart the acted stop is active again as the
          // only isNextDelivery — its ETA (and the stops after it) must chain
          // from the MOST RECENT FINISHED stop's actual_delivery_time via the
          // ETA calculator, not keep the stale ETA from before its completion
          // (owner report: restarted stop kept a stale 14:39). Applies to the
          // minimal (most-recent) path AND the full path — the optimizer may
          // skip when nothing else changed, but the ETA chain anchor changed.
          // Retro timing (after 21:00 / past-due) skips the window-floor clamp.
          try {
            const { computeCascadeEtas, parseAnchorToMinutes } = await import('../utils/etaCascadeUtil');
            const { shouldUseRegularTiming } = await import('../utils/timeRoundingHelper');
            const _nowRs = new Date();
            const _todayRs = `${_nowRs.getFullYear()}-${String(_nowRs.getMonth() + 1).padStart(2, '0')}-${String(_nowRs.getDate()).padStart(2, '0')}`;
            const _timeRs = `${String(_nowRs.getHours()).padStart(2, '0')}:${String(_nowRs.getMinutes()).padStart(2, '0')}`;
            const _retroRs = !shouldUseRegularTiming({ deliveryDate: delivery.delivery_date, todayDateString: _todayRs, currentTimeString: _timeRs });
            // Anchor: latest finished stop's actual_delivery_time (excluding the restarted one).
            const _finishedRs = driverDeliveries.filter((d) =>
              d && d.id !== delivery.id && FINISHED_STATUSES.includes(d.status) && d.actual_delivery_time);
            let _anchorMinRs = parseAnchorToMinutes(_timeRs);
            if (_finishedRs.length > 0) {
              const _latest = _finishedRs.reduce((a, b) =>
                (new Date(b.actual_delivery_time).getTime() || 0) > (new Date(a.actual_delivery_time).getTime() || 0) ? b : a);
              const _parsed = parseAnchorToMinutes(_latest.actual_delivery_time);
              if (_parsed != null) _anchorMinRs = _parsed;
            }
            // Stops to recascade: the restarted stop + the later incomplete stops
            // (by stop_order) — earlier stops are untouched (owner rule).
            const _actedOrderRs = Number(restartDelivery?.stop_order) || Number(delivery?.stop_order) || 0;
            const _incompleteRs = restartedRouteDeliveries.filter((d) =>
              d && d.id !== delivery.id && !FINISHED_STATUSES.includes(d.status) &&
              (Number(d.stop_order) || 0) >= _actedOrderRs
            ).sort((a, b) => (Number(a.stop_order) || 0) - (Number(b.stop_order) || 0));
            const _restartedRec = restartedRouteDeliveries.find((d) => d?.id === delivery.id);
            const _cascadeStops = _restartedRec ? [_restartedRec, ..._incompleteRs] : _incompleteRs;
            const _etaUpdates = computeCascadeEtas({
              anchorMinutes: _anchorMinRs,
              stops: _cascadeStops,
              skipWindowFloor: _retroRs === true,
            });
            if (_etaUpdates.length > 0) {
              const { offlineDB: _rsEtaDB } = await import('../utils/offlineDatabase');
              const _etaRecords = _cascadeStops.map((stop) => {
                const u = _etaUpdates.find((x) => x.id === stop.id);
                return u ? { ...stop, delivery_time_eta: u.delivery_time_eta } : stop;
              });
              await _rsEtaDB.bulkSave(_rsEtaDB.STORES.DELIVERIES, _etaRecords).catch(() => {});
              for (const u of _etaUpdates) {
                if (!window.__localDeliveryWrites) window.__localDeliveryWrites = new Map();
                window.__localDeliveryWrites.set(u.id, Date.now() + 90 * 1000);
              }
              updateDeliveriesLocally?.(_etaRecords, false);
              const { commitDeliveryUpdatesSilently, fireRouteCommitMarker } = await import('../utils/routeCommitMarker');
              const _rsCommitted = await commitDeliveryUpdatesSilently(
                _etaUpdates.map((u) => ({ id: u.id, data: { delivery_time_eta: u.delivery_time_eta } }))
              );
              await fireRouteCommitMarker(delivery.id, _rsCommitted);
            }
          } catch (_rsEtaErr) {
            console.warn('⚠️ [Restart] ETA recascade failed:', _rsEtaErr?.message || _rsEtaErr);
          }

          // Robert's rule (2026-09-03): restarting a stop must put the stop's
          // driver On Duty if they were Off Duty / On Break — including when an
          // admin/owner restarts the stop on the driver's behalf (targetUserId path).
          ensureDriverOnline({ allowAdminToggleForDriver: true }).catch(() => {});

          let restartOptimizeData = null;
          // OWNER DIRECTIVE (Oct 15 2026): skip the optimizer entirely for a
          // most-recent-finished restart — flag + status writes above are the
          // whole action; legs, stop_order, and ETAs are already correct.
          // INTER-STORE RESTART (owner report Nov 20 2026): never hand an inter-store
          // restart to the optimizer. The engine's next-stop rules deliberately
          // prefer a NON-inter-store stop, so the run took the flag straight back
          // off the ISD we just restarted and pointed it at a patient stop further
          // down the route - the stop came back "restarted" but could not be acted
          // on. Order, legs and ETAs are already correct for a restart, so the
          // minimal path (status + flag write, done above) is the whole action.
          if (!_isMostRecentFinished && !isInterStoreStop) {
            try {
              const optimizationResult = await optimizeRouteAndApplyNextDelivery({ driverId: delivery.driver_id, deliveryDate: delivery.delivery_date, updateDeliveryLocal, updateDeliveriesLocally, forceRefreshDriverDeliveries, shouldRegeneratePolylines: false, fallbackNextDeliveryId: delivery.id, runOptimization: true });
              restartOptimizeData = optimizationResult?.optimizeData || null;
            } catch {}
          }

          if (restartOptimizeData?.success && Array.isArray(restartOptimizeData.optimizedRoute) && restartOptimizeData.optimizedRoute.length > 0) {
            window.dispatchEvent(new CustomEvent('etaUpdated', { detail: { driverId: delivery.driver_id, updates: restartOptimizeData.optimizedRoute.map((stop) => ({ deliveryId: stop.deliveryId || stop.delivery_id, newEta: stop.newETA || stop.eta })).filter((stop) => stop.deliveryId && stop.newEta) } }));
          }

          window.dispatchEvent(new CustomEvent('deliveriesUpdated', { detail: { triggeredBy: 'restart', driverId: delivery.driver_id, deliveryDate: delivery.delivery_date, preserveLocalState: true, suppressFabIfPhase1: true } }));
          window.dispatchEvent(new CustomEvent('deliveryStatusChanged', { detail: { triggeredBy: 'restart', driverId: delivery.driver_id, deliveryDate: delivery.delivery_date, maxStops: 5 } }));
          if (userHasRole(currentUser, 'driver')) await notifyDriverRetry({ driver: currentUser, patientName: isPickup ? `${store?.name || 'Store'} Pickup` : displayName, delivery, store, appUsers });
          dispatchStopCardActionCollapse();
        });
      } finally {
        resumeOfflineSync('delivery_actions');
        resetActionLocks(true);
      }
    });
    if (lockResult?.skipped) return;
  }, [allDeliveries, appUsers, collapseDriverStopCards, currentUser, delivery, displayName, forceRefreshDriverDeliveries, isPickup, patient?.full_name, resetActionLocks, setIsEntityUpdating, setIsProcessingBackground, setIsRestarting, store, updateDeliveriesLocally, userHasRole]);

  const handleStartAction = useCallback(async (e) => {
    e?.preventDefault?.();
    e?.stopPropagation?.();
    if (isCurrentCardStartLocked || isProcessingBackground || isCompleting || isFailing || isRetrying || isRestarting) return;
    if (isGlobalStartLocked && !isStarting) return;

    startTapLockRef.current = true;
    setIsStarting(true);
    setIsEntityUpdating(true);
    setIsProcessingBackground(true);
    fabControlEvents.deactivateFAB();

    const { driverLocationPoller } = await import('../utils/driverLocationPoller');
    driverLocationPoller.pause();
    smartRefreshManager.pause();
    backgroundSyncManager.pause();
    pauseRealtimeSync();

    const lockResult = await runWithDeliveryActionLock(START_ACTION_NAME, async () => {
      if (!delivery?.id || !delivery?.driver_id || !delivery?.delivery_date) {
        resetActionLocks(true);
        return;
      }

      // ── Cycling marker fast path ─────────────────────────────────────────────
      // Cycling markers (Start/End waypoints) only need:
      //   1. isNextDelivery set on this stop, cleared on all others
      //   2. Background route optimization
      // Nothing else — no status change, no delivery_time_start, no patient activation,
      // no notifications, no handleStartDelivery backend call.
      // Writing status='en_route' to a cycling marker crashes the app because cycling
      // markers only support in_transit/completed/pending transitions.
      if (delivery.is_cycling_marker) {
        // ONE silent commit replaces the per-stop user-scoped writes below
        // (Accept All pattern, Oct 13 2026): service-role writes emit NO WS
        // events. The single route_commit marker fires in the background
        // optimizer tail after the writeBatch lands.
        const _cyclingSilentUpdates = [];
        pauseOfflineSync('delivery_actions');
        try {
          const { offlineDB } = await import('../utils/offlineDatabase');
          const routeDeliveries = getDriverRouteDeliveries(allDeliveries, delivery);

          // ── OWNER DIRECTIVE (Sep 29 2026): cycling END marker start ──────
          // When the driver starts the cycling route END marker, the cycling
          // phase is over — every remaining stop on the route still tagged
          // transport_mode='cycling' must be flipped to 'driving' BEFORE the
          // route optimizer runs, so the post-cycling legs route as driving
          // legs (no bicycle polyline/routing for the remaining stops).
          // Applies to ALL unfinished, non-marker stops (pending included —
          // pending stops joining the route later must not stay cycling).
          let optimizationDeliveries = allDeliveries;
          // OWNER CHANGE (Nov 5 2026): Start on the cycling END marker must put
          // every still-active cycling stop back into driving mode BEFORE the
          // route optimizer runs, so the remaining stops are sequenced and
          // polylined as driving legs instead of bicycle ones. Hardened here:
          //  • the end marker is also recognised as the LAST unfinished marker on
          //    the route, so a marker whose notes/transport_mode no longer say
          //    'end' still triggers the switch;
          //  • every flip is verified with a read-back and retried once, so a
          //    swallowed write cannot leave a cycling stop stranded in the
          //    driving phase.
          const _cycMarkerInfo = getCyclingMarkerDisplayInfo(delivery);
          let _isCyclingEndStart = _cycMarkerInfo.isCyclingEnd;
          if (!_isCyclingEndStart && _cycMarkerInfo.isCyclingMarker) {
            const _finishedForMarkerCheck = new Set(FINISHED_STATUSES);
            const _laterUnfinishedMarkers = routeDeliveries.filter((d) =>
              d && d.id !== delivery.id && d.is_cycling_marker
              && !_finishedForMarkerCheck.has(String(d.status || '').toLowerCase())
            );
            _isCyclingEndStart = _laterUnfinishedMarkers.length === 0;
          }
          if (_isCyclingEndStart) {
            const finishedSetForCycling = new Set(FINISHED_STATUSES);
            const remainingCyclingStops = routeDeliveries.filter((d) =>
              d &&
              !d.is_cycling_marker &&
              !finishedSetForCycling.has(d.status) &&
              String(d.transport_mode || '').toLowerCase() === 'cycling'
            );
            if (remainingCyclingStops.length > 0) {
              const convertedCyclingStops = remainingCyclingStops.map((d) => ({ ...d, transport_mode: 'driving' }));
              await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, convertedCyclingStops);
              updateDeliveriesLocally?.(convertedCyclingStops, false);
              _cyclingSilentUpdates.push(...convertedCyclingStops.map((item) => ({ id: item.id, data: { transport_mode: 'driving' } })));
              // Verification read-back: confirm the flips actually landed before
              // the optimizer reads the route. One retry, then report.
              let _stillCycling = [];
              try {
                for (const _c of convertedCyclingStops) {
                  const _row = await offlineDB.getById(offlineDB.STORES.DELIVERIES, _c.id).catch(() => null);
                  if (_row && String(_row.transport_mode || '').toLowerCase() === 'cycling') _stillCycling.push(_c);
                }
                if (_stillCycling.length > 0) {
                  await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, _stillCycling.map((d) => ({ ...d, transport_mode: 'driving' })));
                  updateDeliveriesLocally?.(_stillCycling.map((d) => ({ ...d, transport_mode: 'driving' })), false);
                  _stillCycling = [];
                  for (const _c of convertedCyclingStops) {
                    const _row = await offlineDB.getById(offlineDB.STORES.DELIVERIES, _c.id).catch(() => null);
                    if (_row && String(_row.transport_mode || '').toLowerCase() === 'cycling') _stillCycling.push(_c);
                  }
                }
              } catch (_cycVerifyErr) {
                console.warn('[start_button] cycling->driving verification skipped:', _cycVerifyErr?.message || _cycVerifyErr);
              }
              if (_stillCycling.length > 0) {
                console.warn(`[start_button] ${_stillCycling.length} stop(s) still cycling after the switch — optimizer runs with the corrected in-memory copy anyway`);
              }
              const convertedIds = new Set(convertedCyclingStops.map((d) => d.id));
              optimizationDeliveries = allDeliveries.map((d) =>
                convertedIds.has(d?.id) ? { ...d, transport_mode: 'driving' } : d
              );
              toast.info(`${convertedCyclingStops.length} cycling stop${convertedCyclingStops.length > 1 ? 's' : ''} switched to driving`);
            }
          }

          // 1. Update isNextDelivery locally
          const updatedDeliveries = routeDeliveries.map((d) => ({
            ...d,
            isNextDelivery: d.id === delivery.id,
          }));
          const changed = updatedDeliveries.filter((item) => {
            const existing = routeDeliveries.find((r) => r?.id === item.id);
            return existing && existing.isNextDelivery !== item.isNextDelivery;
          });
          if (changed.length > 0) {
            await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, changed);
            updateDeliveriesLocally?.(changed, false);
            // Lock isNextDelivery on cycling marker to prevent WS reversion
            for (const item of changed) {
              lockDeliveryFields(item.id, ['isNextDelivery', 'stop_order'], 60000, {
                isNextDelivery: item.isNextDelivery,
              });
            }
            _cyclingSilentUpdates.push(...changed.map((item) => ({ id: item.id, data: { isNextDelivery: item.isNextDelivery } })));

          // ── OWNER DIRECTIVE (Dec 14 2026): "it's the actual cycling markers
          // when accepted that get the current time plus 5 minutes or at the time
          // of acceptance." The loop's non-cycling stops are anchored to this
          // marker's start + 5 (utils/cyclingAcceptAnchor.js), so the marker MUST
          // carry a fresh stamp at acceptance — a stale plan time left the whole
          // loop queued behind a start from hours ago. This replaces the old
          // fast-path rule of never writing delivery_time_start on a marker.
          try {
            const _mkNowPlus5 = new Date(Date.now() + 5 * 60000);
            const _pad2 = (n) => String(n).padStart(2, '0');
            const _markerStartStr = `${_pad2(_mkNowPlus5.getHours())}:${_pad2(_mkNowPlus5.getMinutes())}`;
            if (delivery.delivery_time_start !== _markerStartStr) {
              const _markerRow = {
                ...delivery,
                delivery_time_start: _markerStartStr,
                delivery_time_eta: _markerStartStr,
                updated_date: new Date().toISOString(),
              };
              await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, [_markerRow]);
              updateDeliveriesLocally?.([_markerRow], false);
              _cyclingSilentUpdates.push({
                id: delivery.id,
                data: { delivery_time_start: _markerStartStr, delivery_time_eta: _markerStartStr },
              });
              console.log(`[CyclingMarker] start stamped at accept + 5: ${_markerStartStr} (${delivery.delivery_notes || 'marker'})`);
            }
          } catch (_mkErr) {
            console.warn('[CyclingMarker] failed to stamp marker start:', _mkErr?.message || _mkErr);
          }
          }

          // persistToBackend:false — its per-stop user-scoped writes would
          // broadcast per stop; the returned flag changes join the silent batch.
          const _cyclingCenterResult = await setAndCenterNextDelivery({ driverDeliveries: updatedDeliveries, targetDeliveryId: delivery.id, updateDeliveryLocal, updateDeliveriesLocally, driverId: delivery.driver_id, deliveryDate: delivery.delivery_date, skipBackgroundSync: true, persistToBackend: false });
          for (const _cd of (_cyclingCenterResult?.changedDeliveries || [])) {
            if (_cd?.id) _cyclingSilentUpdates.push({ id: _cd.id, data: { isNextDelivery: !!_cd.isNextDelivery, travel_dist: _cd.travel_dist } });
          }
          // Fire the ONE silent commit (no WS events). The optimizer tail below
          // awaits this promise before sending the single marker broadcast.
          const _cyclingFlagsCommitPromise = commitDeliveryUpdatesSilently(_cyclingSilentUpdates).catch(() => 0);
          window.dispatchEvent(new CustomEvent('centerStopCard', { detail: { deliveryId: delivery.id } }));
          window.dispatchEvent(new CustomEvent('deliveriesUpdated', { detail: { triggeredBy: 'start', driverId: delivery.driver_id, deliveryDate: delivery.delivery_date, preserveLocalState: true, freshDeliveries: changed } }));

          resumeOfflineSync('delivery_actions');
          driverLocationPoller.resume();
          smartRefreshManager.resume();
          backgroundSyncManager.resume();
          resumeRealtimeSync();
          resetActionLocks(true);
          fabControlEvents.reactivatePhaseTwoIfAvailable();
          // Same completionFabRelock dispatch for cycling marker start path
          const _cyclingPhase = window.__currentMapViewPhase || 1;
          if (_cyclingPhase === 2 || _cyclingPhase === 3) {
            setTimeout(() => {
              window.dispatchEvent(new CustomEvent('completionFabRelock', {
                detail: { phase: _cyclingPhase, driverId: delivery.driver_id, deliveryDate: delivery.delivery_date }
              }));
            }, 300);
          }

          // 2. Background route optimization only
          window.dispatchEvent(new CustomEvent('routeOptimizationStarted', { detail: { source: 'start_button', driverId: delivery.driver_id, deliveryDate: delivery.delivery_date } }));
          Promise.resolve().then(async () => {
            smartRefreshManager.pause();
            backgroundSyncManager.pause();
            pauseRealtimeSync();
            pauseOfflineSync('delivery_actions');
            pauseOfflineMutations();
            try {
              const _cycCoord = await performRouteOptimization({
                driverId: delivery.driver_id,
                deliveryDate: delivery.delivery_date,
                deliveries: optimizationDeliveries,
                patients,
                stores,
                appUsers,
                source: 'start_button',
                bypassDriverStatus: true,
                // Caller commits the writeBatch silently + ONE marker broadcast
                // (Accept All pattern, Oct 13 2026) instead of the coordinator's
                // non-silent commit firing one WS event per stop.
                skipServerWrite: true,
                awaitServerWrite: true,
              }).catch(() => null);
              const _cycBatch = Array.isArray(_cycCoord?.optimizeData?.writeBatch) ? _cycCoord.optimizeData.writeBatch : [];
              const _cycFlagsCommitted = await _cyclingFlagsCommitPromise;
              const _cycBatchCommitted = await commitDeliveryUpdatesSilently(_cycBatch);
              if (_cycBatch.length > 0 || _cyclingSilentUpdates.length > 0) {
                await fireRouteCommitMarker(delivery.id, _cycFlagsCommitted + _cycBatchCommitted);
              }
            } finally {
              resumeOfflineSync('delivery_actions');
              resumeOfflineMutations();
              smartRefreshManager.resume();
              backgroundSyncManager.resume();
              resumeRealtimeSync();
            }
            window.dispatchEvent(new CustomEvent('routeOptimizationComplete', { detail: { source: 'start_button', driverId: delivery.driver_id, deliveryDate: delivery.delivery_date } }));
          });
        } catch (error) {
          toast.error(`Failed to start: ${error.message}`);
          resumeOfflineSync('delivery_actions');
          driverLocationPoller.resume();
          smartRefreshManager.resume();
          backgroundSyncManager.resume();
          resumeRealtimeSync();
          resetActionLocks(true);
        }
        return; // exit lock
      }
      // ── End cycling marker fast path ─────────────────────────────────────────

      pauseOfflineSync('delivery_actions');
      try {
        const now = new Date();
        // OWNER FIX (Nov 5 2026): a start time is the real clock rounded UP to
        // the next 5-minute mark — never a future ETA or a now+5 projection.
        const currentLocalTime = currentStartTimeString(now.getTime());
        const isValidObjectId = (value) => typeof value === 'string' && /^[a-f0-9]{24}$/i.test(value);
        if (!isValidObjectId(delivery.id) || !isValidObjectId(delivery.driver_id)) throw new Error('This stop is still syncing. Please try again in a moment.');

        const routeDeliveries = getDriverRouteDeliveries(allDeliveries, delivery);
        await collapseDriverStopCards();

        const finishedStatuses = new Set(FINISHED_STATUSES);
        const isInterStoreStart = !!(delivery._interstore_source_id || delivery._interstore_dest_id);
        const expectedStartStatus = (isPickup && !isInterStoreStart) ? 'en_route' : 'in_transit';

        // OWNER GUARD (Oct 22 2026): Start = a FRESH leg. Deviation waypoints
        // ride the next stop's record across legs (the engine transfers them
        // when the next flag moves), so points recorded on OLDER legs can still
        // be sitting on active stops when Start is tapped — and the upcoming
        // optimization would draw the regenerated current leg backward through
        // the driver's earlier path. Clear deviation_waypoints on EVERY
        // non-terminal stop of this route right here (before the optimization
        // tail reads the data). Completed stops keep their vias — their inbound
        // legs are history.
        const _clearStaleVias = (d) => {
          if (!d || finishedStatuses.has(String(d?.status || ''))) return d;
          if (!Array.isArray(d?.deviation_waypoints) || d.deviation_waypoints.length === 0) return d;
          return { ...d, deviation_waypoints: [] };
        };

        // SUPERSEDED (Nov 2 2026): START now TRANSFERS the points onto the
        // started stop — see the transfer block after startedRouteDeliveries.
        // Historic rule (kept for context): START CLEARS WAYPOINTS.
        // When the driver completes a stop and starts the NEXT one, any
        // deviation_waypoints that next stop is carrying (left over from an
        // earlier leg, transferred by the engine, or recorded before the
        // route changed) are CLEARED — never chained into the new leg.
        // This SUPERSEDES the earlier Oct 27 deviation-transfer-on-start:
        // prev-next vias + live GPS are no longer merged onto the started
        // stop. The regenerated current leg still anchors through the
        // driver's live GPS — routePolylineGenerator inserts the live-GPS
        // via independently of deviation_waypoints, so nothing is lost
        // except the stale driven-path chaining (fresh clean leg).

        // ── Deviation transfer FIRST (owner directive Nov 2 2026) ─────────────
        // OWNER REPORT (Nov 16 2026): "clicking the start button before writing
        // optimization is supposed to transfer deviation points from the
        // previous isNext stop to the new isNext stop." It was NOT doing that:
        // the optimistic map below emptied the previous next stop in the same
        // breath, and the transfer then read that already-emptied copy, so it
        // carried nothing and the driven path was destroyed instead of moved.
        // The transfer is now computed from the UNTOUCHED route before anything
        // is rewritten, and its result is applied to both stops below.
        let transferChanges = new Map();
        try {
          const { computeDeviationTransferOnStart } = await import('../utils/deviationTransferOnStart');
          const prevNext = routeDeliveries.find((d) => d?.isNextDelivery && d?.id !== delivery.id) || null;
          if (prevNext) {
            const patientMap = new Map((patients || []).map((pt) => [pt.id, pt]));
            const storeMap = new Map((stores || []).map((st) => [st.id, st]));
            const { getDeliveryCoords } = await import('../utils/clientRouteEngine');
            const toPoint = getDeliveryCoords(routeDeliveries.find((d) => d?.id === delivery.id), patientMap, storeMap);
            // Leg origin = the driver's live GPS when known (that is where the
            // travelled points sit relative to), else no origin guard.
            const _lat = Number(currentDriverAppUser?.current_latitude);
            const _lng = Number(currentDriverAppUser?.current_longitude);
            const originPoint = Number.isFinite(_lat) && Number.isFinite(_lng) ? { lat: _lat, lng: _lng } : null;
            transferChanges = computeDeviationTransferOnStart({
              deliveries: routeDeliveries,
              fromId: prevNext.id,
              toId: delivery.id,
              originPoint,
              toPoint,
            });
            if (transferChanges.size > 0) {
              console.log(`[Start] deviation points transferred ${prevNext.id} -> ${delivery.id}`);
            }
          }
        } catch (transferErr) {
          console.warn('[Start] deviation transfer failed (non-blocking):', transferErr?.message);
        }

        // Optimistic UI: only update isNextDelivery + status on the started stop.
        // stop_order is NOT reassigned here — setNextDeliveryFlag (backend) is the single authority.
        const startedRouteDeliveries = routeDeliveries.map((d) => {
          if (d?.id === delivery.id) {
            // OWNER RULE (Nov 25 2026): clicking Start must NEVER rewrite the
            // stop's delivery_time_start window. It used to stamp NOW here, which
            // silently moved Robert's window to the moment he tapped Start.
            // OWNER DIRECTIVE (Oct 27 2026 evening, refined): the STARTED stop
            // becomes isNextDelivery — it KEEPS its deviation_waypoints (they
            // are the live driven path of the current leg). Clearing applies
            // to ACTIVE NON-NEXT stops only, just before polyline generation
            // (clientRouteEngine pre-generation clear; _clearStaleVias below
            // still sweeps the OTHER active stops of this route).
            const _mergedVias = transferChanges.has(delivery.id) ? transferChanges.get(delivery.id) : null;
            return {
              ...d,
              status: expectedStartStatus,
              isNextDelivery: true,
              ...(Array.isArray(_mergedVias) ? { deviation_waypoints: _mergedVias } : {}),
            };
          }
          if (d?.isNextDelivery) {
            // START TRANSFERS DEVIATION POINTS (owner directive Nov 2 2026):
            // the points on the previous next stop are the path the driver
            // ACTUALLY drove, so they move onto the newly started stop below —
            // the regenerated current leg keeps bending through them. The old
            // holder is emptied here (a point lives on exactly one leg).
            // The transfer result is already computed from the untouched route:
            // []=carried away (emptied here), no entry=not carried, in which case
            // the points the driver actually drove stay on this stop.
            return {
              ...d,
              isNextDelivery: false,
              ...(transferChanges.has(d.id) ? { deviation_waypoints: transferChanges.get(d.id) } : {}),
            };
          }
          return _clearStaleVias(d);
        }).filter(Boolean);

        const { offlineDB } = await import('../utils/offlineDatabase');
        const startedChangedDeliveries = startedRouteDeliveries.filter((item) => {
          const existing = routeDeliveries.find((routeItem) => routeItem?.id === item?.id);
          return existing && JSON.stringify(existing) !== JSON.stringify(item);
        });

        // CRITICAL: Extended WebSocket echo suppression for all affected delivery IDs.
        // Start triggers sequential server writes: direct Delivery.update for status +
        // isNextDelivery, then setAndCenterNextDelivery, then handleStartDelivery +
        // setNextDeliveryFlag backend calls, then the route optimizer's bulkUpdate.
        // Each generates WS echoes that can arrive 5-15s later — past broadcastMutation's
        // 15s legacy TTL. Using 90s extended suppression covers the full window.
        const _startEchoExpiry = Date.now() + 90 * 1000;
        if (!window.__localDeliveryWrites) window.__localDeliveryWrites = new Map();
        for (const _d of startedRouteDeliveries) {
          if (_d?.id) {
            const _existing = window.__localDeliveryWrites.get(_d.id);
            if (!_existing || _existing < Date.now() + 1000) {
              window.__localDeliveryWrites.set(_d.id, _startEchoExpiry);
            }
          }
        }

        // Freeze the card order before the optimistic pending→active transition;
        // the optimizer's freshDeliveries release the lock.
        window.dispatchEvent(new CustomEvent('routeDisplayOrderLock', { detail: { driverId: delivery.driver_id, deliveryDate: delivery.delivery_date } }));
        if (startedChangedDeliveries.length > 0) {
          await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, startedChangedDeliveries.filter(Boolean));
          updateDeliveriesLocally?.(startedChangedDeliveries.filter(Boolean), false);
          // Lock fields against WS reversion — the Start action sets isNextDelivery + status
          // locally before the server confirms. Stale echoes with the old isNextDelivery
          // flag on the previous stop would cause duplicate next badges until refresh.
          for (const item of startedChangedDeliveries) {
            const _pre = routeDeliveries.find((routeItem) => routeItem?.id === item?.id);
            const _flagChanged = (_pre?.isNextDelivery || false) !== (item?.isNextDelivery || false);
            if (item?.isNextDelivery === true) {
              lockDeliveryFields(item.id, ['status', 'isNextDelivery', 'stop_order'], 60000, {
                status: expectedStartStatus, isNextDelivery: true,
              });
            } else if (item?.isNextDelivery === false && _flagChanged) {
              // Only lock the PREVIOUS flag holder. Via-cleared stops (Oct 22
              // guard) enter startedChangedDeliveries without a flag change —
              // locking their isNextDelivery would freeze a field that isn't
              // part of this action.
              lockDeliveryFields(item.id, ['isNextDelivery'], 60000, {
                isNextDelivery: false,
              });
            }
          }
        }

        // OPTIMIZATION: Server writes are fire-and-forget — IDB already has the
        // optimistic state from the bulkSave above. Awaiting these adds ~3-6s of
        // blocking time (N parallel server round-trips). The 90s WS echo suppression
        // window above already handles the echoes from these writes.
        // SINGLE SILENT COMMIT (owner rule, Oct 13 2026 — Accept All pattern):
        // previously each changed stop fired a direct user-scoped
        // Delivery.update — one WS broadcast per stop storming observer
        // devices one flickering update at a time. Now all optimistic writes
        // go through ONE bulkUpdateDeliveries {silent:true} call (service-role
        // writes emit NO WS events). The single route_commit marker broadcast
        // fires at the end of whichever tail path runs (fast path ETA commit
        // or full optimization commit).
        const _startOptimisticUpdates = [];
        for (const item of startedChangedDeliveries) {
          const existing = routeDeliveries.find((routeItem) => routeItem?.id === item?.id);
          if (!existing) continue;
          const updates = {};
          if ((existing.isNextDelivery || false) !== (item.isNextDelivery || false)) updates.isNextDelivery = item.isNextDelivery || false;
          if (item.id === delivery.id && existing.status !== expectedStartStatus) {
            updates.status = expectedStartStatus;
          }
          // (Nov 25 2026) Start no longer sends delivery_time_start at all.
          // Oct 22 guard + Oct 27 deviation transfer: any deviation_waypoints
          // change (old-holder clear, started stop's transferred vias + GPS)
          // rides the same single silent commit.
          if (JSON.stringify(Array.isArray(existing?.deviation_waypoints) ? existing.deviation_waypoints : [])
            !== JSON.stringify(Array.isArray(item.deviation_waypoints) ? item.deviation_waypoints : [])) {
            updates.deviation_waypoints = Array.isArray(item.deviation_waypoints) ? item.deviation_waypoints : [];
          }
          if (Object.keys(updates).length === 0) continue;
          _startOptimisticUpdates.push({ id: item.id, data: updates });
        }
        const _startOptimisticCommit = commitDeliveryUpdatesSilently(_startOptimisticUpdates).catch(() => 0);

        if (!isPickup && patient?.id && patient?.status === 'inactive') {
          updatePatientLocal(patient.id, { status: 'active' }).catch(() => null);
        }

        // CRITICAL: No setAndCenterNextDelivery — the optimistic update above already
        // set isNextDelivery correctly on both the target and previous stop, wrote to
        // IDB, and triggered updateDeliveriesLocally. Calling setAndCenterNextDelivery
        // would re-compute the same flags, re-write IDB, and trigger a SECOND
        // setDeliveries → React re-render. That second re-render clogs the main thread,
        // delaying the engine's setTimeout(0) yield by 5-10s.
        //
        // CRITICAL: No deliveriesUpdated event — it fires 10 listeners
        // (useLayoutEventHandlers merges freshDeliveries + IDB writes, StatsPanel
        // reloads, DeliveryMap recalculates, etc). The updateDeliveriesLocally call
        // at line 1085 already updated React state. The background optimization tail
        // will dispatch deliveriesUpdated with the optimizer's freshDeliveries when
        // it completes.
        //
        // CRITICAL: No refreshDeliveryStats event — stats will refresh when the
        // optimizer returns and dispatches its own deliveriesUpdated event.
        //
        // Only dispatch centerStopCard (lightweight scroll, no state change).
        window.dispatchEvent(new CustomEvent('centerStopCard', { detail: { deliveryId: delivery.id } }));

        // Final step: Route optimization and polyline regeneration
        if (!delivery?.id || !delivery?.driver_id || !delivery?.delivery_date) return;

        // Always run full optimization on start — the time window fix requires HERE to freely
        // sequence all remaining stops. The old bypass (isAlreadyNaturalNext) was preventing
        // optimization when this stop was already first by stop_order, but that bypassed
        // purgeAndRegeneratePolylines and time-window-based resequencing.
        const finishedSet = new Set(FINISHED_STATUSES);
        const isAlreadyNaturalNext = false; // Always run full optimization path

        // ── Ensure driver is on_duty (fire-and-forget — don't block optimization) ──
        // The optimistic update already set isNextDelivery + status. Driver status
        // toggle doesn't affect route optimization and can complete in the background.
        ensureDriverOnline({ allowAdminToggleForDriver: true }).catch(() => {});

        // ── handleStartDelivery (fire-and-forget) ──
        // The optimistic update above already wrote isNextDelivery + status to both
        // IDB and the server via base44.entities.Delivery.update. This backend call
        // duplicates that work (fetches all route deliveries, sets isNextDelivery,
        // clears previous, stamps departure origin). Running it without await saves
        // 2-5s on the Start critical path. If it fails, the optimistic state is
        // already correct and the optimizer's bulkUpdateDeliveries will confirm it.
        base44.functions.invoke('handleStartDelivery', { deliveryId: delivery.id, driverId: delivery.driver_id, deliveryDate: delivery.delivery_date, currentLocalTime }).catch((startErr) => {
          const isNotFound = startErr?.status === 404 || String(startErr?.message || '').includes('404');
          if (!isNotFound) console.warn('⚠️ [Start] handleStartDelivery failed:', startErr?.message || startErr);
        });

        // ── REMOVED: computeNextDeliveryState repair ──
        // This fire-and-forget repair ran CONCURRENTLY with the background optimizer and
        // wrote OLD stop_order values to the server via individual Delivery.update calls.
        // The optimizer writes NEW stop_order via bulkUpdateDeliveries 2-5s later.
        // If the repair's individual server writes landed AFTER the optimizer's bulk
        // write, the server ended up with a partially-reverted stop_order — the started
        // stop was repositioned but remaining stops kept their old order, making it look
        // like the optimizer didn't re-sequence. The optimizer already handles both
        // stop_order AND isNextDelivery in its writeBatch, so this repair is fully redundant.

        // ── Unlock UI immediately — optimization/polyline work runs in background ──
        // OPTIMIZATION: Only resume driverLocationPoller (needed for GPS tracking).
        // Keep sync managers paused — the background tail will resume them after
        // optimization completes. Resuming here caused sync cycles to fire during
        // the HERE API calls, competing for bandwidth and main thread time.
        driverLocationPoller.resume();
        resetActionLocks(true);
        if (userHasRole(currentUser, 'driver') && currentUser.id === delivery.driver_id) {
          notifyDriverStarted({ driver: currentUser, patientName: isPickup ? `${store?.name || 'Store'} Pickup` : patient?.full_name, delivery, store, appUsers }).catch(() => {});
        }
        // ── Cold-chain: prompt cooler temp on arrival ────────────────────────
        const hasPendingFridgeDeliveryForStore = isPickup && delivery?.store_id
          ? allDeliveries.some((d) =>
              d &&
              d.fridge_item === true &&
              d.store_id === delivery.store_id &&
              d.driver_id === delivery.driver_id &&
              d.delivery_date === delivery.delivery_date &&
              !['completed', 'failed', 'cancelled'].includes(d.status)
            )
          : false;
        if ((!isPickup && delivery?.fridge_item) || hasPendingFridgeDeliveryForStore) {
          triggerCoolerLogIfNeeded('Arrived');
        }
        fabControlEvents.reactivatePhaseTwoIfAvailable();
        // CRITICAL: Also dispatch completionFabRelock for phase 3 —
        // reactivatePhaseTwoIfAvailable only handles phase 2. If the driver
        // is in phase 3, the FAB stays deactivated after Start.
        const _phaseAfterStart = window.__currentMapViewPhase || 1;
        if (_phaseAfterStart === 2 || _phaseAfterStart === 3) {
          setTimeout(() => {
            window.dispatchEvent(new CustomEvent('completionFabRelock', {
              detail: { phase: _phaseAfterStart, driverId: delivery.driver_id, deliveryDate: delivery.delivery_date }
            }));
          }, 300);
        }

        // ── Skip optimization when starting the natural next stop ──────────────
        // Starting a stop that is already isNextDelivery (or first in line by
        // stop_order among active stops) cannot change the route order — the last
        // optimization pass already sequenced it first and generated its legs.
        // Skip the HERE sequencing + Google polyline calls entirely and only
        // cascade local ETAs (pure arithmetic, zero API cost). Route-affecting
        // changes (new stop, edit, delete, out-of-order start) each trigger their
        // own optimization pass.
        const _activeStartStops = routeDeliveries.filter((d) =>
          d && d.id !== delivery.id && !FINISHED_STATUSES.includes(d.status) && d.status !== 'pending'
        );
        const _minActiveStopOrder = _activeStartStops.length > 0
          ? Math.min(..._activeStartStops.map((d) => Number(d?.stop_order) || 9999))
          : null;
        const _isNaturalNextStart =
          delivery?.isNextDelivery === true ||
          _minActiveStopOrder === null ||
          (Number(delivery?.stop_order) || 9999) <= _minActiveStopOrder;

        // OWNER REPORT (Oct 13 2026): the fast path assumes "the last
        // optimization pass already sequenced this stop first and generated
        // its legs". That assumption breaks when the previous pass FAILED to
        // generate legs (HERE/Google 429/500, offline accept, polyline write
        // lost) — those stops then sit without polylines FOREVER, because
        // natural-next starts never invoke the engine. Require every active
        // leg (started stop + remaining en_route/in_transit + cycling markers
        // — same eligibility as routePolylineGenerator) to already have a
        // stored polyline; if any leg is missing, fall through to the full
        // optimization path, whose order-unchanged skip has its own
        // allLegsPresent guard and regenerates ALL legs.
        const _fastPathActiveLegs = startedRouteDeliveries.filter((d) =>
          d && d.id !== delivery.id &&
          (d.is_cycling_marker || ['en_route', 'in_transit'].includes(d.status))
        );
        const _startedLegRecord = startedRouteDeliveries.find((d) => d?.id === delivery.id) || delivery;
        const _legsNeedingPolyline = [
          ...(_startedLegRecord && !FINISHED_STATUSES.includes(_startedLegRecord.status) ? [_startedLegRecord] : []),
          ..._fastPathActiveLegs
        ];
        const _missingLegCount = _legsNeedingPolyline.filter((d) =>
          !(typeof d.encoded_polyline === 'string' && d.encoded_polyline.length > 10)
        ).length;
        const _fastPathLegsPresent = _missingLegCount === 0;

          // OWNER DIRECTIVE (Oct 27 2026): Start ALWAYS regenerates every
          // active leg — no more fast-path skip. Natural-next keeps
          // preserveExistingOrder (no HERE re-sequencing) but the engine gets
          // forceRegenerate so all legs are rebuilt from the most recently
          // finished stop (incl. the live-GPS via + deviation chain).
          console.log(`[Start] full polyline regeneration (owner Oct 27) — natural next: ${_isNaturalNextStart}, legs previously missing: ${_missingLegCount}`);
        // ── Background: optimization + polyline regen via unified coordinator ──
        // KITT bar activates IMMEDIATELY on Start button click
        window.dispatchEvent(new CustomEvent('routeOptimizationStarted', { detail: { source: 'start_button', driverId: delivery.driver_id, deliveryDate: delivery.delivery_date } }));
        Promise.resolve().then(async () => {
          // Only pause offline mutations — sync managers are still paused from the
          // blocking path (we never resumed them). This eliminates the resume/re-pause
          // race that caused sync cycles to fire during HERE API calls.
          pauseOfflineMutations();
          try {
            // Unified FAB path: optimizeRemainingStops → regenerateType1Polyline
            // Merge startedRouteDeliveries (just-updated local state) into allDeliveries
            const _startChangedMap = new Map();
            for (const d of (startedRouteDeliveries || [])) {
              if (d?.id) _startChangedMap.set(d.id, d);
            }
            // CRITICAL: Filter to ONLY the current driver + date. Passing ALL deliveries
            // causes the optimizer to return ALL deliveries as freshDeliveries, which then
            // get broadcast via broadcastMutation for every single one — including
            // out-of-date deliveries from other drivers/months (the 32k broadcast cascade).
            const _startScopedDeliveries = (allDeliveries || []).filter(
              d => d && d.driver_id === delivery.driver_id && d.delivery_date === delivery.delivery_date
            );
            const _startFullDeliveries = [
              ..._startScopedDeliveries.map(d => _startChangedMap.get(d?.id) || d),
              ...(startedRouteDeliveries || []).filter(d => d?.id && !_startScopedDeliveries.find(a => a?.id === d.id))
            ];

            // ── IDB freshness override (owner report, Oct 13 2026) ─────────────
            // Completing a stop and tapping Start seconds apart can run the
            // optimizer with a PRE-completion state snapshot: the just-completed
            // stop still reads active, gets included in the route, and the
            // writeBatch re-asserts its OLD status (en_route/in_transit) —
            // silently overwriting the completion on the server. IDB is the
            // local-first authority (completion writes IDB before the server),
            // so re-read the scoped route from IDB and force any IDB-terminal
            // record back to terminal in the engine input. Non-terminal records
            // keep the closure values (they may carry the optimistic start state).
            try {
              const { offlineDB: _startDB } = await import('../utils/offlineDatabase');
              const _startIds = _startFullDeliveries.map(d => d?.id).filter(Boolean);
              const _idbRecs = await _startDB.getByIds(_startDB.STORES.DELIVERIES, _startIds).catch(() => null);
              if (Array.isArray(_idbRecs)) {
                const _idbMap = new Map(_idbRecs.filter(Boolean).map(r => [r.id, r]));
                let _revived = 0;
                for (let i = 0; i < _startFullDeliveries.length; i++) {
                  const _rec = _startFullDeliveries[i];
                  const _idb = _idbMap.get(_rec?.id);
                  if (_idb && ['completed', 'failed', 'cancelled'].includes(String(_idb.status || ''))) {
                    if (!['completed', 'failed', 'cancelled'].includes(String(_rec?.status || ''))) {
                      _revived++;
                      _startFullDeliveries[i] = { ..._rec, status: _idb.status, actual_delivery_time: _idb.actual_delivery_time, arrival_time: _idb.arrival_time };
                    }
                  }
                }
                if (_revived > 0) console.warn(`[start_button] IDB override: restored ${_revived} terminal stop(s) the stale state snapshot still showed active — preventing writeBatch status stomp`);
              }
            } catch (_) { /* IDB unavailable — keep closure state */ }


            // Resolve driver current location from appUsers (same as manual FAB)
            const _startDriverAppUser = (appUsers || []).find(au => au?.user_id === delivery.driver_id || au?.id === delivery.driver_id) || null;
            const _startDriverLat = Number(_startDriverAppUser?.current_latitude);
            const _startDriverLon = Number(_startDriverAppUser?.current_longitude);
            const _startCurrentLocation = Number.isFinite(_startDriverLat) && Number.isFinite(_startDriverLon)
              ? { lat: _startDriverLat, lon: _startDriverLon } : null;

            const coordResult = await performRouteOptimization({
              driverId: delivery.driver_id,
              deliveryDate: delivery.delivery_date,
              currentLocation: _startCurrentLocation,
              deliveries: _startFullDeliveries,
              patients,
              stores,
              appUsers,
              source: 'start_button',
              bypassDriverStatus: true,
              // OWNER DIRECTIVE (Oct 21 2026 — API cost): a natural-next Start
              // (the started stop is already first) cannot improve the order —
              // the route was just sequenced by its accept optimization. Skip
              // HERE findsequence2 entirely and only regenerate the legs
              // (ONE Google Directions call) + ETA ladder. Out-of-order starts
              // still get full HERE re-sequencing (the anchor moved).
              // OWNER REPORT Nov 4 2026: "when the start button is clicked there
              // is a route optimization happening but all its optimizing is the
              // started stop being moved the first place everything else stays in
              // its current order... it should be running a full optimization and
              // polyline generation." The natural-next shortcut (preserve the
              // existing order, legs + ETAs only) is retired: a Start always runs
              // the full HERE re-sequence and regenerates every leg. isNextDelivery
              // can already be true on a stop that is NOT first in stop_order, so
              // the old test both skipped sequencing and left the started card
              // parked at the front with the rest untouched.
              preserveExistingOrder: false,
              // OWNER RULE (Nov 27 2026): Start must run WHICHEVER engine is
              // currently selected in App Settings (server for Robert) — it must
              // never be forced onto the client engine. The full re-sequence is
              // the SERVER optimizer's job; see the anchor fix in
              // rxServerRouteOptimizer/entry.ts.
              // OWNER DIRECTIVE (Oct 27 2026): Start ALWAYS regenerates every
              // active leg — origin = most recently finished stop, live-GPS
              // via + the transferred deviation chain. The order-unchanged
              // skip must never keep stale pre-Start legs.
              forceRegenerate: true,
              // Caller commits the writeBatch via ONE silent bulkUpdateDeliveries
              // (zero WS events) and fires ONE route_commit marker broadcast —
              // the Accept All pattern (owner rule, Oct 13 2026). The
              // coordinator's internal commit was non-silent: one WS broadcast
              // per stop in the writeBatch.
              skipServerWrite: true,
              // Read-your-write: the finally block below restarts SmartRefresh /
              // backgroundSync the moment this returns. A fire-and-forget server
              // write would still be mid-commit — the first re-pull would return
              // pre-optimization stop_order/isNextDelivery and bounce the card
              // back to its original position (the Start bouncing bug).
              awaitServerWrite: true,
              // NOTE: TR# recalculation is NOT done here — Start button only reorders
              // stops and regenerates polylines. TR#s are only updated via Accept All
              // and the Add To Route form Done button.
            }).catch((err) => { console.warn('⚠️ [Start bg] optimization failed:', err?.message || err); return null; });

            // Use freshDeliveries from the optimizer — it already wrote to IDB and
            // the backend via bulkUpdateDeliveries. No need to re-fetch from server
            // (the old forceRefreshDriverDeliveries call added up to 15s of latency).
            // Silent commit of the optimizer's writeBatch — the read-your-write
            // guarantee now comes from THIS awaited silent commit (the
            // coordinator deferred its server write). Then the ONE marker
            // broadcast. Remotes fetch the finished route once and render once.
            const _startWriteBatch = Array.isArray(coordResult?.optimizeData?.writeBatch) ? coordResult.optimizeData.writeBatch : [];
            const _wbCommitted = await commitDeliveryUpdatesSilently(_startWriteBatch);
            const _optCommittedFull = await _startOptimisticCommit;
            if (_startWriteBatch.length > 0 || _startOptimisticUpdates.length > 0) {
              await fireRouteCommitMarker(delivery.id, _wbCommitted + _optCommittedFull);
            }

            const refreshedList = coordResult?.freshDeliveries || null;
            const _refreshPolyCount = Array.isArray(refreshedList) ? refreshedList.filter(d => d?.encoded_polyline).length : 0;
            console.log(`[Start bg] optimizer returned ${refreshedList?.length || 0} deliveries, ${_refreshPolyCount} with polylines`);

            // ── START DIAGNOSTIC v2 (owner report Nov 23 2026) ────────────
            // v1 printed stop_order AFTER sorting by stop_order, so it always
            // read ascending and could never show whether the sequence moved.
            // v2 prints the SEQUENCE OF STOP IDS in route order (plus the
            // stop_order each stop carries), which is the only thing that shows
            // a reorder. console.warn so it survives release builds; temporary.
            try {
              const _seq = (list) => (Array.isArray(list) ? list : [])
                .filter(d => d && !['completed', 'failed', 'cancelled'].includes(String(d.status || '')))
                .sort((a, b) => (Number(a?.stop_order) || 9999) - (Number(b?.stop_order) || 9999))
                .map(d => `${String(d?.id || '').slice(-4)}#${Number(d?.stop_order) || 0}`)
                .join(' ');
              const _dupes = (() => {
                const seen = new Map();
                (Array.isArray(refreshedList) ? refreshedList : []).forEach(d => {
                  if (!d || ['completed', 'failed', 'cancelled'].includes(String(d.status || ''))) return;
                  const o = Number(d?.stop_order) || 0;
                  seen.set(o, (seen.get(o) || 0) + 1);
                });
                return [...seen.entries()].filter(([, n]) => n > 1).map(([o, n]) => `${o}x${n}`).join(',') || 'none';
              })();
              console.warn(`[StartDiag2] next=${String(delivery.id).slice(-4)} inSeq=[${_seq(_startFullDeliveries)}] outSeq=[${_seq(refreshedList)}] dupStopOrders=${_dupes} writeBatch=${_startWriteBatch.length} routeChanged=${coordResult?.optimizeData?.routeChanged} fallback=${coordResult?.usedFallbackOrdering} success=${coordResult?.success}`);
            } catch (_diagErr) { /* diagnostics must never break Start */ }

            // Diagnostic: log stop_order before and after optimization
            if (Array.isArray(refreshedList) && refreshedList.length > 0) {
              const _before = _startFullDeliveries.filter(d => d?.status !== 'completed' && d?.status !== 'failed' && d?.status !== 'cancelled').sort((a, b) => (Number(a?.stop_order) || 999) - (Number(b?.stop_order) || 999)).map(d => `${d?.stop_order || '?'}:${d?.patient_id ? 'del' : 'pup'}`);
              const _after = refreshedList.filter(d => d?.status !== 'completed' && d?.status !== 'failed' && d?.status !== 'cancelled').sort((a, b) => (Number(a?.stop_order) || 999) - (Number(b?.stop_order) || 999)).map(d => `${d?.stop_order || '?'}:${d?.patient_id ? 'del' : 'pup'}:${d?.isNextDelivery ? 'NEXT' : ''}`);
              console.log(`[Start bg] stop_order BEFORE: [${_before.join(' ')}]`);
              console.log(`[Start bg] stop_order AFTER:  [${_after.join(' ')}]`);
              console.log(`[Start bg] routeChanged=${coordResult?.optimizeData?.routeChanged}, usedFallbackOrdering=${coordResult?.usedFallbackOrdering}`);
            }

            if (Array.isArray(refreshedList) && refreshedList.length > 0) {
              // OWNER BUG (Sep 29 2026): the optimistic Start path armed a 60s
              // completionLockout on the started stop with 'stop_order' in the
              // field list — carrying the PRE-optimization number (e.g. 24).
              // The optimizer's fresh result (renumbered 23) then arrived through
              // the deliveriesUpdated listener's applyRealtimeMergeWithLockout,
              // whose stop_order guard keeps LOCAL whenever incoming differs —
              // so the card badge showed 24 (position 23 via isNextDelivery
              // pinning) until an app refresh cleared the in-memory lockout.
              // The coordinator's result is authoritative, not a stale echo:
              // release the locks for every refreshed route delivery BEFORE
              // dispatching so the fresh stop_order/isNextDelivery apply.
              for (const _fd of refreshedList) {
                if (_fd?.id) unlockDeliveryFields(_fd.id);
              }
              // OPTIMIZATION: Coordinator already wrote freshDeliveries to IDB (line 337 of
              // routeOptimizationCoordinator.jsx) and the engine already sets isNextDelivery
              // in the writeBatch. No redundant bulkSave or updateDeliveriesLocally needed —
              // just dispatch the UI event with the coordinator's fresh data.
              // OWNER BUG (Sep 29 2026): releasing the order lock AFTER this value
              // merge produced a visible intermediate paint — renumbered stop_order
              // values inside the FROZEN pre-optimization card order — before the
              // lock release re-sorted everything again. Release the lock FIRST so
              // the re-sort and the fresh-value merge land in the same React batch
              // (one paint, correct order + numbers together).
              window.dispatchEvent(new CustomEvent('routeOptimizationComplete', { detail: { source: 'start_button_values', driverId: delivery.driver_id, deliveryDate: delivery.delivery_date } }));
              window.dispatchEvent(new CustomEvent('deliveriesUpdated', { detail: { triggeredBy: 'startOptimized', driverId: delivery.driver_id, deliveryDate: delivery.delivery_date, alreadyOptimized: true, preserveLocalState: true, fullReplacement: false, freshDeliveries: refreshedList } }));
              // Broadcast mutations ONLY for non-terminal deliveries (fire-and-forget)
              const _terminalSet = new Set(['completed', 'failed', 'cancelled']);
              const _activeForBroadcast = refreshedList.filter(d => !_terminalSet.has(d?.status));
              import('../utils/realtimeSync').then(({ broadcastMutation }) => {
                Promise.all(_activeForBroadcast.map((item) => broadcastMutation('Delivery', 'update', item.id, item))).catch(() => {});
              }).catch(() => {});
            } else {
              // Empty-result path: release the order lock BEFORE the merge too
              // (same one-paint contract as the success branch above).
              window.dispatchEvent(new CustomEvent('routeOptimizationComplete', { detail: { source: 'start_button_values', driverId: delivery.driver_id, deliveryDate: delivery.delivery_date } }));
              window.dispatchEvent(new CustomEvent('deliveriesUpdated', { detail: { triggeredBy: 'startOptimized', driverId: delivery.driver_id, deliveryDate: delivery.delivery_date, alreadyOptimized: true, preserveLocalState: false, fullReplacement: true } }));
            }

            window.dispatchEvent(new CustomEvent('refreshDeliveryStats'));
            window.dispatchEvent(new CustomEvent('driverLocationsUpdated', { detail: { appUsers, triggeredBy: 'startOptimized' } }));
            window.dispatchEvent(new CustomEvent('polylineUpdated', { detail: { driverId: delivery.driver_id, deliveryDate: delivery.delivery_date, source: 'start_button' } }));
          } catch (bgErr) {
            console.warn('⚠️ [Start bg] background optimization failed:', bgErr?.message || bgErr);
          } finally {
            // Resume ALL managers — they were kept paused from the blocking path
            resumeOfflineSync('delivery_actions');
            resumeOfflineMutations();
            smartRefreshManager.restart();
            backgroundSyncManager.resume();
            resumeRealtimeSync();
          }
        });

      } catch (error) {
        toast.error(`Failed to start: ${error.message}`);
        resumeOfflineSync('delivery_actions');
        driverLocationPoller.resume();
        smartRefreshManager.resume();
        backgroundSyncManager.resume();
        resumeRealtimeSync();
        resetActionLocks(true);
      } finally {
        // No-op: locks already released above on the happy path; error path releases above too
      }
    });

    if (lockResult?.skipped) return;
  }, [allDeliveries, appUsers, collapseDriverStopCards, currentUser, delivery, ensureDriverOnline, isCompleting, isCurrentCardStartLocked, isFailing, isGlobalStartLocked, isPickup, isProcessingBackground, isRestarting, isRetrying, isStarting, patient?.full_name, patients, resetActionLocks, setIsEntityUpdating, setIsProcessingBackground, setIsStarting, shouldPreserveWindowTimesOnStart, store, stores, updateDeliveriesLocally, userHasRole]);


  // ─── Shared terminal-action engine (complete / fail / cancel) ───────────────
  // Owns everything after the action-specific update object is built:
  //   collapse → IDB write → optimistic next-stop computation →
  //   setAndCenterNextDelivery → ETA cascade (fire-and-forget) →
  //   route-summary / off-duty → status-changed event → side-effects queue
  //
  // Nothing inside here touches forceRefreshDriverDeliveries — that lives in
  // the fire-and-forget tail so it never races the optimistic write.
  const executeTerminalAction = useCallback(async ({
    status,               // 'completed' | 'failed' | 'cancelled'
    criticalUpdate,       // the full field-delta to write to IDB
    pendingBreadcrumbsString,
    actedOnNextDelivery,
    shouldRecalculateEtas,
    skipCollapseCard = false,
    etaBaseTime = null,   // ISO timestamp to use as ETA cascade base (for retro timing)
    // OWNER DIRECTIVE (Oct 15 2026): during RETRO timing the ETA chain follows the
    // BACKDATED timeline (most recent finished stop's actual_delivery_time +
    // travel + dwell) WITHOUT the window-floor clamp — retro routes run outside
    // delivery windows by definition, and clamping each ETA up to the next stop's
    // delivery_time_start made the cascade look like it was computing FROM the
    // window start instead of the finished stop's actual time. Regular timing
    // keeps the Sep 29 window-floor rule.
    etaSkipWindowFloor = false,
    freshDeliveriesOverride = null, // Post-Accept-All fresh deliveries (avoids stale allDeliveries closure)
    // Ids the caller KNOWS are still to do even if the dashboard array has not
    // caught up yet (the ISP drop-off the dialog minted seconds ago).
    outstandingStopIds = [],
  }) => {
    // 1. Atomic IDB write — offline-first, no smart-refresh trigger.
    //    This is ESSENTIAL WRITE #1: status + actual_delivery_time.
    // isCompletionAction marks this as a COMPLETION, the only kind of write the
    // completion-time guard judges (owner directive Dec 12 2026: a manual edit
    // must bypass it, in either direction).
    await Promise.allSettled([updateDeliveryLocal(delivery.id, criticalUpdate, { skipSmartRefresh: true, isCompletionAction: true })]);

    // 2. Clear breadcrumbs (no-op stub — kept for future use, non-blocking)
    if (pendingBreadcrumbsString) {
      clearPendingBreadcrumbsForDelivery({
        driverUserId: delivery.driver_id, deliveryId: delivery.id,
        stopOrder: delivery.stop_order, appUsers, force: true,
      }).catch(() => {});
    }

    // 3. Collapse card (cosmetic — DOM + double-RAF, doesn't block critical path)
    if (!skipCollapseCard) collapseDriverStopCards().catch(() => {});

    // 4. Build optimistic route snapshot from in-memory allDeliveries
    //    (do NOT call forceRefreshDriverDeliveries here — IDB hasn't caught up yet)
    //    When called after a pickup-complete-with-pending flow, freshDeliveriesOverride
    //    contains the just-optimized deliveries (correct status='in_transit' + stop_order).
    //    Without this, the stale allDeliveries closure still shows the newly-accepted
    //    deliveries as 'pending', filtering them out of incompleteDeliveries and causing
    //    isNextDelivery to be set on the wrong stop (or routeIsFinished = true → EOD dialog).
    const _allDeliveriesForSnapshot = Array.isArray(freshDeliveriesOverride) && freshDeliveriesOverride.length > 0
      ? freshDeliveriesOverride
      : allDeliveries;
    const allDriverDeliveries = _allDeliveriesForSnapshot
      .filter((d) => d && d.driver_id === delivery.driver_id && d.delivery_date === delivery.delivery_date)
      .map((d) => d.id === delivery.id ? { ...d, ...criticalUpdate, isNextDelivery: false } : d);

    const incompleteDeliveries = allDriverDeliveries
      .filter((d) => d.id !== delivery.id && !FINISHED_STATUSES.includes(d.status) && d.status !== 'pending')
      .sort((a, b) => (a.stop_order || 0) - (b.stop_order || 0));

    const nextStop = incompleteDeliveries[0] || null;

    // ── ROUTE FINISHED (owner report Dec 4 2026) ────────────────────────────
    // Robert completed a stop at 21:42 and was set off duty while an interstore
    // drop-off was still on his route. That drop-off was NEVER pending (owner
    // correction: interstore legs are written in_transit and stay that way), so
    // the fault was not the status filter — the client list did not carry the
    // stop at all. It is now verified against the device store and the server
    // before a route may end (see below).
    //
    // A pending stop still holds the route open when it is sequenced into this
    // route (stop_order > 0): that is the driver's own remaining work, and
    // autoIdleDetector.readTodayStops has always counted it that way. An
    // unsequenced pending row is a store stage that is not part of his run yet.
    //
    // The next-flag promotion above stays ACTIVE-ONLY on purpose — a pending stop
    // must never be promoted to isNextDelivery.
    const isOutstandingStop = (row) => {
      if (!row || String(row.id) === String(delivery.id)) return false;
      if (FINISHED_STATUSES.includes(row.status)) return false;
      if (row.status === 'pending') {
        const order = Number(row.stop_order);
        return Number.isFinite(order) && order > 0;
      }
      return true;
    };
    const knownOutstandingIds = (Array.isArray(outstandingStopIds) ? outstandingStopIds : [])
      .filter(Boolean)
      .map(String)
      .filter((id) => id !== String(delivery.id));

    let routeIsFinished = !allDriverDeliveries.some(isOutstandingStop) && knownOutstandingIds.length === 0;

    // CORRECTION (owner, Dec 4 2026): his interstore drop-off was NEVER pending —
    // it was written with status in_transit at 16:27 and stayed that way, and the
    // optimizer sequenced it all evening. So the old pending filter was not the
    // cause: the CLIENT LIST was wrong about it at 21:42, which made the route
    // look empty. Two independent reads now have to agree before a route ends.
    // DIAGNOSTIC (owner question Dec 4 2026): "the optimizer and the counts saw the
    // stop but the Complete path did not". This path reads ONE in-memory array, so
    // when it decides a route is finished it now writes down exactly which rows it
    // had and what the device store and the server said. One line per route end.
    let _diagLocalOpen = -1;
    let _diagServerOpen = -1;

    if (routeIsFinished) {
      // 1) The device store, which is where the optimizer reads the route from.
      //    Catches a stop the dashboard array simply never received.
      let localRows = [];
      try {
        const { offlineDB } = await import('../utils/offlineDatabase');
        localRows = (await offlineDB.getDeliveriesByDateRange(delivery.delivery_date, delivery.delivery_date)) || [];
        _diagLocalOpen = localRows.filter((row) => row && row.driver_id === delivery.driver_id && isOutstandingStop(row)).length;
        if (_diagLocalOpen > 0) routeIsFinished = false;
      } catch { /* no device store answer — fall through to the server */ }

      // 2) The server. Catches a device row carrying a stale delivery_date (the
      //    transfer passes were stamping 2026-12-05 onto tonight's stops), which
      //    hides a real stop from BOTH the array and the date-filtered store read.
      //    A stop the device already holds as terminal is ignored — that is a
      //    completion whose server write has not landed yet.
      if (routeIsFinished) {
        try {
          const { base44 } = await import('@/api/base44Client');
          const localById = new Map(localRows.filter(Boolean).map((row) => [String(row.id), row]));
          const remoteRows = await Promise.race([
            base44.entities.Delivery.filter({
              driver_id: delivery.driver_id,
              delivery_date: delivery.delivery_date,
            }),
            new Promise((resolve) => setTimeout(() => resolve(null), 6000)),
          ]);
          if (Array.isArray(remoteRows)) {
            _diagServerOpen = remoteRows.filter((row) => {
              if (!isOutstandingStop(row)) return false;
              const local = localById.get(String(row.id));
              return !(local && FINISHED_STATUSES.includes(local.status));
            }).length;
            if (_diagServerOpen > 0) routeIsFinished = false;
          }
        } catch { /* offline or server refused — keep the device answer */ }
      }
    }

    try {
      console.warn(`[RouteFinish] driver=${delivery.driver_id} date=${delivery.delivery_date} completed=${delivery.id} status=${delivery.status} arrayRows=${allDriverDeliveries.length} arrayOpen=${allDriverDeliveries.filter(isOutstandingStop).map((d) => d.id).join('|') || 'none'} localOpen=${_diagLocalOpen} serverOpen=${_diagServerOpen} decision=${routeIsFinished ? 'FINISHED' : 'stillOpen'}`);
    } catch { /* never let the diagnostic break a completion */ }

    // CRITICAL: Lock completion fields BEFORE setAndCenterNextDelivery fires.
    // Without this, the fire-and-forget refreshDriverRoute (step 6) and WebSocket
    // events from the backend update can read stale IDB data and revert the
    // optimistic isNextDelivery flag, causing the visible "bounce" back to the
    // old stop. This mirrors the lock pattern in handleStatusUpdate.jsx.
    lockDeliveryFields(delivery.id, ['status', 'isNextDelivery', 'stop_order', 'actual_delivery_time'], 90000, {
      status: 'completed', isNextDelivery: false,
    });
    if (nextStop?.id) lockDeliveryFields(nextStop.id, ['isNextDelivery', 'stop_order'], 90000, {
      isNextDelivery: true,
    });

    // CRITICAL: Suppress proximity snap for 30s after any terminal action.
    // The driver is physically close to the just-finished stop, and without
    // suppression, useDriverLocationSync's proximity snap (phase 1 only) can
    // re-snap to the completed stop before isNextDelivery propagates fully.
    // This mirrors the suppression in handleStatusUpdate.jsx.
    window.__suppressProximitySnapUntil = Date.now() + 30000;

    // CRITICAL: Register ALL affected delivery IDs in smartRefreshManager BEFORE
    // any server writes. setAndCenterNextDelivery with persistToBackend:true fires
    // user-scoped server writes that trigger WS broadcasts. If smartRefreshManager
    // hasn't registered these IDs yet, the WS echoes arrive as "remote" updates and
    // can overwrite the optimistic UI state, causing the completion bounce.
    try {
      const _affectedIds = [delivery.id];
      if (nextStop?.id) _affectedIds.push(nextStop.id);
      incompleteDeliveries.forEach((d) => { if (d?.id && d.id !== nextStop?.id) _affectedIds.push(d.id); });
      for (const _id of _affectedIds) {
        smartRefreshManager.registerPendingUpdate(_id, delivery.driver_id, delivery.delivery_date);
      }
    } catch (_) {}

    // CRITICAL: Extended WebSocket echo suppression for ALL affected delivery IDs.
    // Complete/Fail/Cancel triggers multiple sequential server writes:
    //   1. updateDeliveryLocal (status + actual_delivery_time)
    //   2. setAndCenterNextDelivery (isNextDelivery for next stop + travel_dist)
    //   3. ETA cascade (delivery_time_eta for each remaining stop)
    //   4. scheduleCompletionSideEffects → setNextDeliveryFlag (service-role WS echoes)
    //   5. recalculateAndUpdateStopOrders (stop_order resequencing)
    // broadcastMutation only sets 15s TTL per write, but echoes from later writes
    // (especially setNextDeliveryFlag's service-role writes) arrive 5-15s after the
    // initial write — past the 15s window. This causes the visible "bounce" where
    // the UI reverts to stale data until a manual/automatic refresh fixes it.
    // Using 90s extended suppression (same pattern as Accept All) covers the full
    // multi-write window.
    const _terminalEchoExpiry = Date.now() + 90 * 1000;
    if (!window.__localDeliveryWrites) window.__localDeliveryWrites = new Map();
    const _terminalAffectedIds = new Set([delivery.id]);
    if (nextStop?.id) _terminalAffectedIds.add(nextStop.id);
    incompleteDeliveries.forEach((d) => { if (d?.id) _terminalAffectedIds.add(d.id); });
    for (const _id of _terminalAffectedIds) {
      // Don't downgrade an existing extended suppression (e.g., from Accept All's 120s)
      const _existing = window.__localDeliveryWrites.get(_id);
      if (!_existing || _existing < Date.now() + 1000) {
        window.__localDeliveryWrites.set(_id, _terminalEchoExpiry);
      }
    }

    // 5. Single authoritative isNextDelivery write — LOCAL ONLY (persistToBackend: false).
    // Server persistence is handled by the batch write in scheduleCompletionSideEffects
    // (completeRequestQueue.jsx), which computes stop_order + isNextDelivery client-side
    // and writes them to the server in a single batch. This eliminates the separate
    // server writes that caused WS broadcast interleaving and the revert dance.
    const _setAndCenterResult = await setAndCenterNextDelivery({
      driverDeliveries: allDriverDeliveries,
      targetDeliveryId: nextStop?.id || null,
      updateDeliveryLocal,
      updateDeliveriesLocally,
      driverId: delivery.driver_id,
      deliveryDate: delivery.delivery_date,
      skipBackgroundSync: true,
      persistToBackend: false,
    });

    // 6. ETA cascade — fire-and-forget so it never blocks the lock or races the flag
    // SINGLE-BROADCAST COORDINATION (owner directive Oct 16 2026): the cascade
    // commits silently and resolves _etaCascadeGate; the completion queue
    // (scheduleCompletionSideEffects) awaits that gate before firing the ONE
    // end-of-action marker — so the single broadcast carries the FINAL data
    // (fresh ETAs + isNextDelivery + stop_order), never stale mid-flight values.
    let _etaCascadeGate = null;
    const _etaCascadeChangedIds = [];
    if (actedOnNextDelivery && shouldRecalculateEtas && incompleteDeliveries.length > 0) {
      // Owner bug report (Sep 29 2026): the cascade MUST anchor to the actual
      // completion time (or a FRESH clock) — never localNowParts.time, which is
      // the StopCard MOUNT time (useMemo with [] deps). After a long door stop
      // (signature + COD) that value was minutes stale, projecting the next
      // stop's ETA into the PAST (stop 14 ETA 13:56 when completed at 14:00).
      // OWNER REPORT (Oct 15 2026): the retro Complete cascade was anchoring an
      // hour EARLY (finished 15:27 → ETAs chained from 14:27). Root cause: the
      // anchor string is a NAIVE Edmonton wall timestamp, but this block ran it
      // through parseLocalTimestamp (→ UTC Date) and read .getHours() — the
      // DEVICE-LOCAL hour. On machines with premature tz data the wall↔UTC
      // round-trip skews by an hour (the exact class of bug pure Alberta math
      // exists to prevent). Parse the anchor string with pure component math
      // (etaCascadeUtil.parseAnchorToMinutes) — no Date object, no tz engine.
      const etaAnchorTime = etaBaseTime || criticalUpdate?.actual_delivery_time || null;
      const _anchorMinutes = etaAnchorTime ? parseAnchorToMinutes(etaAnchorTime) : null;
      let currentEtaMinutes;
      if (_anchorMinutes != null) {
        currentEtaMinutes = _anchorMinutes;
      } else {
        const currentLocalTime = getCurrentLocalTime?.() || getCurrentLocalTimeString();
        const [hrs, mins] = String(currentLocalTime).split(':').map(Number);
        currentEtaMinutes = (hrs || 0) * 60 + (mins || 0);
      }
      // Start from the actual completion time of the just-finished stop.
      // For each remaining stop, add its own travel duration to arrive, then
      // a 2-minute dwell before moving to the next stop.
      // HH:MM → minutes-past-midnight parser (regex only — never Date-parse
      // naive time strings, device tz engines are not trusted).
      const toWindowMinutes = (t) => {
        const m = String(t || '').trim().match(/^(\d{1,2}):(\d{2})/);
        return m ? (parseInt(m[1], 10) * 60 + parseInt(m[2], 10)) : null;
      };
      const updatedRemainingWithEtas = incompleteDeliveries.map((stop) => {
        // ETA for this stop = base time + travel time to reach it
        currentEtaMinutes = currentEtaMinutes + (stop.estimated_duration_minutes || 5);
        // OWNER REQUEST (Sep 29 2026): window floor — the mathematical ETA must
        // never display before the stop's delivery start window. If the chain
        // arrives earlier, clamp the ETA UP to the window start and CONTINUE the
        // cascade from that window time (later stops inherit the wait).
        const windowStartMin = toWindowMinutes(stop.delivery_time_start || '');
        if (!etaSkipWindowFloor && windowStartMin != null && currentEtaMinutes < windowStartMin) {
          currentEtaMinutes = windowStartMin;
        }
        const newEtaHours = Math.floor((currentEtaMinutes % 1440) / 60);
        const newEtaMins = currentEtaMinutes % 60;
        // Add 2-min dwell so the next stop's travel time starts after completion
        currentEtaMinutes += 2;
        return { ...stop, delivery_time_eta: `${String(newEtaHours).padStart(2, '0')}:${String(newEtaMins).padStart(2, '0')}` };
      });

      // OWNER REQUEST (Sep 29 2026): push the cascaded ETAs into React state
      // IMMEDIATELY so every remaining stop card re-renders with its new ETA the
      // moment Complete/Fail is tapped. Previously the cards only showed the new
      // ETAs after refreshDriverRoute completed the full IDB+server write cycle,
      // leaving stale ETAs on screen for up to a minute. updateDeliveriesLocally
      // merges by id in-memory and re-renders the card rail instantly; the IDB,
      // server, and broadcast writes below then settle in the background (the
      // committed values are identical, so no bounce is possible).
      updateDeliveriesLocally?.(updatedRemainingWithEtas, false);

      // Gate wiring (owner directive Oct 16 2026): the queue's STEP 4 awaits
      // this promise so the single marker broadcast happens AFTER the ETA
      // commit lands. No separate cascade marker anymore — the queue fires the
      // ONE end-of-action broadcast with all changed stop IDs.
      _etaCascadeChangedIds.push(delivery.id, ...updatedRemainingWithEtas.map((st) => st.id));
      _etaCascadeGate = (async () => {
        try {
          // SINGLE SILENT COMMIT (owner rule, Oct 13 2026 — Accept All pattern):
          // one IDB bulkSave + one silent server commit (zero WS events). The
          // ONE route_commit marker is fired by the completion queue after this
          // gate resolves (single broadcast, final data, changed IDs attached).
          const { offlineDB } = await import('../utils/offlineDatabase');
          await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, updatedRemainingWithEtas).catch(() => {});
          for (const _stop of updatedRemainingWithEtas) {
            if (!window.__localDeliveryWrites) window.__localDeliveryWrites = new Map();
            window.__localDeliveryWrites.set(_stop.id, Date.now() + 90 * 1000);
          }
          const _etaCommitted = await commitDeliveryUpdatesSilently(updatedRemainingWithEtas.map((stop) => ({ id: stop.id, data: { delivery_time_eta: stop.delivery_time_eta } })));
          return _etaCommitted;
        } catch (broadcastError) {
          console.warn(`⚠️ [${status} ETA] silent commit failed:`, broadcastError?.message || broadcastError);
          return 0;
        }
      })();
      // refreshDriverRoute fires AFTER the commit settles — prevents stale-read
      // bounce. Runs OUTSIDE the gate: the queue awaits only the commit, the
      // route refresh is this device's own post-broadcast tidy-up.
      Promise.resolve(_etaCascadeGate).then(() =>
        refreshDriverRoute({
          driverId: delivery.driver_id,
          deliveryDate: delivery.delivery_date,
          forceRefreshDriverDeliveries,
          triggeredBy: `${status}EtaRefresh`,
        })
      ).catch(() => {});
    }

    // 7. Route finished — show EOD dialog, go off-duty, disable location sharing
    // IMPORTANT: The actual setDriverStatus(off_duty) call is deferred to AFTER
    // completionActualTime is resolved (below), so we can pass it as anchorTime.
    // This prevents the backend from re-querying deliveries and picking up a stale
    // or not-yet-written actual_delivery_time for the segment boundary.
    const driverAppUserForEOD = routeIsFinished ? (appUsers || []).find((au) => au?.user_id === delivery.driver_id) : null;
    const driverStatusForEOD = driverAppUserForEOD?.driver_status ?? currentUser?.driver_status;
    if (routeIsFinished) {
      fabControlEvents.notifyDoneButtonClicked();

      // If the current logged-in user IS the completing driver, switch to web-only
      // tracking so they still see their own live location marker. Full tracking
      // (breadcrumbs, native GPS, frequent uploads) stops, but the lightweight
      // heartbeat keeps the self-marker position fresh.
      if (currentUser?.id === delivery.driver_id) {
        try { 
          locationTracker.stopTracking();
          locationTracker.startWebOnlyTracking(currentUser).catch(() => {});
        } catch {}
        if (onDriverStatusChange) onDriverStatusChange('off_duty');
      }

      // Fire the EOD dialog event immediately — don't wait for off-duty server sync
      window.dispatchEvent(new CustomEvent('showRouteSummary', {
        detail: { driverId: delivery.driver_id, deliveryDate: delivery.delivery_date },
      }));
    }

    // 8. Broadcast status-changed event for card-rail and other listeners
    window.dispatchEvent(new CustomEvent('deliveryStatusChanged', {
      detail: { triggeredBy: status, driverId: delivery.driver_id, deliveryDate: delivery.delivery_date, maxStops: 5 },
    }));

    // 9. Tail side-effects (polyline regen) — debounced, fire-and-forget
    // CRITICAL: Pass affectedFullRecords so scheduleCompletionSideEffects can:
    //   (a) pre-seed IDB with the correct optimistic state
    //   (b) register all affected IDs in smartRefreshManager to suppress WS echoes
    //   (c) compute stop_order + isNextDelivery client-side and write to server in one batch
    //   (d) broadcast full records (minus polyline) to remote devices in stop_order
    // Build affectedFullRecords from the setAndCenterNextDelivery result so travel_dist
    // and isNextDelivery changes are included in the batch server write + broadcast.
    const _changedMap = new Map((_setAndCenterResult?.changedDeliveries || []).map(d => [d?.id, d]));
    const affectedFullRecords = [
      { ...delivery, ...criticalUpdate, isNextDelivery: false, ...(_changedMap.get(delivery.id) || {}) },
      ...(nextStop ? [{ ...nextStop, isNextDelivery: true, ...(_changedMap.get(nextStop.id) || {}) }] : []),
      ...(incompleteDeliveries.filter((d) => d.id !== nextStop?.id).map((d) => ({ ...d, ...(_changedMap.get(d.id) || {}) }))),
    ];
    const _terminalSideEffectsPromise = Promise.resolve().then(() =>
      params.scheduleCompletionSideEffects({
        driverId: delivery.driver_id,
        deliveryDate: delivery.delivery_date,
        nextDeliveryId: nextStop?.id || null,
        lastCompletedDeliveryId: delivery.id,
        setOffDuty: routeIsFinished,
        appUserId: currentDriverAppUser?.id || null,
        skipRouteOptimization: true,
        skipNextLegPolylineRefresh: true,
        affectedFullRecords,
        // OWNER DIRECTIVE (Oct 15 2026): out-of-order stop_order resequencing —
        // flag the queue so only out-of-order finishes renumber stop_order.
        completedOutOfOrder: actedOnNextDelivery !== true,
        // OWNER DIRECTIVE (Oct 16 2026 — single broadcast): the queue fires the
        // ONE end-of-action marker AFTER this gate (ETA cascade commit done) and
        // attaches every changed stop ID to it.
        finalBroadcastGate: _etaCascadeGate,
        finalBroadcastChangedIds: _etaCascadeChangedIds,
      }).catch(() => {})
    );

    // 10. Out-of-order terminal action — resequence the remaining route ─────
    // Complete/Fail/Cancel from the stop card menu can target a stop that is NOT
    // the next in line (e.g. stop 5 finished while stops 2-4 are still active).
    // The existing route legs were sequenced assuming that stop sat between its
    // neighbours — finishing it out of order leaves a geometrically wrong polyline
    // and stale stop_order. In-order terminal actions (the common case) keep the
    // zero-API-call path — no HERE/Google calls.
    if (!routeIsFinished && !actedOnNextDelivery) {
      const _actedOrder = Number(delivery?.stop_order) || 9999;
      const _minRemainingOrder = incompleteDeliveries.length > 0
        ? Math.min(...incompleteDeliveries.map((d) => Number(d?.stop_order) || 9999))
        : null;
      // Stale-flag protection: if the acted stop is actually first in line by
      // stop_order, the route order still cannot change — treat as in-order.
      const _wasNaturalNext = _minRemainingOrder === null || _actedOrder <= _minRemainingOrder;
      if (!_wasNaturalNext) {
        console.log(`[Terminal out-of-order] ${status} on non-next stop — background resequencing queued`);
        window.dispatchEvent(new CustomEvent('routeOptimizationStarted', { detail: { source: 'terminal_out_of_order', driverId: delivery.driver_id, deliveryDate: delivery.delivery_date } }));
        // Chain AFTER the completion side-effects queue resolves. The queue writes
        // its authoritative stop_order + isNextDelivery batch to IDB + server
        // first; the optimizer's bulkUpdateDeliveries must land LAST, otherwise
        // the queue's older ordering would partially revert the resequence (the
        // same race that motivated removing the concurrent compute repair in
        // the Start path). No `deliveries` param — the coordinator reads the
        // fresh post-queue IDB state as its source of truth.
        _terminalSideEffectsPromise.then(async () => {
          pauseOfflineMutations();
          try {
            const _ooCoord = await performRouteOptimization({
              driverId: delivery.driver_id,
              deliveryDate: delivery.delivery_date,
              patients,
              stores,
              appUsers,
              source: 'terminal_out_of_order',
              bypassDriverStatus: true,
            }).catch((ooErr) => {
              console.warn('⚠️ [Terminal out-of-order] optimization failed:', ooErr?.message || ooErr);
              return null;
            });
            if (Array.isArray(_ooCoord?.freshDeliveries) && _ooCoord.freshDeliveries.length > 0) {
              window.dispatchEvent(new CustomEvent('deliveriesUpdated', { detail: { triggeredBy: 'terminalOutOfOrder', driverId: delivery.driver_id, deliveryDate: delivery.delivery_date, alreadyOptimized: true, preserveLocalState: true, freshDeliveries: _ooCoord.freshDeliveries } }));
            }
            window.dispatchEvent(new CustomEvent('polylineUpdated', { detail: { driverId: delivery.driver_id, deliveryDate: delivery.delivery_date, source: 'terminal_out_of_order' } }));
          } finally {
            resumeOfflineSync('delivery_actions');
            resumeOfflineMutations();
            try { smartRefreshManager.restart(); } catch (_) {}
            try { backgroundSyncManager.resume(); } catch (_) {}
            try { resumeRealtimeSync(); } catch (_) {}
            window.dispatchEvent(new CustomEvent('routeOptimizationComplete', { detail: { source: 'terminal_out_of_order', driverId: delivery.driver_id, deliveryDate: delivery.delivery_date } }));
          }
        }).catch(() => {});
      }
    }

    // In-order terminal actions: stop order re-sorting intentionally omitted —
    // completing/failing/cancelling the next stop in line does not change the
    // route order. Stop orders remain as-is; only isNextDelivery changes.

    return { nextStop, routeIsFinished, incompleteDeliveries };
  }, [
    FINISHED_STATUSES, allDeliveries, appUsers, patients, stores,
    collapseDriverStopCards, currentDriverAppUser?.id, currentUser, delivery,
    forceRefreshDriverDeliveries, getCurrentLocalTime, localNowParts?.time,
    onDriverStatusChange, params, updateDeliveriesLocally,
  ]);

  return {
    handleRetryDelivery,
    restartCurrentDelivery,
    handleStartAction,
    executeTerminalAction,
  };
}