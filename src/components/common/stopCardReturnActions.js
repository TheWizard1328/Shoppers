/**
 * stopCardReturnActions — extracted from useStopCardActions.jsx (Sep 6 2026).
 * Pure code movement, zero behavior change. Return-stop lifecycle:
 * click (resolve return patient + existing-return merge target), confirm
 * (create/merge via onCreateReturn + COD cleanup + driver notification), cancel.
 */
import { useCallback } from "react";
import { base44 } from '@/api/base44Client';
import { syncDeliverySquareCod } from '../utils/squareCodSync';
import { updateDeliveryLocal } from '../utils/offlineMutations';
import { findExistingReturnDelivery, getEdmontonDate } from '@/components/utils/returnDeliveryBuilder';
import { notifyDriverReturn } from "../utils/deliveryMessaging";
import { dispatchStopCardActionCollapse } from '../utils/stopCardCollapseManager';
import { toast } from 'sonner';

export function useStopCardReturnActions({
  allDeliveries,
  blockCardToggle,
  delivery,
  displayName,
  currentUser,
  appUsers,
  patients,
  store,
  stores,
  onClick,
  onCreateReturn,
  userHasRole,
  isPreparingReturn,
  setIsPreparingReturn,
  isCreatingReturn,
  setIsCreatingReturn,
  returnPatient,
  setReturnPatient,
  showReturnConfirm,
  setShowReturnConfirm,
  existingReturn,
  setExistingReturn,
}) {
  // OWNER FIX (Nov 30 2026): Return must behave like Retry — never die
  // silently. The store's "<Store> Return" patient record was looked up in the
  // loaded patient window only, so when it was missing the button did nothing.
  // Now: local list -> server read -> create the record if it truly is absent.
  const resolveReturnPatientRecord = useCallback(async (resolvedStore) => {
    const returnPatientName = `${String(resolvedStore?.name || '').replace(/-/g, ' ')} Return`;
    const storeId = delivery?.store_id;
    const local = (patients || []).find((p) => p && p.full_name === returnPatientName && p.store_id === storeId);
    if (local) return local;
    try {
      const rows = await base44.entities.Patient.filter({ full_name: returnPatientName, store_id: storeId }, '-created_date', 5);
      const server = (rows || []).find((p) => p && p.store_id === storeId);
      if (server) return server;
    } catch (err) {
      console.warn('[Return] return-patient server read failed:', err?.message || err);
    }
    try {
      const created = await base44.entities.Patient.create({
        full_name: returnPatientName,
        store_id: storeId,
        address: resolvedStore?.address || 'N/A',
        ...(resolvedStore?.phone ? { phone: resolvedStore.phone } : {}),
        ...(resolvedStore?.city_id ? { city_id: resolvedStore.city_id } : {})
      });
      if (created?.id) {
        toast.success(`Created the ${returnPatientName} stop record`);
        return created;
      }
    } catch (err) {
      console.error('[Return] return-patient create failed:', err?.message || err);
    }
    return null;
  }, [delivery?.store_id, patients]);

  const handleReturnClick = useCallback(async (e) => {
    e?.preventDefault?.();
    e?.stopPropagation?.();
    if (isPreparingReturn || showReturnConfirm) return;
    blockCardToggle(e, { keepExpanded: true });
    setIsPreparingReturn(true);
    try {
      const resolvedStore = store || stores.find((s) => s && s.id === delivery?.store_id);
      if (!delivery || !resolvedStore) {
        toast.error('Return needs a delivery and its store');
        return;
      }
      const foundReturnPatient = await resolveReturnPatientRecord(resolvedStore);
      if (!foundReturnPatient) {
        toast.error('Could not open the store Return stop');
        return;
      }
      // If the driver's route already has an incomplete return stop for this store,
      // the dialog switches to "add to existing return" mode (merge instead of create).
      const foundExistingReturn = findExistingReturnDelivery({
        allDeliveries,
        originalDelivery: delivery,
        returnPatient: foundReturnPatient,
        routeDate: getEdmontonDate()
      });
      setExistingReturn(foundExistingReturn || null);
      setReturnPatient(foundReturnPatient);
      setShowReturnConfirm(true);
    } finally {
      setIsPreparingReturn(false);
    }
  }, [allDeliveries, blockCardToggle, delivery, isPreparingReturn, patients, resolveReturnPatientRecord, setExistingReturn, setIsPreparingReturn, setReturnPatient, setShowReturnConfirm, showReturnConfirm, store, stores]);

  const handleConfirmReturn = useCallback(async (e, targetDate = null) => {
    e?.preventDefault?.();
    e?.stopPropagation?.();
    if (!onCreateReturn) {
      toast.error('Return is unavailable on this card');
      return;
    }
    if (!returnPatient) {
      toast.error('Return stop could not be resolved');
      return;
    }
    if (isCreatingReturn) return;
    setIsCreatingReturn(true);
    const selectedReturnPatient = returnPatient;
    const resolvedStore = store || stores.find((s) => s && s.id === delivery?.store_id);
    let createdReturnResult = null;
    try {
      createdReturnResult = await onCreateReturn({ originalDelivery: delivery, returnPatient: selectedReturnPatient, store: resolvedStore, targetDate, _skipPickupCreation: true });
      // handleCreateReturn returns { merged: boolean, delivery } — unwrap for the
      // background tasks below (COD cleanup + driver notification run in both paths).
      const createdReturnDelivery = createdReturnResult?.delivery || createdReturnResult;
      setShowReturnConfirm(false);
      setReturnPatient(null);
      setExistingReturn(null);
      dispatchStopCardActionCollapse();
      onClick?.(null);
      // Use the RETURN delivery's actual date (today), NOT the original delivery's date.
      // handleCreateReturn already ran performRouteOptimization with the correct date,
      // so we only need COD cleanup + notification here — no redundant optimization.
      const _returnDeliveryDate = createdReturnResult?.delivery?.delivery_date || createdReturnDelivery?.delivery_date || createdReturnDelivery?.data?.delivery_date;
      window.dispatchEvent(new CustomEvent('deliveriesUpdated', { detail: { triggeredBy: 'return', driverId: delivery.driver_id, deliveryDate: _returnDeliveryDate } }));
      Promise.resolve().then(async () => {
        try {
          const backgroundTasks = [];
          // Fresh GPS fix on return too (owner directive Sep 24 2026).
          if (userHasRole(currentUser, 'driver') && currentUser.id === delivery.driver_id) {
            backgroundTasks.push(import('../utils/stopCompletionGpsFix').then(({ recordStopCompletionGpsFix }) => recordStopCompletionGpsFix({ currentUser, deliveryDate: _returnDeliveryDate || delivery.delivery_date })));
          }
          if ((delivery.cod_total_amount_required || 0) > 0) {
            // Catalog cleanup: returned → the Square register item is removed.
            backgroundTasks.push(Promise.resolve(syncDeliverySquareCod(delivery.id, { status: 'returned' })));
            // AUDIT STAMP (owner rule REVISED Oct 8 2026): cod_returned_at
            // does NOT release the amount — the failed COD KEEPS showing on
            // Square Balances and keeps its deduction until an actual Square
            // refund is detected or manually marked on the red Failed badge.
            const _returnedStamp = { cod_returned_at: new Date().toISOString(), returned_at: new Date().toISOString() };
            backgroundTasks.push(updateDeliveryLocal(delivery.id, _returnedStamp, { skipSmartRefresh: true }).catch(() => null));
            backgroundTasks.push(base44.entities.Delivery.update(delivery.id, _returnedStamp).catch(() => null));
          }
          if (userHasRole(currentUser, 'driver')) backgroundTasks.push(notifyDriverReturn({ driver: currentUser, patientName: displayName, delivery: createdReturnDelivery || delivery, store, appUsers }));
          await Promise.allSettled(backgroundTasks);
        } catch {}
      });
    } catch (err) {
      // OWNER FIX (Nov 30 2026): a failed return used to throw with no
      // feedback, leaving the dialog up and the button looking dead.
      console.error('[Return] create failed:', err);
      toast.error(`Return failed: ${err?.message || 'unknown error'}`);
      setShowReturnConfirm(false);
      setReturnPatient(null);
      setExistingReturn(null);
    } finally {
      setIsCreatingReturn(false);
    }
  }, [appUsers, currentUser, delivery, displayName, isCreatingReturn, onClick, onCreateReturn, returnPatient, setExistingReturn, setIsCreatingReturn, setReturnPatient, setShowReturnConfirm, store, stores, userHasRole]);

  const handleCancelReturn = useCallback((e) => {
    e?.preventDefault?.();
    e?.stopPropagation?.();
    setShowReturnConfirm(false);
    setReturnPatient(null);
    setExistingReturn(null);
  }, [setExistingReturn, setReturnPatient, setShowReturnConfirm]);

  return {
    handleReturnClick,
    handleConfirmReturn,
    handleCancelReturn,
  };
}
