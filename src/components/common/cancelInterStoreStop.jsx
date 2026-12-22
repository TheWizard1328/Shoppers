/**
 * cancelInterStoreStop.jsx
 * OWNER REQUEST (Dec 22 2026): "I now need a cancel option for interstore
 * pickups. Not only in the pop-up menu on the stock card but also in the edit
 * form." Plus two follow-ups: "a canceled interstore pickup does not show the
 * confirmation dialog for creating an interstore drop off" and "a canceled
 * interstore pickup also counts as a paid delivery as though it was completed".
 *
 * A CANCEL is not a DELETE. The transfer record stays on the route (status
 * 'cancelled', a terminal state the rest of the app already understands, and
 * Restart can revive it), because a deleted inter-store leg would leave the
 * paired leg and the payroll trail pointing at nothing.
 *
 * THE PAIR: an inter-store transfer is two Delivery rows. ISD.puid ===
 * ISP.stop_id (the same link enforceIspBeforeIsd uses to keep the drop-off after
 * its pickup). Cancelling one leg cancels the other unfinished leg too, so the
 * driver is never sent to drop off something that was never picked up.
 *
 * PAY: the pickup leg is paid as though it had been completed (the driver still
 * drove to the source store). The drop-off leg is NOT paid, otherwise a
 * cancelled transfer would bill two deliveries for one trip; the payroll side
 * pays only cancelled PICKUP legs.
 */
import { base44 } from '@/api/base44Client';
import { offlineDB } from '@/components/utils/offlineDatabase';
import { updateDelivery } from '@/components/utils/entityMutations';
import { sendDeliveryMessage } from '@/components/utils/deliveryMessaging';
import { getDeliveryType } from '@/components/utils/deliveryTypeUtils';
import { generateCompletionTimestamp } from '@/components/utils/timeRoundingHelper';

const TERMINAL = ['completed', 'failed', 'cancelled'];

/** 'Pickup' or 'Drop Off' — the wording used on every button and message. */
export const interStoreLegLabel = (delivery) =>
  (getDeliveryType(delivery) === 'ISD' ? 'Drop Off' : 'Pickup');

/** Human name for the transfer, e.g. "Kingsway to Bonnie Doon". */
export const interStoreTransferName = (delivery) => {
  const from = delivery?._interstore_source_name || '';
  const to = delivery?._interstore_dest_name || '';
  if (from && to) return `${from} to ${to}`;
  return delivery?.patient_name || 'InterStore transfer';
};

/** Reads the cached deliveries offline-first so no network call is needed. */
async function cachedDeliveries(delivery) {
  let rows = [];
  try {
    rows = (await offlineDB.getAll(offlineDB.STORES.DELIVERIES)) || [];
  } catch (_) { rows = []; }
  if (rows.length) return rows;
  try {
    rows = await base44.entities.Delivery.filter(
      { delivery_date: delivery?.delivery_date }, '-created_date', 500,
    );
  } catch (_) { rows = []; }
  return rows || [];
}

/**
 * The other leg of the same transfer, or null.
 *
 * THE LINK IS THE SHARED puid, NOT ISD.puid === ISP.stop_id. routeRules.js
 * documents that stop_id link, but it does not hold in the real data: of 66
 * inter-store drop-offs in Oct-Dec 2026 only 2 matched an ISP that way. What the
 * records actually share is `puid` plus the same source/destination pair
 * (e.g. ISP puid 'vUs' and its ISD both carry Lakeland Ridge -> Sherwood Pk
 * Mall). puid alone is not unique either (two unrelated transfers on Dec 17 both
 * used 'Wkm' from different sources), so the source/destination pair is required
 * whenever both sides carry it. Same-day is preferred; a next-day drop-off
 * created for the same transfer still matches, because cancelling the pickup
 * means those bags never leave.
 */
export async function findInterStorePartner(delivery, rows = null) {
  const type = getDeliveryType(delivery);
  if (type !== 'ISP' && type !== 'ISD') return null;
  const selfPuid = String(delivery?.puid || '');
  if (!selfPuid) return null;

  const list = rows || await cachedDeliveries(delivery);
  const wantType = type === 'ISP' ? 'ISD' : 'ISP';
  const selfSource = String(delivery?._interstore_source_id || '');
  const selfDest = String(delivery?._interstore_dest_id || '');

  const candidates = (list || []).filter((d) => {
    if (!d || d.id === delivery.id) return false;
    if (getDeliveryType(d) !== wantType) return false;
    if (String(d.puid || '') !== selfPuid) return false;
    const source = String(d._interstore_source_id || '');
    const dest = String(d._interstore_dest_id || '');
    // Both sides carry the pair: it must be the SAME pair.
    if (selfSource && source && selfSource !== source) return false;
    if (selfDest && dest && selfDest !== dest) return false;
    return true;
  });
  if (!candidates.length) return null;
  const sameDay = candidates.filter((d) => d.delivery_date === delivery.delivery_date);
  return (sameDay.length ? sameDay : candidates)[0];
}

/**
 * Cancel an inter-store stop (and its unfinished partner leg).
 * Returns { cancelled: [ids], partner, leg } — or null when there was nothing
 * to cancel.
 */
