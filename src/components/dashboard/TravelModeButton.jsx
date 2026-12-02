import React, { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Bike, Car, Footprints } from 'lucide-react';
import { normalizeTravelMode, updatePreferredTravelMode } from '@/components/dashboard/travelModeHelpers';
import { useWinterModeEnabled, displayTravelMode } from '@/components/utils/travelModeDisplay';

const modeConfig = {
  driving: { label: 'Driving', icon: Car },
  cycling: { label: 'Cycling', icon: Bike },
  pedestrian: { label: 'Walking', icon: Footprints },
};

export default function TravelModeButton({ currentUser, appUsers = [], value, onChange, disabled = false, selectedDriverId }) {
  // Target the selected driver if provided and different from current user, otherwise fall back to current user
  const targetUserId = (selectedDriverId && selectedDriverId !== 'all') ? selectedDriverId : currentUser?.id;
  const appUser = appUsers.find((user) => user?.user_id === targetUserId);
  const [optimisticMode, setOptimisticMode] = useState(normalizeTravelMode(value));
  const currentMode = optimisticMode;
  const isCycling = currentMode === 'cycling';
  // OWNER REQUEST (Dec 2 2026): winter mode shows a walking man for cycling.
  const winterOn = useWinterModeEnabled();
  const shownMode = displayTravelMode(currentMode, winterOn);
  const isWalking = shownMode === 'pedestrian';
  const CurrentIcon = isWalking ? Footprints : shownMode === 'cycling' ? Bike : Car;

  useEffect(() => {
    if (value) setOptimisticMode(normalizeTravelMode(value));
  }, [value]);

  const handleToggle = async () => {
    if (disabled || !appUser?.id) return;
    const nextValue = isCycling ? 'driving' : 'cycling';
    setOptimisticMode(nextValue);
    window.dispatchEvent(new CustomEvent('driverTravelModeChanged', {
      detail: { driverId: targetUserId, travelMode: nextValue }
    }));
    onChange?.(nextValue);
    await updatePreferredTravelMode(appUsers, targetUserId, nextValue);
  };

  if (!currentUser) return null;

  return (
    <Button
      variant="outline"
      size="sm"
      onClick={handleToggle}
      disabled={disabled}
      className="h-8 w-8 p-0 flex-shrink-0 text-body bg-surface" style={{ borderColor: 'var(--border-slate-300)' }}
      title={disabled ? 'Available during active route only' : isWalking ? 'Walking' : isCycling ? 'Cycling' : 'Driving'}
      aria-label={disabled ? 'Travel mode unavailable' : isWalking ? 'Switch from walking mode' : isCycling ? 'Switch from cycling mode' : 'Switch from driving mode'}
    >
      <CurrentIcon className="w-3.5 h-3.5" />
    </Button>
  );
}