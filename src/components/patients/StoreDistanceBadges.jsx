import React from 'react';
import DistanceFromStoreBadge from '@/components/common/DistanceFromStoreBadge';
import GpsPinBadge from '@/components/common/GpsPinBadge';

/**
 * Store label row chips (owner request Dec 1 2026): the round GPS pin badge now
 * sits UP here beside the "Distance from store" badge, instead of next to the
 * Change chip on the address row.
 */
export default function StoreDistanceBadges({ distanceKm, patient = null, store = null, currentUser = null, disabled = false }) {
  return (
    <div className="flex items-center gap-1 shrink-0">
      <GpsPinBadge patient={patient} store={store} currentUser={currentUser} disabled={disabled} />
      <DistanceFromStoreBadge distanceKm={distanceKm} />
    </div>
  );
}