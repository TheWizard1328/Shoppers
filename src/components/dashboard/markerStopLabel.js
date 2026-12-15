import { isInterStoreDelivery } from '../utils/interStoreDisplayName';

/**
 * Returns the stop-row label for a marker inside a clustered
 * "stops at this location" map balloon.
 *
 * Distinguishes Inter-Store Pickups (ISP) and Dropoffs (ISD) from
 * regular Store Pickups and patient deliveries so the cluster balloon
 * correctly reflects what each stop actually is.
 *
 * OWNER REQUEST (Dec 15 2026): "if there happens to be two deliveries the same
 * location for different stores the dispatchers should just be seeing
 * information in the info bubble for their patient, the other patients at the
 * same location for other stores should just say '[Store name] delivery'".
 * A dispatcher therefore passes a viewer scope ({ maskOtherStores, storeIds });
 * a stop whose store is not one of the dispatcher's own stores loses the
 * patient's name and reads as "<Store name> delivery" instead. Admins, the app
 * owner and store owners never pass a scope, so nothing changes for them.
 */
export function getMarkerStopLabel(m, viewerScope = null) {
  if (!m) return 'Patient';
  if (isInterStoreDelivery(m.delivery_id)) {
    const isISP = String(m.delivery_id || '').toUpperCase().startsWith('ISP-');
    return isISP ? 'Inter-Store Pickup' : 'Inter-Store Dropoff';
  }
  if (m.markerType === 'pickup') return 'Store Pickup';
  if (viewerScope?.maskOtherStores) {
    const storeId = String(m.store?.id || m.store_id || '');
    const ownStoreIds = viewerScope.storeIds;
    // No store on the marker or no scoping list: leave the row as it was rather
    // than hiding a name the viewer is entitled to.
    if (storeId && ownStoreIds && ownStoreIds.size > 0 && !ownStoreIds.has(storeId)) {
      const storeName = m.store?.name || m.store?.store_name || 'Store';
      // Same wording the single-stop placeholder balloon already uses
      // (MarkerInfoBalloon getPlaceholderLabel: "<Store name> Delivery"), so a
      // clustered row and a lone other-store pin read identically.
      return `${storeName} Delivery`;
    }
  }
  return m.patient?.full_name || 'Patient';
}
