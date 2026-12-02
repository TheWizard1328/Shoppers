/**
 * travelModeDisplay — the ONE place that decides what a travel mode LOOKS like.
 *
 * OWNER REQUEST (Dec 2 2026): "when winter mode is active we change that cycling
 * mode all together to walking mode, show a walking man instead of a bicycle
 * everywhere within the app, which would also include the patient portal for the
 * driver's current location marker."
 *
 * This is the display twin of the routing rule already in winterModeSettings
 * (WINTER_SUBSTITUTE_FOR_CYCLING): while winter mode is on, a cycling leg is
 * routed as walking, so it must also READ as walking. Icons, labels and the
 * patient portal's driver marker all resolve their mode through here.
 *
 * DISPLAY ONLY. The stop's stored transport_mode stays 'cycling' (w21 rule), so
 * turning winter mode off brings the bicycle back everywhere with no data change.
 */

import { useEffect, useState } from 'react';
import {
  getWinterModeSettings,
  getCachedWinterModeSync,
  invalidateWinterModeCache,
  WINTER_SUBSTITUTE_FOR_CYCLING,
} from '@/components/utils/winterModeSettings';

export const VALID_TRAVEL_MODES = ['driving', 'cycling', 'pedestrian'];

/** Synchronous read of the cached winter-mode flag (defaults to off before first fetch). */
export function winterCyclingAsWalkingSync() {
  return getCachedWinterModeSync()?.enabled === true;
}

/**
 * The mode to SHOW for a stored/requested mode.
 * Winter mode on + cycling -> 'pedestrian' (walking).
 */
export function displayTravelMode(mode, winterOn = winterCyclingAsWalkingSync()) {
  const m = String(mode || 'driving').toLowerCase();
  const safe = VALID_TRAVEL_MODES.includes(m) ? m : 'driving';
  if (winterOn && safe === 'cycling') return WINTER_SUBSTITUTE_FOR_CYCLING;
  return safe;
}

export function travelModeLabel(mode, winterOn = winterCyclingAsWalkingSync()) {
  const shown = displayTravelMode(mode, winterOn);
  if (shown === 'pedestrian') return 'Walking';
  if (shown === 'cycling') return 'Cycling';
  return 'Driving';
}

/**
 * React subscription to the winter-mode master switch. Re-renders on the admin
 * save (appSettingsUpdated) and on the Route Optimization panel toggle
 * (winterModeChanged), so an icon swap happens without a reload.
 */
export function useWinterModeEnabled() {
  const [enabled, setEnabled] = useState(winterCyclingAsWalkingSync);
  useEffect(() => {
    let alive = true;
    const apply = (settings) => { if (alive) setEnabled(settings?.enabled === true); };
    getWinterModeSettings({ force: false }).then(apply).catch(() => {});
    const onSettings = () => {
      invalidateWinterModeCache();
      getWinterModeSettings({ force: true }).then(apply).catch(() => {});
    };
    const onToggle = (e) => { if (alive) setEnabled(e?.detail?.enabled === true); };
    window.addEventListener('appSettingsUpdated', onSettings);
    window.addEventListener('winterModeChanged', onToggle);
    return () => {
      alive = false;
      window.removeEventListener('appSettingsUpdated', onSettings);
      window.removeEventListener('winterModeChanged', onToggle);
    };
  }, []);
  return enabled;
}
