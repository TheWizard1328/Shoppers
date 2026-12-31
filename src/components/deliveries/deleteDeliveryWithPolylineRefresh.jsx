import { base44 } from "@/api/base44Client";
import { deleteDeliveryLocal } from "../utils/entityMutations";
import { invalidate } from "../utils/dataManager";
import { markDeleted } from "../utils/deletedDeliveryRegistry";

export async function deleteDeliveryWithPolylineRefresh({ deliveryId, deliveries, setAllDeliveries }) {
  const deletedDelivery = (deliveries || []).find((delivery) => delivery?.id === deliveryId) || null;

  // CRITICAL: Register deletion before any async work to prevent resurrection.
  if (deletedDelivery) {
    markDeleted(deliveryId, deletedDelivery);
  }

  setAllDeliveries((prev) => prev.filter((delivery) => delivery.id !== deliveryId));
  await deleteDeliveryLocal(deliveryId);

  // OWNER REQUEST (Dec 30 2026): deleting a return stop re-opens the failed
  // deliveries it was carrying, so their Retry/Return buttons come back and the
  // red count on the stats card recounts. The deleted record is the only place
  // the patient names, their failure dates and the store live, so this must run
  // from here, after the delete, with the record in hand.
  if (deletedDelivery) {
    const { reopenFailedOriginalsForReturn } = await import("../utils/returnReopenOnDelete");
    await reopenFailedOriginalsForReturn(deletedDelivery).catch(() => null);
  }

  const shouldSkipPolylineRefresh = ['pending', 'Staged'].includes(String(deletedDelivery?.status || ''));

  if (!shouldSkipPolylineRefresh && deletedDelivery?.driver_id && deletedDelivery?.delivery_date) {
    // Check if any active stops remain for this driver/date after deletion.
    // Terminal statuses don't count as "active" for routing purposes.
    const TERMINAL_STATUSES = ['completed', 'failed', 'cancelled'];
    const remainingActiveStops = (deliveries || []).filter(
      (d) => d && d.id !== deliveryId
        && d.driver_id === deletedDelivery.driver_id
        && d.delivery_date === deletedDelivery.delivery_date
        && !TERMINAL_STATUSES.includes(String(d.status || ''))
    );

    if (remainingActiveStops.length > 0) {
      let _optimizeResult = null;
      // Declared outside the try so the deviation transfer below can see it.
      let _wasNext = false;
      try {
        // Deleting an active stop changes the route — run full optimization then regenerate polylines.
        // Oct 9 2026: if the deleted stop WAS isNextDelivery, the engine would
        // stamp isNextDelivery=false on every remaining stop mid-route (explicit
        // flag gone + route in progress → nextStopId null) and never re-elect a
        // next delivery. clearNextDeliveryLock makes the engine re-elect the
        // first active stop of the re-optimized route as next.
        const _INACTIVE = ['pending', 'Staged', 'completed', 'failed', 'cancelled'];
        _wasNext = !_INACTIVE.includes(String(deletedDelivery?.status || '')) && !!deletedDelivery?.isNextDelivery;
        const { performRouteOptimization } = await import('@/components/utils/routeOptimizationCoordinator');
        _optimizeResult = await performRouteOptimization({
          driverId: deletedDelivery.driver_id,
          deliveryDate: deletedDelivery.delivery_date,
          bypassDriverStatus: true,
          source: 'delete_delivery',
          clearNextDeliveryLock: _wasNext,
        });
      } catch (error) {
        console.warn("[deleteDeliveryWithPolylineRefresh] Route optimization failed:", error?.message || error);
      }

      // OWNER REPORT (Dec 9 2026): a deleted next stop takes its deviation
      // points with it unless they are handed to the stop the re-optimized
      // route now flags as next. Captured above, transferred here.
      if (_wasNext && deletedDelivery) {
        try {
          const { transferDeviationsAfterDelete } = await import('@/components/utils/deviationTransferOnDelete');
          await transferDeviationsAfterDelete({
            deletedStop: deletedDelivery,
            driverId: deletedDelivery.driver_id,
            deliveryDate: deletedDelivery.delivery_date,
            freshDeliveries: _optimizeResult?.freshDeliveries || null,
            deliveries: remainingActiveStops,
            source: 'delete_delivery',
          });
        } catch (transferErr) {
          console.warn('[deleteDeliveryWithPolylineRefresh] Deviation transfer failed (non-blocking):', transferErr?.message || transferErr);
        }
      }
    } else {
      console.log('[deleteDeliveryWithPolylineRefresh] No active stops remaining after delete — skipping optimization & polyline regen');
    }
  }

  invalidate("Delivery");
}