export async function cancelInterStoreStop({ delivery, currentUser, appUsers = [], rows = null }) {
  if (!delivery?.id) return null;
  const type = getDeliveryType(delivery);
  if (type !== 'ISP' && type !== 'ISD') return null;
  // OWNER REPORT (Dec 22 2026): a COMPLETED transfer still needs cancelling —
  // he edits the finished pickup to correct it. Only an already-cancelled leg
  // has nothing left to do. A completed/failed leg is still payable as a pickup
  // (the payroll rule counts cancelled pickups), so no pay is lost by this.
  if (String(delivery.status || '') === 'cancelled') return null;

  const partner = await findInterStorePartner(delivery, rows);
  const leg = interStoreLegLabel(delivery);
  const transfer = interStoreTransferName(delivery);

  const targets = [delivery];
  if (partner && !TERMINAL.includes(String(partner.status || ''))) targets.push(partner);

  const cancelled = [];
  for (const target of targets) {
    // OWNER REQUEST (Dec 22 2026): "for a canceled interstore pickup the arrival
    // time and actual delivery time should still be present on the form and filled
    // in correctly like it was completed." The edit form reads arrival_time and
    // actual_delivery_time straight off the record (InterStoreFormContent line
    // ~343), so a cancelled pickup left them blank and looked like it never
    // happened. Stamp the pickup leg with the same generator the completion path
    // uses (five-minute rounding, first/last stop rules included) when the leg is
    // being cancelled without them. A leg that already carries them keeps them.
    const isPickupLeg = getDeliveryType(target) === 'ISP';
    const stamp = {};
    if (isPickupLeg && (!target.arrival_time || !target.actual_delivery_time)) {
      try {
        const when = generateCompletionTimestamp(target, rows || [], TERMINAL);
        if (!target.arrival_time) stamp.arrival_time = when;
        if (!target.actual_delivery_time) stamp.actual_delivery_time = when;
      } catch (err) {
        console.warn('[InterStoreCancel] timestamp stamp failed', err?.message || err);
      }
    }
    const patch = {
      status: 'cancelled',
      ...stamp,
      // A cancelled stop must never stay the route's next stop. The optimizer
      // run below re-elects the real next stop; this only drops the dead one.
      ...(target.isNextDelivery === true ? { isNextDelivery: false } : {}),
    };
    try {
      await updateDelivery(target.id, patch, { skipSmartRefresh: true });
      cancelled.push(target.id);
    } catch (err) {
      console.warn('[InterStoreCancel] update failed', target?.id, err?.message || err);
    }
  }

  // Tell the assigned driver, in-app, the same way a cancelled store pickup does.
  const driverId = delivery.driver_id || partner?.driver_id;
  const driverDate = delivery.delivery_date;
  if (driverId) {
    try {
      const driverAppUser = (appUsers || []).find((u) => u?.user_id === driverId || u?.id === driverId);
      const senderId = currentUser?.id || 'system';
      const senderName = currentUser?.user_name || currentUser?.full_name || 'Dispatcher';
      await sendDeliveryMessage({
        senderId,
        senderName,
        receiverId: driverId,
        receiverName: driverAppUser?.user_name || driverAppUser?.full_name || 'Driver',
        content: `🚫 InterStore ${leg.toLowerCase()} cancelled: ${transfer}. No drop off needed.`,
      }).catch(() => {});
    } catch (_) { /* messaging is best effort */ }
  }

  // OWNER DIRECTIVE (Dec 22 2026): "there seems to be a route optimization
  // happening when I cancel an IPS. There should not be." The cancel used to run
  // performRouteOptimization(preserveExistingOrder) purely to move the next flag,
  // and that re-sequenced the whole route and spent provider calls. Cancelling a
  // transfer now touches the NEXT FLAG ONLY: the dead leg is already 'cancelled'
  // (a finished status), so the local pass cannot elect it, and stop_order, the
  // polylines and the ETAs are all left exactly as they were. The next leg's
  // polyline redraws itself the normal way as the driver moves.
  if (driverId && driverDate) {
    try {
      const { computeNextDeliveryState } = await import('@/components/utils/clientNextDelivery');
      const dayRows = await offlineDB.getByDate(offlineDB.STORES.DELIVERIES, driverDate).catch(() => []);
      const driverRows = (dayRows || []).filter((row) => row?.driver_id === driverId);
      if (driverRows.length) {
        // Only elect a next stop for a driver who is actually on duty; an off-duty
        // driver's route shows no next stop, so leave the flags cleared.
        const driverAppUser = (appUsers || []).find((u) => u?.user_id === driverId || u?.id === driverId);
        const driverStatus = driverAppUser?.driver_status === 'off_duty' ? 'off_duty' : 'on_duty';
        const { changedDeliveries = [] } = computeNextDeliveryState({
          deliveries: driverRows,
          driverStatus,
          targetDeliveryId: null,
        }) || {};
        if (changedDeliveries.length) {
          await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, changedDeliveries).catch(() => null);
          for (const row of changedDeliveries) {
            if (row?.isNextDelivery === undefined) continue;
            updateDelivery(row.id, { isNextDelivery: row.isNextDelivery === true }, { skipSmartRefresh: true }).catch(() => null);
          }
        }
      }
    } catch (err) {
      console.warn('[InterStoreCancel] next-stop repair failed', err?.message || err);
    }
  }

  window.dispatchEvent(new CustomEvent('deliveriesUpdated', {
    detail: {
      triggeredBy: 'cancelInterStore',
      driverId,
      deliveryDate: driverDate,
      updatedDeliveryIds: cancelled,
    },
  }));

  return { cancelled, partner, leg, transfer };
}
