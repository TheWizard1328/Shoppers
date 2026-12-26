import { useCallback, useEffect } from 'react';
import { format } from 'date-fns';
import { useDevice } from '@/components/utils/DeviceContext';
import { fabControlEvents } from '@/components/utils/fabControlEvents';
import { isAppOwner, userHasRole } from '@/components/utils/userRoles';
import DeliveryMap from "@/components/dashboard/DeliveryMap";
import DashboardOfflineSync from '@/components/dashboard/DashboardOfflineSync';
import ETATracker from '@/components/dashboard/ETATracker';
import RealTimeRouteOptimizer from '@/components/dashboard/RealTimeRouteOptimizer';
import CompletedRouteControls from '@/components/dashboard/CompletedRouteControls';
import ImmersiveMapTopOverlay from '@/components/dashboard/ImmersiveMapTopOverlay';

export default function MapSection({
  currentUser, isDriver, isDispatcher,
  deliveries, patients, stores, drivers, appUsers, filteredDeliveries, deliveriesWithStopOrder,
  selectedDate, selectedDateStr, selectedDriverId,
  mapCenter, mapZoom, shouldFitBounds, setShouldFitBounds, setMapCenter, setMapZoom,
  getMapPadding,
  mapMode, setMapMode, driverLocation, allDriverLocations, currentToNextPolyline,
  showRoutes, setShowRoutes, showAllDriverMarkers, overlayDriverId, showBreadcrumbs, setShowBreadcrumbs: setShowBreadcrumbsProp, setBreadcrumbsData: setBreadcrumbsDataProp, breadcrumbsData,
  highlightedCardId, retractClustersRef,
  setDriverRoutes, renderSequence, setRenderSequence,
  stopCardsBaseHeight, handleMarkerClick, handleCardInteraction,
  areCardsVisible, handleMapViewCycle, isStatsCardCentered,
  dailyPolylineCount, isExpanded, statsContainerBaseHeight = 0, statsOverlayElRef = null,
  polylineResetKey,
  realTimeETAEnabled, showDeliveryForm, showPatientForm, showOptimizationSettings,
  preferredTravelMode, onTravelModeChange,
  mapStyle,
  immersiveHidden, isDriverMoving, immersiveOverrideActive, onImmersiveMapTap,
  mapViewPhase = 1, isMapViewLocked = false,
  isRouteComplete = false, completedRouteCity = null,
  isAdmin = false,
  topOverlayHeight = 0,
  immersiveOverlayDelivery = null,
  immersiveOverlayStore = null,
  immersiveOverlayPatient = null,
  immersiveOverlayIsPickup = false,
  immersiveOverlayStoreColor = null,
  immersiveOverlayDisplayName = '',
  immersiveOverlayAddress = null,
  immersiveOverlayRemainingDistanceKm = null,
}) {
  const { isMobile } = useDevice();
  const stableOnMapInteraction = useCallback(() => {
    // Sep 21 2026: panning, pinch-zooming, and marker taps NO LONGER exit
    // immersive mode — drivers routinely steer/zoom the map while driving, and
    // the UI snapping back on every gesture made the map unusable mid-drive.
    // The ONLY user gesture that disables immersive mode now is a double-tap
    // (stableOnDoubleTap below → onImmersiveMapTap). All programmatic
    // deactivations (next-stop proximity, stopped driving, post-stop cooldown,
    // override timer) live in useImmersiveMode and are unaffected.
    const timeSinceDoubleTap = Date.now() - (window._lastMapDoubleTapAt || 0);
    if (timeSinceDoubleTap < 800) return;
    // CRITICAL: Leaflet fitBounds animations fire moveend/zoomend after ~900ms.
    // We must suppress user-interaction detection long enough to outlast the animation
    // so a GPS-driven phase-2 reposition doesn't accidentally unlock the FAB.
    // EXCEPTION: If a real user gesture (touchstart/pointerdown) was recorded very recently
    // by MapController, trust it and let the unlock through regardless of the programmatic timer.
    const timeSinceProgrammaticMove = Date.now() - (window._lastProgrammaticMapMove || 0);
    const timeSinceGesture = Date.now() - (window._lastUserGestureStart || 0);
    const isRealGesture = timeSinceGesture < 2000;
    if (!isRealGesture && timeSinceProgrammaticMove < 1200) return;
    fabControlEvents.notifyUserMapInteraction();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const stableOnDoubleTap = useCallback(() => {
    window._lastMapDoubleTapAt = Date.now();
    onImmersiveMapTap?.();
    // OWNER REQUEST (Dec 15 2026): "Store Owners should have the same map double
    // clicking rules too." A store owner runs the dispatcher dashboard, so a map
    // double tap now cycles the map view for them exactly as it does for a
    // dispatcher or admin. Drivers (and accounts carrying the driver role, such as
    // the app owner) keep the north-up / zoom double-tap behaviour.
    const storeOwner = userHasRole(currentUser, 'store_owner');
    if ((isDispatcher || isAdmin || storeOwner) && !isDriver) { handleMapViewCycle?.(); return; }
    if (!immersiveHidden) {
      // OWNER RULE (Dec 4 2026): "the double tap should just reset to North up if
      // it's not already North up without doing any one step in zoom until the
      // next double tap." So a rotated map's first double tap only swings it back
      // north-up; the next double tap (now north-up) zooms as usual.
      const bearing = (() => {
        try {
          const v = Number(typeof window.__getMapBearing === 'function' ? window.__getMapBearing() : window.__mapBearing);
          return Number.isFinite(v) ? v : 0;
        } catch { return 0; }
      })();
      const offNorthDeg = Math.abs(((bearing + 540) % 360) - 180);
      if (offNorthDeg >= 1.5) {
        try { if (typeof window.__resetMapNorth === 'function') window.__resetMapNorth(); } catch { /* cosmetic */ }
      } else {
        window.dispatchEvent(new CustomEvent('mapDoubleTapZoom', { detail: { delta: 0.5 } }));
      }
      // Double-tap zoom is treated the same as a manual drag/pinch — it unlocks the FAB,
      // sets free-pan mode (mapUserUnlockedRef=true), and stays unlocked until the driver
      // explicitly taps the FAB to re-lock. This matches the user's expectation: any
      // manual map interaction (drag, pinch, or double-tap zoom) enters free-pan mode.
      fabControlEvents.notifyUserMapInteraction();
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onImmersiveMapTap, isDispatcher, isAdmin, isDriver, handleMapViewCycle, immersiveHidden, currentUser]);

  // Owner directive Oct 15 2026: tapping a map marker temporarily disables
  // immersive mode — same forceShowUI override (MAP_TAP_OVERRIDE_MS) as the
  // double-tap, so the UI comes back for the same window and re-hides itself.
  useEffect(() => {
    const onMarkerTapped = () => {
      if (immersiveHidden) onImmersiveMapTap?.();
    };
    window.addEventListener('rxMarkerTapped', onMarkerTapped);
    return () => window.removeEventListener('rxMarkerTapped', onMarkerTapped);
  }, [immersiveHidden, onImmersiveMapTap]);
  const finishedStatuses = ['completed', 'failed', 'cancelled'];
  const routeCompleteForSelectedDriver = selectedDriverId && selectedDriverId !== 'all'
    ? deliveriesWithStopOrder.filter((d) => d && d.patient_id && d.driver_id === selectedDriverId).length > 0 &&
      deliveriesWithStopOrder.filter((d) => d && d.patient_id && d.driver_id === selectedDriverId).every((d) => finishedStatuses.includes(d.status))
    : false;

  return (
    <>
      {realTimeETAEnabled && isMobile && isDriver && selectedDriverId === currentUser?.id && selectedDriverId !== 'all' &&
        <ETATracker selectedDriverId={selectedDriverId} selectedDate={selectedDateStr} currentUser={currentUser} isActive={!showDeliveryForm && !showPatientForm && !showOptimizationSettings} onETAUpdate={() => {}} />
      }

      {isMobile && isDriver && selectedDriverId === currentUser?.id && selectedDriverId !== 'all' &&
        <RealTimeRouteOptimizer selectedDriverId={selectedDriverId} selectedDate={selectedDateStr} currentUser={currentUser} isActive={!showDeliveryForm && !showPatientForm && !showOptimizationSettings} onRouteOptimized={() => {}} />
      }

      <CompletedRouteControls
        currentUser={currentUser}
        isMobile={isMobile}
        selectedDriverId={selectedDriverId}
        selectedDate={selectedDate}
        isRouteComplete={routeCompleteForSelectedDriver}
        showRoutes={showRoutes}
        setShowRoutes={setShowRoutes || (() => {})}
        showBreadcrumbs={showBreadcrumbs}
        setShowBreadcrumbs={setShowBreadcrumbsProp || (() => {})}
        setBreadcrumbsData={setBreadcrumbsDataProp || (() => {})}
        appUsers={appUsers}
        deliveriesWithStopOrder={deliveriesWithStopOrder}
      />

      <div className="absolute inset-0">
        {immersiveHidden && immersiveOverlayDelivery && (
          <ImmersiveMapTopOverlay
            delivery={immersiveOverlayDelivery}
            store={immersiveOverlayStore}
            patient={immersiveOverlayPatient}
            isPickup={immersiveOverlayIsPickup}
            storeColor={immersiveOverlayStoreColor}
            finalDisplayName={immersiveOverlayDisplayName}
            address={immersiveOverlayAddress}
            remainingDistanceKm={immersiveOverlayRemainingDistanceKm}
            topOffset={topOverlayHeight}
          />
        )}
        {/* OWNER REPORT (Dec 20 2026): statsOverlayElRef was declared by this
            component and never forwarded, so DeliveryMap's copy was ALWAYS null
            and every panel-aware fit (the Oct 16 unhide and the Dec 20 padding
            avoidance) silently did nothing. The device log proved it: mode
            "no-panel-ref" on every desktop fit while the panel was on screen. */}
        <DeliveryMap
          getMapPadding={getMapPadding}
          deliveries={deliveriesWithStopOrder}
          allDeliveriesForDate={deliveries}
          preferredTravelMode={preferredTravelMode}
          onTravelModeChange={onTravelModeChange}
          selectedDriverId={selectedDriverId}
          overlayDriverId={overlayDriverId}
          selectedDate={format(selectedDate, 'yyyy-MM-dd')}
          patients={patients}
          stores={stores}
          users={appUsers}
          currentUser={currentUser}
          driverLocations={allDriverLocations}
          deliveriesForLocationFilter={deliveries}
          showOtherDriverDeliveries={showAllDriverMarkers || selectedDriverId === 'all'}
          currentDriverLocation={driverLocation}
          currentToNextPolyline={currentToNextPolyline}
          showBreadcrumbs={showBreadcrumbs}
          breadcrumbsData={breadcrumbsData}
          center={mapCenter}
          zoom={mapZoom}
          setMapCenter={setMapCenter}
          setMapZoom={setMapZoom}
          shouldFitBounds={shouldFitBounds}
          onBoundsFitted={() => setShouldFitBounds(null)}
          onMarkerClick={handleMarkerClick}
          mapMode={mapMode}
          onMapModeChange={setMapMode}
          autoFitBounds={true}
          showRoutes={showRoutes}
          showLegend={false}
          areCardsVisible={areCardsVisible}
          onLegendInteraction={handleCardInteraction}
          onDriverRoutesCalculated={setDriverRoutes}
          onMapInteraction={stableOnMapInteraction}
          onDoubleTap={stableOnDoubleTap}
          retractClustersRef={retractClustersRef}
          immersiveHidden={immersiveHidden}
          areStopCardsVisible={!immersiveHidden && deliveriesWithStopOrder.length > 0}
          highlightedDeliveryId={highlightedCardId}
          stopCardsHeight={immersiveHidden ? 0 : stopCardsBaseHeight}
          mapViewPhase={mapViewPhase}
          isMapViewLocked={isMapViewLocked}
          topOverlayHeight={!immersiveHidden ? topOverlayHeight : 0}
          statsContainerBaseHeight={statsContainerBaseHeight}
          statsOverlayElRef={statsOverlayElRef}
          isStatsCardExpanded={isExpanded}
          mapStyle={mapStyle}
          isRouteComplete={isRouteComplete}
          completedRouteCity={completedRouteCity}
          preferredTravelMode={preferredTravelMode}
          onTravelModeChange={onTravelModeChange}
          onMapReady={useCallback(() => {
            // STAGGERED LOAD: Only activate map markers on map ready.
            // Route lines, driver location, and shared locations are handled
            // by the staggered effect chain in Dashboard.jsx with deliberate delays
            // to prevent the hard freeze caused by all layers rendering at once.
            if (!renderSequence.mapMarkers) {
              setRenderSequence(prev => ({ ...prev, mapMarkers: true }));
            }
          // eslint-disable-next-line react-hooks/exhaustive-deps
          }, [renderSequence.mapMarkers])} />
      </div>
    </>
  );
}