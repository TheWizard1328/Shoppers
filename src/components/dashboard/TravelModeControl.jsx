import React from 'react';
import { Button } from '@/components/ui/button';
import { Bike, Car, Footprints } from 'lucide-react';
import ModeSelectionDialog from '@/components/dashboard/ModeSelectionDialog';
import { getNextModeValue } from '@/components/dashboard/modeButtonHelpers';
import { normalizeTravelMode, updatePreferredTravelMode } from '@/components/dashboard/travelModeHelpers';
import { useWinterModeEnabled, displayTravelMode } from '@/components/utils/travelModeDisplay';

export default function TravelModeControl({
  currentUser,
  appUsers = [],
  value,
  onChange,
  disabled = false,
  dialogOpen = false,
  onDialogOpenChange,
  nearbyStops = [],
  selectedStopIds = [],
  onToggleStop,
  returnToCurrentLocation = false,
  onToggleReturn,
  onOptimize,
  isSubmitting = false,
  renderDialogOutside = false,
}) {
  const currentMode = normalizeTravelMode(value) === 'cycling' ? 'cycling' : 'driving';
  const isCycling = currentMode === 'cycling';
  // OWNER REQUEST (Dec 2 2026): winter mode shows a walking man for cycling.
  const winterOn = useWinterModeEnabled();
  const shownMode = displayTravelMode(currentMode, winterOn);
  const CurrentIcon = shownMode === 'pedestrian' ? Footprints : shownMode === 'cycling' ? Bike : Car;

  const handleClick = async () => {
    if (disabled || !currentUser) return;
    const nextMode = getNextModeValue(currentMode);
    if (nextMode === 'cycling') {
      onDialogOpenChange?.(true);
      return;
    }
    await updatePreferredTravelMode(appUsers, currentUser.id, nextMode);
    onChange?.(nextMode);
  };

  if (!currentUser) return null;

  const dialog = (
    <ModeSelectionDialog
      open={dialogOpen}
      onOpenChange={onDialogOpenChange}
      modeLabel="Cycling"
      nearbyStops={nearbyStops}
      selectedStopIds={selectedStopIds}
      onToggleStop={onToggleStop}
      returnToCurrentLocation={returnToCurrentLocation}
      onToggleReturn={onToggleReturn}
      onOptimize={onOptimize}
      isSubmitting={isSubmitting}
    />
  );

  return (
    <>
      <Button
        variant="outline"
        size="sm"
        onClick={handleClick}
        disabled={disabled}
        className="h-8 gap-1.5 px-2 flex-shrink-0 text-body bg-surface" style={{ borderColor: 'var(--border-slate-300)' }}
        title={disabled ? 'Available during active route only' : isCycling ? 'Cycling' : 'Driving'}
      >
        <CurrentIcon className="w-3.5 h-3.5" />
        <span className="text-xs">{isCycling ? 'Cycling' : 'Driving'}</span>
      </Button>

      {/* When renderDialogOutside=true, the parent renders the dialog; only render inline here when false */}
      {!renderDialogOutside && dialog}
    </>
  );
}

// Export the dialog separately so parents can render it at the top level
export function TravelModeDialog({
  dialogOpen,
  onDialogOpenChange,
  nearbyStops = [],
  selectedStopIds = [],
  onToggleStop,
  returnToCurrentLocation = false,
  onToggleReturn,
  onOptimize,
  isSubmitting = false,
}) {
  return (
    <ModeSelectionDialog
      open={dialogOpen}
      onOpenChange={onDialogOpenChange}
      modeLabel="Cycling"
      nearbyStops={nearbyStops}
      selectedStopIds={selectedStopIds}
      onToggleStop={onToggleStop}
      returnToCurrentLocation={returnToCurrentLocation}
      onToggleReturn={onToggleReturn}
      onOptimize={onOptimize}
      isSubmitting={isSubmitting}
    />
  );
}