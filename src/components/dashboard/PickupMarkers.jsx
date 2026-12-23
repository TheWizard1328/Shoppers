import React from 'react';
import { Marker, Popup, Circle } from 'react-leaflet';
import L from 'leaflet';
import { format } from 'date-fns';
import { Truck, Home, User, CheckCircle2, XCircle, Clock, MapPin } from 'lucide-react';
import DeliveryPopup from './DeliveryPopup';
import MarkerInfoBalloon from './MarkerInfoBalloon';
import { createSimpleCircleIcon, createStoreIcon, createDeliveryIcon } from './MapIcons';
import { getStoreColor } from '../utils/colorGenerator';
import { getMarkerStopLabel } from './markerStopLabel';
import { formatCodAmount, clusterLocationAddress } from './mapBalloonHelpers';
import { isAppDarkTheme } from '@/lib/utils';

// OWNER REQUEST (Oct 30 2026): co-located markers fan out at zoom 15 on phones
// and 16 on larger screens, same rule as the cycling pins.
const CLUSTER_FAN_ZOOM_DESKTOP = 16;
const CLUSTER_FAN_ZOOM_MOBILE = 15;
const clusterFanZoom = (isMobile) => (isMobile ? CLUSTER_FAN_ZOOM_MOBILE : CLUSTER_FAN_ZOOM_DESKTOP);

const FINISHED_STATUSES = ['completed', 'failed', 'cancelled'];

