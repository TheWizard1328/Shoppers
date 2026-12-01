import React from 'react';
import DistanceFromStoreBadge from '@/components/common/DistanceFromStoreBadge';
import DistanceRefreshBadge from '@/components/common/DistanceRefreshBadge';

/**
 * Store label row chips (owner correction Dec 1 2026): the DISTANCE REFRESH chip
 * sits up here beside the "Distance from store" badge, on the Store row. The GPS
 * map pin stays on the address row (AddressActionBadges).
 */
export default function StoreDistanceBadges({
  distanceKm,
  patient = null,
  store = null,
  delivery = null,
  currentUser = null,
  disabled = false,
  onDistanceUpdated,
  onPaidKmOverrideCleared,
  onError,
}) {
  return (
    <div className="flex items-center gap-1 shrink-0">
      <DistanceRefreshBadge
        patient={patient}
        store={store}
        delivery={delivery}
        currentUser={currentUser}
        disabled={disabled}
        onDistanceUpdated={onDistanceUpdated}
        onPaidKmOverrideCleared={onPaidKmOverrideCleared}
        onError={onError} />
      <DistanceFromStoreBadge distanceKm={distanceKm} />
    </div>
  );
}