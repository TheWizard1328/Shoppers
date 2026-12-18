import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { haversineMeters } from '@/components/utils/geoUtils';
import {
  subscribeImmersiveUiBlockers,
  hasImmersiveUiBlocker,
  IMMERSIVE_UI_REACTIVATE_DELAY_MS,
  IMMERSIVE_INTERACTION_HOLD_MS,
} from './immersiveUiBlockers';
// ─── Tuning constants ────────────────────────────────────────────────────────
// How far the driver must travel within MOTION_WINDOW_MS to be "moving"
const MOTION_DISTANCE_METERS = 50;   // was 120 — lowered; 50m in 30s ≈ 6 km/h
// Sliding window used to evaluate motion
const MOTION_WINDOW_MS = 30000;      // was 20s — widened to accumulate more GPS points
// How long with no movement before isDriverMoving resets to false
const STOPPED_IDLE_MS = 15000;       // was 10s
// How long a double-tap override suppresses immersive mode
const MAP_TAP_OVERRIDE_MS = 30000;
// Within this range of the next stop → disable immersive mode
const NEXT_STOP_DISABLE_DISTANCE_METERS = 250;   // Exit immersive when within this distance
const NEXT_STOP_REENABLE_DISTANCE_METERS = 350;  // Must move BEYOND this to re-enter immersive
// Minimum time between immersiveHidden state changes. GPS jitter at the proximity
// boundary can cause isNearNextStop to flip on every tick, producing rapid padding
// oscillation and the "double-jump" effect on the map.
const IMMERSIVE_TOGGLE_DEBOUNCE_MS = 3000;
// After completing/failing/cancelling a stop: block immersive re-activation
// for this long so the driver isn't immediately re-immersed while still parked
const POST_STOP_COOLDOWN_MS = 45000;
// GPS accuracy noise buffer subtracted from measured movement
const LOCATION_ACCURACY_BUFFER_METERS = 15;  // was 35 — too aggressive; phone GPS ~10-20m

// ─── Auto-activation scope + user-interaction hold (owner rules Dec 3 2026) ──
// "immersive mode should only be available to be automatically activated in
// maps cycle mode Phase 2. In phase one and three we shouldn't have immersive
// mode Auto activated manually activating it sure but not the automatic
// activation." Phase 1 is the overview fit, Phase 3 the wide/overview cycle, so
// only Phase 2 (the heads-up driving view) may pull the UI away on its own.
const AUTO_ACTIVATE_PHASE = 2;
// "if there's any physical user interaction on the user's device that it
// temporarily deactivates immersive mode for 30 seconds. This way immersive
// mode doesn't cut in for example if the user is attempting to try to access
// elements on the stats card or stop cards."
const INTERACTION_HOLD_MS = IMMERSIVE_INTERACTION_HOLD_MS;
// Expanded stats card / stop card / open stop-card menu hold immersive off, then
// it may come back 5 s after the last one closes (no further interaction).
const UI_REACTIVATE_DELAY_MS = IMMERSIVE_UI_REACTIVATE_DELAY_MS;

// Read the FAB phase the map cycle is currently in. `window.__fabPhase` is
// published by Dashboard.jsx and kept current there; anything unreadable (SSR,
// dispatcher views, older bundles) is treated as "phase gate not applicable".
const readFabPhase = () => {
  try {
    const p = Number(window.__fabPhase);
    return Number.isFinite(p) ? p : null;
  } catch {
    return null;
  }
};

// ─── Helpers ─────────────────────────────────────────────────────────────────

const getDistanceMeters = (from, to) => {
  const lat1 = Number(from?.latitude ?? from?.lat);
  const lon1 = Number(from?.longitude ?? from?.lon);
  const lat2 = Number(to?.latitude ?? to?.lat);
  const lon2 = Number(to?.longitude ?? to?.lon);
  if (![lat1, lon1, lat2, lon2].every(Number.isFinite)) return 0;
  // Consolidated into geoUtils — identical math, single source of truth.
  return haversineMeters(lat1, lon1, lat2, lon2);
};

