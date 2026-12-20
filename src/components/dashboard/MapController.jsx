import React, { useRef, useEffect } from 'react';

const markUserMapControlActive = (durationMs = 4000) => {
  if (typeof window === 'undefined') return;
  window._userMapControlUntil = Date.now() + durationMs;
};

// OWNER RULE (Dec 4 2026): "when the user manually pans or zooms or double taps
// the map it should reset the map to North up as well." Any real user gesture on
// the map therefore asks DeliveryMap to swing the map north-up (it holds there
// until the next corner is picked up). Programmatic GPS fits never call this.
const requestNorthUp = () => {
  try {
    if (typeof window !== 'undefined' && typeof window.__resetMapNorth === 'function') {
      window.__resetMapNorth();
    }
  } catch { /* rotation is cosmetic */ }
};
import { useMapEvents } from 'react-leaflet';


export default function MapController({
  onMapInteraction,
  onDoubleTap,
  currentZoom,
  setCurrentZoom,
  setShowZoomOverlay,
  zoomOverlayTimeoutRef,
  setMapCenter,
  setMapZoom,
  setVisibleBounds,
  setFannedLocationKey,
  mapViewPhase,
  isMapViewLocked,
  immersiveHidden,
}) {
  const isDraggingRef = useRef(false);
  const hasMovedRef = useRef(false);

  // ── stop() re-entrancy guard (crash fix, Dec 20 2026) ─────────────────────
  // Leaflet's Map.stop() runs `this.setZoom(this._limitZoom(this._zoom))`
  // UNCONDITIONALLY, and setZoom -> setView -> _resetView -> _moveStart fires
  // 'zoomstart' again. Calling stop() from inside our zoomstart handler therefore
  // re-enters this same handler. While the map's zoom sits ABOVE its maxZoom
  // (which is exactly the completed-route state: the 20 km overview lowers
  // maxZoom to ~11.4 under a map that is still at 16), _zoom never equals the
  // clamped target, so every nested _resetView fires zoomstart again and the
  // stack overflows:
  //   RangeError: Maximum call stack size exceeded
  //     at e._limitZoom <- e.stop <- e.zoomstart (Sharuk 39f5af47, 21:11Z today)
  // One guarded call at a time breaks the cycle; the outer stop() still cancels
  // the in-flight animation, which is the whole point of the call.
  const stopReentryRef = useRef(false);
  const stopInFlightAnimation = (map) => {
    if (!map || stopReentryRef.current) return;
    stopReentryRef.current = true;
    try {
      map.stop();
    } finally {
      stopReentryRef.current = false;
    }
  };

  // ── Authoritative phase/lock refs ─────────────────────────────────────────
  // MapController's event handlers (registered ONCE by useMapEvents) close over
  // these refs. We keep them in sync with the latest React props on every render
  // so the moveend/zoomend guards always see the CURRENT phase — not a stale
  // window var. The previous guard relied on `window._mapViewPhaseRef` which was
  // NEVER wired, and on `window.__fabIsLocked` which flips to false when the FAB
  // lock EXPIRES (unlockMs timeout) while the map is STILL in Phase 2/3. That
  // let the moveend echo leak through after lock expiry and feed DeliveryMap's
  // UNPADDED setView effect, producing the "secondary zoom" that ignored FAB
  // padding and snapped to integer zoom levels on every GPS tick.
  const mapViewPhaseRef = useRef(mapViewPhase);
  const isMapViewLockedRef = useRef(isMapViewLocked);
  mapViewPhaseRef.current = mapViewPhase;
  isMapViewLockedRef.current = isMapViewLocked;
  const isPhase2or3 = () => mapViewPhaseRef.current === 2 || mapViewPhaseRef.current === 3;

  const mapInstance = useMapEvents({
    zoomstart: () => {
      const timeSinceGesture = Date.now() - (window._lastUserGestureStart || 0);
      const isRealUserGesture = timeSinceGesture < 500;
      // CRITICAL: If a real gesture just started, always allow the interaction through.
      // GPS ticks keep _lastProgrammaticMapMove fresh, so a timer-only check would
      // incorrectly swallow legitimate pinch-zoom events from the user.
      if (!isRealUserGesture) {
        const isProgrammaticFromFlag = mapInstance._isProgrammaticZoom?.current === true;
        const timeSinceProgrammatic = Date.now() - (window._lastProgrammaticMapMove || 0);
        const isProgrammaticFromTimer = timeSinceProgrammatic < 1200;
        if (isProgrammaticFromFlag || isProgrammaticFromTimer) {
          return;
        }
      }
      
      // Cancel any in-flight programmatic animation so the user's pinch-zoom
      // doesn't fight with a GPS-triggered setView/fitBounds still playing.
      // Guarded: stop() itself fires zoomstart, and re-entering here recursed
      // until the stack overflowed (see stopReentryRef above).
      stopInFlightAnimation(mapInstance);
      markUserMapControlActive();
      if (onMapInteraction) {
        onMapInteraction(true);
      }
    },
    dragstart: () => {
      // Cancel any in-flight programmatic pan/zoom animation so the user's drag
      // doesn't fight with a GPS-triggered setView/fitBounds that's still playing.
      stopInFlightAnimation(mapInstance);
      isDraggingRef.current = true;
      hasMovedRef.current = false;
      markUserMapControlActive();
    },
    drag: () => {
      hasMovedRef.current = true;
    },
    dragend: () => {
      const wasDragging = isDraggingRef.current;
      const didMove = hasMovedRef.current;
      isDraggingRef.current = false;
      hasMovedRef.current = false;
      
      if (wasDragging && didMove) {
        const timeSinceGesture = Date.now() - (window._lastUserGestureStart || 0);
        const isRealUserGesture = timeSinceGesture < 2000;
        // CRITICAL: Always trust a real user gesture — GPS ticks keep _lastProgrammaticMapMove
        // fresh every few seconds in Phase 2, so the programmatic timer is never a reliable
        // signal when the user is actively dragging. Check real gesture FIRST.
        if (isRealUserGesture) {
          markUserMapControlActive();
          requestNorthUp();
          if (onMapInteraction) {
            onMapInteraction(true);
          }
          window.dispatchEvent(new CustomEvent('mapBackgroundClick'));
        } else {
          const timeSinceProgrammatic = Date.now() - (window._lastProgrammaticMapMove || 0);
          const isProgrammaticDrag = timeSinceProgrammatic < 1500;
          if (!isProgrammaticDrag) {
            markUserMapControlActive();
            requestNorthUp();
            if (onMapInteraction) {
              onMapInteraction(true);
            }
            window.dispatchEvent(new CustomEvent('mapBackgroundClick'));
          }
        }
      }
    },
    movestart: () => {},
    zoomend: () => {
      const rawZoom = mapInstance.getZoom();
      const roundedZoom = Math.round(rawZoom * 10) / 10;
      window.__currentMapZoom = roundedZoom;
      window.__mapCurrentZoom = roundedZoom;

      // Broadcast every zoom change — the AppOwner zoom badge on the stats
      // card listens for this.
      try {
        window.dispatchEvent(new CustomEvent('mapZoomLevelChanged', { detail: { zoom: roundedZoom } }));
      } catch (_) {}

      if (roundedZoom !== currentZoom) {
        // setCurrentZoom drives the DeliveryMap zoom-band memo (pickup/delivery
        // marker grouping by precision bucket). MapIcons buckets internally so
        // within a band no marker/icon rebuilds happen — fractional zoom changes
        // within a band produce cache hits, no Leaflet DOM churn.
        setCurrentZoom(roundedZoom);

        const timeSinceProgrammatic = Date.now() - (window._lastProgrammaticMapMove || 0);
        const isProgrammaticFromFlag = mapInstance._isProgrammaticZoom?.current === true;
        const isProgrammaticFromTimer = timeSinceProgrammatic < 1500;
        const isUserZoom = !isProgrammaticFromFlag && !isProgrammaticFromTimer;

        // Echo back to Dashboard's mapZoom state was removed — that path fed the
        // removed setView echo effect and caused integer-snap re-zooms. Only
        // markUserMapControlActive + the optional zoom overlay remain.
        if (isUserZoom) {
          markUserMapControlActive();
          requestNorthUp();
          if (zoomOverlayTimeoutRef.current) {
            clearTimeout(zoomOverlayTimeoutRef.current);
          }
          setShowZoomOverlay(true);
          zoomOverlayTimeoutRef.current = setTimeout(() => {
            setShowZoomOverlay(false);
          }, 3000);
        }
      }

      if (mapInstance._isProgrammaticZoom) {
        mapInstance._isProgrammaticZoom.current = false;
      }
    },
    moveend: () => {
      if ((window._suppressAutoCenterUntil || 0) > Date.now()) { return; }
      const center = mapInstance.getCenter();
      const newCenter = [center.lat, center.lng];
      const rawZoom = mapInstance.getZoom();
      window.__mapCurrentCenter = newCenter;
      window.__mapCurrentZoom = rawZoom;
      // OWNER REPORT (Dec 1 2026): the turn auto-zoom's entry gate read
      // window.__currentMapZoom, which was ONLY stamped in zoomend - so on a
      // freshly loaded page whose first fit does not change the zoom, the value
      // stayed undefined, the gate treated it as NaN and every corner was
      // declined with 'zoom_too_close' for the whole drive. Stamp it here too.
      window.__currentMapZoom = Math.round(rawZoom * 10) / 10;
      // No state echo: the moveend → setMapCenter → setView path caused a 500ms
      // drift-back stutter whenever a passive trigger (GPS, smart refresh) bumped
      // the Dashboard's mapViewTrigger after the user's pan settled. The fitBounds
      // path is the sole authority for map positioning post-user-pan. The window
      // globals above keep the center/zoom values available for debug/tooling.
    },
    click: () => {
      setFannedLocationKey(null);
      // Notify DashboardView that the map background was tapped so it can collapse expanded cards
      window.dispatchEvent(new CustomEvent('mapBackgroundClick'));
    },
    dblclick: (event) => {
      event?.originalEvent?.stopPropagation?.();
      if (immersiveHidden) {
        if (onDoubleTap) onDoubleTap(true);
        return;
      }
      if (onDoubleTap) onDoubleTap(true);
    },
  });



  // Restore map to saved center/zoom when a stop card collapses
  useEffect(() => {
    const handleRestoreMapView = (e) => {
      const { center, zoom } = e?.detail || {};
      if (!center || !zoom || !mapInstance) return;
      window._lastProgrammaticMapMove = Date.now();
      mapInstance.setView(center, zoom, { animate: true, duration: 0.6 });
    };
    window.addEventListener('restoreMapView', handleRestoreMapView);
    return () => window.removeEventListener('restoreMapView', handleRestoreMapView);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Handle zoom-in on double tap via window event (fired from MapSection onDoubleTap)
  useEffect(() => {
    const handleDoubleTapZoom = (e) => {
      const delta = e?.detail?.delta ?? 0.2;
      const currentZoomLevel = mapInstance.getZoom();
      window._lastProgrammaticMapMove = Date.now();
      mapInstance.setZoom(currentZoomLevel + delta, { animate: true });
    };
    window.addEventListener('mapDoubleTapZoom', handleDoubleTapZoom);
    return () => window.removeEventListener('mapDoubleTapZoom', handleDoubleTapZoom);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // CRITICAL: Track real user touch/pointer gestures on the map container.
  // The _lastProgrammaticMapMove timer is refreshed every GPS tick (~1-5s) in phase 2,
  // which means zoomstart/dragend always sees timeSinceProgrammatic < 1200ms and
  // incorrectly classifies user pinch-zoom and drag as programmatic — silently
  // swallowing the onMapInteraction() call that should unlock the FAB.
  // Solution: record the EXACT moment a real finger/pointer touches the map so
  // zoomstart/dragend can override the timer check when a gesture JUST started.
  useEffect(() => {
    const mapContainer = mapInstance.getContainer();
    if (!mapContainer) return;
    const onGestureStart = () => {
      window._lastUserGestureStart = Date.now();
      window._isUserTouchingMap = true;
    };
    const onGestureEnd = () => {
      window._isUserTouchingMap = false;
    };
    mapContainer.addEventListener('touchstart', onGestureStart, { passive: true });
    mapContainer.addEventListener('touchend', onGestureEnd, { passive: true });
    mapContainer.addEventListener('touchcancel', onGestureEnd, { passive: true });
    mapContainer.addEventListener('pointerdown', onGestureStart, { passive: true });
    mapContainer.addEventListener('pointerup', onGestureEnd, { passive: true });
    return () => {
      mapContainer.removeEventListener('touchstart', onGestureStart);
      mapContainer.removeEventListener('touchend', onGestureEnd);
      mapContainer.removeEventListener('touchcancel', onGestureEnd);
      mapContainer.removeEventListener('pointerdown', onGestureStart);
      mapContainer.removeEventListener('pointerup', onGestureEnd);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return null;
}