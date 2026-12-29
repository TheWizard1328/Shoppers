/**
 * UnifiedRoutePolylines
 *
 * Single polyline renderer implementing the consolidated route styling rules:
 *
 * ACTIVE ROUTE:
 *   - Finished stops  → no polyline (suppressed — only shown when entire route is completed)
 *   - Pending stops   → no polyline (suppressed)
 *   - Current leg     → Blue, ALWAYS solid (dash pattern never varies by AM/PM)
 *   - Incomplete/non-pending legs → Driver-specific color (or Green for cycling)
 *
 * COMPLETED ROUTE:
 *   - All segments    → Driver-specific color (or Green for cycling), AM/PM dash pattern
 *
 * Replaces: HereType1Polylines, HereType2Polylines, CompletedBreadcrumbPolylines
 */

import React, { useEffect, useMemo, useRef, useState } from "react";
import { Polyline, CircleMarker, useMap } from "react-leaflet";
import L from "leaflet";
import { getTravelModeLineStyle, normalizeTravelMode } from "./travelModeHelpers";
import RouteDirectionDecorator from "./RouteDirectionDecorator";
import { pickDeviationVias } from "../utils/deviationViaPicker";
import { getPolylineColorForDriver } from "../utils/polylineColors";
import { getInterStoreLocationSync, isInterStoreDelivery } from "../utils/interStoreDisplayName";
import { edmontonTodayKey } from "../utils/albertaTime";

const FINISHED = ["completed", "failed", "cancelled"];
// CURRENT LEG (owner request Nov 5 2026): #2563EB read as navy and sat too close
// to the violet/purple driver palette entries, so the leg being driven right now
// did not stand out. #00A3FF is a bright, high-luminance azure: distinct from
// every palette colour on a light basemap, and luminous enough to glow against
// the dark basemap instead of sinking into it.
const CURRENT_LEG_COLOR = "#00A3FF";
const CYCLING_COLOR = "#16A34A";

// ── Geometry helpers ─────────────────────────────────────────────────────────
// ── Cross-precision polyline rescue (owner decision Nov 16 2026) ────────────
// A stored polyline may be 1e5 (HERE/legacy route) or 1e7 (breadcrumb grade,
// which saved-to-route delivery polylines now use). Decoding 1e7 data with a
// 1e5 divisor yields latitudes in the millions, so rescale by 100 instead of
// drawing the route in the wrong place. Harmless for genuine 1e5 data.
const rescuePolylinePrecision = (pts) => {
  if (!Array.isArray(pts) || pts.length === 0) return pts;
  const first = pts[0];
  const lat = Array.isArray(first) ? first[0] : first?.lat;
  if (!Number.isFinite(lat) || Math.abs(lat) <= 90) return pts;
  return pts.map((p) => (Array.isArray(p)
    ? [p[0] / 100, p[1] / 100]
    : { ...p, lat: p.lat / 100, lng: p.lng / 100 }));
};
const decodePolyline = (str) => {
  if (!str || typeof str !== "string") return null;
  let index = 0, lat = 0, lng = 0;
  const coords = [];
  while (index < str.length) {
    let b, shift = 0, result = 0;
    do { b = str.charCodeAt(index++) - 63; result += (b & 0x1f) * Math.pow(2, shift); shift += 5; } while (b >= 0x20);
    lat += ((result % 2) !== 0 ? -((result + 1) / 2) : (result / 2));
    shift = 0; result = 0;
    do { b = str.charCodeAt(index++) - 63; result += (b & 0x1f) * Math.pow(2, shift); shift += 5; } while (b >= 0x20);
    lng += ((result % 2) !== 0 ? -((result + 1) / 2) : (result / 2));
    coords.push([lat / 1e5, lng / 1e5]);
  }
  return rescuePolylinePrecision(coords.length > 1 ? coords : null);
};

// ── Decode cache ─────────────────────────────────────────────────────────────
// Encoded polylines are large strings; decoding them on every render re-parses
// every stop's string for every driver on each delivery change. Cache decoded
// coordinate arrays keyed by the encoded string itself — this also returns the
// SAME array reference on repeat renders, so react-leaflet skips setLatLngs and
// Leaflet avoids redrawing identical geometry.
const POLY_DECODE_CACHE_LIMIT = 500;
const polyDecodeCache = new Map();
// OWNER REPORT (Nov 17 2026): after accepting 4 stops every leg but the current
// one vanished. The accepted stops' stored polylines decode to coordinates next
// to (0,0) — an unanchored delta payload — so they were drawn in the Gulf of
// Guinea instead of Edmonton, which looks exactly like "the lines disappeared".
// A decoded leg that lands near null island while the stop itself has real
// coordinates is unusable, so treat it as MISSING and let the caller draw its
// straight fallback leg. The stored string is left untouched for repair.
const isUnanchoredLeg = (coords, stop) => {
  if (!Array.isArray(coords) || coords.length < 2) return false;
  const stopLat = Number(stop?.latitude);
  const stopLon = Number(stop?.longitude);
  if (!Number.isFinite(stopLat) || !Number.isFinite(stopLon) || Math.abs(stopLat) < 1) return false;
  const [fLat, fLon] = coords[0];
  const [lLat, lLon] = coords[coords.length - 1];
  const startsAtOrigin = Math.abs(fLat) < 1 && Math.abs(fLon) < 1; // anchor lost
  const endsNearStop = Math.abs(lLat - stopLat) < 0.01 && Math.abs(lLon - stopLon) < 0.01;
  return startsAtOrigin && !endsNearStop;
};


