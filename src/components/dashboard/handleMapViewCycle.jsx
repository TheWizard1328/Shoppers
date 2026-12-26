import { getFabTargetDriverMapLocation } from '@/components/dashboard/mapViewPhaseHelpers';
import { saveSetting } from '@/components/utils/userSettingsManager';
import { getReplayState, replayFrame } from '@/components/simulator/replayStore';
import { stopsUpTo } from '@/components/simulator/routeReplayTrack';

/**
 * Creates the handleMapViewCycle callback for Dashboard.
 * Phase rules:
 *   Phase 1 — locks for 3s then unlocks (250ms lock when phases 2 & 3 are both unavailable)
 *   Phase 2 — skipped if no stop has isNextDelivery=true OR no driver location available
 *   Phase 3 — skipped if ALL stops are finished (completed/failed/cancelled)
 */

export function createHandleMapViewCycle({
  isDriver, isDispatcher, isAdmin, currentUser,
  deliveriesWithStopOrder, selectedDriverId,
  appUsers, driverLocation, allDriverLocations, isPrimaryDevice,
  mapViewPhaseRef, isMapViewLockedRef, pendingPhaseRef,
  mapLockTimeoutRef, mapLockExpiresAtRef, lastProgrammaticMapMoveRef,
  setMapViewPhase, setIsMapViewLocked, setMapViewTrigger,
  setIsExpanded, setSelectedCardId, setAreCardsVisible,
  cardExpandedAtRef,
}) {
  return function handleMapViewCycle() {
    if (!isDriver && !isDispatcher && !isAdmin) return;

    setIsExpanded(false);
    setSelectedCardId(null);
    cardExpandedAtRef.current = null;
    setAreCardsVisible(false);

    const phase = mapViewPhaseRef.current;
    // CRITICAL: Treat the lock as expired if the user manually panned/unlocked the map.
    // After a user pan, _userMapControlUntil is set for 4s. During that window, clicking
    // the FAB should always advance the phase (not re-lock phase 1), so the first click
    // feels responsive even if the 3s programmatic lock hasn't expired yet.
    const userJustUnlockedMap = (window._userMapControlUntil || 0) > Date.now();
    const lockExpired = userJustUnlockedMap || !mapLockExpiresAtRef.current || mapLockExpiresAtRef.current <= Date.now();

    const goPhase = (nextPhase, shouldLock, unlockMs = null, skipMapTrigger = false) => {
      if (mapLockTimeoutRef.current) { clearTimeout(mapLockTimeoutRef.current); mapLockTimeoutRef.current = null; }
      mapLockExpiresAtRef.current = null;
      // FAB click = explicit consent to reposition — clear the pan lock so fitBounds fires.
      window._userMapControlUntil = 0;
      mapViewPhaseRef.current = nextPhase;
      isMapViewLockedRef.current = shouldLock;
      pendingPhaseRef.current = nextPhase;
      setMapViewPhase(nextPhase);
      setIsMapViewLocked(shouldLock);
      lastProgrammaticMapMoveRef.current = Date.now();
      window._lastProgrammaticMapMove = Date.now();
      // OWNER SPEC (Dec 25 2026): "when the Route replay is active I want the
      // MapCycleFAB to be able to switch through all 3 phases." The replay marker
      // layer owns the camera in phases 2 and 3, and it needs to hear about the
      // switch immediately rather than waiting for the next playback tick.
      try { window.dispatchEvent(new CustomEvent('fab-phase-changed', { detail: { phase: nextPhase } })); } catch { /* cosmetic */ }
      if (!skipMapTrigger) setMapViewTrigger((p) => p + 1);
      // OWN-ROUTE SAVE ONLY (owner report Oct 20 2026): an admin cycling phases
      // while viewing ANOTHER driver's route must not overwrite their own saved
      // phase — the switch-back restore reads this setting. Drivers always save
      // (their view is always their own route).
      const _ownRoute = !isAdmin || selectedDriverId === currentUser?.id;
      if (currentUser?.id && _ownRoute) saveSetting(currentUser.id, 'fab_map_cycle_phase', nextPhase);
      setTimeout(() => {
        setAreCardsVisible(true);
        window.dispatchEvent(new CustomEvent('centerNextDeliveryCard'));
      }, 500);
      if (unlockMs != null) {
        const exp = Date.now() + unlockMs;
        mapLockExpiresAtRef.current = exp;
        mapLockTimeoutRef.current = setTimeout(() => {
          if (mapLockExpiresAtRef.current === exp) {
            isMapViewLockedRef.current = false; setIsMapViewLocked(false);
            mapLockExpiresAtRef.current = null; mapLockTimeoutRef.current = null;
          }
        }, unlockMs);
      }
    };

    // Phase availability checks
    const tgtId = selectedDriverId !== 'all' ? selectedDriverId : (isDriver ? currentUser?.id : null);

    /**
     * OWNER SPEC (Dec 25 2026): the MapCycleFAB must reach all three phases while a
     * Route Replay is loaded. A replayed day is FINISHED, so the live rules skip
     * phase 2 (it needs a driver location and an isNextDelivery stop) and phase 3
     * (it needs an in_transit/en_route stop) and the FAB could only ever fall back
     * to phase 1 - it looked dead. During a replay the replay itself supplies both:
     * the interpolated dot IS the driver's position, and the stop at the replay
     * clock is the stop in play, so both phases are reachable and the marker layer
     * moves the camera for them.
     */
    const replayNow = (() => {
      try {
        const snap = getReplayState();
        if (!snap.active || !snap.track) return null;
        const frame = replayFrame();
        if (!frame) return null;
        return { frame, next: stopsUpTo(snap.track, snap.cursorMs).next };
      } catch { return null; }
    })();

    // Phase 2: skip if driver is off_duty OR no isNextDelivery stop

    const tgtAppUser = tgtId ? appUsers.find((au) => au?.user_id === tgtId) : null;
    const tgtOffDuty = tgtAppUser ? tgtAppUser.driver_status === 'off_duty' : false;
    const p2HasStop = !tgtOffDuty && (tgtId
      ? deliveriesWithStopOrder.some((d) => d && d.driver_id === tgtId && d.isNextDelivery && !['completed', 'failed', 'cancelled'].includes(d.status))
      : false);
    const p2Available = replayNow
      ? true
      : (p2HasStop && getFabTargetDriverMapLocation({ selectedDriverId, currentUser, isDriver, appUsers, driverLocation, allDriverLocations, isPrimaryDevice }));

    // Phase 3: skip if no in_transit or en_route stops



    const _rd = tgtId
      ? deliveriesWithStopOrder.filter((d) => d && d.driver_id === tgtId)
      : deliveriesWithStopOrder;

    // During a replay phase 3 always exists: the dot plus the stop at the clock.
    const p3Available = replayNow ? true : _rd.some((d) => d && (d.status === 'in_transit' || d.status === 'en_route'));


    // Phase 1 lock: 3s when p2 or p3 exist, 250ms when no stops at all (fast unlock, city-center view)
    const hasAnyPhase = p2Available || p3Available;
    const hasAnyStops = _rd.length > 0;
    const p1LockMs = (hasAnyPhase || hasAnyStops) ? 3000 : 250;

    // State machine:
    if (phase === 1 && lockExpired)  { goPhase(1, true, p1LockMs); return; }
    if (phase === 1 && !lockExpired) { goPhase(p2Available ? 2 : p3Available ? 3 : 1, true, hasAnyPhase ? null : p1LockMs); return; }
    if (phase === 2)                 { goPhase(p3Available ? 3 : 1, true, p3Available ? null : p1LockMs); return; }
    goPhase(1, true, p1LockMs);
  };
}