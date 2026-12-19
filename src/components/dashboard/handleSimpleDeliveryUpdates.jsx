import { updateDeliveryLocal } from "@/components/utils/offlineMutations";
import { invalidate } from "@/components/utils/dataManager";
import { smartRefreshManager } from "@/components/utils/smartRefreshManager";
import { normalizeCodType, codTypeLabel } from '@/components/utils/codPaymentTypes';

export async function handleNotesUpdate(deliveryId, notes, { refreshData }) {
  try {
    await updateDeliveryLocal(deliveryId, { delivery_notes: notes });
    invalidate('Delivery');
    await refreshData();
  } catch (error) {
    console.error('Error updating delivery notes:', error);
    alert('Failed to update notes. Please try again.');
  }
}

export async function handleCODUpdate(deliveryId, codPayments, {
  deliveriesWithStopOrder, updateDeliveriesLocally, setIsEntityUpdating
}) {
  setIsEntityUpdating(true);
  await new Promise((resolve) => setTimeout(resolve, 100));
  try {
    const delivery = deliveriesWithStopOrder.find((d) => d?.id === deliveryId);
    if (!delivery) throw new Error('Delivery not found');
    // Two callers, one handler (Dec 5 2026): the stop card passes the payments
    // ARRAY, and the delivery card's collection-type editor passes a PATCH
    // ({ cod_payment_type, cod_payments }) so its change reaches the rows every
    // badge and every balance actually reads instead of only the legacy field.
    const updateData = Array.isArray(codPayments)
      ? { cod_payments: codPayments }
      : (codPayments && typeof codPayments === 'object' ? codPayments : { cod_payments: codPayments });
    // OWNER REPORT (Dec 5 2026, Shirley Solderer): changing the type in this
    // editor wrote ONLY cod_payments. It left cod_card_spend_at and
    // cod_confirmed_collected standing and wrote no correction note, so the
    // Square ledger sync read the delivery as card money and put Debit straight
    // back. Every type change now carries the same stamps and the same note as
    // the Balances picker, which is what the sync's owner-correction lock reads.
    const nextRows = Array.isArray(updateData.cod_payments) ? updateData.cod_payments : null;
    if (nextRows && nextRows.length > 0) {
      const rawType = String(nextRows[0]?.type || '');
      const norm = normalizeCodType(rawType) || rawType.trim().toLowerCase();
      const isCard = norm === 'debit' || norm === 'credit';
      const hasRefundRow = nextRows.some((r) => normalizeCodType(r?.type) === 'refund');
      // REFUND KEEPS THE CARD STAMPS (owner report Dec 18 2026): "when I mark a
      // COD delivery as Request Refund the system is removing the Card Spend
      // status." A refund request is NOT a tender change — the card was already
      // swiped and the money stays on it until the COD is marked Refunded on
      // Square Balances — so cod_card_spend_at and the collection confirmation
      // are left exactly as they were. Only a real non-card tender (Cash,
      // E-Transfer, Cheque) clears them.
      if (isCard) {
        updateData.cod_card_spend_at = new Date().toISOString();
      } else if (!hasRefundRow) {
        updateData.cod_card_spend_at = '';
        updateData.cod_confirmed_collected = false;
        updateData.cod_confirmed_collected_at = '';
      }
      // REFUND collection type (owner request Dec 18 2026): "the original
      // delivery's drivers note should have a note added to say, 'Refund
      // Requested.'" Any Refund row wins the note, so a Refund delivery never
      // reads as cash collected. Deduped by the marker text, and the existing
      // note is always kept.
      const marker = hasRefundRow
        ? 'Refund Requested.'
        : isCard
        ? `Paid Via Drivers ${codTypeLabel(rawType) || rawType} card.`
        : norm === 'cheque' ? 'Collected by cheque.'
        : norm === 'e-transfer' ? 'Collected by e-transfer.'
        : 'Collected in cash.';
      // REFUND REQUEST FLAG (owner request Dec 18 2026): "there is supposed to be
      // the red pending request badge at the top of the dashboard for the
      // affected dispatcher to let them know of the refund needed." The request
      // has to be findable with a plain entity query, so the Refund collection
      // type stamps the delivery here and the flag clears the moment the
      // collection type is changed away from Refund.
      if (hasRefundRow) {
        updateData.cod_refund_requested = true;
        if (!delivery.cod_refund_requested) {
          updateData.cod_refund_requested_at = new Date().toISOString();
          updateData.cod_refund_requested_by_name = String(delivery.driver_name || '');
        }
      } else {
        updateData.cod_refund_requested = false;
        updateData.cod_refund_requested_at = '';
        updateData.cod_refund_requested_by_name = '';
      }
      const notes = String(delivery.delivery_notes || '');
      if (!notes.includes(marker)) {
        // OWNER REQUEST (Dec 18 2026): "the Refund Requested should be added as
        // a new line." The refund marker goes on its own line under whatever the
        // driver already wrote; the other collection markers keep their inline
        // join so nothing else about the notes changes.
        updateData.delivery_notes = notes
          ? (hasRefundRow ? `${notes.replace(/\s+$/, '')}\n${marker}` : `${notes} ${marker}`)
          : marker;
      }
    } else if (nextRows) {
      // Every payment row was removed: nothing is being requested any more.
      updateData.cod_refund_requested = false;
      updateData.cod_refund_requested_at = '';
      updateData.cod_refund_requested_by_name = '';
    }
    await updateDeliveryLocal(deliveryId, updateData, { skipSmartRefresh: true });
    if (updateDeliveriesLocally) {
      updateDeliveriesLocally([{ ...delivery, ...updateData }], false);
    }
    smartRefreshManager.registerPendingUpdate(deliveryId, delivery.driver_id, delivery.delivery_date);
  } catch (error) {
    console.error('❌ [COD Update] FAILED', error);
    alert(`Failed to update COD payments: ${error.message}`);
    throw error;
  } finally {
    setIsEntityUpdating(false);
  }
}

/**
 * Syncs FAB refs after a status update (non-last stop, phase > 1) to prevent phase-bounce.
 */
export function syncFabRefsForPhase(phase, refs) {
  const { isMapViewLockedRef, mapViewPhaseRef, pendingPhaseRef, mapLockTimeoutRef, mapLockExpiresAtRef, setIsMapViewLocked } = refs;
  isMapViewLockedRef.current = true;
  mapViewPhaseRef.current = phase;
  pendingPhaseRef.current = phase;
  setIsMapViewLocked(true);
  if (mapLockTimeoutRef.current) {
    clearTimeout(mapLockTimeoutRef.current);
    mapLockTimeoutRef.current = null;
  }
  mapLockExpiresAtRef.current = null;
}