// A leg whose points all sit near (0,0) was stored WITHOUT its absolute anchor:
// the shape is correct but the origin was lost (server-side optimizer output).
// Every leg ENDS at its stop, so re-anchoring the shape on the stop's own
// coordinates rebuilds the real geometry — far better than dropping the line.
const reanchorLegToStop = (coords, stop) => {
  if (!Array.isArray(coords) || coords.length < 2) return coords;
  const stopLat = Number(stop?.latitude);
  const stopLon = Number(stop?.longitude);
  if (!Number.isFinite(stopLat) || !Number.isFinite(stopLon)) return coords;
  const last = coords[coords.length - 1];
  // These payloads are also 100x over-scaled (1e7 stored, read as 1e5), which is
  // why the magnitude guard never fires: everything is tiny AND huge at once.
  // Normalise the shape to a plausible leg, then translate it onto the stop.
  let pts = coords;
  const span = Math.max(...coords.map(([a, b]) => Math.max(Math.abs(a - last[0]), Math.abs(b - last[1]))));
  if (span > 1) pts = coords.map(([a, b]) => [a / 100, b / 100]);
  const anchor = pts[pts.length - 1];
  const dLat = stopLat - anchor[0];
  const dLon = stopLon - anchor[1];
  const out = pts.map(([a, b]) => [a + dLat, b + dLon]);
  const spread = Math.max(...out.map(([a, b]) => Math.max(Math.abs(a - stopLat), Math.abs(b - stopLon))));
  return spread > 2 ? null : out; // hopeless — let the straight fallback take over
};



const cachedDecodePolyline = (str, stop = null) => {
  if (!str || typeof str !== 'string') return null;
  if (polyDecodeCache.has(str)) {
    const hit = polyDecodeCache.get(str);
    if (!isUnanchoredLeg(hit, stop)) return hit;
    return reanchorLegToStop(hit, stop);
  }
  const decoded = decodePolyline(str);
  if (polyDecodeCache.size >= POLY_DECODE_CACHE_LIMIT) {
    // Evict oldest ~125 entries (Map preserves insertion order).
    let evict = 125;
    for (const key of polyDecodeCache.keys()) {
      polyDecodeCache.delete(key);
      if (--evict <= 0) break;
    }
  }
  polyDecodeCache.set(str, decoded);
  if (!isUnanchoredLeg(decoded, stop)) return decoded;
  return reanchorLegToStop(decoded, stop);
};

const samePoint = (a, b) =>
  Math.abs(Number(a?.latitude) - Number(b?.latitude)) < 1e-5 &&
  Math.abs(Number(a?.longitude) - Number(b?.longitude)) < 1e-5;

const makeFallback = (a, b) => {
  if (!a || !b) return null;
  const A = [Number(a.latitude), Number(a.longitude)];
  const B = [Number(b.latitude), Number(b.longitude)];
  if (!A.every(isFinite) || !B.every(isFinite)) return null;
  if (samePoint(a, b)) return [A, [A[0] + 0.0003, A[1] + 0.0003]];
  return [A, B];
};

// ── Style helper ─────────────────────────────────────────────────────────────
const getLegStyle = (driverId, stop, legType) => {
  const mode = normalizeTravelMode(stop?.transport_mode);
  const isCycling = mode === "cycling";
  const isPM = stop?.ampm_deliveries === "PM";

  let color;
  if (legType === "current") {
    color = CURRENT_LEG_COLOR;
  } else {
    color = isCycling ? CYCLING_COLOR : getPolylineColorForDriver(driverId);
  }

  const base = getTravelModeLineStyle(mode, color, isPM);
  return {
    ...base,
    color,
    // The blue current leg is ALWAYS solid — it must never change line
    // pattern based on AM/PM (Robert, Sep 4 2026).
    dashArray: legType === "current" ? "" : base.dashArray,
    lineJoin: "round",
    lineCap: "round",
  };
};

