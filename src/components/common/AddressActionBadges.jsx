import React from 'react';
import GpsPinBadge from './GpsPinBadge';

/**
 * GPS map-pin badge used on the ADDRESS label row of the Add to Route / Edit
 * Delivery / Edit Patient / InterStore forms, beside the Change chip.
 *
 * OWNER CORRECTION Dec 1 2026: the DISTANCE REFRESH chip is the one that moved to
 * the Store label row (see DistanceRefreshBadge), not this pin — the pin stays
 * here. Pickup rows keep their pin on the Pickup Store row (mapOnly).
 */
export default function AddressActionBadges({
  patient = null,
  store = null,
  delivery = null,
  currentUser = null,
  disabled = false,
  polylineDelivery = null, // full Delivery record from the Edit Delivery form (owner map routing)
  fromStore = null, // InterStore: green From marker
  toStore = null, // InterStore: blue To marker
  driverPin = null, // InterStore: driver marker when the driver is on duty
  className = '',
}) {
  return (
    <div className={`flex items-center gap-1 ${className}`}>
      <GpsPinBadge
        patient={patient}
        store={store}
        delivery={delivery}
        currentUser={currentUser}
        disabled={disabled}
        polylineDelivery={polylineDelivery}
        fromStore={fromStore}
        toStore={toStore}
        driverPin={driverPin} />
    </div>
  );
}