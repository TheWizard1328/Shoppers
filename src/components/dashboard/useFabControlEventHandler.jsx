import { useEffect, useRef } from 'react';
import { fabControlEvents } from '@/components/utils/fabControlEvents';
import { createScreenRatioSettle } from '@/components/utils/screenRatioSettle';
import { saveSetting } from '@/components/utils/userSettingsManager';

/**
 * Handles all FAB control events (break, reactivate, done, user map interaction, etc.)
 * Extracted from Dashboard to keep that file within size limits.
 */
export function useFabControlEventHandler({
  mapViewPhaseRef,
  isMapViewLockedRef,
  pendingPhaseRef,
  mapLockTimeoutRef,
  mapLockExpiresAtRef,
  lastProgrammaticMapMoveRef,
  phaseBeforeBreakRef,
  setMapViewPhase,
  setIsMapViewLocked,
  setMapViewTrigger,
  // Optional: called when ON_DUTY_FROM_TOGGLE fires so the manual reoptimize runs
  onOnDutyFromToggle,
  // Ref set to true when user manually pans/zooms — suppresses auto re-lock in handleMapViewCycle
  mapUserUnlockedRef,
  // Ref updated so proximity snap suppression (300s) kicks in after manual unlock
  lastUserInteractionRef,
}) {
  // Keep a ref so the stable useEffect([]) closure always calls the latest callback
  const onOnDutyFromToggleRef = useRef(onOnDutyFromToggle);
  useEffect(() => { onOnDutyFromToggleRef.current = onOnDutyFromToggle; });

  useEffect(() => {
    const setFabPhase = (phase, locked, triggerMap = true) => {
      mapViewPhaseRef.current = phase;
      isMapViewLockedRef.current = locked;
      pendingPhaseRef.current = phase;
      setMapViewPhase(phase);
      setIsMapViewLocked(locked);
      if (triggerMap) {
        lastProgrammaticMapMoveRef.current = Date.now();
        window._lastProgrammaticMapMove = Date.now();
        setMapViewTrigger((p) => p + 1);
      }
    };

    const armTimer = (ms) => {
      if (mapLockTimeoutRef.current) { clearTimeout(mapLockTimeoutRef.current); mapLockTimeoutRef.current = null; }
      const exp = Date.now() + ms;
      mapLockExpiresAtRef.current = exp;
      mapLockTimeoutRef.current = setTimeout(() => {
        if (mapLockExpiresAtRef.current === exp) {
          isMapViewLockedRef.current = false;
          setIsMapViewLocked(false);
          mapLockExpiresAtRef.current = null;
          mapLockTimeoutRef.current = null;
        }
      }, ms);
    };

    const clearTimer = () => {
      if (mapLockTimeoutRef.current) { clearTimeout(mapLockTimeoutRef.current); mapLockTimeoutRef.current = null; }
      mapLockExpiresAtRef.current = null;
    };

    // Re-engage FAB lock in phases 2/3 when isNextDelivery flag is set on the new stop
    // (arrives via WebSocket after handleStartDelivery or optimizeRemainingStops completes)
    // THROTTLED: max once every 8 seconds AND only if driver or next stop has actually changed.
    let lastIsNextDeliveryTriggerAt = 0;
    const lastTriggeredNextStopIdRef = { current: null };
    const lastTriggeredDriverLocRef = { current: null };

    const getDistApprox = (a, b) => {
      if (!a || !b) return Infinity;
      const dlat = (a.latitude - b.latitude) * 111000;
      const dlng = (a.longitude - b.longitude) * 111000 * Math.cos((a.latitude * Math.PI) / 180);
      return Math.sqrt(dlat * dlat + dlng * dlng);
    };

    const onIsNextDeliveryFlagUpdated = (event) => {
      const phase = mapViewPhaseRef.current;
      if (phase !== 2 && phase !== 3) return;
      const now = Date.now();
      if (now - lastIsNextDeliveryTriggerAt < 8000) return;

      const { driverLocation, nextStopId, nextStopLocation } = event?.detail || {};

      // Skip map update if neither the next stop nor the driver has changed meaningfully
      const stopChanged = nextStopId && nextStopId !== lastTriggeredNextStopIdRef.current;
      const driverMoved = getDistApprox(lastTriggeredDriverLocRef.current, driverLocation) > 20;
      const stopMoved = getDistApprox(lastTriggeredNextStopIdRef.current === nextStopId ? null : nextStopLocation, nextStopLocation) > 20;

      lastIsNextDeliveryTriggerAt = now;

      if (!stopChanged && !driverMoved && !stopMoved) return;

      lastTriggeredNextStopIdRef.current = nextStopId || null;
      lastTriggeredDriverLocRef.current = driverLocation || null;

      // Don't re-lock if the user is in free-pan mode
      if (mapUserUnlockedRef?.current) return;
      // Re-lock and reposition the map to the new next stop
      clearTimer();
      isMapViewLockedRef.current = true;
      setIsMapViewLocked(true);
      pendingPhaseRef.current = phase;
      lastProgrammaticMapMoveRef.current = Date.now();
      window._lastProgrammaticMapMove = Date.now();
      setMapViewTrigger((p) => p + 1);
    };
    window.addEventListener('isNextDeliveryFlagUpdated', onIsNextDeliveryFlagUpdated);

    // Re-lock FAB at phase 2/3 after a stop is completed/failed/cancelled and the next card is centered.
    // Unlike isNextDeliveryFlagUpdated, this bypasses the mapUserUnlockedRef guard — the driver
    // completing a stop is an explicit intent signal that should always re-engage follow mode.
    const onCompletionFabRelock = (event) => {
      const phase = event?.detail?.phase ?? mapViewPhaseRef.current;
      if (phase !== 2 && phase !== 3) return;
      // Clear free-pan flag so the FAB re-engages auto-follow
      if (mapUserUnlockedRef) mapUserUnlockedRef.current = false;
      clearTimer();
      // CRITICAL: Sync BOTH refs AND React state. Without setMapViewPhase,
      // the FAB visual stays in a stale phase and window.__currentMapViewPhase
      // (set by MapViewCycleFAB's effect) never updates — downstream consumers
      // that read the window var see the old phase.
      isMapViewLockedRef.current = true;
      setIsMapViewLocked(true);
      pendingPhaseRef.current = phase;
      mapViewPhaseRef.current = phase;
      setMapViewPhase(phase);
      // CRITICAL: Defer setMapViewTrigger to the next animation frame. The
      // completionFabRelock event fires 300ms after executeTerminalAction,
      // but updateDeliveriesLocally's setDeliveries may still be committing
      // if React batched it with other state updates. Without this RAF,
      // the map effect can read stale deliveriesRef.current (isNextDelivery
      // still true on the completed stop) and center on the completed stop
      // instead of the new next stop.
      requestAnimationFrame(() => {
        lastProgrammaticMapMoveRef.current = Date.now();
        window._lastProgrammaticMapMove = Date.now();
        // Unified suppression lock — prevents a GPS/WS/watchdog re-fit from
        // bouncing the bounds the completionFabRelock just set (Phase 2/3 programmatic refit).
        window._suppressMapRepositionUntil = Date.now() + 1500;
        setMapViewTrigger((p) => p + 1);
      });
    };
    window.addEventListener('completionFabRelock', onCompletionFabRelock);

    // Proximity-activated phase 2: driver is within 100m of next stop.
    // Lock FAB into phase 2 and trigger a map reposition to show driver + next stop.
    const onProximityActivatedPhase2 = () => {
      // Don't re-lock if the user is in free-pan mode (they manually panned/zoomed)
      if (mapUserUnlockedRef?.current) return;
      if (mapLockTimeoutRef.current) { clearTimeout(mapLockTimeoutRef.current); mapLockTimeoutRef.current = null; }
      mapLockExpiresAtRef.current = null;
      mapViewPhaseRef.current = 2;
      isMapViewLockedRef.current = true;
      pendingPhaseRef.current = 2;
      // CRITICAL: Call React state setters so the FAB UI updates visually
      setMapViewPhase(2);
      setIsMapViewLocked(true);
      lastProgrammaticMapMoveRef.current = Date.now();
      window._lastProgrammaticMapMove = Date.now();
      window._suppressMapRepositionUntil = Date.now() + 1500;
      setMapViewTrigger((p) => p + 1);
    };
    window.addEventListener('proximityActivatedPhase2', onProximityActivatedPhase2);

    const unsubscribe = fabControlEvents.subscribe((event) => {
      switch (event.type) {
        case 'REACTIVATE_FAB': {
          // Explicit re-activation — clear any lingering free-pan flag so the refit isn't skipped.
          if (mapUserUnlockedRef) mapUserUnlockedRef.current = false;
          const ph = mapViewPhaseRef.current;
          // OWNER SPEC (Dec 20 2026): a settled screen-ratio change re-runs the
          // CURRENT phase's fit, so phase 1 has to react too. It used to break
          // out here for every phase-1 reactivation except a map double-tap.
          if (ph < 1) break;
          if (ph < 2 && event.reason !== 'map_double_tap' && event.reason !== 'resize') break;
          if (ph === 1) {
            isMapViewLockedRef.current = true; setIsMapViewLocked(true);
            // Phase 1 holds its lock for 250ms normally; the owner asked for
            // 500ms when the reactivation comes from a screen-ratio change.
            armTimer(Number(event.lockMs) > 0 ? Number(event.lockMs) : 250);
          } else {
            clearTimer(); isMapViewLockedRef.current = true; setIsMapViewLocked(true);
          }
          pendingPhaseRef.current = ph; lastProgrammaticMapMoveRef.current = Date.now(); window._lastProgrammaticMapMove = Date.now(); window._suppressMapRepositionUntil = Date.now() + 1500; setMapViewTrigger((p) => p + 1);
          break;
        }
        case 'USER_MAP_INTERACTION': {
          // User manually panned/zoomed while in phase 2/3 — unlock FAB and enter free-pan mode.
          clearTimer();
          isMapViewLockedRef.current = false;
          setIsMapViewLocked(false);
          // CRITICAL: Set the free-pan flag so handleMapViewCycle's state machine does NOT
          // immediately re-lock phase 2/3 on the next setMapViewTrigger tick.
          if (mapUserUnlockedRef) mapUserUnlockedRef.current = true;
          // CRITICAL: Update lastUserInteractionRef so the proximity snap 5-min suppression
          // engages — prevents the proximity snap from re-locking phase 2 while driver is
          // still within 100m of the stop they just freed from.
          if (lastUserInteractionRef) lastUserInteractionRef.current = Date.now();
          // Signal to the FAB to also update its visual "locked" appearance immediately
          fabControlEvents.publish({ type: 'FAB_MAP_UNLOCKED_BY_USER_INTERACTION' });
          break;
        }
        case 'BREAK_START': {
          if (mapUserUnlockedRef) mapUserUnlockedRef.current = false;
          phaseBeforeBreakRef.current = event.previousPhase || mapViewPhaseRef.current;
          clearTimer();
          setFabPhase(1, false);
          // Suppress proximity snap for 5 minutes so break-mode Phase 1 isn't auto-bounced
          if (lastUserInteractionRef) lastUserInteractionRef.current = Date.now();
          break;
        }
        case 'BREAK_END': {
          if (mapUserUnlockedRef) mapUserUnlockedRef.current = false;
          const restore = event.phaseToRestore || 1;
          clearTimer();
          phaseBeforeBreakRef.current = null;
          setFabPhase(restore, restore > 1);
          break;
        }
        case 'DONE_BUTTON_CLICKED':
        case 'DONE_RESET_TO_PHASE_ONE': {
          if (mapUserUnlockedRef) mapUserUnlockedRef.current = false;
          clearTimer();
          setFabPhase(1, true);
          armTimer(event.duration || 3000);
          // Suppress proximity snap for 5 minutes so Phase 1 isn't auto-bounced to Phase 2
          if (lastUserInteractionRef) lastUserInteractionRef.current = Date.now();
          break;
        }
        case 'ACCEPT_ALL_CLICKED': {
          // If FAB is in Phase 1, do NOT change anything — leave it in Phase 1.
          // Only unlock if currently locked in Phase 2 or Phase 3.
          if (mapViewPhaseRef.current === 1) break;
          const savedPhase = mapViewPhaseRef.current;
          clearTimer();
          isMapViewLockedRef.current = false;
          setIsMapViewLocked(false);
          // CRITICAL: Re-lock Phase 2/3 after 2.5s so the map resumes auto-panning
          // to the new next stop once Accept All completes and the new
          // isNextDelivery flag is set. Without this, the map stays unlocked
          // and the driver must manually tap the FAB to re-engage follow mode.
          setTimeout(() => {
            // Don't re-lock if user manually interacted with the map during the gap
            if (mapUserUnlockedRef?.current) return;
            if (mapViewPhaseRef.current !== savedPhase) return; // phase changed — don't override
            if (savedPhase !== 2 && savedPhase !== 3) return;
            clearTimer();
            isMapViewLockedRef.current = true;
            setIsMapViewLocked(true);
            pendingPhaseRef.current = savedPhase;
            lastProgrammaticMapMoveRef.current = Date.now();
            window._lastProgrammaticMapMove = Date.now();
            setMapViewTrigger((p) => p + 1);
          }, 2500);
          break;
        }
        case 'DRIVER_SELECTION_CHANGED': {
          if (mapUserUnlockedRef) mapUserUnlockedRef.current = false;
          clearTimer();
          setFabPhase(1, true);
          armTimer(2000);
          break;
        }
        case 'NAVIGATE_BUTTON_TAPPED': {
          // Navigate button tapped (stop-card Navigate): re-lock the CURRENT
          // phase — 2 OR 3 — and force a map reposition. Per the event's
          // contract this ALWAYS re-locks regardless of current lock state:
          // the stop-card strip's touchstart handler fires USER_MAP_INTERACTION
          // on any card tap (unlocking the FAB before the button's click lands),
          // so without this the stop-card Navigate button leaves the FAB
          // gray/deactivated in phase 2/3 while the immersive-mode navigate FAB
          // (outside the card strip) never does. If the active FAB face is
          // phase 2/3 but unlocked, this re-ACTIVATES it.
          const navPhase = mapViewPhaseRef.current;
          if (navPhase !== 2 && navPhase !== 3) break;
          if (mapUserUnlockedRef) mapUserUnlockedRef.current = false;
          clearTimer();
          isMapViewLockedRef.current = true;
          setIsMapViewLocked(true);
          pendingPhaseRef.current = navPhase;
          lastProgrammaticMapMoveRef.current = Date.now();
          window._lastProgrammaticMapMove = Date.now();
          setMapViewTrigger((p) => p + 1);
          break;
        }
        case 'PHASE2_TEMP_UNLOCK': {
          // Unlock FAB temporarily (called when navigate button is tapped)
          clearTimer();
          isMapViewLockedRef.current = false;
          setIsMapViewLocked(false);
          // CRITICAL: Also update FAB visual state so it shows as unlocked (gray) immediately
          fabControlEvents.publish({ type: 'FAB_MAP_UNLOCKED_BY_USER_INTERACTION' });
          break;
        }
        case 'REACTIVATE_PHASE_TWO_IF_AVAILABLE': {
          // Re-lock FAB into phase 2 (called after navigate button tap)
          if (mapViewPhaseRef.current === 2) {
            if (mapUserUnlockedRef) mapUserUnlockedRef.current = false;
            clearTimer();
            isMapViewLockedRef.current = true;
            setIsMapViewLocked(true);
            lastProgrammaticMapMoveRef.current = Date.now();
            window._lastProgrammaticMapMove = Date.now();
            setMapViewTrigger((p) => p + 1);
          }
          break;
        }
        case 'IMMERSIVE_MODE_TOGGLED': {
          // When immersive mode turns OFF, re-lock the FAB at the current phase
          // so the button snaps back to its colored/active state.
          // Only act if we're in phase 2 or 3 — phase 1 is always unlocked anyway.
          const phaseOnExit = mapViewPhaseRef.current;
          if (phaseOnExit === 2 || phaseOnExit === 3) {
            if (mapUserUnlockedRef) mapUserUnlockedRef.current = false;
            clearTimer();
            isMapViewLockedRef.current = true;
            setIsMapViewLocked(true);
            pendingPhaseRef.current = phaseOnExit;
            lastProgrammaticMapMoveRef.current = Date.now();
            window._lastProgrammaticMapMove = Date.now();
            setMapViewTrigger((p) => p + 1);
          }
          break;
        }
        case 'DRIVER_OVERLAY_CHANGED': {
          // A driver overlay was added or switched in the legend.
          // Briefly lock Phase 1 (500ms) so the map refits to show the active
          // driver + the newly overlaid driver's route, then auto-unlock.
          if (mapUserUnlockedRef) mapUserUnlockedRef.current = false;
          clearTimer();
          setFabPhase(1, true);
          armTimer(500);
          break;
        }
        case 'STAGED_TO_PENDING_COMPLETED': {
          // Add to Route finished promoting staged stops to pending. Briefly lock
          // Phase 1 (500ms) so the map refits to the updated route, then auto-unlock.
          if (mapUserUnlockedRef) mapUserUnlockedRef.current = false;
          clearTimer();
          setFabPhase(1, true);
          armTimer(500);
          break;
        }
        case 'ON_DUTY_FROM_TOGGLE': {
          // Driver went on_duty via the toggle (not the Start button).
          // Use the ref so the stable closure always calls the latest callback.
          setTimeout(() => onOnDutyFromToggleRef.current?.(), 800);
          break;
        }
        default:
          break;
      }
    });

    // ── SETTLED SCREEN-RATIO REFIT (owner spec, Dec 20 2026) ────────────────
    // "once the screen ratio has changed for longer then 2 sec that the
    //  mapcyclefab is activated if in phase 1 for .5 sec, if in phase 2 or 3
    //  then update the map for those phases."
    // The rule and its timing live in screenRatioSettle.js so they are unit
    // tested; this only supplies the viewport and routes the settle through the
    // same REACTIVATE_FAB path the rest of the app uses. Phase 1 re-activates the
    // FAB and holds its lock for 500ms; phases 2 and 3 refit for the phase they
    // are already in.
    const ratioSettle = createScreenRatioSettle({
      onSettle: () => {
        fabControlEvents.reactivateFAB(true, { reason: 'resize', lockMs: 500, forceWhileUserInteracting: true });
      },
      getViewport: () => ({ w: window.innerWidth, h: window.innerHeight }),
      isEditing: () => {
        const el = document.activeElement;
        return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable === true);
      },
    });
    const onScreenRatioChange = () => ratioSettle.handleChange();
    window.addEventListener('resize', onScreenRatioChange);
    window.addEventListener('orientationchange', onScreenRatioChange);

    return () => {
      unsubscribe();
      window.removeEventListener('isNextDeliveryFlagUpdated', onIsNextDeliveryFlagUpdated);
      window.removeEventListener('proximityActivatedPhase2', onProximityActivatedPhase2);
      window.removeEventListener('completionFabRelock', onCompletionFabRelock);
      window.removeEventListener('resize', onScreenRatioChange);
      window.removeEventListener('orientationchange', onScreenRatioChange);
      ratioSettle.cancel();
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [setMapViewPhase, setIsMapViewLocked, setMapViewTrigger,
      mapViewPhaseRef, isMapViewLockedRef, pendingPhaseRef,
      mapLockTimeoutRef, mapLockExpiresAtRef, lastProgrammaticMapMoveRef,
      phaseBeforeBreakRef, mapUserUnlockedRef, lastUserInteractionRef]);
}