export default function PickupMarkers({
  pickupMarkers, groupedPickupMarkers, groupedDeliveryMarkers,
  routeRenderKey, currentZoom, ZOOM_LEVELS, isMobile,
  fannedLocationKey, clusterOrigins, highlightedDeliveryId,
  fadedMarkerHighlights, setFadedMarkerHighlights,
  driversWithCompleteRoute, hasIncompleteStops,
  calculateFannedPositionWrapperWrapper,
  onMarkerClick, handleMarkerClickForFanning, handleMarkerDragEnd,
  markerRefs, safeStores, safePatients, safeUsers,
}) {
  return pickupMarkers.map((pickup) => {
    if (!Number.isFinite(pickup.latitude) || !Number.isFinite(pickup.longitude)) return null;
    // Cluster key is computed in DeliveryMap (Step 2) — pending-aware (coarser precision
    // keeps pending markers clustered at high zoom). Read it from the marker so group
    // lookups match. Fall back to recomputing with the same pending-cap for safety.
    const fallbackPrecision = currentZoom >= ZOOM_LEVELS.FULL_DETAIL ? 6 : currentZoom >= ZOOM_LEVELS.SIMPLIFY_ROUTES ? 4 : currentZoom >= ZOOM_LEVELS.HIDE_NUMBERS ? 3 : 2;
    const cappedPrecision = pickup.status === 'pending' && fallbackPrecision > 4 ? 4 : fallbackPrecision;
    const lk = pickup.locationKey || `${pickup.latitude.toFixed(cappedPrecision)},${pickup.longitude.toFixed(cappedPrecision)}`;
    const isClustered = pickup.duplicateCount > 1;
    // OWNER REQUEST (Oct 30 2026): co-located markers fan out like flower petals
    // automatically past clusterFanZoom() (15 phone / 16 larger screens).
    const isAutoFannedCluster = isClustered && currentZoom >= clusterFanZoom(isMobile);
    const isFanned = fannedLocationKey === lk || isAutoFannedCluster;
    const isHighlighted = highlightedDeliveryId === pickup.id;

    const isFinishedForFade = FINISHED_STATUSES.includes(pickup.status);
    const isSelectedDriverMarker = !pickup.isOtherDriver;
    const isSelectedRouteComplete = isSelectedDriverMarker && driversWithCompleteRoute.has(pickup.driver_id);
    const isRouteInProgress = !driversWithCompleteRoute.has(pickup.driver_id) && hasIncompleteStops;
    const isUserHoveringFaded = fadedMarkerHighlights.has(pickup.id);
    const isPickupFaded = isFinishedForFade && !isHighlighted && !isSelectedRouteComplete && !isSelectedDriverMarker;
    const isPickupInProgressFade = isFinishedForFade && isSelectedDriverMarker && !isSelectedRouteComplete && isRouteInProgress;
    const isPickupHighlightedFinished = (isPickupFaded || isPickupInProgressFade) && (isHighlighted || isUserHoveringFaded);

    let markerPosition = [pickup.latitude, pickup.longitude];
    let dynamicZIndex;
    const isFinished = FINISHED_STATUSES.includes(pickup.status);
    const stopOrder = pickup.stop_order || pickup.number || 500;
    const isNextDeliveryMarker = pickup.isNextDelivery === true || pickup.isNextInLine === true;

    // Z-index tiers (higher = on top) — MUST match DeliveryMarkers so mixed
    // pickup+delivery clusters stack consistently under one rule:
    //   isNextDelivery: 12000 (always on top)
    //   Incomplete (pending/active): 10000 tier — lowest stop_order on top (subtract stop_order)
    //   Finished: 5000 tier — lowest stop_order on top within finished, always under incomplete
    // 13000 = the next-stop tier shared with DeliveryMarkers (above every pending
    // pin at 12600 - order), so the pulsing next-stop pickup is never buried.
    if (isNextDeliveryMarker && !isFinished) dynamicZIndex = 13000;
    else if (isNextDeliveryMarker) dynamicZIndex = 12000;
    else if (!isFinished) dynamicZIndex = 10000 - stopOrder;
    else dynamicZIndex = 5000 - stopOrder;

    if (isFanned && isClustered) {
      const all = [...(groupedPickupMarkers.get(lk)||[]), ...(groupedDeliveryMarkers.get(lk)||[])].sort((a,b)=>(a.stop_order||0)-(b.stop_order||0));
      const clusterIndex = all.findIndex(p => p.id === pickup.id);
      // Shared cluster centroid (see DeliveryMarkers) — petals and spokes must
      // radiate from one point or pending clusters detach from their lines.
      const _origin = clusterOrigins?.get(lk);
      const _originLat = Number.isFinite(Number(_origin?.lat)) ? Number(_origin.lat) : pickup.latitude;
      const _originLng = Number.isFinite(Number(_origin?.lng)) ? Number(_origin.lng) : pickup.longitude;
      markerPosition = calculateFannedPositionWrapperWrapper(_originLat, _originLng, clusterIndex, all.length, pickup.stop_order);
      // Fanned cluster: same tier logic — incomplete on top, finished underneath, lowest stop_order on top within each tier
      if (isNextDeliveryMarker && !isFinished) dynamicZIndex = 13000;
      else if (isNextDeliveryMarker) dynamicZIndex = 12000;
      else if (!isFinished) dynamicZIndex = 11000 - stopOrder;
      else dynamicZIndex = 6000 - stopOrder;
    }

    const markerStoreColor = pickup.store ? getStoreColor(pickup.store) : null;
    const icon = pickup.useSimpleCircle
      ? createSimpleCircleIcon(pickup.status, pickup.status === 'pending' ? null : pickup.number, currentZoom, pickup.pinColor, pickup.isOtherDriver, 0, pickup.isNextDelivery, isPickupFaded || isPickupInProgressFade, isPickupHighlightedFinished, markerStoreColor, pickup.isDriverOnDuty)
      : pickup.isInterStorePickup
        ? createDeliveryIcon(pickup.status, pickup.pinColor, isFanned, pickup.status === 'pending' ? null : pickup.number, false, 0, currentZoom, pickup.isNextDelivery, isHighlighted, hasIncompleteStops, pickup.ampm_deliveries === 'PM', false, false, isPickupFaded || isPickupInProgressFade, isPickupHighlightedFinished, false, pickup.isDriverOnDuty, false, true)
        : createStoreIcon(pickup.status, pickup.pinColor, isFanned, pickup.status === 'pending' ? null : pickup.number, currentZoom, 0, isHighlighted, pickup.isNextDelivery, hasIncompleteStops, false, isPickupFaded || isPickupInProgressFade, isPickupHighlightedFinished, pickup.after_hours_pickup === true, pickup.isDriverOnDuty);

    const handlers = pickup.isOtherDriver ? {
      click: (e) => { L.DomEvent.stopPropagation(e); if (isPickupFaded) setFadedMarkerHighlights(prev => new Set([...prev, pickup.id])); handleMarkerClickForFanning(pickup, 'pickup'); },
      mouseover: (e) => { if (isPickupFaded || isPickupInProgressFade) setFadedMarkerHighlights(prev => new Set([...prev, pickup.id])); },
      mouseout: (e) => { setFadedMarkerHighlights(prev => { const n = new Set(prev); n.delete(pickup.id); return n; }); }
    } : pickup.useSimpleCircle ? {
      click: (e) => { L.DomEvent.stopPropagation(e); if (isPickupInProgressFade) setFadedMarkerHighlights(prev => new Set([...prev, pickup.id])); },
      mouseover: (e) => { e.target.openPopup(); if (isPickupInProgressFade) setFadedMarkerHighlights(prev => new Set([...prev, pickup.id])); },
      mouseout: (e) => { e.target.closePopup(); setFadedMarkerHighlights(prev => { const n = new Set(prev); n.delete(pickup.id); return n; }); }
    } : {
      click: (e) => { L.DomEvent.stopPropagation(e); if (isPickupInProgressFade) setFadedMarkerHighlights(prev => new Set([...prev, pickup.id])); if (isFanned && onMarkerClick) onMarkerClick(pickup); else handleMarkerClickForFanning(pickup, 'pickup'); },
      mouseover: (e) => { e.target.openPopup(); if (isPickupInProgressFade) setFadedMarkerHighlights(prev => new Set([...prev, pickup.id])); },
      mouseout: (e) => { e.target.closePopup(); setFadedMarkerHighlights(prev => { const n = new Set(prev); n.delete(pickup.id); return n; }); },
      dragend: (e) => handleMarkerDragEnd(pickup.id, e, 'pickup')
    };

    const isDark = isAppDarkTheme();

    return [
      // Store pickup zone ring — REAL store pickups only. InterStore pickups
      // (ISP/ISD) render through this same list but must NOT wear the big
      // 2.5km store ring around the destination store (owner Oct 26 2026).
      !isFanned && !pickup.isInterStorePickup && <Circle key={`pickup-circle-${pickup.id}`} center={[pickup.latitude, pickup.longitude]} radius={2500} pathOptions={{ color: pickup.pinColor || '#71717A', fillColor: 'transparent', fillOpacity: 0, weight: 3.5, opacity: isDark ? 0.7 : 0.25 }} />,
      isHighlighted && !isFanned && <Circle key={`pickup-halo-${pickup.id}`} center={[pickup.latitude, pickup.longitude]} radius={40} pathOptions={{ color: pickup.pinColor || '#71717A', fillColor: 'transparent', fillOpacity: 0, weight: 2, opacity: 0.9, className: 'pulsating-halo' }} />,
      <Marker key={`pickup-${pickup.id}`} position={markerPosition} icon={icon} zIndexOffset={dynamicZIndex} draggable={!pickup.useSimpleCircle && !pickup.isOtherDriver && isFanned} eventHandlers={handlers} ref={(ref) => { if (ref) markerRefs.current[`pickup-${pickup.id}`] = ref; }}>
        {!pickup.useSimpleCircle && !pickup.isOtherDriver && (isClustered && !isFanned ? (
          <Popup pane="infoBalloonPane" autoPan={false} closeButton={false} offset={[0,-20]} className="custom-popup">
            <div className="min-w-[240px] max-w-[320px]">
              <div className="font-semibold text-sm pb-1 mb-2 border-b text-body border-surface">{pickup.duplicateCount} stops at this location</div>
              {(() => {
                const DONE = ['completed', 'failed', 'cancelled'];
                const all = [...(groupedPickupMarkers.get(lk)||[]),...(groupedDeliveryMarkers.get(lk)||[])].sort((a,b)=>(a.stop_order||0)-(b.stop_order||0));

                // Build ordered driver groups → store groups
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
                      {dIdx > 0 && <div className="border-t my-2 border-surface" />}
                      {/* Driver — shown once */}
                      <div className="flex items-center gap-1.5 text-xs font-semibold mb-1.5 text-body">
                        <Truck className="w-3.5 h-3.5 flex-shrink-0" />
                        <span>{dGroup.driver?.user_name || dGroup.driver?.full_name || 'Unknown Driver'}</span>
                      </div>
                      {dGroup.storeOrder.map((storeId) => {
                        const sg = dGroup.storeMap[storeId];
                        return (
                          <div key={`sg-${storeId}`} className="mb-1.5">
                            {/* Store — shown once per store */}
                            <div className="flex items-center justify-between gap-2 text-[11px] mb-1 pl-1 text-label">
                              <div className="flex min-w-0 items-center gap-1.5">
                                <Home className="w-3 h-3 flex-shrink-0" />
                                <span className="truncate font-medium">{sg.store?.name || 'Store'}</span>
                              </div>
                              {clusterLocationAddress(sg.stops) ? (
                                <span className="shrink-0 max-w-[58%] truncate text-right text-soft">{clusterLocationAddress(sg.stops)}</span>
                              ) : null}
                            </div>
                            {/* Stops: Pin | Stop# | Name | Time */}
                            {sg.stops.map((m) => {
                              const isDone = DONE.includes(m.status);
                              const stopNum = m.number || m.stop_order || '?';
                              const name = getMarkerStopLabel(m);
                              const timeLabel = isDone
                                ? (m.actual_delivery_time ? new Date(m.actual_delivery_time).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit',hour12:false}) : null)
                                : (m.delivery_time_eta || null);
                              const timeColor = m.status === 'completed' ? 'text-emerald-600'
                                : (m.status === 'failed' || m.status === 'cancelled') ? 'text-red-600' : '';
                                // : m.status === 'returned' ? 'text-orange-600' : '';
                              return (
                                <div
                                  key={`stop-${driverId}-${storeId}-${m.id}-${m.stop_order || 'na'}`}
                                  className="flex items-center justify-between gap-2 text-[11px] py-0.5 pl-1 cursor-pointer rounded hover:bg-slate-50 dark:bg-slate-800 dark:hover:bg-slate-800"
                                  onClick={() => { document.querySelectorAll('.leaflet-popup').forEach(p=>p.remove()); document.getElementById(`stop-card-${m.id}`)?.scrollIntoView({behavior:'smooth',block:'nearest',inline:'center'}); }}
                                >
                                  <div className="flex min-w-0 items-center gap-1 text-body">
                                    <MapPin className="w-3 h-3 flex-shrink-0 text-soft" />
                                    <span className="shrink-0 font-medium text-soft" style={{ fontFamily:'Courier New, monospace' }}>#{String(stopNum).padStart(2, '0')}</span>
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
        ) : (<Popup pane="infoBalloonPane" autoPan={false} closeButton={false} offset={[0,-20]} className="custom-popup"><DeliveryPopup delivery={pickup} isPickup={true} stores={safeStores} patients={safePatients} users={safeUsers}/></Popup>))}
        {pickup.useSimpleCircle && !pickup.isOtherDriver && (
          <Popup pane="infoBalloonPane" autoPan={false} closeButton={false} offset={[0,-10]} className="custom-popup">
            <div className="min-w-[220px] max-w-[320px]">
              <MarkerInfoBalloon delivery={pickup} store={pickup.store} patient={null} driver={pickup.driver} isPickup={true} />
            </div>
          </Popup>
        )}
        {pickup.isOtherDriver && (
          <Popup pane="infoBalloonPane" autoPan={false} closeButton={false} offset={[0,-20]} className="custom-popup">
            <div className="min-w-[240px] max-w-[320px]">
              {isClustered && !isFanned ? (() => {
                const DONE = ['completed', 'failed', 'cancelled'];
                const all = [...(groupedPickupMarkers.get(lk) || []), ...(groupedDeliveryMarkers.get(lk) || [])]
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
                      {pickup.duplicateCount} stops at this location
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
                                  const name = getMarkerStopLabel(m);
                                  const timeLabel = isDone
                                    ? (m.actual_delivery_time ? new Date(m.actual_delivery_time).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit',hour12:false}) : null)
                                    : (m.delivery_time_eta || null);
                                  const timeColor = m.status === 'completed' ? 'text-emerald-600' : (m.status === 'failed' || m.status === 'cancelled') ? 'text-red-600' : ''; //m.status === 'returned' ? 'text-orange-600' : 
                                  return (
                                    <div key={`stop-${driverId}-${storeId}-${m.id}-${m.stop_order || 'na'}`} className="flex items-center justify-between gap-2 text-[11px] py-0.5 pl-1">
                                      <div className="flex min-w-0 items-center gap-1 text-body">
                                        <MapPin className="w-3 h-3 flex-shrink-0 text-soft" />
                                        <span className="shrink-0 font-medium text-soft" style={{ fontFamily:'Courier New, monospace' }}>#{stopNum != null ? String(stopNum).padStart(2, '0') : '??'}</span>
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
                <MarkerInfoBalloon delivery={pickup} store={pickup.store} patient={null} driver={pickup.driver} isPickup={true} />
              )}
            </div>
          </Popup>
        )}
      </Marker>
    ];
  });
}