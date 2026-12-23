import React from 'react';
import { Marker, Popup, Circle } from 'react-leaflet';
import L from 'leaflet';
import { Clock, Home, MapPin, Truck } from 'lucide-react';
import { isInterStoreRecord, getInterStoreLocationForRecordSync } from '../utils/interStoreDisplayName';
import DeliveryPopup from './DeliveryPopup';
import MarkerInfoBalloon from './MarkerInfoBalloon';
import { createSimpleCircleIcon, createDeliveryIcon, createCyclingStartIcon, createCyclingEndIcon, createCyclingSplitIcon, createCodBadgeIcon, resolveDeliveryPinSize } from './MapIcons';
import { getStoreColor } from '../utils/colorGenerator';
import { getMarkerStopLabel } from './markerStopLabel';
import { userHasRole, isAppOwner } from '../utils/userRoles';
import { formatCodAmount, clusterLocationAddress } from './mapBalloonHelpers';
import { portalWatchersStore, usePortalWatcherVersion, isWatcherVisibleForDelivery } from '../utils/portalWatchers';
import { getCodSymbolColor } from '../utils/SpecialSymbolsBadges';
import { useAppData } from '../utils/AppDataContext';
import { useWinterModeEnabled } from '../utils/travelModeDisplay';
import { stopNumber } from '@/components/utils/stopNumber';

// Zoom level at which co-located markers fan out on their own. OWNER REQUEST
// (Oct 30 2026): 15 on phones (they show far less ground per zoom step), 16 on
// larger screens. Cycling start/end pins use the same rule so the whole map
// opens up consistently.
const CLUSTER_FAN_ZOOM_DESKTOP = 16;
const CLUSTER_FAN_ZOOM_MOBILE = 15;
const clusterFanZoom = (isMobile) => (isMobile ? CLUSTER_FAN_ZOOM_MOBILE : CLUSTER_FAN_ZOOM_DESKTOP);

const FINISHED_STATUSES = ['completed', 'failed', 'cancelled'];

// Marker "$" badge colour — mirrors the stop card special symbols badge exactly
// (owner correction Nov 5 2026: green = card collected, red = cash collected).
// getCodSymbolColor returns 'inherit' for a stop with nothing collected yet;
// on a map pin 'inherit' would be the pin's own text colour, so it is pinned to
// black for contrast, and stops with no COD at all get no badge (null).
function cashBadgeColorFor(delivery) {
  const required = Number(delivery?.cod_total_amount_required || 0);
  const payments = Array.isArray(delivery?.cod_payments) ? delivery.cod_payments : [];
  if (required <= 0 && payments.length === 0) return null;
  const color = getCodSymbolColor(delivery);
  return color === 'inherit' ? '#000000' : color;
}