// ── Component ────────────────────────────────────────────────────────────────
function UnifiedRoutePolylines({
  deliveryMarkers = [],
  pickupMarkers = [],
  allDriverDeliveries = [],
  driverHomeMarkers = [],
  selectedDriverId = null,
  showAll = false,
  appUsers = [],
  driverTravelModes = {},
  selectedDate = null,
}) {
  const map = useMap();
  const canvasRenderer = useRef(null);
  // OWNER RULE (Dec 1 2026): the CURRENT LEG (solid blue) must always paint on
  // top of every other polyline it crosses or runs beside — the dashed future
  // legs used to cover it because ALL lines share ONE canvas renderer, and a
  // canvas renderer owns its pane: the `pane` prop on each <Polyline> is ignored
  // once `renderer` is passed, so every line lands in overlayPane and paints in
  // insertion order. That is now the ONLY mechanism used (w18/w19): one canvas,
  // blue current leg mounted last and re-fronted. The second current-leg canvas
  // from w40 is gone, so there is nothing left to repoint and no extra pane that
  // could sit over the route.
  const currentLegLayerRef = useRef(null);
  // OWNER REPORT (Dec 11 2026): "the auto zoom and rotate to the driver's next
  // turn is making the deviation point dots float around everywhere on the map.
  // The deviation points aren't following the zoom and rotate." The dots were
  // CircleMarkers pinned to a custom pane ('currentLegPane'), and leaflet-rotate
  // only rotates its OWN tree: the plugin builds a 'rotatePane' under mapPane and
  // moves tilePane and overlayPane into it, but app panes created with
  // map.createPane() stay children of mapPane (the plugin's own createPane hook
  // that would nest them is commented out in leaflet-rotate 0.2.8). So the dots
  // were drawn in unrotated screen space and swung off the line on every turn,
  // while the polylines stayed correct because a canvas renderer ignores its
  // `pane` option and lives in overlayPane, which IS inside rotatePane.
  // Fix: give the dots their own canvas renderer with no pane, so they are in the
  // same rotated coordinate space as the line, and lift that canvas above the
  // route canvas with a z-index so the opaque blue never covers them.
  const deviationCanvas = useRef(null);
  const [rendererReady, setRendererReady] = useState(false);
  const [refreshToken, setRefreshToken] = useState(0);
  const [localDriverTravelModes, setLocalDriverTravelModes] = useState({});

  // Init the single shared canvas renderer
  useEffect(() => {
    if (!map || canvasRenderer.current) return;
    const init = () => {
      if (canvasRenderer.current) return;
      canvasRenderer.current = L.canvas({ padding: 0.5, tolerance: 5 });
      deviationCanvas.current = L.canvas({ padding: 0.5, tolerance: 5 });
      setRendererReady(true);
    };
    if (map._loaded) init();
    else { map.once("load", init); return () => map.off("load", init); }
  }, [map]);

  // The deviation dots share the rotated pane with every polyline, so they are
  // lifted above the route canvas by z-index: one canvas each, no paint-order
  // fight with the blue current leg's bringToFront.
  useEffect(() => {
    const el = deviationCanvas.current?._container;
    if (el && el.style.zIndex !== '2') el.style.zIndex = '2';
  });

  // KEEP THE BLUE ON TOP (owner report Dec 2 2026: the red next leg blending
  // over the blue current leg from the cycling start marker to the callingwood
  // pickup). Re-apply the lift after every render pass, on every map camera
  // change and once more on the next frame, so no pane rebuild or renderer
  // re-attach can ever leave the blue canvas underneath the red one.
  useEffect(() => {
    const front = () => currentLegLayerRef.current?.bringToFront?.();
    front();
    const rafFront = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(front) : null;
    const tFront = setTimeout(front, 200);
    if (!map) return () => { if (rafFront) cancelAnimationFrame(rafFront); clearTimeout(tFront); };
    const evs = ['moveend', 'zoomend', 'viewreset', 'rotate', 'resize'];
    evs.forEach((e) => map.on(e, front));
    return () => {
      if (rafFront) cancelAnimationFrame(rafFront);
      clearTimeout(tFront);
      evs.forEach((e) => map.off(e, front));
    };
  }, [map, refreshToken, rendererReady]);

  // Event listeners for invalidation
  useEffect(() => {
    const invalidate = () => setRefreshToken((t) => t + 1);
    const onTravelModeChanged = (e) => {
      const { driverId, travelMode } = e?.detail || {};
      if (driverId && travelMode) {
        setLocalDriverTravelModes((prev) => ({ ...prev, [driverId]: travelMode }));
        invalidate();
      }
    };
    const onDeliveriesUpdated = (e) => {
      const detail = e?.detail || {};
      const deliveries = detail.freshDeliveries || detail.deliveries;
      if (
        (Array.isArray(deliveries) && deliveries.some((d) => d?.encoded_polyline || d?.polyline_saved_at || d?.transport_mode)) ||
        detail.triggeredBy === "resetPolylines_chunk" ||
        detail.triggeredBy === "realtimeBufferedFullRefresh" ||
        detail.triggeredBy === "routeDeviation"
      ) invalidate();
    };

    const events = [
      ["routeReordered", invalidate],
      ["routeOptimizationComplete", invalidate],
      ["polylineUpdated", invalidate],
      ["polylineCacheCleared", invalidate],
      ["deliveryCompleted", invalidate],
      ["deliveryFailed", invalidate],
      ["deliveryUpdated", invalidate],
      ["driverTravelModeChanged", onTravelModeChanged],
      ["deliveriesUpdated", onDeliveriesUpdated],
    ];
    events.forEach(([ev, fn]) => window.addEventListener(ev, fn));
    return () => events.forEach(([ev, fn]) => window.removeEventListener(ev, fn));
  }, []);

  // Off-duty drivers: suppress their current-leg polyline
  const offDutyDriverIds = useMemo(() => {
    const out = new Set();
    (appUsers || []).forEach((u) => {
      const s = u?.driver_status;
      if (s && s !== "on_duty" && s !== "online") {
        if (u.id) out.add(u.id);
        if (u.user_id) out.add(u.user_id);
      }
    });
    return out;
  }, [appUsers]);

  // Map driver user_id → sort_order for consistent palette color assignment
  const driverSortOrders = useMemo(() => {
    const m = new Map();
    (appUsers || []).forEach((u) => {
      if (u?.user_id && u.sort_order != null) m.set(u.user_id, u.sort_order);
    });
    return m;
  }, [appUsers]);

  const getDriverColor = (driverId) =>
    getPolylineColorForDriver(driverId, driverSortOrders.get(driverId));

  // Resolve travel mode from the stop's own transport_mode field.
  // Falls back to driver-level preferred mode if the stop has none.
  const getStopMode = (stop, driverId, allStops = null) => {
    if (stop?.transport_mode) return normalizeTravelMode(stop.transport_mode);
    // If no transport_mode on this stop, check adjacent stops in the same driver's route
    // to infer the correct mode (e.g. a return delivery inheriting from nearby cycling stops).
    if (allStops && allStops.length > 0) {
      const modes = allStops
        .filter((s) => s?.driver_id === driverId && s?.transport_mode)
        .map((s) => normalizeTravelMode(s.transport_mode));
      if (modes.length > 0) {
        // Use the most common mode among other stops on this route
        const counts = modes.reduce((acc, m) => { acc[m] = (acc[m] || 0) + 1; return acc; }, {});
        return Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0];
      }
    }
    return normalizeTravelMode(localDriverTravelModes[driverId] ?? driverTravelModes[driverId]);
  };

  // ── Per-driver stop classification ───────────────────────────────────────
  const driverStops = useMemo(() => {
    const m = new Map();
    const allStops = [...deliveryMarkers, ...pickupMarkers];
    const scoped =
      !showAll && selectedDriverId && selectedDriverId !== "all"
        ? allStops.filter((s) => s?.driver_id === selectedDriverId)
        : allStops;
    const dated = selectedDate
      ? scoped.filter((s) => !s?.delivery_date || s.delivery_date === selectedDate)
      : scoped;

    dated.forEach((s) => {
      if (!s?.driver_id) return;

      // Resolve interstore coordinates if missing from the stop object
      let stopWithCoords = s;
      if (isInterStoreDelivery(s.delivery_id)) {
        const loc = getInterStoreLocationSync(s.delivery_id);
        if (loc?.store_latitude && loc?.store_longitude) {
          stopWithCoords = { ...s, latitude: Number(loc.store_latitude), longitude: Number(loc.store_longitude) };
        }
      }

      if (!isFinite(Number(stopWithCoords.latitude)) || !isFinite(Number(stopWithCoords.longitude))) return;
      const s2 = stopWithCoords;
      if (!m.has(s2.driver_id)) m.set(s2.driver_id, { complete: [], incomplete: [], pending: [] });
      const bucket = m.get(s2.driver_id);
      if (FINISHED.includes(s2.status)) bucket.complete.push(s2);
      else if (s2.status === "in_transit" || s2.status === "en_route") bucket.incomplete.push(s2);
      else bucket.pending.push(s2);
    });
    m.forEach((stops) => {
      stops.incomplete.sort((a, b) => (Number(a.stop_order) || 0) - (Number(b.stop_order) || 0));
      stops.complete.sort((a, b) => (Number(a.stop_order) || 0) - (Number(b.stop_order) || 0));
    });
    return m;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deliveryMarkers, pickupMarkers, selectedDriverId, showAll, selectedDate, refreshToken]);

  // ── Completed-route detection (authoritative — uses full daily dataset) ──
  const driversWithCompleteRoute = useMemo(() => {
    const out = new Set();
    const dated = selectedDate
      ? allDriverDeliveries.filter((d) => d?.delivery_date === selectedDate)
      : allDriverDeliveries;
    const byDriver = new Map();
    dated.forEach((d) => {
      if (!d?.driver_id) return;
      if (!byDriver.has(d.driver_id)) byDriver.set(d.driver_id, { hasCompleted: false, hasActive: false });
      const e = byDriver.get(d.driver_id);
      if (FINISHED.includes(d.status)) e.hasCompleted = true;
      else if (d.status === "in_transit" || d.status === "en_route" || d.status === "pending") e.hasActive = true;
    });
    byDriver.forEach(({ hasCompleted, hasActive }, id) => {
      if (hasCompleted && !hasActive) out.add(id);
    });
    return out;
  }, [allDriverDeliveries, selectedDate]);

  // ── Build all polyline elements ──────────────────────────────────────────
  const lines = [];
  // OWNER REQUEST (Dec 2 2026: "if the current leg blue polyline was still on
  // the same layer as all the rest of the polylines but if it was drawn last on
  // the map would that not put it being drawn on top of any red polylines drawn
  // before it?"). Yes — so that is now exactly how it works. Every route line,
  // blue included, shares ONE canvas, and the blue current leg is mounted into
  // that canvas LAST so it is painted over every red/PM leg added before it.
  // No second canvas, no pane z-index guessing: one canvas means paint order is
  // insertion order, which we now control.
  const currentLines = [];
  const seenKeys = new Set();
  const renderer = rendererReady ? canvasRenderer.current : undefined;
  const deviationRenderer = rendererReady ? deviationCanvas.current : undefined;
  // Current leg paints in its own canvas (same rotated pane, higher z-index).

  driverStops.forEach((stops, driverId) => {
    if (!showAll && selectedDriverId && selectedDriverId !== "all" && driverId !== selectedDriverId) return;

    const isComplete = driversWithCompleteRoute.has(driverId);

    // ── COMPLETED ROUTE: all stops → driver color or cycling green ───────
    if (isComplete) {
      const allOrdered = [...stops.complete, ...stops.incomplete]
        .sort((a, b) => (Number(a.stop_order) || 0) - (Number(b.stop_order) || 0));

      // For the selected driver (driver viewing their own route or admin has selected them),
      // show stop #1's polyline on a completed route so the home→first-stop leg is visible.
      const isSelectedDriver = !selectedDriverId || selectedDriverId === "all" || selectedDriverId === driverId;
      const minOrder = allOrdered.length > 0 ? (Number(allOrdered[0].stop_order) || 0) : -1;

      allOrdered.forEach((stop, i) => {
        // Only skip stop #1's polyline when NOT viewing the selected driver's completed route
        if (i === 0 && !isSelectedDriver) return;
        if (!isSelectedDriver && (Number(stop.stop_order) || 0) === minOrder) return;

        const mode = getStopMode(stop, driverId, allOrdered);
        const isCycling = mode === "cycling";
        const color = isCycling ? CYCLING_COLOR : getDriverColor(driverId);
        const isPM = stop.ampm_deliveries === "PM";
        const style = getTravelModeLineStyle(mode, color, isPM);

        let coords = cachedDecodePolyline(stop.encoded_polyline, stop);
        let isFallback = false;
        if (!coords && i > 0) {
          const prev = allOrdered[i - 1];
          // Coords are already corrected for ISP/ISD in the driverStops useMemo
          coords = makeFallback(prev, stop);
          isFallback = true;
        }
        if (!coords) return;

        const key = `completed-${driverId}-${stop.id}`;
        if (seenKeys.has(key)) return;
        seenKeys.add(key);

        lines.push(
          <Polyline
            key={`unified-completed-line-${driverId}-${stop.id}`}
            positions={coords}
            renderer={renderer}
            pathOptions={{ ...style, color, opacity: isFallback ? 0.5 : 0.75, lineJoin: "round", lineCap: "round" }}
            pane="completedBreadcrumbPane"
          />,
          <RouteDirectionDecorator
            key={`unified-completed-arrow-${driverId}-${stop.id}`}
            positions={coords}
            color={color}
          />
        );
      });
      return;
    }

    // ── ACTIVE ROUTE ─────────────────────────────────────────────────────
    const hasFinished = stops.complete.length > 0;

    // Current leg (blue): from last-finished or home → isNextDelivery stop.
    // HIDDEN while the assigned driver is off_duty or on_break — the leg to the
    // first incomplete stop reappears only once the driver is back on_duty.
    const _incompleteForFirstCheck = [...stops.incomplete].sort((a, b) => (Number(a.stop_order) || 0) - (Number(b.stop_order) || 0));

    // OWNER REPORT (Dec 29 2026): "what was happening on Wednesday's route was
    // the moment I came on duty it was showing the initial polyline for the first
    // stop when it shouldn't be doing so for future dates." The w792 hide only
    // covered the PENDING chain; the blue CURRENT leg below was gated by duty
    // status alone, so the stored home -> first stop leg was drawn on a future
    // date the instant the driver went on duty TODAY. The off-duty gate is the
    // reason it appeared exactly then. A route dated after today has no current
    // leg until the date arrives: nothing on it is being driven yet.
    const _routeDateKey = (() => {
      const raw = selectedDate
        || _incompleteForFirstCheck[0]?.delivery_date
        || (stops.complete && stops.complete[0]?.delivery_date)
        || '';
      if (raw instanceof Date) {
        try { return edmontonTodayKey(raw); } catch { return ''; }
      }
      const m = String(raw || '').match(/^\d{4}-\d{2}-\d{2}/);
      return m ? m[0] : '';
    })();
    const _futureNoOpeningLeg = !!_routeDateKey && _routeDateKey > edmontonTodayKey();

    if (!offDutyDriverIds.has(driverId) && !(_futureNoOpeningLeg && !hasFinished)) {
      const orderedIncomplete = _incompleteForFirstCheck;

      const currentStop =
        orderedIncomplete.find((s) => s?.isNextDelivery === true) || orderedIncomplete[0];

      if (currentStop) {
        let originFallback = null;
        if (!hasFinished) {
          const home = driverHomeMarkers.find((h) => h?.driverId === driverId);
          const lat = home && isFinite(Number(home.latitude)) ? Number(home.latitude) : undefined;
          const lon = home && isFinite(Number(home.longitude)) ? Number(home.longitude) : undefined;
          if (lat !== undefined && lon !== undefined) originFallback = { latitude: lat, longitude: lon };
        } else {
          const lastFinished = [...stops.complete].sort((a, b) => {
            const ta = a.actual_delivery_time
              ? new Date(a.actual_delivery_time).getTime()
              : a.updated_date ? new Date(a.updated_date).getTime() : 0;
            const tb = b.actual_delivery_time
              ? new Date(b.actual_delivery_time).getTime()
              : b.updated_date ? new Date(b.updated_date).getTime() : 0;
            return tb - ta;
          })[0];
          if (lastFinished) {
            // For ISP/ISD finished stops, their stored latitude/longitude may point to
            // the pickup store rather than the true interstore location — resolve from cache.
            const finishedLoc = isInterStoreDelivery(lastFinished.delivery_id)
              ? getInterStoreLocationSync(lastFinished.delivery_id)
              : null;
            originFallback = {
              latitude: finishedLoc?.store_latitude ? Number(finishedLoc.store_latitude) : Number(lastFinished.latitude),
              longitude: finishedLoc?.store_longitude ? Number(finishedLoc.store_longitude) : Number(lastFinished.longitude),
            };
          }
        }

        let coords = cachedDecodePolyline(currentStop.encoded_polyline, currentStop);
        let isFallback = false;
        if (!coords && originFallback) {
          // currentStop coords are already corrected via the driverStops useMemo above,
          // so currentStop.latitude/longitude are the true interstore coords when applicable.
          coords = makeFallback(originFallback, currentStop);
          isFallback = true;
        }

        if (coords) {
          const mode = getStopMode(currentStop, driverId, orderedIncomplete);
          const style = getTravelModeLineStyle(mode, CURRENT_LEG_COLOR, false);
          const key = `current-${driverId}-${currentStop.id}`;
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            currentLines.push(
              // REGULAR THICKNESS, FULLY OPAQUE, ON TOP (owner request Dec 2
              // 2026: "I don't like that extra thick current leg blue polyline
              // please get rid of it and make it the regular thickness it used
              // to be and make the blue current leg polyline opaque and its
              // layer above the layer for all the other polylines"). The w13
              // masking casing is gone, so the blue draws at its normal weight
              // again. It stays at opacity 1 and still paints from its own
              // canvas lifted above the shared route canvas (see the renderer
              // init above: zIndex 2 plus DOM order), so a red future leg that
              // backtracks along the same road can never show through it.
              <Polyline
                key={`unified-current-line-${driverId}-${currentStop.id}`}
                positions={coords}
                renderer={renderer}
                ref={(layer) => {
                  // Mount + every update re-fronts the blue so a red PM leg that
                  // was added afterwards can never cover it.
                  if (layer?.bringToFront) {
                    currentLegLayerRef.current = layer;
                    layer.bringToFront();
                  }
                }}
                pathOptions={{
                  ...style,
                  color: CURRENT_LEG_COLOR,
                  // FULLY OPAQUE: anything less lets a red leg beneath tint the
                  // blue through it.
                  opacity: 1,
                  // Current leg is always solid (Robert, Sep 4 2026) — the
                  // fallback estimate keeps the same solid pattern too.
                  dashArray: "",
                  lineJoin: "round",
                  lineCap: "round",
                }}
              />,
              <RouteDirectionDecorator
                key={`unified-current-arrow-${driverId}-${currentStop.id}`}
                positions={coords}
                color={CURRENT_LEG_COLOR}
                pane="currentLegPane"
              />,
              // ── DEVIATION DOTS (owner request Dec 11 2026: 'a small orange dot
              // on the blue current leg polyline for each deviation point') ────
              // One small orange dot at every recorded deviation point of THIS
              // stop's leg, so the detours the blue line bends through are
              // visible on the line itself instead of only in the data. Only the
              // current leg's own points are drawn (never another stop's, and
              // never the live position, which the driver marker already shows).
              // interactive={false}: purely decorative, so map taps, marker
              // collapse and the crosshair GPS move behave exactly as before.
              // Drawn on the shared ROTATED canvas (see deviationCanvas above) so
              // they track the map through the turn auto-zoom and rotate instead
              // of drifting off the line, and lifted above the route canvas so
              // the opaque blue never hides them.
              ...(Array.isArray(currentStop.deviation_waypoints)
                ? pickDeviationVias(currentStop.deviation_waypoints
                    .filter((p) => Number.isFinite(Number(p?.lat)) && Number.isFinite(Number(p?.lng))))
                    .map((p, i) => (
                      <CircleMarker
                        key={`unified-current-dev-${driverId}-${currentStop.id}-${i}`}
                        center={[Number(p.lat), Number(p.lng)]}
                        radius={4}
                        renderer={deviationRenderer}
                        interactive={false}
                        pathOptions={{
                          color: "#ffffff",
                          weight: 1,
                          fillColor: "#f97316",
                          fillOpacity: 1,
                        }}
                      />
                    ))
                : [])
            );
          }
        }
      }
    }

    // Remaining legs (after current stop) → driver color or cycling green.
    // PENDING stops are merged into the ordered chain so a future-date route
    // (all stops pending until accepted) renders its planned polylines once the
    // manual FAB optimizer generates them. Pending legs are drawn DASHED in the
    // driver color, and only when a REAL encoded_polyline exists — pending stops
    // never get fallback straight-line legs.
    // OWNER RULE (Nov 17 2026): while a route is RUNNING, a stop that has not
    // been accepted yet must be BYPASSED, not woven into the chain. Merging a
    // pending cycling stop into the active cycling loop broke the loop into
    // start → active → PENDING → active → end with a visible gap. Pending legs
    // are only chained on a not-yet-started route (every stop pending), which is
    // the future-date case this merge was added for.
    const _orderedAll = [...stops.incomplete, ...stops.pending]
      .sort((a, b) => (Number(a.stop_order) || 0) - (Number(b.stop_order) || 0));
    const _pendingIds = new Set(stops.pending.map((p) => p.id));
    const orderedIncomplete = stops.incomplete.length > 0
      ? _orderedAll.filter((s2) => !_pendingIds.has(s2.id))
      : _orderedAll;
    const currentIdx = orderedIncomplete.findIndex(
      (s) => s?.isNextDelivery === true && stops.incomplete.some((x) => x.id === s.id)
    );
    // OWNER RULE (Dec 28 2026, corrected by the owner himself the same evening):
    // "home to the first stop should be generated just not shown until the
    // driver's on duty." So the opening leg is still GENERATED and stored on the
    // first stop — the engines keep home as the origin and never use the live
    // position — and only the MAP decides whether to draw it. On a future date it
    // is hidden, exactly like the off-duty gate above already hides the blue
    // current leg; when the date arrives and the driver goes on duty, that leg
    // comes back as the current leg from home.
    // _routeDateKey / _futureNoOpeningLeg are computed once above the current-leg
    // section so the blue current leg and this pending chain can never disagree
    // about whether this is a future date.
    const _hideOpeningLeg = _futureNoOpeningLeg;
    const startFrom = stops.incomplete.length > 0
      ? (currentIdx >= 0 ? currentIdx + 1 : 1)
      : (_hideOpeningLeg ? 1 : 0); // not-started route: pending legs from stop 2; the home→first-stop leg is generated but hidden on a future date

    for (let i = startFrom; i < orderedIncomplete.length; i++) {
      const stop = orderedIncomplete[i];
      const prev = orderedIncomplete[i - 1] || orderedIncomplete[0];
      if (!stop || !prev) continue;

      // ── Planned (pending) leg ────────────────────────────────────────────
      if (stops.pending.some((p) => p.id === stop.id)) {
        const plannedCoords = cachedDecodePolyline(stop.encoded_polyline, stop);
        if (!plannedCoords) continue; // not FAB-optimized yet — no fallback legs for pending
        const plannedMode = getStopMode(stop, driverId, orderedIncomplete);
        const isCyclingP = plannedMode === "cycling";
        const plannedColor = isCyclingP ? CYCLING_COLOR : getDriverColor(driverId);
        const plannedStyle = getTravelModeLineStyle(plannedMode, plannedColor, stop.ampm_deliveries === "PM");
        const plannedKey = `planned-${driverId}-${stop.id}`;
        if (seenKeys.has(plannedKey)) continue;
        seenKeys.add(plannedKey);

        lines.push(
          <Polyline
            key={`unified-planned-line-${driverId}-${stop.id}`}
            positions={plannedCoords}
            renderer={renderer}
            pathOptions={{
              ...plannedStyle,
              color: plannedColor,
              dashArray: "6 8",
              opacity: 0.65,
              lineJoin: "round",
              lineCap: "round",
            }}
            pane="routeBasePane"
          />,
          <RouteDirectionDecorator
            key={`unified-planned-arrow-${driverId}-${stop.id}`}
            positions={plannedCoords}
            color={plannedColor}
          />
        );
        continue;
      }

      const mode = getStopMode(stop, driverId, orderedIncomplete);
      const isCycling = mode === "cycling";
      const color = isCycling ? CYCLING_COLOR : getDriverColor(driverId);
      const isPM = stop.ampm_deliveries === "PM";
      const style = getTravelModeLineStyle(mode, color, isPM);

      let coords = cachedDecodePolyline(stop.encoded_polyline, stop);
      let isFallback = false;
      if (!coords) {
        coords = makeFallback(prev, stop);
        isFallback = true;
      }
      if (!coords) continue;

      const key = `remaining-${driverId}-${stop.id}-${i}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);

      lines.push(
        <Polyline
          key={`unified-remaining-line-${driverId}-${stop.id}-${i}`}
          positions={coords}
          renderer={renderer}
          pathOptions={{ ...style, color, opacity: isFallback ? 0.5 : 0.75, lineJoin: "round", lineCap: "round" }}
          pane="routeBasePane"
        />,
        <RouteDirectionDecorator
          key={`unified-remaining-arrow-${driverId}-${stop.id}-${i}`}
          positions={coords}
          color={color}
        />
      );
    }

  });

  // Blue current leg LAST: same canvas, so it paints on top of every red leg.
  if (currentLines.length) lines.push(...currentLines);

  // ── DEVIATION DOTS ON EVERY OTHER LEG (owner request Dec 15 2026) ──────────
  // "I am also supposed to be seeing the deviation points on the map even for
  // finished routes as blue dots." The CURRENT leg already draws its own points
  // orange (Dec 11 2026) and that stays. Every other stop — finished stops on a
  // completed route and the legs still ahead — now draws its recorded deviation
  // points as small blue dots, so the detours a stop's leg bent through stay
  // visible after the route is done instead of vanishing with the current leg.
  // Purely decorative (interactive={false}) and on the same rotated canvas as
  // the orange ones, so taps, marker collapse and the crosshair GPS behave
  // exactly as before.
  const _currentStopIds = new Set();
  driverStops.forEach((stops, driverId) => {
    if (!showAll && selectedDriverId && selectedDriverId !== "all" && driverId !== selectedDriverId) return;
    const cur = stops.incomplete.find((s) => s?.isNextDelivery === true);
    if (cur) _currentStopIds.add(cur.id);
  });
  const deviationDots = [];
  driverStops.forEach((stops, driverId) => {
    if (!showAll && selectedDriverId && selectedDriverId !== "all" && driverId !== selectedDriverId) return;
    // ── FINISHED STOPS KEEP THEIR DOTS ONLY ON A COMPLETED ROUTE ────────────
    // OWNER RULE (Dec 16 2026): "I am seeing deviation points for finished
    // stops. I should only see those when the route is complete not while it is
    // in progress." The Dec 15 request was about a finished ROUTE staying
    // readable after the driver is done; on a live route the finished legs are
    // behind the driver and their detour dots only clutter the map around the
    // work still ahead. A route counts as complete for a driver when none of
    // that driver's stops is still active or pending, so one driver finishing
    // does not blank another driver's finished dots mid-run.
    const _routeFinished = (stops.incomplete?.length || 0) === 0 && (stops.pending?.length || 0) === 0;
    [...(stops.complete || []), ...stops.incomplete, ...stops.pending].forEach((s) => {
      if (!s || _currentStopIds.has(s.id)) return;
      const _isFinishedStop = String(s.status || '').toLowerCase() === 'completed' || String(s.status || '').toLowerCase() === 'failed';
      if (_isFinishedStop && !_routeFinished) return;
      // One dot per detour: near-duplicate fixes from the same detour collapse
      // to the point that bends the deepest (owner Dec 15 2026), so four stacked
      // dots 200m apart read as the one detour they are.
      const vias = Array.isArray(s.deviation_waypoints) ? pickDeviationVias(s.deviation_waypoints) : [];
      vias.forEach((p, i) => {
        const lat = Number(p?.lat);
        const lng = Number(p?.lng);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
        deviationDots.push(
          <CircleMarker
            key={`dev-dot-${driverId}-${s.id}-${i}`}
            center={[lat, lng]}
            radius={4}
            renderer={deviationRenderer}
            interactive={false}
            pathOptions={{
              color: "#ffffff",
              weight: 1,
              fillColor: "#3b82f6",
              fillOpacity: 1,
            }}
          />
        );
      });
    });
  });
  if (deviationDots.length) lines.push(...deviationDots);

  if (!rendererReady) return null;
  return lines.length ? <>{lines}</> : null;
}

export default React.memo(UnifiedRoutePolylines);