// ─── Hook ─────────────────────────────────────────────────────────────────────
/**
 * Immersive mode rules:
 *
 * ACTIVATION (immersiveHidden = true — UI slides away):
 *   • Driver is moving (moved ≥ MOTION_DISTANCE_METERS within MOTION_WINDOW_MS)
 *   • AND a next-delivery stop exists (nextStopLocation is provided)
 *   • AND none of the three deactivation conditions are true
 *
 * DEACTIVATION (immersiveHidden = false — UI shown):
 *   1. Driver is within NEXT_STOP_DISABLE_DISTANCE_METERS of the next stop
 *   2. Driver double-tapped the map (forceShowUI called) → override for MAP_TAP_OVERRIDE_MS
 *   3. Driver has stopped moving (no MOTION_DISTANCE_METERS within MOTION_WINDOW_MS
 *      for STOPPED_IDLE_MS)
 *
 * Additionally: after any stop status change (complete/fail/cancel) a POST_STOP_COOLDOWN_MS
 * lock prevents re-activation even if GPS still shows historic movement.
 */
export default function useImmersiveMode({
  isDriver,
  isMobile,
  driverLocation,
  nextStopLocation = null,
  enabled = true,
  // Map-cycle phase (1 = overview, 2 = heads-up driving, 3 = wide cycle).
  // Optional: when omitted the hook reads window.__fabPhase, so every existing
  // call site gets the Phase-2-only auto gate without prop plumbing.
  phase = undefined,
}) {
  const [isDriverMoving, setIsDriverMoving] = useState(false);
  const [isOverrideActive, setIsOverrideActive] = useState(false);
  // Reactive cooldown state — drives immersiveHidden directly so the useMemo
  // doesn't have to rely on a stale Date.now() ref check.
  const [isCooldownActive, setIsCooldownActive] = useState(false);
  // ── Phase 2-only auto activation (owner rule Dec 3 2026) ────────────────────
  const [fabPhase, setFabPhase] = useState(() => (phase !== undefined ? Number(phase) : readFabPhase()));
  // ── 30 s hold after any physical interaction (owner rule Dec 3 2026) ────────
  const [interactionHoldActive, setInteractionHoldActive] = useState(false);
  const interactionTimeoutRef = useRef(null);
  // ── Expanded stats card / stop card / open stop-card menu (owner rule) ──────
  const [uiBlocked, setUiBlocked] = useState(() => hasImmersiveUiBlocker());
  const uiReactivateTimeoutRef = useRef(null);

  // ── App-owner TEST MODE ──────────────────────────────────────────────────────
  // Tapping the user badge on the mobile header forces immersiveHidden=true,
  // bypassing motion/proximity/role checks. ANY action that would normally
  // disable regular immersive mode clears the flag, leaving immersiveHidden
  // under normal logic until the badge is tapped again.
  const [testImmersiveActive, setTestImmersiveActive] = useState(false);

  const locationHistoryRef = useRef([]);
  // Track the previous values of deactivation conditions so we only clear test
  // mode when a transition happens (e.g. proximity false→true, motion true→false),
  // not on every render where the condition is simply true from the start.
  const prevIsNearStopForTestRef = useRef(false);
  const prevIsMovingForTestRef = useRef(false);
  const stoppedTimeoutRef = useRef(null);
  const overrideTimeoutRef = useRef(null);
  const cooldownTimeoutRef = useRef(null);
  // Timestamp until which post-stop cooldown is active
  const cooldownUntilRef = useRef(0);

  // ── Motion detection ────────────────────────────────────────────────────────
  useEffect(() => {
    // Prerequisites: enabled, driver role, mobile device, valid location
    if (!enabled || !isDriver || !isMobile || !driverLocation?.latitude || !driverLocation?.longitude) {
      locationHistoryRef.current = [];
      if (stoppedTimeoutRef.current) { clearTimeout(stoppedTimeoutRef.current); stoppedTimeoutRef.current = null; }
      setIsDriverMoving(false);
      return;
    }

    const now = Date.now();

    // POST-STOP COOLDOWN: discard incoming GPS points entirely so the location
    // history cannot rebuild and re-detect motion while the driver is still parked
    // after completing / failing / cancelling a stop.
    if (now < cooldownUntilRef.current) {
      locationHistoryRef.current = [];
      if (stoppedTimeoutRef.current) { clearTimeout(stoppedTimeoutRef.current); stoppedTimeoutRef.current = null; }
      setIsDriverMoving(false);
      return;
    }

    const point = {
      latitude: Number(driverLocation.latitude ?? driverLocation.lat),
      longitude: Number(driverLocation.longitude ?? driverLocation.lon),
      accuracy: Number(driverLocation.accuracy || 0),
      timestamp: now,
    };

    // Trim history to the sliding window and append the new point
    const history = [...locationHistoryRef.current.filter((p) => now - p.timestamp <= MOTION_WINDOW_MS), point];
    locationHistoryRef.current = history;

    // Need at least 2 points to compute displacement
    if (history.length < 2) {
      if (stoppedTimeoutRef.current) clearTimeout(stoppedTimeoutRef.current);
      stoppedTimeoutRef.current = setTimeout(() => {
        locationHistoryRef.current = locationHistoryRef.current.slice(-1);
        setIsDriverMoving(false);
        stoppedTimeoutRef.current = null;
      }, STOPPED_IDLE_MS);
      setIsDriverMoving(false);
      return;
    }

    const first = history[0];
    const last = history[history.length - 1];
    const rawDistance = getDistanceMeters(first, last);
    const worstAccuracy = Math.max(first.accuracy || 0, last.accuracy || 0);
    const effectiveDistance = Math.max(0, rawDistance - Math.min(worstAccuracy, LOCATION_ACCURACY_BUFFER_METERS));
    const moving = effectiveDistance >= MOTION_DISTANCE_METERS;

    if (moving) {
      // Driver is moving — clear any pending stopped timeout and mark as moving
      if (stoppedTimeoutRef.current) { clearTimeout(stoppedTimeoutRef.current); stoppedTimeoutRef.current = null; }
      setIsDriverMoving(true);
      return;
    }

    // Not moving — only schedule a stopped timeout if one isn't already running.
    // CRITICAL: Previously the timeout was cleared and re-set on EVERY GPS tick,
    // so it never fired as long as ticks kept arriving every <15s. This meant
    // isDriverMoving stayed true indefinitely when the driver was stopped,
    // keeping immersiveHidden=true and using immersive-mode padding even though
    // the UI showed the stats/stop cards (via isNearNextStop or override).
    if (!stoppedTimeoutRef.current) {
      stoppedTimeoutRef.current = setTimeout(() => {
        locationHistoryRef.current = locationHistoryRef.current.slice(-1);
        setIsDriverMoving(false);
        stoppedTimeoutRef.current = null;
      }, STOPPED_IDLE_MS);
    }
  // Also depend on driverLocation?.timestamp so the effect fires on every GPS tick,
  // not just when lat/lon digit values change (GPS can repeat coords with new timestamps).
  }, [enabled, isDriver, isMobile, driverLocation?.latitude, driverLocation?.longitude, driverLocation?.timestamp]);

  // ── Post-stop action cooldown ───────────────────────────────────────────────
  useEffect(() => {
    const engage = () => {
      cooldownUntilRef.current = Date.now() + POST_STOP_COOLDOWN_MS;
      locationHistoryRef.current = [];
      if (stoppedTimeoutRef.current) { clearTimeout(stoppedTimeoutRef.current); stoppedTimeoutRef.current = null; }
      if (overrideTimeoutRef.current) { clearTimeout(overrideTimeoutRef.current); overrideTimeoutRef.current = null; }
      if (cooldownTimeoutRef.current) { clearTimeout(cooldownTimeoutRef.current); cooldownTimeoutRef.current = null; }
      setIsDriverMoving(false);
      setIsOverrideActive(false);
      setTestImmersiveActive(false);
      // Reactively set cooldown active so immersiveHidden updates immediately
      setIsCooldownActive(true);
      cooldownTimeoutRef.current = setTimeout(() => {
        setIsCooldownActive(false);
        cooldownTimeoutRef.current = null;
      }, POST_STOP_COOLDOWN_MS);
    };

    const onDeliveriesUpdated = (e) => {
      const trigger = e?.detail?.triggeredBy;
      if ([
        'statusUpdate', 'complete', 'completed', 'failed', 'cancelled',
        'return', 'retry', 'restart', 'start', 'acceptAll', 'acceptAllOptimized',
        'deliveryStatusChanged',
      ].includes(trigger)) {
        engage();
      }
    };

    // Listen to both events: deliveriesUpdated (used by handleStatusUpdate, acceptAll, start, etc.)
    // AND deliveryStatusChanged (used by useStopCardActions for complete/fail/cancel flows).
    // Previously only deliveriesUpdated was monitored, so the post-stop cooldown never engaged
    // when a driver completed/failed/cancelled via the stop card action buttons — causing
    // immersive mode to immediately re-activate while the driver was still parked at the stop.
    const onDeliveryStatusChanged = (e) => {
      const trigger = e?.detail?.triggeredBy;
      if (['completed', 'complete', 'failed', 'retry', 'restart'].includes(trigger)) { //'cancelled', 'canceled', 'returned', 'return', 
        engage();
      }
    };

    window.addEventListener('deliveriesUpdated', onDeliveriesUpdated);
    window.addEventListener('deliveryStatusChanged', onDeliveryStatusChanged);
    return () => {
      window.removeEventListener('deliveriesUpdated', onDeliveriesUpdated);
      window.removeEventListener('deliveryStatusChanged', onDeliveryStatusChanged);
    };
  }, []);

  // ── Cleanup on unmount ──────────────────────────────────────────────────────
  useEffect(() => () => {
    if (overrideTimeoutRef.current) clearTimeout(overrideTimeoutRef.current);
    if (stoppedTimeoutRef.current) clearTimeout(stoppedTimeoutRef.current);
    if (cooldownTimeoutRef.current) clearTimeout(cooldownTimeoutRef.current);
  }, []);

  // ── App-owner TEST MODE: toggle listener + state broadcast ──────────────────
  useEffect(() => {
    const onToggle = () => setTestImmersiveActive((prev) => !prev);
    window.addEventListener('app-owner-immersive-test-toggle', onToggle);
    return () => window.removeEventListener('app-owner-immersive-test-toggle', onToggle);
  }, []);

  // Broadcast the test-mode flag so the mobile-header avatar can reflect it.
  useEffect(() => {
    window.dispatchEvent(new CustomEvent('app-owner-immersive-test-state', {
      detail: { active: testImmersiveActive }
    }));
  }, [testImmersiveActive]);

  // ── Deactivation condition 2: double-tap override ───────────────────────────
  const forceShowUI = useCallback(() => {
    // App-owner test mode is cleared by this explicit user gesture.
    setTestImmersiveActive(false);
    setIsOverrideActive(true);
    // CRITICAL: User-initiated tap must exit immersive mode INSTANTLY. The 3-second
    // IMMERSIVE_TOGGLE_DEBOUNCE_MS is meant for GPS-jitter proximity flips, not for
    // an explicit gesture — but it currently gates this flip too, causing the
    // "very long delay / doesn't deactivate / need 2-3 taps" symptom. Bypass the
    // debounce here: cancel any pending toggle, clear the pending ref, and commit
    // immersiveHidden=false synchronously so the UI reappears immediately.
    if (immersiveToggleTimerRef.current) {
      clearTimeout(immersiveToggleTimerRef.current);
      immersiveToggleTimerRef.current = null;
    }
    pendingImmersiveRef.current = null;
    setImmersiveHidden(false);
    if (overrideTimeoutRef.current) clearTimeout(overrideTimeoutRef.current);
    overrideTimeoutRef.current = setTimeout(() => {
      setIsOverrideActive(false);
      overrideTimeoutRef.current = null;
    }, MAP_TAP_OVERRIDE_MS);
  }, []);

  // ── Deactivation condition 1: proximity to next stop (with hysteresis) ──────
  // Uses two thresholds to prevent oscillation at the boundary:
  //   ≤250m → isNearNextStop = true  (immersive OFF)
  //   ≥350m → isNearNextStop = false (immersive can turn ON)
  // Between 250-350m, the previous state is retained (hysteresis band).
  const isNearNextStopRef = useRef(false);
  const isNearNextStop = useMemo(() => {
    if (!nextStopLocation) return false;
    const dLat = Number(driverLocation?.latitude ?? driverLocation?.lat);
    const dLon = Number(driverLocation?.longitude ?? driverLocation?.lon);
    const sLat = Number(nextStopLocation?.latitude ?? nextStopLocation?.lat);
    const sLon = Number(nextStopLocation?.longitude ?? nextStopLocation?.lon);
    if (![dLat, dLon, sLat, sLon].every(Number.isFinite)) return false;
    const dist = getDistanceMeters({ latitude: dLat, longitude: dLon }, { latitude: sLat, longitude: sLon });
    if (dist <= NEXT_STOP_DISABLE_DISTANCE_METERS) {
      isNearNextStopRef.current = true;
    } else if (dist >= NEXT_STOP_REENABLE_DISTANCE_METERS) {
      isNearNextStopRef.current = false;
    }
    // In the hysteresis band (250-350m), retain previous state
    return isNearNextStopRef.current;
  }, [
    driverLocation?.latitude, driverLocation?.longitude,
    driverLocation?.lat, driverLocation?.lon,
    nextStopLocation?.latitude, nextStopLocation?.longitude,
    nextStopLocation?.lat, nextStopLocation?.lon,
    nextStopLocation,
  ]);

  // ── App-owner TEST MODE: clear on normal deactivation transitions ────────────
  // Any of these "I would normally disable immersive" transitions (entering the
  // proximity radius, coming to a stop after moving) clears test mode so the
  // UI reappears and stays disabled until the badge is tapped again.
  useEffect(() => {
    if (testImmersiveActive && isNearNextStop && !prevIsNearStopForTestRef.current) {
      setTestImmersiveActive(false);
    }
    prevIsNearStopForTestRef.current = isNearNextStop;
  }, [testImmersiveActive, isNearNextStop]);

  useEffect(() => {
    if (testImmersiveActive && prevIsMovingForTestRef.current && !isDriverMoving) {
      setTestImmersiveActive(false);
    }
    prevIsMovingForTestRef.current = isDriverMoving;
  }, [testImmersiveActive, isDriverMoving]);

  // ── Phase tracking (owner rule Dec 3 2026) ─────────────────────────────────
  // Auto activation is Phase-2 only. Dashboard.jsx keeps window.__fabPhase
  // current and fires 'mapViewPhaseChanged'; the 1 s poll is a cheap safety net
  // for any path that flips the phase without announcing it.
  useEffect(() => {
    if (phase !== undefined && Number.isFinite(Number(phase))) {
      setFabPhase(Number(phase));
      return;
    }
    const sync = () => setFabPhase(readFabPhase());
    sync();
    const onPhase = () => sync();
    window.addEventListener('mapViewPhaseChanged', onPhase);
    const id = setInterval(sync, 1000);
    return () => {
      window.removeEventListener('mapViewPhaseChanged', onPhase);
      clearInterval(id);
    };
  }, [phase]);

  const phaseAllowsAuto =
    fabPhase === null || !Number.isFinite(Number(fabPhase)) || Number(fabPhase) < 1
      ? true                       // phase not published (dispatcher/older bundle) — no gate
      : Number(fabPhase) === AUTO_ACTIVATE_PHASE;

  // ── 30 s hold after ANY physical interaction (owner rule Dec 3 2026) ────────
  // A touch, click, key press or scroll means the driver is reaching for the
  // stats card or a stop card, so immersive mode must not cut in under their
  // finger. Every interaction restarts the 30 s window. Only listens while the
  // mode could actually apply (driver + phone + enabled), and capture-phase so
  // a stopPropagation() in a card cannot hide the gesture.
  useEffect(() => {
    if (!enabled || !isDriver || !isMobile) return;
    const events = ['pointerdown', 'touchstart', 'mousedown', 'keydown', 'wheel'];
    // OWNER REPORT (Dec 18 2026): "when I am in immersive mode and I tap on the
    // map cycle FAB instead of it activating or switching the phase it exits
    // immersive mode." This listener is CAPTURE phase on window, so it caught the
    // map control FABs too: every press of the map cycle, torch, route
    // optimization, repolyline or compass control read as "the driver is
    // reaching for a card" and dragged the whole UI back for 30 s, which the
    // driver sees as immersive mode quitting on a FAB tap. A map control is a
    // command, not a reach for a card, so those gestures now pass straight
    // through and leave the hold alone. Cards, menus, the map itself and every
    // other surface still restart the hold exactly as before.
    const MAP_CONTROL_SELECTOR = '[data-map-cycle-fab], [data-torch-fab], [data-immersive-keep]';
    const onInteraction = (event) => {
      const target = event?.target;
      if (target && typeof target.closest === 'function' && target.closest(MAP_CONTROL_SELECTOR)) return;
      setInteractionHoldActive(true);
      if (interactionTimeoutRef.current) clearTimeout(interactionTimeoutRef.current);
      interactionTimeoutRef.current = setTimeout(() => {
        setInteractionHoldActive(false);
        interactionTimeoutRef.current = null;
      }, INTERACTION_HOLD_MS);
    };
    events.forEach((evt) => window.addEventListener(evt, onInteraction, { capture: true, passive: true }));
    return () => {
      events.forEach((evt) => window.removeEventListener(evt, onInteraction, { capture: true }));
      if (interactionTimeoutRef.current) {
        clearTimeout(interactionTimeoutRef.current);
        interactionTimeoutRef.current = null;
      }
      setInteractionHoldActive(false);
    };
  }, [enabled, isDriver, isMobile]);

  // ── Expanded stats card / stop card / open stop-card menu (owner rule) ──────
  // Blocked the instant any surface opens; once the registry empties, immersive
  // may return 5 s later — and only if no interaction has restarted its hold.
  useEffect(() => {
    const onBlockers = (blocked) => {
      if (uiReactivateTimeoutRef.current) {
        clearTimeout(uiReactivateTimeoutRef.current);
        uiReactivateTimeoutRef.current = null;
      }
      if (blocked) {
        setUiBlocked(true);
        return;
      }
      uiReactivateTimeoutRef.current = setTimeout(() => {
        setUiBlocked(false);
        uiReactivateTimeoutRef.current = null;
      }, UI_REACTIVATE_DELAY_MS);
    };
    const unsubscribe = subscribeImmersiveUiBlockers(onBlockers);
    // Honour anything already open when the hook mounts.
    if (hasImmersiveUiBlocker()) setUiBlocked(true);
    return () => {
      unsubscribe();
      if (uiReactivateTimeoutRef.current) {
        clearTimeout(uiReactivateTimeoutRef.current);
        uiReactivateTimeoutRef.current = null;
      }
    };
  }, []);

  // ── Debounce immersiveHidden state changes ──────────────────────────────────
  // Prevents rapid toggling caused by GPS jitter at the proximity boundary.
  // When the computed value flips, we wait IMMERSIVE_TOGGLE_DEBOUNCE_MS before
  // committing the change. If it flips back within that window, the change is
  // cancelled — the driver never sees the oscillation.
  const rawImmersiveHidden = useMemo(() => {
    // TEST MODE forces immersiveHidden on, bypassing role/motion/proximity gates.
    // Manual activation (the owner badge / app-owner test toggle) is deliberately
    // NOT phase-gated: the owner's rule is that phases 1 and 3 must not AUTO
    // activate, while activating it by hand is always allowed.
    if (testImmersiveActive) return true;
    if (!enabled || !isDriver || !isMobile) return false;
    // AUTO ACTIVATION IS PHASE-2 ONLY (owner rule Dec 3 2026).
    if (!phaseAllowsAuto) return false;
    if (isCooldownActive) return false;
    if (!nextStopLocation) return false;
    if (isOverrideActive) return false;
    if (isNearNextStop) return false;
    // Physical interaction in the last 30 s, or an expanded stats/stop card or
    // open stop-card menu, keeps the UI on screen.
    if (interactionHoldActive) return false;
    if (uiBlocked) return false;
    return isDriverMoving;
  }, [testImmersiveActive, enabled, isDriver, isMobile, phaseAllowsAuto, isCooldownActive, nextStopLocation, isOverrideActive, isNearNextStop, interactionHoldActive, uiBlocked, isDriverMoving]);

  const pendingImmersiveRef = useRef(null);
  const immersiveToggleTimerRef = useRef(null);
  const [immersiveHidden, setImmersiveHidden] = useState(false);
  useEffect(() => {
    // If the raw value matches the current committed value, nothing to do.
    if (rawImmersiveHidden === immersiveHidden) {
      if (immersiveToggleTimerRef.current) {
        clearTimeout(immersiveToggleTimerRef.current);
        immersiveToggleTimerRef.current = null;
        pendingImmersiveRef.current = null;
      }
      return;
    }
    // If we already have a pending change to this same value, do nothing.
    if (pendingImmersiveRef.current === rawImmersiveHidden) return;
    // Cancel any previous pending change and schedule the new one.
    if (immersiveToggleTimerRef.current) {
      clearTimeout(immersiveToggleTimerRef.current);
    }
    pendingImmersiveRef.current = rawImmersiveHidden;
    immersiveToggleTimerRef.current = setTimeout(() => {
      setImmersiveHidden(rawImmersiveHidden);
      immersiveToggleTimerRef.current = null;
      pendingImmersiveRef.current = null;
    }, IMMERSIVE_TOGGLE_DEBOUNCE_MS);
  }, [rawImmersiveHidden, immersiveHidden]);

  // ── App-owner TEST MODE: commit immediately, bypassing the 3s debounce ──────
  // Tapping the badge (or being cleared by a deactivation transition) should
  // show/hide the UI instantly — the debounce exists for GPS jitter, not user
  // gestures.
  useEffect(() => {
    if (testImmersiveActive !== immersiveHidden) {
      if (immersiveToggleTimerRef.current) {
        clearTimeout(immersiveToggleTimerRef.current);
        immersiveToggleTimerRef.current = null;
      }
      pendingImmersiveRef.current = null;
      setImmersiveHidden(testImmersiveActive);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [testImmersiveActive]);

  // ── Interaction / open panel: exit INSTANTLY, never after the 3 s debounce ──
  // The debounce exists for GPS-jitter proximity flips. A finger on the screen or
  // an expanded card must bring the UI back on the same frame, otherwise the
  // driver taps a control that is already sliding away.
  useEffect(() => {
    if (!interactionHoldActive && !uiBlocked) return;
    if (immersiveToggleTimerRef.current) {
      clearTimeout(immersiveToggleTimerRef.current);
      immersiveToggleTimerRef.current = null;
    }
    pendingImmersiveRef.current = null;
    setImmersiveHidden(false);
  }, [interactionHoldActive, uiBlocked]);

  // ── Notify FAB on immersive toggle ─────────────────────────────────────────
  const previousImmersiveHiddenRef = useRef(immersiveHidden);
  useEffect(() => {
    if (previousImmersiveHiddenRef.current !== immersiveHidden) {
      // When exiting immersive mode (hidden → visible), stamp a global timestamp so
      // proximity-snap and GPS map repositioning are suppressed for 5 seconds.
      // This prevents the map from jumping to Phase 2 on the first GPS tick after exit.
      if (previousImmersiveHiddenRef.current && !immersiveHidden) {
        window._lastImmersiveExitAt = Date.now();
      }
      // When ENTERING immersive mode (visible → hidden), stamp a global timestamp so
      // the watchdog and GPS map repositioning are suppressed for a grace period.
      // This prevents the double-zoom: immersive refit fires with immersive padding,
      // then the first GPS tick (or watchdog) fires a second animation that puts
      // markers behind partially-visible UI elements.
      if (!previousImmersiveHiddenRef.current && immersiveHidden) {
        window._lastImmersiveEntryAt = Date.now();
      }
    }
    previousImmersiveHiddenRef.current = immersiveHidden;
  }, [immersiveHidden]);

  // Cleanup debounce timer on unmount
  useEffect(() => () => {
    if (immersiveToggleTimerRef.current) clearTimeout(immersiveToggleTimerRef.current);
  }, []);

  return {
    immersiveHidden,
    isDriverMoving,
    isOverrideActive,
    forceShowUI,
    overrideMsRemaining: isOverrideActive ? MAP_TAP_OVERRIDE_MS : 0,
    // Diagnostics for the owner's rules (Dec 3 2026): Phase-2-only auto
    // activation, the 30 s interaction hold and the open-panel block.
    autoActivationAllowed: phaseAllowsAuto,
    fabPhase,
    interactionHoldActive,
    uiBlocked,
  };
}