function DeliveryMarkers({
  deliveryMarkers,
  groupedDeliveryMarkers,
  groupedPickupMarkers,
  routeRenderKey,
  currentZoom,
  ZOOM_LEVELS,
  isMobile,
  fannedLocationKey,
  clusterOrigins,
  setFannedLocationKey,
  highlightedDeliveryId,
  fadedMarkerHighlights,
  setFadedMarkerHighlights,
  driversWithCompleteRoute,
  hasIncompleteStops,
  calculateFannedPositionWrapperWrapper,
  onMarkerClick,
  handleMarkerClickForFanning,
  handleMarkerDragEnd,
  markerRefs,
  safeStores,
  safePatients,
  safeUsers,
  stores,
}) {

  // OWNER REQUEST (Dec 2 2026): while winter mode is on, cycling reads as walking
  // everywhere, including the cycling marker balloons.
  const winterModeOn = useWinterModeEnabled();
  const cycleGlyph = winterModeOn ? '🚶' : '🚲';
  const cycleWord = winterModeOn ? 'Walking' : 'Cycling';
  // Patient-portal watcher indicator: re-render markers when the watcher list
  // changes (once a minute at most) so rings appear/disappear live.
  usePortalWatcherVersion();
  // STORE SCOPE (owner report Nov 2 2026): a dispatcher only gets the patient
  // halos for HIS stores' patients. Resolve the viewer's own AppUser once.
  const { currentUser: _markerViewer, appUsers: _markerAppUsers } = useAppData();
  const _viewerAppUser = React.useMemo(
    () => (_markerAppUsers || []).find((u) => u?.user_id === _markerViewer?.id) || null,
    [_markerAppUsers, _markerViewer?.id]
  );

  // ── DISPATCHER CLUSTER-BALLOON SCOPE (owner request Dec 15 2026) ──────────
  // "if there happens to be two deliveries the same location for different stores
  // the dispatchers should just be seeing information in the info bubble for
  // their patient, the other patients at the same location for other stores
  // should just say '[Store name] delivery'".
  // Only a plain dispatcher is scoped: the app owner, an admin and a store owner
  // keep the full balloon, and a dispatcher with no store list gets no masking
  // (nothing to compare against, so the names stay rather than hiding them).
  const _clusterViewerScope = React.useMemo(() => {
    try {
      // The AppUser record is the richest source (app_roles + store_ids), but the
      // platform currentUser carries the same two fields and is what DeliveryMap
      // already uses for its own other-store placeholder rule, so fall back to it
      // rather than silently dropping the mask while AppUsers are still loading.
      const au = _viewerAppUser || _markerViewer || null;
      if (!au) return null;
      if (isAppOwner(_markerViewer)) return null;
      if (userHasRole(au, 'admin')) return null;
      if (!userHasRole(au, 'dispatcher')) return null;
      const ids = Array.isArray(au.store_ids) ? au.store_ids.filter(Boolean).map(String) : [];
      if (ids.length === 0) return null;
      return { maskOtherStores: true, storeIds: new Set(ids) };
    } catch (_) { return null; }
  }, [_viewerAppUser, _markerViewer]);

  const [gpsOverrides, setGpsOverrides] = React.useState({});

  React.useEffect(() => {
    const handlePatientGpsUpdated = (event) => {
      const patientId = event?.detail?.patientId;
      const latitude = Number(event?.detail?.latitude);
      const longitude = Number(event?.detail?.longitude);
      if (!patientId || Number.isNaN(latitude) || Number.isNaN(longitude)) return;
      setGpsOverrides((prev) => ({
        ...prev,
        [patientId]: { latitude, longitude }
      }));
    };

    window.addEventListener('patientGpsUpdated', handlePatientGpsUpdated);
    return () => window.removeEventListener('patientGpsUpdated', handlePatientGpsUpdated);
  }, []);

  // Pre-index cycling marker pairs by stop_order proximity.
  // Multiple cycling loops on the same driver+date would collide if keyed only by driver|date.
  // Strategy: sort all cycling markers for a driver+date by stop_order; pair them up sequentially
  // (start[0]+end[0], start[1]+end[1], etc.) using the BIK numeric suffix as a tiebreaker.
  // Returns a Map keyed by start.id → { start, end }.
  const cyclingByDriver = React.useMemo(() => {
    const pairsByStartId = new Map();
    // Group by driver+date
    const grouped = new Map();
    deliveryMarkers.forEach((d) => {
      if (!d?.is_cycling_marker) return;
      const key = `${d.driver_id}|${d.delivery_date}`;
      if (!grouped.has(key)) grouped.set(key, { starts: [], ends: [] });
      const isStart = d.delivery_notes === 'Cycling Route Start' || (d.delivery_notes || '').toLowerCase().includes('start');
      if (isStart) grouped.get(key).starts.push(d);
      else grouped.get(key).ends.push(d);
    });
    grouped.forEach(({ starts, ends }) => {
      // Sort both arrays by stop_order so they pair sequentially
      starts.sort((a, b) => (Number(a.stop_order) || 0) - (Number(b.stop_order) || 0));
      ends.sort((a, b) => (Number(a.stop_order) || 0) - (Number(b.stop_order) || 0));
      starts.forEach((start, i) => {
        pairsByStartId.set(start.id, { start, end: ends[i] || null });
      });
    });
    return pairsByStartId;
  }, [deliveryMarkers]);

  // Index all cycling pairs by their start location key → array of { start, end } pairs
  // Used both for count badges and for showing all loops in the popup
  const cyclingPairsByLocation = React.useMemo(() => {
    // First build the full pair map (reuse cyclingByDriver logic inline)
    const grouped = new Map();
    deliveryMarkers.forEach((d) => {
      if (!d?.is_cycling_marker) return;
      const key = `${d.driver_id}|${d.delivery_date}`;
      if (!grouped.has(key)) grouped.set(key, { starts: [], ends: [] });
      const isStart = d.delivery_notes === 'Cycling Route Start' || (d.delivery_notes || '').toLowerCase().includes('start');
      if (isStart) grouped.get(key).starts.push(d);
      else grouped.get(key).ends.push(d);
    });

    const byLocation = new Map(); // locKey → [{ start, end }, ...]
    grouped.forEach(({ starts, ends }) => {
      starts.sort((a, b) => (Number(a.stop_order) || 0) - (Number(b.stop_order) || 0));
      ends.sort((a, b) => (Number(a.stop_order) || 0) - (Number(b.stop_order) || 0));
      starts.forEach((start, i) => {
        const lat = Number(start.latitude ?? start.cycling_latitude);
        const lng = Number(start.longitude ?? start.cycling_longitude);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
        const locKey = `${lat.toFixed(4)},${lng.toFixed(4)}`;
        if (!byLocation.has(locKey)) byLocation.set(locKey, []);
        byLocation.get(locKey).push({ start, end: ends[i] || null });
      });
    });
    return byLocation;
  }, [deliveryMarkers]);

  // Count map (count badge needs just the number)
  const cyclingPairsAtLocation = React.useMemo(() => {
    const result = new Map();
    cyclingPairsByLocation.forEach((pairs, locKey) => result.set(locKey, pairs.length));
    return result;
  }, [cyclingPairsByLocation]);

  // Total distance traveled (km) for a cycling loop, keyed by the start marker's id.
  // Sum of travel_dist across every stop strictly after the Start marker up through
  // (and including) the End marker — Start's own travel_dist is the leg INTO the loop
  // (e.g. from home or the previous stop) and is intentionally excluded from the total.
  const cyclingLoopDistanceByStartId = React.useMemo(() => {
    const result = new Map();
    cyclingByDriver.forEach(({ start, end }, startId) => {
      if (!start || !end) return;
      const startOrder = Number(start.stop_order);
      const endOrder = Number(end.stop_order);
      if (!Number.isFinite(startOrder) || !Number.isFinite(endOrder)) return;
      let total = 0;
      let hasAny = false;
      deliveryMarkers.forEach((d) => {
        if (!d || d.driver_id !== start.driver_id || d.delivery_date !== start.delivery_date) return;
        const order = Number(d.stop_order);
        if (!Number.isFinite(order) || order <= startOrder || order > endOrder) return;
        const dist = Number(d.travel_dist);
        if (Number.isFinite(dist)) {
          total += dist;
          hasAny = true;
        }
      });
      result.set(startId, hasAny ? total : null);
    });
    return result;
  }, [cyclingByDriver, deliveryMarkers]);

  // "4.2 km" above 1km, "350 m" below — mirrors ImmersiveMapTopOverlay's formatDistance.
  const formatLoopDistance = (km) => {
    const value = Number(km);
    if (!Number.isFinite(value)) return null;
    if (value >= 1) return `${value.toFixed(1)} km`;
    return `${Math.max(1, Math.round(value * 1000))} m`;
  };

  return deliveryMarkers.map((delivery) => {
    // Cycling markers: fan out at high zoom, collapse to split icon at low zoom
    if (delivery?.is_cycling_marker) {
      // latitude/longitude already resolved from cycling_lat/lng by DeliveryMap.
      // Belt-and-suspenders: also accept cycling_latitude/longitude directly.
      const cycLat = Number(delivery.latitude ?? delivery.cycling_latitude);
      const cycLng = Number(delivery.longitude ?? delivery.cycling_longitude);
      if (!Number.isFinite(cycLat) || !Number.isFinite(cycLng)) return null;
      const isStart = delivery.delivery_notes === 'Cycling Route Start';

      // At or above zoom 16: show separate start/end pins (fanned out)
      if (currentZoom >= clusterFanZoom(isMobile)) {
        const locKey = `${cycLat.toFixed(4)},${cycLng.toFixed(4)}`;
        const pairsAtLoc = cyclingPairsAtLocation.get(locKey) || 1;
        const allPairsHere = cyclingPairsByLocation.get(locKey) || [];
        // The pin head carries this marker's own stop number (owner request Dec 10
        // 2026), gated to the same zoom band the regular markers use.
        const cycNumber = delivery.number ?? stopNumber(delivery);
        const cycIcon = isStart
          ? createCyclingStartIcon(isMobile, pairsAtLoc, currentZoom, cycNumber)
          : createCyclingEndIcon(isMobile, pairsAtLoc, currentZoom, cycNumber);
        const fmtTime = (d) => d?.arrival_time
          ? new Date(d.arrival_time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
          : d?.actual_delivery_time
            ? new Date(d.actual_delivery_time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
            : d?.delivery_time_start || null;
        return (
          <Marker
            key={delivery.id}
            position={[cycLat, cycLng]}
            icon={cycIcon}
            zIndexOffset={1000}
            eventHandlers={{
              click: () => onMarkerClick?.(delivery),
              mouseover: (e) => e.target.openPopup(),
              mouseout: (e) => e.target.closePopup(),
            }}
          >
            <Popup pane="infoBalloonPane" autoPan={false} closeButton={false} offset={[0, -20]} className="custom-popup">
              <div style={{ fontSize: '0.875rem', fontWeight: 600, marginBottom: 4 }}>{cycleGlyph} {cycleWord} {isStart ? 'Start' : 'End'}{pairsAtLoc > 1 ? ` ×${pairsAtLoc}` : ''}</div>
              {allPairsHere.map((pair, idx) => {
                const startTime = fmtTime(pair.start);
                const endTime = fmtTime(pair.end);
                const [sh, sm] = startTime ? startTime.split(':').map(Number) : [];
                const [eh, em] = endTime ? endTime.split(':').map(Number) : [];
                const totalMin = (startTime && endTime) ? (eh * 60 + em) - (sh * 60 + sm) : null;
                const dur = totalMin > 0 ? `${Math.floor(totalMin / 60) > 0 ? Math.floor(totalMin / 60) + 'h ' : ''}${totalMin % 60}min` : null;
                const loopDistLabel = formatLoopDistance(cyclingLoopDistanceByStartId.get(pair.start?.id));
                return (
                  <div key={pair.start?.id || idx} style={{ marginBottom: allPairsHere.length > 1 ? 6 : 0, paddingBottom: allPairsHere.length > 1 && idx < allPairsHere.length - 1 ? 6 : 0, borderBottom: allPairsHere.length > 1 && idx < allPairsHere.length - 1 ? '1px solid #e5e7eb' : 'none' }}>
                    <div style={{ fontSize: '0.7rem', color: '#7c3aed', fontWeight: 600, marginBottom: 2 }}>{allPairsHere.length > 1 ? `Loop ${idx + 1} · ` : ''}Stops #{pair.start?.stop_order}–#{pair.end?.stop_order}</div>
                    {startTime && <div style={{ fontSize: '0.75rem', color: '#16a34a', fontWeight: 600 }}>▶ Start: {startTime}</div>}
                    {endTime && <div style={{ fontSize: '0.75rem', color: '#dc2626', fontWeight: 600 }}>■ End: {endTime}</div>}
                    {(dur || loopDistLabel) && (
                      <div style={{ fontSize: '0.75rem', color: '#6b7280' }}>
                        {dur}{dur && loopDistLabel ? ' · ' : ''}{loopDistLabel && <span style={{ color: '#0369a1' }}>{loopDistLabel}</span>}
                      </div>
                    )}
                  </div>
                );
              })}
            </Popup>
          </Marker>
        );
      }

      // Below FULL_DETAIL zoom: collapse to single split icon (start marker only)
      if (!isStart) return null;
      const locKeySplit = `${cycLat.toFixed(4)},${cycLng.toFixed(4)}`;
      const pairsAtLocSplit = cyclingPairsAtLocation.get(locKeySplit) || 1;
      const allPairsAtSplit = cyclingPairsByLocation.get(locKeySplit) || [];

      const fmtT = (d) => d?.arrival_time
        ? new Date(d.arrival_time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
        : d?.actual_delivery_time
          ? new Date(d.actual_delivery_time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
          : d?.delivery_time_start || null;

      return (
        <Marker
          key={`cycling-split-${delivery.id}`}
          position={[cycLat, cycLng]}
          icon={createCyclingSplitIcon(
            isMobile,
            pairsAtLocSplit,
            currentZoom,
            allPairsAtSplit[0]?.start?.number ?? delivery.number ?? null,
            allPairsAtSplit[0]?.end?.number ?? null
          )}
          zIndexOffset={1000}
          eventHandlers={{
            click: () => onMarkerClick?.(delivery),
            mouseover: (e) => e.target.openPopup(),
            mouseout: (e) => e.target.closePopup(),
          }}
        >
          <Popup pane="infoBalloonPane" autoPan={false} closeButton={false} offset={[0, -20]} className="custom-popup">
            <div style={{ fontSize: '0.875rem', fontWeight: 600, marginBottom: 4 }}>{cycleGlyph} {cycleWord} Route{pairsAtLocSplit > 1 ? ` ×${pairsAtLocSplit}` : ''}</div>
            {allPairsAtSplit.map((pair, idx) => {
              const startTime = fmtT(pair.start);
              const endTime = fmtT(pair.end);
              const [sh, sm] = startTime ? startTime.split(':').map(Number) : [];
              const [eh, em] = endTime ? endTime.split(':').map(Number) : [];
              const totalMin = (startTime && endTime) ? (eh * 60 + em) - (sh * 60 + sm) : null;
              const dur = totalMin > 0 ? `${Math.floor(totalMin / 60) > 0 ? Math.floor(totalMin / 60) + 'h ' : ''}${totalMin % 60}min` : null;
              return (
                <div key={pair.start?.id || idx} style={{ marginBottom: 6, paddingBottom: idx < allPairsAtSplit.length - 1 ? 6 : 0, borderBottom: idx < allPairsAtSplit.length - 1 ? '1px solid #e5e7eb' : 'none' }}>
                  <div style={{ fontSize: '0.7rem', color: '#7c3aed', fontWeight: 600, marginBottom: 2 }}>{allPairsAtSplit.length > 1 ? `Loop ${idx + 1} · ` : ''}Stops #{pair.start?.stop_order}–#{pair.end?.stop_order}</div>
                  {startTime && <div style={{ fontSize: '0.75rem', color: '#16a34a', fontWeight: 600 }}>▶ Start: {startTime}</div>}
                  {endTime && <div style={{ fontSize: '0.75rem', color: '#dc2626', fontWeight: 600 }}>■ End: {endTime}</div>}
                  {(() => {
                    const splitLoopDistLabel = formatLoopDistance(cyclingLoopDistanceByStartId.get(pair.start?.id));
                    if (!dur && !splitLoopDistLabel) return null;
                    return (
                      <div style={{ fontSize: '0.75rem', color: '#6b7280' }}>
                        {dur}{dur && splitLoopDistLabel ? ' · ' : ''}{splitLoopDistLabel && <span style={{ color: '#0369a1' }}>{splitLoopDistLabel}</span>}
                      </div>
                    );
                  })()}
                  {!startTime && !endTime && <div style={{ fontSize: '0.75rem', color: '#6b7280' }}>Zoom in to see start &amp; end separately</div>}
                </div>
              );
            })}
          </Popup>
        </Marker>
      );
    }
    const gpsOverride = delivery?.patient_id ? gpsOverrides[delivery.patient_id] : null;
    const markerLatitude = gpsOverride?.latitude ?? delivery.latitude;
    const markerLongitude = gpsOverride?.longitude ?? delivery.longitude;
    if (!Number.isFinite(markerLatitude) || !Number.isFinite(markerLongitude)) return null;
    // Cluster key is computed in DeliveryMap (Step 2) — it's pending-aware (coarser
    // precision so pending markers stay clustered at high zoom). Read it directly so
    // grouped-map lookups below match the upstream counts. Fall back to recomputing
    // with the same pending-cap rule for safety if the field is absent.
    const fallbackPrecision = currentZoom >= ZOOM_LEVELS.FULL_DETAIL ? 6 : currentZoom >= ZOOM_LEVELS.SIMPLIFY_ROUTES ? 4 : currentZoom >= ZOOM_LEVELS.HIDE_NUMBERS ? 3 : 2;
    const cappedPrecision = delivery.status === 'pending' && fallbackPrecision > 4 ? 4 : fallbackPrecision;
    const locationKey = delivery.locationKey || `${markerLatitude.toFixed(cappedPrecision)},${markerLongitude.toFixed(cappedPrecision)}`;
    const isClustered = delivery.duplicateCount > 1;
    // OWNER REQUEST (Oct 30 2026): co-located markers should fan out like flower
    // petals automatically once the map is zoomed in past clusterFanZoom() — the
    // same behaviour the cycling start/end pins already have at zoom 16. The
    // click-to-fan path still works below the threshold.
    const isAutoFannedCluster = isClustered && currentZoom >= clusterFanZoom(isMobile);
    const isFanned = fannedLocationKey === locationKey || isAutoFannedCluster;
    const isHighlighted = highlightedDeliveryId === delivery.id;

    const isFinishedForFade = FINISHED_STATUSES.includes(delivery.status);
    const isSelectedDriverMarker = !delivery.isOtherDriver;
    const driverRouteStops = deliveryMarkers.filter((item) => item && item.driver_id === delivery.driver_id);
    const routeHasIncompleteStops = driverRouteStops.some((item) => item && !FINISHED_STATUSES.includes(item.status));
    // The driver's route also contains PICKUP stops, which are not in this
    // delivery list. DeliveryMap already reconciles deliveries + pickups per
    // driver (driversWithCompleteRoute), so use it as the completion gate too —
    // otherwise a finished delivery refused to fade while an en-route pickup
    // was still open on that driver's route (owner report Nov 6 2026).
    const isSelectedRouteComplete = isSelectedDriverMarker && driversWithCompleteRoute.has(delivery.driver_id);
    const isRouteInProgress = isSelectedDriverMarker && !isSelectedRouteComplete
      && (routeHasIncompleteStops || hasIncompleteStops);
    const isUserHoveringFaded = fadedMarkerHighlights.has(delivery.id);
    // CRITICAL: isOtherDriver markers never fade (always visible even when route is complete)
    const isDeliveryFaded = isFinishedForFade && !isHighlighted && !isSelectedDriverMarker && !delivery.isOtherDriver;
    const isDeliveryInProgressFade = isFinishedForFade && isSelectedDriverMarker && !isSelectedRouteComplete && isRouteInProgress;
    const isDeliveryHighlightedFinished = (isDeliveryFaded || isDeliveryInProgressFade) && (isHighlighted || isUserHoveringFaded);

    let markerPosition = [markerLatitude, markerLongitude];
    let dynamicZIndex;
    const isFinished = FINISHED_STATUSES.includes(delivery.status);
    const isActive = delivery.status === 'in_transit' || delivery.status === 'en_route';
    const isPending = delivery.status === 'pending';
    const stopOrder = delivery.stop_order || delivery.number || 500;

    // Z-index tiers (higher = on top):
    // Pending: 12600 tier — ALWAYS on top of active/finished markers (owner spec Oct 23
    //   2026: pending markers are the small circles; when a co-located active pin renders
    //   above them they vanish completely, while a small pending circle on top leaves the
    //   bigger active pin visible around it — so pending wins the stack).
    // isNextDelivery: 12000 tier — on top of all other active markers
    // Active (in_transit/en_route): 10000 tier — lowest stop_order on top (subtract stop_order)
    // Finished: 5000 tier — lowest stop_order on top (subtract stop_order), always under incomplete
    const isNextDeliveryMarker = delivery.isNextDelivery === true || delivery.isNextInLine === true;
    // OWNER REPORT (Dec 23 2026): "the current active stop marker at a clustered
    // location is pulsating in behind all the other markers instead of on top of
    // them." The next stop sat at 12000 and every pending pin at 12600 - order, so
    // a pulsing next-stop pin was ALWAYS under every pending circle sharing its
    // spot. Pending still beats ordinary active pins (Oct 23 rule above), but the
    // NEXT stop is the one pin the driver is heading to and it is the only marker
    // that pulses, so it takes the top tier (13000) and is checked first.
    if (isNextDeliveryMarker && !isFinished) dynamicZIndex = 13000;
    else if (isPending) dynamicZIndex = 12600 - stopOrder;
    else if (isNextDeliveryMarker) dynamicZIndex = 12000;
    else if (!isFinished) dynamicZIndex = 10000 - stopOrder;
    else dynamicZIndex = 5000 - stopOrder;

    if (isFanned && isClustered) {
      const pickupsAtLocation = groupedPickupMarkers.get(locationKey) || [];
      const deliveriesAtLocation = groupedDeliveryMarkers.get(locationKey) || [];
      const allMarkersAtLocation = [...pickupsAtLocation, ...deliveriesAtLocation]
        .sort((a, b) => (a.stop_order || 0) - (b.stop_order || 0));
      const clusterIndex = allMarkersAtLocation.findIndex(d => d && d.id === delivery.id);
      // Fan from the cluster's TRUE centroid, the same point the spokes and the
      // count badge use (owner bug Oct 30 2026: pending clusters round their key
      // to ~110 m, so fanning from each pin's own coords detached the petals
      // from their spokes).
      const _origin = clusterOrigins?.get(locationKey);
      const _originLat = Number.isFinite(Number(_origin?.lat)) ? Number(_origin.lat) : markerLatitude;
      const _originLng = Number.isFinite(Number(_origin?.lng)) ? Number(_origin.lng) : markerLongitude;
      markerPosition = calculateFannedPositionWrapperWrapper(_originLat, _originLng, clusterIndex, allMarkersAtLocation.length, delivery.stop_order);
      // Within a fanned cluster: same tier logic — pending highest, then next-delivery,
      // then active, then finished; lowest stop_order on top within each tier
      if (isPending) dynamicZIndex = 11400 - stopOrder;
      else if (isNextDeliveryMarker) dynamicZIndex = 12000;
      else if (!isFinished) dynamicZIndex = 11000 - stopOrder;
      else dynamicZIndex = 6000 - stopOrder;
    }

    const markerStoreColor = delivery.store ? getStoreColor(delivery.store) : null;
    // Patient watching the portal right now — the marker itself wears a tight
    // pulsating blue halo hugging its edges (owner spec Oct 23 2026, same
    // visual as the map cycle FAB's watching halo; replaced the old oversized
    // Leaflet circle). Non-fanned only (fanned positions are offset; the FAB
    // badge + card eye carry the signal there).
    const isPatientWatching = !delivery.is_cycling_marker && delivery.patient_id
      ? isWatcherVisibleForDelivery(delivery, _viewerAppUser)
      : false;
    const showWatchHalo = isPatientWatching && !isFanned;
    const icon = delivery.useSimpleCircle || delivery.isOtherDriver
      ? createSimpleCircleIcon(delivery.isReturn ? 'returned' : delivery.status, delivery.status === 'pending' ? null : delivery.number, currentZoom, delivery.pinColor, true, 0, delivery.isNextInLine, isDeliveryFaded || isDeliveryInProgressFade, isDeliveryHighlightedFinished, markerStoreColor, delivery.isDriverOnDuty, showWatchHalo, isInterStoreRecord(delivery) || !!delivery.interStoreNameTag)
      : createDeliveryIcon(
          delivery.status, delivery.pinColor, isFanned,
          delivery.status === 'pending' ? null : delivery.number,
          delivery.isFirstTime, 0, currentZoom, delivery.isNextInLine, isHighlighted,
          hasIncompleteStops, delivery.ampm_deliveries === 'PM', delivery.isOtherDriver,
          delivery.isReturn, isDeliveryFaded || isDeliveryInProgressFade,
          isDeliveryHighlightedFinished, delivery.fridge_item === true,
          delivery.isDriverOnDuty, showWatchHalo, isInterStoreRecord(delivery) || !!delivery.interStoreNameTag,
          // "$" moved OUT of the pin icon on Nov 7 2026 — see the standalone
          // codBadgePane marker below: inside the icon it was painted under any
          // neighbouring pin that Leaflet stacked higher.
          null
        );

    // "$" COD badge colour (same rule as the stop card symbol: green = card or
    // other direct payment collected, red = cash, blue = archived, black = not
    // collected yet).
    const codBadgeColor = cashBadgeColorFor(delivery);

    const handlers = delivery.isOtherDriver ? {
      click: (e) => { L.DomEvent.stopPropagation(e); if (isDeliveryFaded) setFadedMarkerHighlights(prev => new Set([...prev, delivery.id])); handleMarkerClickForFanning(delivery, 'delivery', { treatAsSingle: isFanned }); },
      mouseover: (e) => { e.target.openPopup(); if (isDeliveryFaded || isDeliveryInProgressFade) setFadedMarkerHighlights(prev => new Set([...prev, delivery.id])); },
      mouseout: (e) => { e.target.closePopup(); setFadedMarkerHighlights(prev => { const n = new Set(prev); n.delete(delivery.id); return n; }); }
    } : delivery.useSimpleCircle ? {
      click: (e) => { L.DomEvent.stopPropagation(e); if (isDeliveryInProgressFade) setFadedMarkerHighlights(prev => new Set([...prev, delivery.id])); handleMarkerClickForFanning(delivery, 'delivery', { treatAsSingle: isFanned }); },
      mouseover: (e) => { if (isDeliveryInProgressFade) setFadedMarkerHighlights(prev => new Set([...prev, delivery.id])); },
      mouseout: (e) => { setFadedMarkerHighlights(prev => { const n = new Set(prev); n.delete(delivery.id); return n; }); }
    } : {
      click: (e) => { L.DomEvent.stopPropagation(e); if (isDeliveryInProgressFade) setFadedMarkerHighlights(prev => new Set([...prev, delivery.id])); handleMarkerClickForFanning(delivery, 'delivery', { treatAsSingle: isFanned }); },
      mouseover: (e) => { e.target.openPopup(); if (isDeliveryInProgressFade) setFadedMarkerHighlights(prev => new Set([...prev, delivery.id])); },
      mouseout: (e) => { e.target.closePopup(); setFadedMarkerHighlights(prev => { const n = new Set(prev); n.delete(delivery.id); return n; }); },
      dragend: (e) => handleMarkerDragEnd(delivery.id, e, 'delivery')
    };

    // Convert marker pixel size → geographic meters so the circle always wraps the pin head.
    // Marker pin head width ≈ size px (18–26px depending on zoom/mobile/status).
    // metersPerPixel at zoom z (equator approximation): 156543 / 2^z
    // We want the circle radius = (pinHeadPixels / 2 + padding) * metersPerPixel
    // Use a slightly generous pixel size (26px) to cover the widest marker variant.
    const metersPerPixel = 156543.03392 / Math.pow(2, currentZoom);
    const haloRadius = Math.max(4, (26 / 2 + 6) * metersPerPixel);
    return [
      isHighlighted && !isFanned && <Circle key={`delivery-halo-${delivery.id}`} center={[markerLatitude, markerLongitude]} radius={haloRadius} pathOptions={{ color: delivery.pinColor || '#71717A', fillColor: 'transparent', fillOpacity: 0, weight: 2, opacity: 0.9, className: 'pulsating-halo' }} />,
      isHighlighted && !isFanned && delivery.store_id && (() => {
        const deliveryStore = stores.find(s => s?.id === delivery.store_id);
        if (!deliveryStore?.latitude || !deliveryStore?.longitude) return null;
        return <Circle key={`delivery-store-halo-${delivery.id}`} center={[deliveryStore.latitude, deliveryStore.longitude]} radius={haloRadius} pathOptions={{ color: delivery.pinColor || '#71717A', fillColor: 'transparent', fillOpacity: 0, weight: 2, opacity: 0.9, className: 'pulsating-halo' }} />;
      })(),
      codBadgeColor && !delivery.useSimpleCircle && !delivery.isOtherDriver && (
        <Marker
          key={`cod-badge-${delivery.id}`}
          pane="codBadgePane"
          position={markerPosition}
          icon={createCodBadgeIcon(codBadgeColor, resolveDeliveryPinSize(delivery.status, currentZoom, isFanned))}
          interactive={false}
          zIndexOffset={0}
        />
      ),
      <Marker
        key={`delivery-${delivery.id}`}
        position={markerPosition}
        icon={icon}
        zIndexOffset={dynamicZIndex}

        draggable={!delivery.useSimpleCircle && !delivery.isOtherDriver && isFanned}
        eventHandlers={handlers}
        ref={(ref) => { if (ref) markerRefs.current[`delivery-${delivery.id}`] = ref; }}
      >
        {!delivery.useSimpleCircle && !delivery.isOtherDriver && (
          isClustered && !isFanned ? (
            <Popup pane="infoBalloonPane" autoPan={false} closeButton={false} offset={[0, -20]} className="custom-popup">
              <div className="min-w-[240px] max-w-[320px]">
                <div className="font-semibold text-sm pb-1 mb-2 border-b text-body border-surface">
                  {delivery.duplicateCount} stops at this location
                </div>
                {(() => {
                  const DONE = ['completed', 'failed', 'cancelled'];
                  const lk = locationKey;
                  const all = [...(groupedPickupMarkers.get(lk) || []), ...(groupedDeliveryMarkers.get(lk) || [])]
                    .sort((a, b) => (a.stop_order || 0) - (b.stop_order || 0));

                  // Build ordered driver groups
                  const driverOrder = [];
                  const driverMap = {};
                  all.forEach((m) => {
                    const driverId = m.driver?.id || m.driver_id || 'unknown';
                    if (!driverMap[driverId]) {
                      driverOrder.push(driverId);
                      driverMap[driverId] = { driver: m.driver, storeOrder: [], storeMap: {} };
                    }
                    const storeId = m.store?.id || m.store_id || 'unknown';
                    if (!driverMap[driverId].storeMap[storeId]) {
                      driverMap[driverId].storeOrder.push(storeId);
                      driverMap[driverId].storeMap[storeId] = { store: m.store, stops: [] };
                    }
                    driverMap[driverId].storeMap[storeId].stops.push(m);
                  });

                  return driverOrder.map((driverId, dIdx) => {
                    const dGroup = driverMap[driverId];
                    return (
                      <div key={`dg-${driverId}`}>
                        {dIdx > 0 && (
                          <div className="border-t my-2 border-surface" />
                        )}
                        {/* Driver row — shown once */}
                        <div className="flex items-center gap-1.5 text-xs font-semibold mb-1.5 text-body">
                          <Truck className="w-3.5 h-3.5 flex-shrink-0" />
                          <span>{dGroup.driver?.user_name || dGroup.driver?.full_name || 'Unknown Driver'}</span>
                        </div>

                        {dGroup.storeOrder.map((storeId) => {
                          const sg = dGroup.storeMap[storeId];
                          return (
                            <div key={`sg-${storeId}`} className="mb-1.5">
                              {/* Store row — shown once per store per driver */}
                              <div className="flex items-center justify-between gap-2 text-[11px] mb-1 pl-1 text-label">
                                <div className="flex min-w-0 items-center gap-1.5">
                                  <Home className="w-3 h-3 flex-shrink-0" />
                                  <span className="truncate font-medium">{sg.store?.name || 'Store'}</span>
                                </div>
                                {clusterLocationAddress(sg.stops) ? (
                                  <span className="shrink-0 max-w-[58%] truncate text-right text-soft">{clusterLocationAddress(sg.stops)}</span>
                                ) : null}
                              </div>

                              {/* Stop rows: Pin | Stop# | Name | Time */}
                              {sg.stops.map((m) => {
                                const isDone = DONE.includes(m.status);
                                const stopNum = m.number || m.stop_order || '?';
                                const name = getMarkerStopLabel(m, _clusterViewerScope);
                                const timeLabel = isDone
                                   ? (m.actual_delivery_time ? new Date(m.actual_delivery_time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }) : null)
                                  : (m.delivery_time_eta || null);
                                const timeColor = m.status === 'completed' ? 'text-emerald-600'
                                  : (m.status === 'failed' || m.status === 'cancelled') ? 'text-red-600'
                                  : m.status === 'returned' ? 'text-orange-600' : '';

                                return (
                                  <div
                                    key={`stop-${driverId}-${storeId}-${m.id}-${m.stop_order || 'na'}`}
                                    className="flex items-center justify-between gap-2 text-[11px] py-0.5 pl-1 cursor-pointer rounded hover:bg-slate-50 dark:bg-slate-800 dark:hover:bg-slate-800"
                                    onClick={() => {
                                      document.querySelectorAll('.leaflet-popup').forEach((p) => p.remove());
                                      document.getElementById(`stop-card-${m.id}`)?.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
                                    }}
                                  >
                                    <div className="flex min-w-0 items-center gap-1 text-body">
                                      <MapPin className="w-3 h-3 flex-shrink-0 text-soft" />
                                      <span className="shrink-0 font-medium text-soft" style={{ fontFamily: 'Courier New, monospace' }}>#{String(stopNum).padStart(2, '0')}</span>
                                      <span className="truncate">{name}</span>
                                    </div>
                                    
{formatCodAmount(m) ? (
                                        <span className="shrink-0 font-semibold text-amber-600 dark:text-amber-400">{formatCodAmount(m)}</span>
                                      ) : null}
                                      {timeLabel && (
                                      <div className={`shrink-0 flex items-center gap-1 ${timeColor}`}>
                                        <Clock className="w-3 h-3 flex-shrink-0" />
                                        <span>{timeLabel}</span>
                                      </div>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          );
                        })}
                      </div>
                    );
                  });
                })()}
              </div>
            </Popup>
          ) : (
            <Popup pane="infoBalloonPane" autoPan={false} closeButton={false} offset={[0, -20]} className="custom-popup">
              <DeliveryPopup delivery={delivery} isPickup={false} stores={safeStores} patients={safePatients} users={safeUsers} driver={delivery.driver} />
            </Popup>
          )
        )}
        {delivery.useSimpleCircle && !delivery.isOtherDriver && (
          <Popup pane="infoBalloonPane" autoPan={false} closeButton={false} offset={[0, -10]} className="custom-popup">
            <div className="min-w-[220px] max-w-[320px]">
              {/* OWNER REPORT Nov 16 2026: InterStore stops kept turning into store PICKUPS.
                  An ISD/ISP delivery has no patient_id, and this balloon decided "pickup" purely
                  from the missing patient object. InterStore stops are their own kind: they are
                  a regular delivery to/from a store, with their name, address and coordinates
                  coming from the InterStoreLocation entity (getInterStoreLocationSync reads the
                  cache the optimizer warms). */}
              <MarkerInfoBalloon
                delivery={delivery}
                store={(() => {
                  if (!isInterStoreRecord(delivery) && !delivery.interStoreNameTag) return delivery.store;
                  const loc = getInterStoreLocationForRecordSync(delivery);
                  if (!loc) return delivery.store;
                  return {
                    ...(delivery.store || {}),
                    id: (delivery.store || {}).id,
                    name: loc.store_name || (delivery.store || {}).name,
                    store_name: loc.store_name || (delivery.store || {}).store_name,
                    address: loc.store_address || (delivery.store || {}).address,
                    store_address: loc.store_address || (delivery.store || {}).store_address,
                    phone: loc.store_phone || (delivery.store || {}).phone,
                    phone_number: loc.store_phone || (delivery.store || {}).phone_number,
                    latitude: loc.store_latitude ?? (delivery.store || {}).latitude,
                    longitude: loc.store_longitude ?? (delivery.store || {}).longitude,
                    isInterStoreLocation: true,
                  };
                })()}
                patient={delivery.patient}
                driver={delivery.driver}
                isPickup={!delivery.patient && !isInterStoreRecord(delivery)}
              />
            </div>
          </Popup>
        )}
        {delivery.isOtherDriver && (
          <Popup pane="infoBalloonPane" autoPan={false} closeButton={false} offset={[0, -20]} className="custom-popup">
            <div className="min-w-[240px] max-w-[320px]">
              {isClustered && !isFanned ? (() => {
                const DONE = ['completed', 'failed', 'cancelled'];
                const all = [...(groupedPickupMarkers.get(locationKey) || []), ...(groupedDeliveryMarkers.get(locationKey) || [])]
                  .sort((a, b) => (a.stop_order || 0) - (b.stop_order || 0));
                const driverOrder = [];
                const driverMap = {};
                all.forEach((m) => {
                  const driverId = m.driver?.id || m.driver_id || 'unknown';
                  if (!driverMap[driverId]) { driverOrder.push(driverId); driverMap[driverId] = { driver: m.driver, storeOrder: [], storeMap: {} }; }
                  const storeId = m.store?.id || m.store_id || 'unknown';
                  if (!driverMap[driverId].storeMap[storeId]) { driverMap[driverId].storeOrder.push(storeId); driverMap[driverId].storeMap[storeId] = { store: m.store, stops: [] }; }
                  driverMap[driverId].storeMap[storeId].stops.push(m);
                });
                return (
                  <>
                    <div className="font-semibold text-sm pb-1 mb-2 border-b text-body border-surface">
                      {delivery.duplicateCount} stops at this location
                    </div>
                    {driverOrder.map((driverId, dIdx) => {
                      const dGroup = driverMap[driverId];
                      return (
                        <div key={`dg-${driverId}`}>
                          {dIdx > 0 && <div className="border-t my-2 border-surface" />}
                          <div className="flex items-center gap-1.5 text-xs font-semibold mb-1.5 text-body">
                            <Truck className="w-3.5 h-3.5 flex-shrink-0" />
                            <span>{dGroup.driver?.user_name || dGroup.driver?.full_name || 'Unknown Driver'}</span>
                          </div>
                          {dGroup.storeOrder.map((storeId) => {
                            const sg = dGroup.storeMap[storeId];
                            return (
                              <div key={`sg-${storeId}`} className="mb-1.5">
                                <div className="flex items-center justify-between gap-2 text-[11px] mb-1 pl-1 text-label">
                                  <div className="flex min-w-0 items-center gap-1.5">
                                    <Home className="w-3 h-3 flex-shrink-0" />
                                    <span className="truncate font-medium">{sg.store?.name || 'Store'}</span>
                                  </div>
                                  {clusterLocationAddress(sg.stops) ? (
                                    <span className="shrink-0 max-w-[55%] truncate text-right text-soft">{clusterLocationAddress(sg.stops)}</span>
                                  ) : null}
                                </div>
                                {sg.stops.map((m) => {
                                  const isDone = DONE.includes(m.status);
                                  const stopNum = m.number || m.stop_order;
                                  const name = getMarkerStopLabel(m, _clusterViewerScope);
                                  const timeLabel = isDone
                                    ? (m.actual_delivery_time ? new Date(m.actual_delivery_time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }) : null)
                                    : (m.delivery_time_eta || null);
                                  const timeColor = m.status === 'completed' ? 'text-emerald-600' : (m.status === 'failed' || m.status === 'cancelled') ? 'text-red-600' : m.status === 'returned' ? 'text-orange-600' : '';
                                  return (
                                    <div key={`stop-${driverId}-${storeId}-${m.id}-${m.stop_order || 'na'}`} className="flex items-center justify-between gap-2 text-[11px] py-0.5 pl-1">
                                      <div className="flex min-w-0 items-center gap-1 text-body">
                                        <MapPin className="w-3 h-3 flex-shrink-0 text-soft" />
                                        <span className="shrink-0 font-medium text-soft" style={{ fontFamily: 'Courier New, monospace' }}>#{stopNum != null ? String(stopNum).padStart(2, '0') : '??'}</span>
                                        <span className="truncate">{name}</span>
                                      </div>
                                      
{formatCodAmount(m) ? (
                                        <span className="shrink-0 font-semibold text-amber-600 dark:text-amber-400">{formatCodAmount(m)}</span>
                                      ) : null}
                                      {timeLabel && (
                                        <div className={`shrink-0 flex items-center gap-1 ${timeColor}`}>
                                          <Clock className="w-3 h-3 flex-shrink-0" />
                                          <span>{timeLabel}</span>
                                        </div>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            );
                          })}
                        </div>
                      );
                    })}
                  </>
                );
              })() : (
                <MarkerInfoBalloon delivery={delivery} store={delivery.store} patient={null} driver={delivery.driver} />
              )}
            </div>
          </Popup>
        )}
      </Marker>
    ];
  });
}

export default React.memo(DeliveryMarkers, (prev, next) => {
  // Skip re-render if the marker arrays are identical references and
  // the highlight/fanned state hasn't changed.
  // deliveryMarkers changes reference on every parent render — but if the
  // actual stops haven't changed, the viewport-culled array will be stable.
  return (
    prev.deliveryMarkers === next.deliveryMarkers &&
    prev.groupedDeliveryMarkers === next.groupedDeliveryMarkers &&
    prev.groupedPickupMarkers === next.groupedPickupMarkers &&
    prev.highlightedDeliveryId === next.highlightedDeliveryId &&
    prev.fannedLocationKey === next.fannedLocationKey &&
    prev.clusterOrigins === next.clusterOrigins &&
    // Zoom drives auto-fanning of co-located clusters — without this the memo
    // kept rendering the collapsed cluster after the user zoomed in.
    prev.currentZoom === next.currentZoom &&
    prev.isMobile === next.isMobile &&
    prev.currentUser === next.currentUser &&
    // OWNER REPORT (Nov 27 2026): after the map rotated, some markers took 5-10 s
    // to snap into their new fan positions. This comparator did not include the
    // fan function, whose identity changes with the map bearing (w585), so the
    // memo skipped the re-render until some unrelated prop happened to change.
    // With it here the petals re-orient on the very next bearing tick.
    prev.calculateFannedPositionWrapperWrapper === next.calculateFannedPositionWrapperWrapper
  );
});