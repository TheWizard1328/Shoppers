import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { toValidRecordIds } from '@/components/utils/recordIdUtils';
import { backfillTimestamps, parseTsList, timestampToMs } from '@/components/utils/breadcrumbTimestamps';
import { stopTimeMs } from '@/components/simulator/routeReplayTrack';
import { haversineKm as geoHaversineKm } from '@/components/utils/geoUtils';
import { base44 } from '@/api/base44Client';
import { MapContainer, Polyline, Marker, Popup, CircleMarker, useMap, useMapEvents } from 'react-leaflet';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Loader2, MapPin, Trash2, RefreshCw, Filter, ChevronDown, Layers, Save, Pencil, Undo2, Download, Magnet, Check, X, Brush, Scissors, Zap, Car, Bike } from 'lucide-react';
import { computeTrustedLegKm, countsForDrivenKm } from '@/components/utils/legDistanceChain';
import SnapAnalysisDialog from './SnapAnalysisDialog';
import ImportConfirmInline from './ImportConfirmInline';
import ResegmentStopsDialog from './ResegmentStopsDialog';
import { format } from 'date-fns';
import { getDriverDisplayName } from '../utils/driverUtils';
import { getActiveHereApiKey } from '@/functions/getActiveHereApiKey';
import { saveCrumbPolylineToDelivery } from '@/functions/saveCrumbPolylineToDelivery';
import { isAppOwner } from '../utils/userRoles';
import { extractFromPhoneFromDeliveryId, getAllLocations, getInterStoreLocationByPhone } from '../utils/interStoreDisplayName';
import { useUser } from '../utils/UserContext';
import { CachedTileLayer } from '../utils/hereTileCache';
import HereTileUsageTracker from '@/components/dashboard/HereTileUsageTracker';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet';
import { toast } from 'sonner';
import { broadcastMutation } from '@/components/utils/realtimeSync';
import 'leaflet/dist/leaflet.css';
import L from 'leaflet';
import { isAppDarkTheme } from '@/lib/utils';
import { edmontonTodayKey } from '@/components/utils/albertaTime';
import '@/components/utils/leafletPatch';

// Fix default marker icon
delete L.Icon.Default.prototype._getIconUrl;
L.Icon.Default.mergeOptions({
  iconRetinaUrl: 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.7.1/images/marker-icon-2x.png',
  iconUrl: 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.7.1/images/marker-icon.png',
  shadowUrl: 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.7.1/images/marker-shadow.png',
});

// ── Haversine distance calculator ────────────────────────────────────────────
// Consolidated into geoUtils — identical math, single source of truth.
const haversineKm = (lat1, lon1, lat2, lon2) => geoHaversineKm(lat1, lon1, lat2, lon2);

const calcPolylineDistanceKm = (points) => {
  if (!points || points.length < 2) return 0;
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    total += haversineKm(points[i - 1][0], points[i - 1][1], points[i][0], points[i][1]);
  }
  return total;
};

// ── Polyline encoder (Google encoding) ──────────────────────────────────────
const encodePolyline = (points) => {
  const encodeValue = (val) => {
    let v = Math.round(val * 1e5);
    v = v < 0 ? (-v * 2 - 1) : (v * 2);
    let result = '';
    while (v >= 0x20) { result += String.fromCharCode((0x20 + (v % 0x20)) + 63); v = Math.floor(v / 0x20); }
    result += String.fromCharCode(v + 63);
    return result;
  };
  let prevLat = 0, prevLng = 0, encoded = '';
  for (const [lat, lng] of points) {
    encoded += encodeValue(lat - prevLat) + encodeValue(lng - prevLng);
    prevLat = lat; prevLng = lng;
  }
  return encoded;
};

// ── Polyline decoder (Google encoding) ──────────────────────────────────────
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
const decodePolyline = (encoded) => {
  if (!encoded) return [];
  const poly = [];
  let index = 0, len = encoded.length, lat = 0, lng = 0;
  while (index < len) {
    let b, result = 0, multiplier = 1;
    do { b = encoded.charCodeAt(index++) - 63; result += (b % 32) * multiplier; multiplier *= 32; } while (b >= 0x20);
    lat += ((result % 2 !== 0) ? -((result + 1) / 2) : (result / 2));
    result = 0; multiplier = 1;
    do { b = encoded.charCodeAt(index++) - 63; result += (b % 32) * multiplier; multiplier *= 32; } while (b >= 0x20);
    lng += ((result % 2 !== 0) ? -((result + 1) / 2) : (result / 2));
    poly.push([lat / 1e5, lng / 1e5]);
  }
  return rescuePolylinePrecision(poly);
};

// ── Breadcrumb polyline codec (1e7 precision) ─────────────────────────────
// Breadcrumb polylines are encoded at 1e7 by locationBreadcrumbService.jsx.
// Delivery route polylines use 1e5 (HERE API standard Google format) — separate codec below.
// Decoder auto-detects 1e5 (legacy) vs 1e7 (current) so offline-cached legacy trails render.
const BREADCRUMB_PRECISION = 1e7;

const decodeBreadcrumbPolyline = (encoded) => {
  if (!encoded) return [];
  let index = 0, len = encoded.length, lat = 0, lng = 0;
  const rawLats = [];
  const rawLngs = [];
  while (index < len) {
    let b, result = 0, multiplier = 1;
    do { b = encoded.charCodeAt(index++) - 63; result += (b % 32) * multiplier; multiplier *= 32; } while (b >= 0x20);
    lat += ((result % 2 !== 0) ? -((result + 1) / 2) : (result / 2));
    result = 0; multiplier = 1;
    do { b = encoded.charCodeAt(index++) - 63; result += (b % 32) * multiplier; multiplier *= 32; } while (b >= 0x20);
    lng += ((result % 2 !== 0) ? -((result + 1) / 2) : (result / 2));
    rawLats.push(lat);
    rawLngs.push(lng);
  }
  // Robust precision auto-detect: skip (0,0) null-island leading points so a
  // single bad fix can't flip a 1e7 trail to 1e5 decoding (100x distance inflation).
  let firstLat = 0;
  for (let i = 0; i < rawLats.length; i++) {
    if (Math.abs(rawLats[i]) > 0 || Math.abs(rawLngs[i]) > 0) { firstLat = rawLats[i]; break; }
  }
  const divisor = Math.abs(firstLat) > 9_000_000 ? 1e7 : 1e5;
  // Filter null-island (0,0) and out-of-range corruption so distances and map
  // rendering aren't poisoned by a ~11,500 km jump to the Atlantic.
  const pts = [];
  for (let i = 0; i < rawLats.length; i++) {
    const la = rawLats[i] / divisor;
    const ln = rawLngs[i] / divisor;
    if (Math.abs(la) < 0.01 && Math.abs(ln) < 0.01) continue;
    if (Math.abs(la) > 85 || Math.abs(ln) > 180) continue;
    pts.push([la, ln]);
  }
  return pts;
};

const encodeBreadcrumbPolyline = (points) => {
  const encodeValue = (val) => {
    let v = Math.round(val * BREADCRUMB_PRECISION);
    v = v < 0 ? (-v * 2 - 1) : (v * 2);
    let result = '';
    while (v >= 0x20) { result += String.fromCharCode((0x20 + (v % 0x20)) + 63); v = Math.floor(v / 0x20); }
    result += String.fromCharCode(v + 63);
    return result;
  };
  let prevLat = 0, prevLng = 0, encoded = '';
  for (const [lat, lng] of points) {
    encoded += encodeValue(lat - prevLat) + encodeValue(lng - prevLng);
    prevLat = lat; prevLng = lng;
  }
  return encoded;
};

// Helper: decode polyline using the right precision based on item type
const decodePolylineForItem = (item, isBreadcrumb) => {
  if (!item?.encoded_polyline) return [];
  return isBreadcrumb
    ? decodeBreadcrumbPolyline(item.encoded_polyline)
    : decodePolyline(item.encoded_polyline);
};

// OWNER REPORT (Dec 26 2026): a saved slice was left with 1,272 points and only 243
// timestamps, so the replay pinned the old times to the first fifth of the drive. The
// stamp must always be built against the number of points the polyline we WRITE really
// decodes to, not against whatever list the editor happened to be holding.
const savePointCount = (item, points, polyToSave, isBreadcrumb) => {
  try {
    const decoded = decodePolylineForItem({ ...item, encoded_polyline: polyToSave }, isBreadcrumb);
    return Math.max(decoded.length, Array.isArray(points) ? points.length : 0);
  } catch {
    return Array.isArray(points) ? points.length : 0;
  }
};

// Helper: encode polyline using the right precision based on item type
const encodePolylineForItem = (points, isBreadcrumb) => {
  return isBreadcrumb
    ? encodeBreadcrumbPolyline(points)
    : encodePolyline(points);
};

// ── HERE tile layer helpers ─────────────────────────────────────────────────
// Tile caching handled by <CachedTileLayer> from hereTileCache.js
const buildHereLightTileUrl = (k) => `https://maps.hereapi.com/v3/base/mc/{z}/{x}/{y}/png?style=explore.day&size=512&apiKey=${k}`;
const buildHereDarkTileUrl  = (k) => `https://maps.hereapi.com/v3/base/mc/{z}/{x}/{y}/png?style=explore.night&size=512&apiKey=${k}`;

// ── Deviation points (owner request, Dec 11 2026) ───────────────────────────
// "on the Route viewer page, can we show the deviation points for each stop
//  with an orange dot on both the Breadcrumbs view and the Polyline view and
//  the combined view too. also on each stop card bottom right corner show the
//  deveation point count, ie: Dev: 3"
//
// Every Delivery carries deviation_waypoints: [{ lat, lng, timestamp }], the
// detour points the driver actually drove on the leg INTO that stop (same field
// the dashboard draws its orange dots from). The viewer has no rotation plugin,
// so plain Leaflet CircleMarkers are enough here. Breadcrumb records have no
// deviation points of their own; they resolve the Delivery they belong to and
// borrow its points, which is why the same stop shows the same dots in every
// view mode.
const getDeviationPoints = (delivery) => {
  const raw = delivery?.deviation_waypoints;
  if (!Array.isArray(raw) || raw.length === 0) return [];
  // rawIndex is carried through so a delete can remove exactly the stored entry:
  // the filters below drop invalid points, so a filtered index would point at the
  // wrong entry, and two detour points can legitimately share coordinates.
  return raw.map((pt, rawIndex) => {
    const lat = Number(pt?.lat ?? pt?.latitude);
    const lng = Number(pt?.lng ?? pt?.lon ?? pt?.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
    if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
    if (lat === 0 && lng === 0) return null;
    return { lat, lng, timestamp: pt?.timestamp || null, rawIndex };
  }).filter(Boolean);
};

// ── Marker icons ────────────────────────────────────────────────────────────
const createNumberedIcon = (color, label) => {
  const txt = String(label ?? '');
  const long = txt.length > 2; // e.g. master-trail final point counts (1000+)
  const w = Math.max(28, txt.length * 8);
  return L.divIcon({
    className: '',
    html: `<div style="min-width:${w}px;height:28px;padding:0 5px;border-radius:9999px;background:${color};border:2px solid white;box-shadow:0 2px 8px rgba(0,0,0,0.28);display:flex;align-items:center;justify-content:center;color:white;font-size:${long ? 9 : 11}px;font-weight:700;box-sizing:border-box">${txt}</div>`,
    iconSize: [w, 28], iconAnchor: [w / 2, 14], popupAnchor: [0, -14]
  });
};
const getMarkerIcon = (color, label) => createNumberedIcon(color, label ?? '');

// ── Map auto-fit ────────────────────────────────────────────────────────────
// Only fits bounds when the set of selected/focused item IDs changes — not on every point edit.
const MapUpdater = ({ allPoints, fitKey }) => {
  const map = useMap();
  useEffect(() => {
    const valid = (allPoints || []).filter(p => Array.isArray(p) && p.length === 2 && isFinite(p[0]) && isFinite(p[1]));
    if (valid.length > 0) map.fitBounds(L.latLngBounds(valid), { padding: [50, 50] });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fitKey]); // intentionally only re-fit when selection changes, not on point edits
  return null;
};

// ── Viewport bounds tracker — fires only on moveend/zoomend, not on every frame ─
const useMapBounds = () => {
  const map = useMap();
  const [bounds, setBounds] = useState(() => map.getBounds());
  useEffect(() => {
    const update = () => setBounds(map.getBounds());
    map.on('moveend', update);
    map.on('zoomend', update);
    return () => { map.off('moveend', update); map.off('zoomend', update); };
  }, [map]);
  return bounds;
};

// ── Viewport-culled cleaning dot markers ────────────────────────────────────
// Renders CleanDotMarker only for points currently visible in the map viewport.
// A 20% padding buffer prevents markers from popping in/out at the exact edge.
const CulledCleanDotMarkers = React.memo(({ points, onMove, onRemove, onBrushRemove, isBrushMode }) => {
  const bounds = useMapBounds();
  // Expand bounds by ~20% to keep markers visible slightly past the edge
  const sw = bounds.getSouthWest();
  const ne = bounds.getNorthEast();
  const latPad = (ne.lat - sw.lat) * 0.2;
  const lngPad = (ne.lng - sw.lng) * 0.2;
  const minLat = sw.lat - latPad, maxLat = ne.lat + latPad;
  const minLng = sw.lng - lngPad, maxLng = ne.lng + lngPad;

  // Only intermediate points (slice 1,-1); indices are relative to full points array
  return points.slice(1, -1).map((pt, i) => {
    const realIdx = i + 1;
    if (pt[0] < minLat || pt[0] > maxLat || pt[1] < minLng || pt[1] > maxLng) return null;
    return (
      <CleanDotMarker
        key={realIdx}
        pt={pt}
        idx={realIdx}
        onMove={(lat, lng) => onMove(realIdx, lat, lng)}
        onRemove={() => onRemove(realIdx)}
        onBrushRemove={onBrushRemove}
        isBrushMode={isBrushMode}
      />
    );
  });
});

// ── Deviation points vs a rewritten polyline (owner rule, Dec 11 2026) ───────
// "when saving the breadcrumbs over the stops encoded polyline data, the
//  deviation points should be cleared if they do not fall on the new encoded
//  polyline data"
// Saving a crumb over a stop's encoded polyline redefines that leg, so a
// deviation point the new line no longer passes through is stale: it would keep
// pulling the current-leg splice through a detour that is no longer drawn.
// 75 m, chosen from the stored data: across 169 deviation points measured
// against their own stop's line, 161 sit within 75 m (106 of them within 5 m)
// and the next cluster starts past 250 m, so 75 m sits in the empty band and
// separates "on the line" from "the line no longer passes here" with margin.
const DEVIATION_ON_LINE_TOLERANCE_M = 75;

// Perpendicular distance from a point to one segment, in metres. Local
// equirectangular projection: exact to centimetres at city scale, and it never
// touches the coordinates at 1e7 precision that broke the bitwise encoders.
const pointToSegmentMeters = (pLat, pLng, aLat, aLng, bLat, bLng) => {
  const mPerDegLat = 111320;
  const mPerDegLng = 111320 * Math.cos((pLat * Math.PI) / 180);
  const px = pLng * mPerDegLng, py = pLat * mPerDegLat;
  const ax = aLng * mPerDegLng, ay = aLat * mPerDegLat;
  const bx = bLng * mPerDegLng, by = bLat * mPerDegLat;
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
};

const pointOnPolyline = (points, lat, lng, toleranceM = DEVIATION_ON_LINE_TOLERANCE_M) => {
  if (!Array.isArray(points) || points.length === 0) return false;
  if (points.length === 1) return pointToSegmentMeters(lat, lng, points[0][0], points[0][1], points[0][0], points[0][1]) <= toleranceM;
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i], b = points[i + 1];
    if (!a || !b) continue;
    if (pointToSegmentMeters(lat, lng, a[0], a[1], b[0], b[1]) <= toleranceM) return true;
  }
  return false;
};

// OWNER RULE (Dec 15 2026): a saved breadcrumb clears that stop's deviation
// points outright, so the old trim-to-the-new-line helper is gone — keeping the
// points that happen to sit ON the saved line was still wrong, because the
// saved line already IS the leg and a leftover point kept re-splicing the leg
// through a detour nobody drew any more.

// ── Point-to-segment geometry helper ────────────────────────────────────────
// Returns the index AFTER which the new point should be inserted (0-based)
const findClosestSegmentIndex = (points, lat, lng) => {
  let bestIdx = 0;
  let bestDist = Infinity;
  for (let i = 0; i < points.length - 1; i++) {
    const [ax, ay] = [points[i][0], points[i][1]];
    const [bx, by] = [points[i + 1][0], points[i + 1][1]];
    const [px, py] = [lat, lng];
    const abx = bx - ax, aby = by - ay;
    const len2 = abx * abx + aby * aby;
    let t = len2 > 0 ? ((px - ax) * abx + (py - ay) * aby) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    const cx = ax + t * abx, cy = ay + t * aby;
    const dx = px - cx, dy = py - cy;
    const dist = dx * dx + dy * dy;
    if (dist < bestDist) { bestDist = dist; bestIdx = i; }
  }
  return bestIdx;
};

// ── Map click handler for adding points ─────────────────────────────────────
const MapClickHandler = ({ isActive, onAddPoint }) => {
  useMapEvents({
    click: (e) => {
      if (!isActive) return;
      onAddPoint(e.latlng.lat, e.latlng.lng);
    },
  });
  return null;
};

// ── Stable dot icon factory (memoized per index, avoids re-creating on every render) ─
const makeDotIcon = (idx) => L.divIcon({
  className: '',
  html: `<div style="width:16px;height:16px;border-radius:9999px;background:#ef4444;border:2px solid white;box-shadow:0 1px 4px rgba(0,0,0,0.4);cursor:grab;display:flex;align-items:center;justify-content:center;color:white;font-size:8px;font-weight:700">${idx}</div>`,
  iconSize: [16, 16], iconAnchor: [8, 8], popupAnchor: [0, -8]
});

// ── Memoized dot marker to avoid re-mounting on pan/zoom ────────────────────
// A tap that slides a couple of pixels still counts as a drag to Leaflet: the
// drag runs, Leaflet preventDefaults the touchmove, and the browser never
// delivers the click — so deleting a point took two taps. Anything under
// TAP_SLOP_PX is a tap (delete); anything beyond it is a move.
const TAP_SLOP_PX = 8;

const CleanDotMarker = React.memo(({ pt, idx, onMove, onRemove, onBrushRemove, isBrushMode }) => {
  const icon = React.useMemo(() => makeDotIcon(idx), [idx]);
  // Set when a micro-drag already deleted the point, so the click that follows
  // (browsers that DO deliver it) cannot delete a second point behind it.
  const handledAtRef = React.useRef(0);
  return (
    <Marker
      position={pt}
      icon={icon}
      zIndexOffset={2000}
      draggable={!isBrushMode}
      eventHandlers={{
        dragend: (e) => {
          let px = Number(e?.distance);
          if (!Number.isFinite(px)) {
            // Leaflet always sends DragEndEvent.distance; if it ever does not,
            // treat a sub-3 m move as the same micro-jitter.
            const { lat, lng } = e.target.getLatLng();
            px = haversineKm(pt[0], pt[1], lat, lng) * 1000 < 3 ? 0 : TAP_SLOP_PX;
          }
          // Every drag release is followed by a click, so mark it handled either
          // way: a tap was already deleted here, and a real move must never
          // delete the point it just moved.
          handledAtRef.current = Date.now();
          if (!isBrushMode && px < TAP_SLOP_PX) { onRemove(); return; }
          const { lat, lng } = e.target.getLatLng();
          onMove(lat, lng);
        },
        click: () => {
          if (isBrushMode) { onBrushRemove(pt[0], pt[1]); return; }
          if (Date.now() - handledAtRef.current < 500) return;
          onRemove();
        },
      }}
    />
  );
});

// ── MapSegment: thin wrapper that absorbs injected props (e.g. data-source-location)
// so they never land on React.Fragment, which only accepts key + children.
const MapSegment = ({ children }) => <>{children}</>;

// ── Small green stop dot icon ────────────────────────────────────────────────
// ── Route Gap Analysis — inline distance badges on each dashed blue gap line ──
// Small blue pill at the midpoint of every detected gap showing the straight-line
// distance between its two endpoints (backend already sends distance_m per gap).
// Rendered ONLY when the map is zoomed in past GAP_BADGE_MIN_ZOOM so a zoomed-out
// view with many gaps stays uncluttered. Must live inside <MapContainer> (useMap).
const GAP_BADGE_MIN_ZOOM = 16;

const formatGapDist = (m) => {
  if (!Number.isFinite(Number(m))) return '?';
  const v = Number(m);
  return v >= 1000 ? `${(v / 1000).toFixed(1)} km` : `${Math.round(v)} m`;
};

const GapDistanceBadges = React.memo(({ snapAnalysis }) => {
  const map = useMap();
  const [zoom, setZoom] = useState(() => map.getZoom());
  useEffect(() => {
    const update = () => setZoom(map.getZoom());
    map.on('zoomend', update);
    return () => { map.off('zoomend', update); };
  }, [map]);

  if (zoom < GAP_BADGE_MIN_ZOOM || !snapAnalysis) return null;

  const badges = [];
  (snapAnalysis.zone_details || []).forEach((z, zi) =>
    (z.gap_segments || []).forEach((g, gi) => {
      if (!Array.isArray(g?.from) || !Array.isArray(g?.to)) return;
      const mid = [(g.from[0] + g.to[0]) / 2, (g.from[1] + g.to[1]) / 2];
      const label = formatGapDist(g.distance_m);
      const w = Math.max(30, label.length * 7 + 14);
      badges.push(
        <Marker
          key={`gap-badge-${zi}-${gi}`}
          position={mid}
          interactive={false}
          keyboard={false}
          icon={L.divIcon({
            className: 'gap-distance-badge',
            html: `<div style="background:#1d4ed8;color:#fff;font:600 11px/18px -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;padding:0 7px;border-radius:9999px;white-space:nowrap;box-shadow:0 1px 4px rgba(0,0,0,.45);border:1.5px solid #fff">${label}</div>`,
            iconSize: [w, 18],
            iconAnchor: [w / 2, 9],
          })}
        />
      );
    })
  );
  return badges;
});
GapDistanceBadges.displayName = 'GapDistanceBadges';

const makeStopDotIcon = (label) => L.divIcon({
  className: '',
  html: `<div style="width:18px;height:18px;border-radius:9999px;background:#16a34a;border:2px solid white;box-shadow:0 1px 5px rgba(0,0,0,0.35);display:flex;align-items:center;justify-content:center;color:white;font-size:8px;font-weight:700">${label ?? ''}</div>`,
  iconSize: [18, 18], iconAnchor: [9, 9], popupAnchor: [0, -9]
});


// ── View mode tab labels ────────────────────────────────────────────────────
const VIEW_MODES = [
  { id: 'breadcrumbs', label: 'GPS Breadcrumbs' },
  { id: 'polylines',   label: 'Delivery Polylines' },
  { id: 'combined',    label: 'Combined Overlay' },
];

// ═══════════════════════════════════════════════════════════════════════════
export default function PolylineViewer({ users = [] }) {
  const { currentUser } = useUser();
  const [viewMode, setViewMode]         = useState('breadcrumbs');
  const [dataSource, setDataSource]     = useState('online');
  const [isLoading, setIsLoading]       = useState(true);

  // raw data
  const [deliveries, setDeliveries]     = useState([]);   // for polylines
  const [breadcrumbs, setBreadcrumbs]   = useState([]);   // DeliveryBreadcrumbs entity
  const [allAppUsers, setAllAppUsers]   = useState([]);   // all AppUsers incl. inactive

  // selection / map
  const [selectedIds, setSelectedIds]   = useState(new Set());
  const [focusedItem, setFocusedItem]   = useState(null); // single-click focus

  // filters
  const [driverFilter, setDriverFilter] = useState('all');
  // Both date pickers default to today's LOCAL date so the filter starts scoped to the current day.
  const localToday = () => {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  };
  const [dateFrom, setDateFrom]         = useState(localToday);
  const [dateTo, setDateTo]             = useState(localToday);

  // Keep the range valid, both ways:
  //  - a "To" date earlier than "From" pulls "From" down to that same date
  //  - a "From" date later than "To" pushes "To" up to that same date
  // so the pickers can never hold an inverted (empty) range.
  const handleDateFromChange = (value) => {
    setDateFrom(value);
    setDateTo(prev => (value && prev && value > prev ? value : prev));
  };
  const handleDateToChange = (value) => {
    setDateTo(value);
    setDateFrom(prev => (value && prev && value < prev ? value : prev));
  };

  // HERE api key
  const [hereApiKey, setHereApiKey]     = useState(null);
  const [tileKey, setTileKey]           = useState(0);

  // ops
  const [isDeleting, setIsDeleting]     = useState(false);
  const [opProgress, setOpProgress]     = useState({ total: 0, processed: 0, label: '' });

  // mobile sheet
  const [sheetOpen, setSheetOpen]       = useState(false);
  const [controlsOpen, setControlsOpen] = useState(false);
  const [visibleCount, setVisibleCount] = useState(40);

  // ── Crumb cleaning state ──────────────────────────────────────────────────
  const [isCleaningMode, setIsCleaningMode]       = useState(false);
  const [isBrushPickMode, setIsBrushPickMode]     = useState(false); // waiting for map click to pick a cleanup center
  const [cleanedPoints, setCleanedPoints]         = useState([]); // current editable point list
  const [undoStack, setUndoStack]                 = useState([]); // up to 5 previous states
  const [isSavingCrumb, setIsSavingCrumb]         = useState(false);
  const [isImportingCrumb, setIsImportingCrumb]   = useState(false);
  // Item awaiting inline import confirmation (replaces the native confirm dialog)
  const [pendingImportItem, setPendingImportItem] = useState(null);
  const [isSnappingMaster, setIsSnappingMaster]   = useState(false);
  const [isResegmenting, setIsResegmenting]       = useState(false);
  // resegmentDialog: { item } | null — when open, show the stop-selection popup
  const [resegmentDialog, setResegmentDialog]     = useState(null);
  // snapAnalysis: analysis result from analyze_only call
  const [snapAnalysis, setSnapAnalysis]           = useState(null); // { item, ...analysisData }
  const [isAnalyzing, setIsAnalyzing]             = useState(false);
  // snapPreview: { itemId, coords: [[lat,lon],...], encodedPolyline, timestamps, isSaving }
  const [snapPreview, setSnapPreview]             = useState(null);
  const draggingRef = useRef(false); // true while a marker drag is in progress

  // ── Stop GPS markers for master timeline (stop_order === -1) ─────────────
  const [stopMarkers, setStopMarkers] = useState([]); // [{ stop_order, lat, lon, label }]

  // Track the item currently being cleaned so we can auto-save on focus change
  const pendingCleanRef = useRef(null); // { item, cleanedPoints }
  const cleanedPointsRef = useRef([]);
  useEffect(() => { cleanedPointsRef.current = cleanedPoints; }, [cleanedPoints]);
  // Parallel timestamps for the editable point list (ms epoch per point, 0 = none).
  // The master/slice records store `timestamps` SEPARATELY from encoded_polyline;
  // every add/remove/move edit must apply to BOTH arrays or they desync — and the
  // gap analyzer drops ts-less points, so a desync silently hides gaps (Oct 25).
  const cleanedTsRef = useRef([]);

  const listRef = useRef(null);

  // ── Mobile detection ──────────────────────────────────────────────────────
  const [isMobile, setIsMobile] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 767px)');
    const h = () => setIsMobile(mq.matches);
    h();
    mq.addEventListener ? mq.addEventListener('change', h) : mq.addListener(h);
    return () => mq.removeEventListener ? mq.removeEventListener('change', h) : mq.removeListener(h);
  }, []);

  // ── HERE API key ──────────────────────────────────────────────────────────
  useEffect(() => {
    let mounted = true;
    const load = async () => {
      const res = await getActiveHereApiKey({}).catch(() => null);
      if (mounted && res?.data?.apiKey) setHereApiKey(res.data.apiKey);
    };
    load();
    window.addEventListener('appSettingsUpdated', load);
    return () => { mounted = false; window.removeEventListener('appSettingsUpdated', load); };
  }, []);

  useEffect(() => { if (hereApiKey) setTileKey(k => k + 1); }, [hereApiKey]);

  // ── Resolve actual stop locations for master timeline breadcrumbs ─────────
  // When the focused item is a master-path record (stop_order === -1), fetch all
  // terminal deliveries for that driver+date and resolve their GPS coordinates so
  // we can overlay small green dots on the map at each actual stop location.
  useEffect(() => {
    const item = focusedItem;
    if (!item || item.stop_order !== -1) { setStopMarkers([]); return; }
    let cancelled = false;

    (async () => {
      try {
        const dels = await base44.entities.Delivery.filter(
          { driver_id: item.driver_id, delivery_date: item.delivery_date },
          'stop_order', 200
        );
        const terminal = (dels || []).filter(d => d?.stop_order != null && ['completed','failed','cancelled'].includes(d.status || ''));

        // Collect unique patient/store IDs
        const patientIds = [...new Set(terminal.map(d => d.patient_id).filter(Boolean))];
        const storeIds   = [...new Set(terminal.map(d => d.store_id).filter(Boolean))];

        const [pats, strs] = await Promise.all([
          patientIds.length ? base44.entities.Patient.filter({ id: { $in: toValidRecordIds(patientIds) } }, 'id', 500) : Promise.resolve([]),
          storeIds.length   ? base44.entities.Store.filter({ id: { $in: storeIds } }, 'id', 500)    : Promise.resolve([]),
        ]);

        // Load interstore location cache (uses offline DB first, then API)
        await getAllLocations();

        const patMap = new Map((pats || []).map(p => [p.id, p]));
        const strMap = new Map((strs || []).map(s => [s.id, s]));

        const markers = terminal
          .map(d => {
            let lat, lon;
            const did = String(d.delivery_id || '').toUpperCase();
            const isISP = did.startsWith('ISP');
            const isISD = did.startsWith('ISD');

            if (d.is_cycling_marker) {
              lat = d.cycling_latitude; lon = d.cycling_longitude;
            } else if (isISP || isISD) {
              // Resolve via phone number embedded in delivery_id:
              //   ISP: parts[2] (pickup/source store phone)
              //   ISD: parts[3] (dropoff/dest store phone)
              const phone = extractFromPhoneFromDeliveryId(d.delivery_id);
              const loc = getInterStoreLocationByPhone(phone);
              lat = loc?.store_latitude; lon = loc?.store_longitude;
            } else if (d.patient_id) {
              const p = patMap.get(d.patient_id); lat = p?.latitude; lon = p?.longitude;
            } else if (d.store_id) {
              const s = strMap.get(d.store_id); lat = s?.latitude; lon = s?.longitude;
            }
            if (!Number.isFinite(Number(lat)) || !Number.isFinite(Number(lon))) return null;
            return { stop_order: d.stop_order, lat: Number(lat), lon: Number(lon), status: d.status };
          })
          .filter(Boolean)
          .sort((a, b) => a.stop_order - b.stop_order);

        if (!cancelled) setStopMarkers(markers);
      } catch (_) {
        if (!cancelled) setStopMarkers([]);
      }
    })();

    return () => { cancelled = true; };
  }, [focusedItem?.id]);

  const tileLayerUrl = useMemo(() => {
    if (!hereApiKey) return null;
    const dark = isAppDarkTheme();
    return dark ? buildHereDarkTileUrl(hereApiKey) : buildHereLightTileUrl(hereApiKey);
  }, [hereApiKey]);

  // ── Data loading ──────────────────────────────────────────────────────────
  const loadData = async () => {
    setIsLoading(true);
    setSelectedIds(new Set());
    setFocusedItem(null);
    try {
      if (dataSource === 'online') {
        // Always load both so combined overlay works without re-fetching.
        // Server-side date filtering: the previous blind "-delivery_date, 500"
        // fetch silently dropped older records once newer days filled the
        // 500 cap (e.g. Sept 22 crumbs stopped loading while newer days
        // filled the window). The selected date range now drives the query,
        // and reloads whenever the range changes.
        const dateQuery = {};
        if (dateFrom) dateQuery.$gte = dateFrom;
        if (dateTo) dateQuery.$lte = dateTo;
        const hasDate = !!(dateFrom || dateTo);
        const [dels, crumbs] = await Promise.all([
          hasDate
            ? base44.entities.Delivery.filter({ delivery_date: dateQuery }, '-delivery_date', 500)
            : base44.entities.Delivery.list('-delivery_date', 500),
          hasDate
            ? base44.entities.DeliveryBreadcrumbs.filter({ delivery_date: dateQuery }, '-delivery_date', 500)
            : base44.entities.DeliveryBreadcrumbs.list('-delivery_date', 500),
        ]);
        setDeliveries(dels || []);
        setBreadcrumbs(crumbs || []);
      } else {
        // ONE DAY AT A TIME (owner directive Dec 1 2026): the viewer opens on the
        // current date (or the last chosen one), so it only ever needs that day's
        // rows. Read the selected date range through the delivery_date index and
        // pull the next day when the dates change - never the whole store, never a
        // 12-month sweep held in memory. With no filter set, fall back to today.
        const { offlineDB } = await import('../utils/offlineDatabase');
        const from = dateFrom || dateTo || localToday();
        const to = dateTo || dateFrom || from;
        const [dels, crumbs] = await Promise.all([
          offlineDB.getDeliveriesByDateRange(from, to),
          offlineDB.getRecordsInIndexRange(offlineDB.STORES.DELIVERY_BREADCRUMBS, 'delivery_date', from, to).catch(() => []),
        ]);
        setDeliveries(dels || []);
        setBreadcrumbs(crumbs || []);
      }
    } catch (e) {
      console.error('[PolylineViewer] load error', e);
      setDeliveries([]);
      setBreadcrumbs([]);
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => { loadData(); }, [dataSource, dateFrom, dateTo]);

  // ── Load all AppUsers (incl. inactive) for name resolution ────────────────
  useEffect(() => {
    base44.entities.AppUser.list().then(res => setAllAppUsers(res || [])).catch(() => {});
  }, []);

  // ── Driver helper ─────────────────────────────────────────────────────────
  const getDriverName = (id) => {
    if (!id) return 'Unknown';
    // Check passed users prop first, then fall back to allAppUsers (includes inactive)
    const u = users.find(u => u?.id === id || u?.user_id === id)
           || allAppUsers.find(u => u?.user_id === id || u?.id === id);
    return u ? (u.user_name || u.full_name || getDriverDisplayName(u)) : id.substring(0, 8) + '…';
  };

  // ── Filtered lists ────────────────────────────────────────────────────────
  const sortItems = (items) => {
    return [...items].sort((a, b) => {
      const nameA = getDriverName(a.driver_id);
      const nameB = getDriverName(b.driver_id);
      if (nameA !== nameB) return nameA.localeCompare(nameB);
      const dateCompare = (b.delivery_date || '').localeCompare(a.delivery_date || '');
      if (dateCompare !== 0) return dateCompare;
      return (a.stop_order ?? 0) - (b.stop_order ?? 0);
    });
  };

  const today = edmontonTodayKey();

  const matchesDateRange = (itemDate) => {
    if (!dateFrom && !dateTo) return true;
    if (dateFrom && !dateTo) return itemDate >= dateFrom && itemDate <= today;
    if (!dateFrom && dateTo) return itemDate <= dateTo;
    return itemDate >= dateFrom && itemDate <= dateTo;
  };

  const filteredPolylines = useMemo(() => {
    return sortItems(deliveries
      .filter(d => d?.encoded_polyline && d.encoded_polyline.length > 0)
      .filter(d => driverFilter === 'all' || d.driver_id === driverFilter)
      .filter(d => !d.delivery_date || matchesDateRange(d.delivery_date))
    );
  }, [deliveries, driverFilter, dateFrom, dateTo, users]);

  const filteredBreadcrumbs = useMemo(() => {
    return sortItems(breadcrumbs
      .filter(b => b?.encoded_polyline && b.encoded_polyline.length > 0)
      .filter(b => driverFilter === 'all' || b.driver_id === driverFilter)
      .filter(b => !b.delivery_date || matchesDateRange(b.delivery_date))
    );
  }, [breadcrumbs, driverFilter, dateFrom, dateTo, users]);

  // Breadcrumbs-mode list also includes 0-crumb records (empty polyline) so they
  // can be seen and imported from. Map rendering filters empty coords separately.
  const filteredBreadcrumbsAll = useMemo(() => {
    return sortItems(breadcrumbs
      .filter(b => driverFilter === 'all' || b.driver_id === driverFilter)
      .filter(b => !b.delivery_date || matchesDateRange(b.delivery_date))
    );
  }, [breadcrumbs, driverFilter, dateFrom, dateTo, users]);

  // For combined view, use both
  const activeItems = viewMode === 'polylines' ? filteredPolylines
    : viewMode === 'breadcrumbs' ? filteredBreadcrumbsAll
    : sortItems([...filteredPolylines, ...filteredBreadcrumbs]);

  // ── Header totals: driving / cycling stops and km for the whole view ───────
  // OWNER REQUEST (Dec 30 2026): "at the top of the Route viewer, on the header
  // lets also show the total Driving and Cycling stops instead of just total
  // stops, along with a total KM for each and an overall total for the entire
  // route."
  //
  // The km comes from computeTrustedLegKm (legDistanceChain) — the ONE distance
  // calculation the stats card and End of Day panel already use, which reads each
  // stop's stored leg polyline and only accepts it when it chains from where the
  // previous stop actually ended. Never breadcrumbs (owner rule Dec 28 2026).
  //
  // It is run PER DRIVER-DAY, because that function chains one leg onto the
  // previous stop: handing it two drivers' rows would chain the second driver's
  // first leg onto the first driver's last stop. With a single driver selected
  // this is one group; on "all drivers" it is one per route.
  //
  // Stops are counted WITHOUT the cycling start/end markers: they are route rows
  // carrying a real leg (their km stays in the totals) but they are not stops.
  const viewDeliveries = useMemo(() => deliveries.filter((d) => d
    && (driverFilter === 'all' || d.driver_id === driverFilter)
    && (!d.delivery_date || matchesDateRange(d.delivery_date))),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  [deliveries, driverFilter, dateFrom, dateTo]);

  const routeTotals = useMemo(() => {
    // SAME STOP SET AND SAME MATH as the stats card and the End of Day panel
    // (owner decision Dec 30 2026: "all 3 one rule"). Only visited stops count,
    // so the header cannot drift from the two panels; the "N stops" badge above
    // still describes the whole route on screen, driven or not.
    const driven = viewDeliveries.filter(countsForDrivenKm);
    const groups = new Map();
    driven.forEach((d) => {
      const key = `${d.driver_id || 'x'}|${String(d.delivery_date || '').slice(0, 10)}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(d);
    });
    let drivingKm = 0;
    let cyclingKm = 0;
    let totalKm = 0;
    let drivingStops = 0;
    let cyclingStops = 0;
    groups.forEach((rows) => {
      const km = computeTrustedLegKm(rows);
      drivingKm += km.drivingKm;
      cyclingKm += km.cyclingKm;
      totalKm += km.totalKm;
    });
    driven.forEach((d) => {
      if (d.is_cycling_marker === true) return;
      if (String(d.transport_mode || 'driving').toLowerCase() === 'cycling') cyclingStops += 1;
      else drivingStops += 1;
    });
    return { drivingKm, cyclingKm, totalKm, drivingStops, cyclingStops };
  }, [viewDeliveries]);

  // ── Combined view: group delivery + breadcrumb into single "stop" cards ────
  // Each group has { key, delivery, breadcrumb, stop_order, driver_id, delivery_date }
  const combinedStopGroups = useMemo(() => {
    if (viewMode !== 'combined') return [];
    const groups = new Map();
    filteredPolylines.forEach(d => {
      const k = `${d.driver_id}__${d.delivery_date}__${d.stop_order ?? 'x'}`;
      if (!groups.has(k)) groups.set(k, { key: k, delivery: null, breadcrumb: null, driver_id: d.driver_id, delivery_date: d.delivery_date, stop_order: d.stop_order });
      groups.get(k).delivery = d;
    });
    filteredBreadcrumbs.forEach(b => {
      const k = `${b.driver_id}__${b.delivery_date}__${b.stop_order ?? 'x'}`;
      if (!groups.has(k)) groups.set(k, { key: k, delivery: null, breadcrumb: null, driver_id: b.driver_id, delivery_date: b.delivery_date, stop_order: b.stop_order });
      groups.get(k).breadcrumb = b;
    });
    return [...groups.values()].sort((a, b) => {
      const na = getDriverName(a.driver_id), nb = getDriverName(b.driver_id);
      if (na !== nb) return na.localeCompare(nb);
      const dc = (b.delivery_date || '').localeCompare(a.delivery_date || '');
      if (dc !== 0) return dc;
      return (a.stop_order ?? 0) - (b.stop_order ?? 0);
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewMode, filteredPolylines, filteredBreadcrumbs]);

  const availableDrivers = useMemo(() => {
    // Use the full unfiltered dataset so the list never shrinks when a driver is selected
    const allItems = [...deliveries.filter(d => d?.encoded_polyline), ...breadcrumbs.filter(b => b?.encoded_polyline)];
    const ids = [...new Set(allItems.map(i => i.driver_id).filter(Boolean))];
    return ids
      .map(id => {
        const u = users.find(u => u?.id === id);
        return { id, name: getDriverName(id), sort_order: u?.sort_order ?? Infinity };
      })
      .sort((a, b) => a.sort_order - b.sort_order);
  }, [deliveries, breadcrumbs, users]);

  // Reset lazy load on filter change; clear focusedGroup when leaving combined mode
  useEffect(() => {
    setVisibleCount(40);
    if (viewMode !== 'combined') setFocusedGroup(null);
  }, [viewMode, filteredPolylines.length, filteredBreadcrumbs.length, dateFrom, dateTo]);

  // ── Selection helpers ─────────────────────────────────────────────────────
  const unsavedItems = activeItems.filter(i => !i.saved_to_route);
  const isAllSelected  = unsavedItems.length > 0 && unsavedItems.every(i => selectedIds.has(i.id));
  const isSomeSelected = selectedIds.size > 0 && !isAllSelected;

  const handleSelectAll = (checked) => {
    setSelectedIds(checked ? new Set(unsavedItems.map(i => i.id)) : new Set());
  };

  const handleSelectFewCrumbs = (checked) => {
    if (!checked) {
      // Deselect only the few-crumbs items
      const fewCrumbIds = new Set(
        activeItems.filter(i => breadcrumbs.some(b => b.id === i.id) && (i.point_count ?? 0) < 5).map(i => i.id)
      );
      setSelectedIds(prev => new Set([...prev].filter(id => !fewCrumbIds.has(id))));
    } else {
      const fewCrumbIds = activeItems
        .filter(i => breadcrumbs.some(b => b.id === i.id) && (i.point_count ?? 0) < 5)
        .map(i => i.id);
      setSelectedIds(prev => new Set([...prev, ...fewCrumbIds]));
    }
  };

  const fewCrumbItems = activeItems.filter(i => breadcrumbs.some(b => b.id === i.id) && (i.point_count ?? 0) < 5);
  const allFewCrumbsSelected = fewCrumbItems.length > 0 && fewCrumbItems.every(i => selectedIds.has(i.id));
  const handleSelect = (id, checked) => {
    setSelectedIds(prev => {
      const s = new Set(prev);
      checked ? s.add(id) : s.delete(id);
      return s;
    });
  };

  // ── Map segments to render ────────────────────────────────────────────────
  // If items are selected → show selected; else if focused → show focused; else nothing
  const COLORS = ['#2563eb', '#7c3aed', '#ea580c', '#0f766e', '#b91c1c', '#0369a1', '#15803d'];

  // focusedGroup: { key, delivery, breadcrumb } — set when user clicks a combined stop card
  const [focusedGroup, setFocusedGroup] = useState(null);

  // Deviation-point lookups: a breadcrumb record borrows the deviation points of
  // the Delivery it was sliced from. Prefer the explicit link, then fall back to
  // driver + date + stop_order (the same join the breadcrumb distance row uses).
  const deliveryById = useMemo(() => {
    const m = new Map();
    (deliveries || []).forEach((d) => { if (d?.id) m.set(d.id, d); });
    return m;
  }, [deliveries]);

  const deliveryByStopKey = useMemo(() => {
    const m = new Map();
    (deliveries || []).forEach((d) => {
      if (!d) return;
      const k = `${d.driver_id}|${d.delivery_date}|${d.stop_order}`;
      if (!m.has(k)) m.set(k, d);
    });
    return m;
  }, [deliveries]);

  const resolveDeliveryForRecord = useCallback((item) => {
    if (!item) return null;
    if (item.linked_delivery_id) {
      const linked = deliveryById.get(item.linked_delivery_id);
      if (linked) return linked;
    }
    const self = deliveryById.get(item.id);
    if (self) return self;
    return deliveryByStopKey.get(`${item.driver_id}|${item.delivery_date}|${item.stop_order}`) || null;
  }, [deliveryById, deliveryByStopKey]);

  const mapSegments = useMemo(() => {
    // Combined mode: if a group is focused, show both its delivery polyline and breadcrumb
    if (viewMode === 'combined' && focusedGroup) {
      const segs = [];
      if (focusedGroup.delivery?.encoded_polyline) {
        const coords = decodePolyline(focusedGroup.delivery.encoded_polyline);
        if (coords.length > 0) segs.push({ id: focusedGroup.delivery.id, color: '#2563eb', coords, item: focusedGroup.delivery, isBreadcrumb: false, isDeliveryPoly: true });
      }
      if (focusedGroup.breadcrumb?.encoded_polyline) {
        const coords = decodeBreadcrumbPolyline(focusedGroup.breadcrumb.encoded_polyline);
        if (coords.length > 0) segs.push({ id: focusedGroup.breadcrumb.id, color: '#16a34a', coords, item: focusedGroup.breadcrumb, isBreadcrumb: true, isDeliveryPoly: false });
      }
      return segs;
    }

    const chosen = selectedIds.size > 0
      ? activeItems.filter(i => selectedIds.has(i.id))
      : focusedItem ? [focusedItem] : [];

    return chosen.map((item, idx) => {
      const isBreadcrumb = breadcrumbs.some(b => b.id === item.id);
      const isDeliveryPoly = deliveries.some(d => d.id === item.id);
      const coords = decodePolylineForItem(item, isBreadcrumb);
      return {
        id: item.id,
        color: isBreadcrumb ? '#16a34a' : COLORS[idx % COLORS.length],
        coords,
        item,
        isBreadcrumb,
        isDeliveryPoly,
      };
    }).filter(s => s.coords.length > 0);
  }, [selectedIds, focusedItem, focusedGroup, viewMode, activeItems, breadcrumbs, deliveries]);

  // Only refit map when the focused item changes, not when points are erased during cleaning
  const allMapPoints = useMemo(() => mapSegments.flatMap(s =>
    isCleaningMode && focusedItem?.id === s.item.id && s.isBreadcrumb ? cleanedPoints : s.coords
  // eslint-disable-next-line react-hooks/exhaustive-deps
  ), [mapSegments, isCleaningMode, focusedItem, focusedGroup]); // intentionally omit cleanedPoints

  // Orange deviation dots for whatever is currently drawn on the map — the same
  // set in Breadcrumbs, Polyline and Combined view, since each segment resolves
  // to its Delivery. Deduped by coordinate so a focused combined group (delivery
  // + crumb drawn together) never double-plots the same point.
  const mapDeviationDots = useMemo(() => {
    const dots = [];
    const seen = new Set();
    (mapSegments || []).forEach((seg) => {
      const delivery = resolveDeliveryForRecord(seg.item);
      if (!delivery) return;
      getDeviationPoints(delivery).forEach((pt) => {
        const k = `${pt.lat.toFixed(6)},${pt.lng.toFixed(6)}`;
        if (seen.has(k)) return;
        seen.add(k);
        dots.push({
          key: `dev-${delivery.id}-${k}`,
          lat: pt.lat,
          lng: pt.lng,
          timestamp: pt.timestamp,
          rawIndex: pt.rawIndex,
          delivery_id: delivery.id,
          delivery_date: delivery.delivery_date || null,
          stop_order: delivery.stop_order ?? null,
          driver_id: delivery.driver_id || null,
        });
      });
    });
    return dots;
  }, [mapSegments, resolveDeliveryForRecord]);

  // ── Delete one deviation point (owner request, Dec 11 2026) ───────────────
  // "if I click on a deviation point on the Route Viewer I would like the Info
  //  bubble to include a delete trash can icon only button to delete the
  //  deviation point"
  // The dot carries its Delivery id and the point's index in the RAW
  // deviation_waypoints array, so the delete removes exactly that stored entry.
  // Two taps on the trash: the first arms it (red), the second deletes, because
  // a deviation point is recorded driving that cannot be recovered once dropped.
  const [confirmDevKey, setConfirmDevKey] = useState(null);
  const [deletingDevKey, setDeletingDevKey] = useState(null);

  const handleDeleteDeviationPoint = useCallback(async (dot) => {
    if (!dot?.delivery_id || dot.rawIndex == null) return;
    const delivery = (deliveries || []).find((d) => d.id === dot.delivery_id);
    const raw = Array.isArray(delivery?.deviation_waypoints) ? delivery.deviation_waypoints : [];
    if (raw.length === 0) {
      toast.error('That deviation point is already gone.');
      return;
    }
    const nextPoints = raw.filter((_, i) => i !== dot.rawIndex);
    const patch = (d) => (d.id === dot.delivery_id ? { ...d, deviation_waypoints: nextPoints } : d);
    setDeletingDevKey(dot.key);
    // Optimistic: the dot and the card's Dev count drop immediately.
    setDeliveries((prev) => prev.map(patch));
    setFocusedGroup((prev) => (prev?.delivery ? { ...prev, delivery: patch(prev.delivery) } : prev));
    try {
      await base44.entities.Delivery.update(dot.delivery_id, { deviation_waypoints: nextPoints });
      const { offlineDB } = await import('../utils/offlineDatabase').catch(() => ({ offlineDB: null }));
      if (offlineDB) {
        const existing = await offlineDB.getById(offlineDB.STORES.DELIVERIES, dot.delivery_id).catch(() => null);
        if (existing) {
          await offlineDB.save(offlineDB.STORES.DELIVERIES, { ...existing, deviation_waypoints: nextPoints }).catch(() => {});
        }
      }
      broadcastMutation('Delivery', 'update', dot.delivery_id, { id: dot.delivery_id, deviation_waypoints: nextPoints });
      // Let the dashboard repaint its current leg through the points that remain.
      window.dispatchEvent(new CustomEvent('polylineUpdated', {
        detail: { driverId: dot.driver_id, deliveryDate: dot.delivery_date, deliveryId: dot.delivery_id, source: 'deviation_point_delete' }
      }));
      window.dispatchEvent(new CustomEvent('refreshDeliveryStats'));
      toast.success(`Deviation point deleted · ${nextPoints.length} left`);
    } catch (e) {
      // Roll back so the map never claims a delete the server refused.
      const restore = (d) => (d.id === dot.delivery_id ? { ...d, deviation_waypoints: raw } : d);
      setDeliveries((prev) => prev.map(restore));
      setFocusedGroup((prev) => (prev?.delivery ? { ...prev, delivery: restore(prev.delivery) } : prev));
      toast.error(`Could not delete the deviation point: ${e.message || 'unknown error'}`);
    } finally {
      setDeletingDevKey(null);
      setConfirmDevKey(null);
    }
  }, [deliveries]);

  // ── Delete selected ───────────────────────────────────────────────────────
  const handleDeleteSelected = async () => {
    if (!selectedIds.size) return;
    if (!window.confirm(`Delete ${selectedIds.size} selected record(s)? This cannot be undone.`)) return;
    setIsDeleting(true);
    const ids = Array.from(selectedIds);
    setOpProgress({ total: ids.length, processed: 0, label: 'Deleting…' });

    // Separate breadcrumbs from delivery polylines upfront
    const bcIds = ids.filter(id => breadcrumbs.some(b => b.id === id));
    const deliveryIds = ids.filter(id => !breadcrumbs.some(b => b.id === id));

    const { offlineDB } = await import('../utils/offlineDatabase').catch(() => ({ offlineDB: null }));

    // Parallel batch processing: fire CHUNK requests concurrently, then move to next batch.
    const CHUNK = 20;
    const PAUSE = 300; // ms between batches

    let processed = 0;

    const isOffline = dataSource === 'offline';

    const deleteBcOnline = (id) =>
      !isOffline ? base44.entities.DeliveryBreadcrumbs.delete(id).catch(() => {}) : Promise.resolve();
    const deleteBcOffline = (id) =>
      offlineDB ? offlineDB.deleteRecord(offlineDB.STORES.DELIVERY_BREADCRUMBS, id) : Promise.resolve();

    // Process breadcrumb deletions — full parallel within each batch
    for (let i = 0; i < bcIds.length; i += CHUNK) {
      const chunk = bcIds.slice(i, i + CHUNK);
      await Promise.all(chunk.map(id => Promise.all([deleteBcOnline(id), deleteBcOffline(id)])));
      processed += chunk.length;
      setOpProgress(p => ({ ...p, processed }));
      if (i + CHUNK < bcIds.length) await new Promise(r => setTimeout(r, PAUSE));
    }

    const clearDeliveryOnline = (id) =>
      !isOffline ? base44.entities.Delivery.update(id, { encoded_polyline: null }).catch(() => {}) : Promise.resolve();
    const clearDeliveryOffline = async (id) => {
      if (!offlineDB) return;
      const existing = await offlineDB.getById(offlineDB.STORES.DELIVERIES, id).catch(() => null);
      if (existing) await offlineDB.save(offlineDB.STORES.DELIVERIES, { ...existing, encoded_polyline: null });
    };

    // Process delivery polyline clears — full parallel within each batch
    for (let i = 0; i < deliveryIds.length; i += CHUNK) {
      const chunk = deliveryIds.slice(i, i + CHUNK);
      await Promise.all(chunk.map(id => Promise.all([clearDeliveryOnline(id), clearDeliveryOffline(id)])));
      processed += chunk.length;
      setOpProgress(p => ({ ...p, processed }));
      if (i + CHUNK < deliveryIds.length) await new Promise(r => setTimeout(r, PAUSE));
    }

    setIsDeleting(false);
    setOpProgress({ total: 0, processed: 0, label: '' });
    setSelectedIds(new Set());
    setFocusedItem(null);
    // Brief pause before reload so the server has time to commit
    await new Promise(r => setTimeout(r, 800));
    await loadData();
  };

  // ── List scroll lazy loading ──────────────────────────────────────────────
  const handleListScroll = (e) => {
    const el = e?.currentTarget;
    if (!el) return;
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 100) {
      setVisibleCount(c => Math.min(c + 40, activeItems.length));
    }
  };

  // ── Auto-save pending cleaned crumb (call before changing focused item) ──
  const autoSavePendingClean = async () => {
    const pending = pendingCleanRef.current;
    if (!pending) return;
    const points = cleanedPointsRef.current;
    pendingCleanRef.current = null;
    const pendingIsBreadcrumb = breadcrumbs.some(b => b.id === pending.item.id);
    const newPoly = encodePolylineForItem(points, pendingIsBreadcrumb);
    if (newPoly === pending.item.encoded_polyline) return; // no change

    // ── Route overview (stop_order === -1): only save the breadcrumb record ──
    if (pending.item.stop_order === -1) {
      try {
        // The auto-save is a save too: an edited point list must not leave the
        // record with fewer timestamps than points (replay holes).
        const autoCount = savePointCount(pending.item, points, newPoly, pendingIsBreadcrumb);
        const autoTs = buildTimestampList(pending.item, autoCount, null, await resolveOnDutyMs(pending.item));
        await base44.entities.DeliveryBreadcrumbs.update(pending.item.id, {
          encoded_polyline: newPoly,
          point_count: autoCount,
          timestamps: autoTs,
          saved_to_route: true,
        });
        setBreadcrumbs(prev => prev.map(b =>
          b.id === pending.item.id ? { ...b, encoded_polyline: newPoly, point_count: autoCount, timestamps: autoTs, saved_to_route: true } : b
        ));
        toast.success('Route overview auto-saved.');
      } catch (e) {
        toast.error(`Auto-save failed: ${e.message}`);
      }
      return;
    }

    // ── Regular stop: update breadcrumb + delivery polyline ──
    try {
      const { offlineDB } = await import('../utils/offlineDatabase').catch(() => ({ offlineDB: null }));
      const autoCountSlice = savePointCount(pending.item, points, newPoly, pendingIsBreadcrumb);
      const autoTsSlice = buildTimestampList(pending.item, autoCountSlice, null, await resolveOnDutyMs(pending.item));
      await base44.entities.DeliveryBreadcrumbs.update(pending.item.id, {
        encoded_polyline: newPoly,
        point_count: points.length,
        timestamps: autoTsSlice,
      }).catch(e => console.warn('[PolylineViewer] auto-save timestamps failed', e?.message));
      const [res] = await Promise.all([
        saveCrumbPolylineToDelivery({
          driverId: pending.item.driver_id,
          deliveryDate: pending.item.delivery_date,
          stopOrder: pending.item.stop_order,
          cleanedEncodedPolyline: newPoly,
        }),
        offlineDB
          ? offlineDB.getById(offlineDB.STORES.DELIVERY_BREADCRUMBS, pending.item.id)
              .then(existing => existing
                ? offlineDB.save(offlineDB.STORES.DELIVERY_BREADCRUMBS, { ...existing, encoded_polyline: newPoly, point_count: autoCountSlice, timestamps: autoTsSlice })
                : Promise.resolve()
              ).catch(() => {})
          : Promise.resolve(),
      ]);
      if (res?.data?.success) {
        const travelDistKm = res.data.travelDistKm;
        const deliveryId = res.data.deliveryId;
        toast.success(res.data.deliveryMissing
          ? `Stop #${pending.item.stop_order} auto-saved to breadcrumb only — matching delivery no longer exists.`
          : `Stop #${pending.item.stop_order} auto-saved.`);
        setBreadcrumbs(prev => prev.map(b =>
          b.id === pending.item.id ? { ...b, encoded_polyline: newPoly, point_count: autoCountSlice, timestamps: autoTsSlice } : b
        ));
        window.dispatchEvent(new CustomEvent('breadcrumbSavedToDelivery', {
          detail: { breadcrumbId: pending.item.id, deliveryId, stopOrder: pending.item.stop_order, driverId: pending.item.driver_id, deliveryDate: pending.item.delivery_date, travelDistKm }
        }));
        if (deliveryId) {
          // OWNER RULE (Dec 11 2026): the auto-saved crumb is this stop's leg now,
          // so deviation points the new line no longer passes through are cleared
          // here too, exactly as the Save button does.
          const devDelivery = deliveryById.get(deliveryId) || null;
          const devRaw = Array.isArray(devDelivery?.deviation_waypoints) ? devDelivery.deviation_waypoints : [];
          // OWNER RULE (Dec 15 2026): "when I edit and save breadcrumbs to
          // encoded polylines this should also clear the deviation points for
          // that stop." The saved crumb IS the leg now, so every recorded detour
          // point is cleared, not just the ones the new line misses.
          const survivors = [];
          const devChanged = devRaw.length > 0;
          if (devChanged) {
            base44.entities.Delivery.update(deliveryId, { deviation_waypoints: survivors }).catch(() => {});
            toast.success(`Cleared ${devRaw.length} deviation point(s) for stop #${pending.item.stop_order} — the saved breadcrumb is the leg now.`);
          }
          import('../utils/offlineDatabase').then(({ offlineDB }) => {
            offlineDB.getById(offlineDB.STORES.DELIVERIES, deliveryId)
              .then(existing => {
                if (!existing) return;
                // Delivery entity expects 1e5 precision (HERE API standard).
                // The server re-encodes at 1e5 and returns it as deliveryEncodedPolyline.
                // Fallback: re-encode locally if server didn't return it.
                const deliveryPoly = res?.data?.deliveryEncodedPolyline || (pendingIsBreadcrumb ? encodePolyline(points) : newPoly);
                const updatedDelivery = { ...existing, travel_dist: travelDistKm ?? existing.travel_dist, encoded_polyline: deliveryPoly, ...(devChanged ? { deviation_waypoints: survivors } : {}) };
                return offlineDB.save(offlineDB.STORES.DELIVERIES, updatedDelivery).then(() => updatedDelivery);
              })
              .then(updatedDelivery => {
                if (updatedDelivery) {
                  broadcastMutation('Delivery', 'update', deliveryId, updatedDelivery);
                  // Combined Overlay: refresh the planned polyline in local state
                  setDeliveries(prev => prev.map(d => d.id === deliveryId ? { ...d, encoded_polyline: updatedDelivery.encoded_polyline, travel_dist: updatedDelivery.travel_dist, ...(devChanged ? { deviation_waypoints: survivors } : {}) } : d));
                  setFocusedGroup(prev => {
                    if (!prev || !prev.delivery) return prev;
                    return { ...prev, delivery: { ...prev.delivery, encoded_polyline: updatedDelivery.encoded_polyline, travel_dist: updatedDelivery.travel_dist, ...(devChanged ? { deviation_waypoints: survivors } : {}) } };
                  });
                }
                window.dispatchEvent(new CustomEvent('refreshDeliveryStats'));
              })
              .catch(() => {});
          }).catch(() => {});
        }
      }
    } catch (e) {
      toast.error(`Auto-save failed: ${e.message}`);
    }
  };

  // ── Crumb cleaning handlers ───────────────────────────────────────────────
  const handleToggleCleaningMode = (item) => {
    if (isCleaningMode && focusedItem?.id === item.id) {
      // Turn off — discard pending tracking (user explicitly toggled off)
      pendingCleanRef.current = null;
      setIsCleaningMode(false);
      setIsBrushPickMode(false);
      setCleanedPoints([]);
      cleanedTsRef.current = [];
      setUndoStack([]);
    } else {
      const isBreadcrumb = breadcrumbs.some(b => b.id === item.id);
      const pts = decodePolylineForItem(item, isBreadcrumb);
      setCleanedPoints(pts);
      cleanedPointsRef.current = pts;
      // Load + align the record's own timestamps to the decoded points
      const rawTsArr = String(item.timestamps ?? '').split(',').map(t => Number(t) || 0);
      cleanedTsRef.current = pts.map((_, i) => (i < rawTsArr.length ? rawTsArr[i] : 0));
      setUndoStack([]);
      setIsCleaningMode(true);
      setFocusedItem(item);
      pendingCleanRef.current = { item };
    }
  };

  const handleRemovePoint = useCallback((idx) => {
    setUndoStack(prev => [...prev.slice(-4), { pts: cleanedPointsRef.current, ts: cleanedTsRef.current }]);
    setCleanedPoints(prev => prev.filter((_, i) => i !== idx));
    cleanedTsRef.current = cleanedTsRef.current.filter((_, i) => i !== idx);
  }, []);

  const handleMovePoint = useCallback((idx, newLat, newLng) => {
    setUndoStack(prev => [...prev.slice(-4), { pts: cleanedPointsRef.current, ts: cleanedTsRef.current }]);
    setCleanedPoints(prev => prev.map((pt, i) => i === idx ? [newLat, newLng] : pt));
    // timestamp survives a move — nothing to change in cleanedTsRef
  }, []);

  // ── Brush removal: find the consecutive run near the clicked/tapped point ──
  const handleBrushRemove = useCallback((lat, lng) => {
    const RADIUS_M = 5;
    const pts = cleanedPointsRef.current;

    // Find the closest point to the tapped location
    let closestIdx = -1;
    let closestDist = Infinity;
    pts.forEach((pt, i) => {
      const d = haversineKm(pt[0], pt[1], lat, lng) * 1000;
      if (d < closestDist) { closestDist = d; closestIdx = i; }
    });

    if (closestIdx === -1 || closestDist > RADIUS_M) {
      toast.info('No points found within 5 m.');
      return;
    }

    // Expand outward to find consecutive run within radius
    let start = closestIdx;
    let end = closestIdx;
    while (start > 0 && haversineKm(pts[start - 1][0], pts[start - 1][1], lat, lng) * 1000 <= RADIUS_M) start--;
    while (end < pts.length - 1 && haversineKm(pts[end + 1][0], pts[end + 1][1], lat, lng) * 1000 <= RADIUS_M) end++;

    const removed = end - start + 1;
    const surviving = [...pts.slice(0, start), ...pts.slice(end + 1)];
    setUndoStack(prev => [...prev.slice(-4), { pts, ts: cleanedTsRef.current }]);
    setCleanedPoints(surviving);
    cleanedTsRef.current = [
      ...cleanedTsRef.current.slice(0, start),
      ...cleanedTsRef.current.slice(end + 1),
    ];
    toast.success(`Removed ${removed} consecutive point${removed !== 1 ? 's' : ''}.`);
  }, []);

  const handleAddPoint = (lat, lng) => {
    // ── Normal mode: insert a new point along the closest segment ──
    setUndoStack(prev => [...prev.slice(-4), { pts: cleanedPointsRef.current, ts: cleanedTsRef.current }]);
    if (cleanedPoints.length === 0) {
      setCleanedPoints([[lat, lng]]);
      cleanedTsRef.current = [0];
    } else if (cleanedPoints.length === 1) {
      setCleanedPoints(prev => [...prev, [lat, lng]]);
      const tsArr = cleanedTsRef.current;
      cleanedTsRef.current = [...tsArr, tsArr[0] || 0];
    } else {
      const insertAfter = findClosestSegmentIndex(cleanedPoints, lat, lng);
      setCleanedPoints(prev => {
        const next = [...prev];
        next.splice(insertAfter + 1, 0, [lat, lng]);
        return next;
      });
      // Interpolate the new point's timestamp from its future neighbors — a
      // manual add has no hardware fix time, but the record needs a positive,
      // aligned slot so gap analysis (and slicing) still see the point.
      const tsArr = [...cleanedTsRef.current];
      const prevTs = tsArr[insertAfter] || 0;
      const nextTs = tsArr[insertAfter + 1] || 0;
      tsArr.splice(insertAfter + 1, 0, prevTs > 0 && nextTs > 0
        ? Math.round((prevTs + nextTs) / 2)
        : (prevTs || nextTs));
      cleanedTsRef.current = tsArr;
    }
  };

  const handleUndo = () => {
    if (undoStack.length === 0) return;
    const entry = undoStack[undoStack.length - 1];
    const prev = Array.isArray(entry) ? entry : entry.pts;
    const prevTs = Array.isArray(entry) ? [] : (entry.ts || []);
    setCleanedPoints(prev);
    cleanedPointsRef.current = prev;
    cleanedTsRef.current = prevTs;
    setUndoStack(s => s.slice(0, -1));
  };

  // OWNER REPORT (Dec 26 2026): "once a breadcrumb path has been edited there will
  // be crumb points without time stamps ... update the crumb timestamps when the
  // confirm import or the save bread crumbs are clicked, so that all crumb points
  // have a time stamp." Every save now writes one timestamp per point: real fix
  // times are kept, the zeros an edit left behind are interpolated, and a slice
  // with no times at all is pinned to the stop's own completion time.
  // OWNER REPORT (Dec 26 2026): "on Dec 24 for Robert at around 10:30am ... it suddenly
  // jumps ... to a point that is not even on the path ... at this point where the jump
  // happens is actually after the time where the driver actually arrived at the next
  // stop. So if the editor is reextrapolating the new time stamps it needs to take into
  // account the departure time of the previous stop (or the time the driver went on duty
  // for the first stop) and the actual arrival time of the edited stop."
  //
  // So a leg is bounded by the previous stop's completion and this stop's completion.
  // Points stamped outside that window are re-spread across it rather than trusted.
  const legWindowMs = useCallback((item, onDutyMs = 0) => {
    const delivery = resolveDeliveryForRecord(item);
    const dateKey = delivery?.delivery_date || item?.delivery_date;
    // OWNER REPORT (Dec 26 2026): "it ... seems to actually be using the Actual delivery
    // time as the final time for the last crumb point or the end of the leg when it should
    // be the Arrival time." A leg's crumbs are the drive TO the stop, so the leg ends when
    // the driver ARRIVED. The completion time is only the fallback when no arrival was
    // recorded, because the time spent at the stop belongs to the stop, not the drive.
    const endMs = stopTimeMs(delivery?.arrival_time, dateKey)
      || stopTimeMs(delivery?.actual_delivery_time, dateKey)
      || timestampToMs(item?.snapped_at)
      || timestampToMs(item?.created_date);
    if (!endMs) return { startMs: 0, endMs: 0 };
    const earlier = (deliveries || [])
      .filter((d) => d && d.driver_id === item.driver_id && d.delivery_date === item.delivery_date)
      .map((d) => stopTimeMs(d.actual_delivery_time, d.delivery_date))
      .filter((ms) => Number.isFinite(ms) && ms > 0 && ms < endMs)
      .sort((a, b) => a - b);
    // OWNER REPORT (Dec 26 2026): "Robert went on duty at 9:35, so the first crumb marker
    // should have had a time stamp of 9:35 ... each of the crumb points for stop 1 should
    // start from 9:35 and end at 10:06." The FIRST leg has no previous stop, so it starts
    // when the driver went on duty.
    const departure = earlier.length ? earlier[earlier.length - 1] : (Number(onDutyMs) > 0 && Number(onDutyMs) < endMs ? Number(onDutyMs) : 0);
    return { startMs: departure, endMs };
  }, [deliveries, resolveDeliveryForRecord]);

  // The on-duty time lives on DriverDailyActivity's first activity segment. Read once per
  // driver + day and cache it; the save handlers await it before building timestamps.
  const onDutyCacheRef = useRef(new Map());
  const resolveOnDutyMs = useCallback(async (item) => {
    const key = `${item?.driver_id}|${item?.delivery_date}`;
    if (!item?.driver_id || !item?.delivery_date) return 0;
    if (onDutyCacheRef.current.has(key)) return onDutyCacheRef.current.get(key);
    let ms = 0;
    try {
      const rows = await base44.entities.DriverDailyActivity
        .filter({ driver_id: item.driver_id, activity_date: item.delivery_date }, 'activity_date', 5)
        .catch(() => []);
      const starts = (Array.isArray(rows) ? rows : [])
        .flatMap((row) => (Array.isArray(row?.activity_segments) ? row.activity_segments : []))
        .map((seg) => stopTimeMs(seg?.start_time, item.delivery_date))
        .filter((v) => Number.isFinite(v) && v > 0);
      ms = starts.length ? Math.min(...starts) : 0;
    } catch { ms = 0; }
    onDutyCacheRef.current.set(key, ms);
    return ms;
  }, []);

  const buildTimestampList = useCallback((item, count, baseOverride = null, onDutyMs = 0) => {
    if (!item || !count) return item?.timestamps || '';
    const { startMs, endMs } = legWindowMs(item, onDutyMs);
    const base = baseOverride != null
      ? parseTsList(baseOverride)
      : (isCleaningMode && focusedItem?.id === item.id && cleanedTsRef.current.length
        ? cleanedTsRef.current
        : parseTsList(item?.timestamps));
    const filled = backfillTimestamps({ timestamps: base, count, startMs, endMs, enforceWindow: true });
    return filled?.timestamps || item?.timestamps || '';
  }, [legWindowMs, isCleaningMode, focusedItem]);

  const handleSaveCrumbToDelivery = async (item) => {
    setIsSavingCrumb(true);
    const saveIsBreadcrumb = breadcrumbs.some(b => b.id === item.id);
    const points = isCleaningMode && focusedItem?.id === item.id ? cleanedPoints : decodePolylineForItem(item, saveIsBreadcrumb);
    const polyToSave = isCleaningMode && focusedItem?.id === item.id ? encodePolylineForItem(cleanedPoints, saveIsBreadcrumb) : item.encoded_polyline;

    // ── Route overview breadcrumb (stop_order === -1): save only the breadcrumb record ──
    if (item.stop_order === -1) {
      try {
        // Every point gets a time (see buildTimestampList): an edit can leave the
        // stored list shorter than the polyline, and an untimed point is a hole in
        // the Dashboard Route Replay.
        const saveCount = savePointCount(item, points, polyToSave, saveIsBreadcrumb);
        const tsToSave = buildTimestampList(item, saveCount, null, await resolveOnDutyMs(item));
        await base44.entities.DeliveryBreadcrumbs.update(item.id, {
          encoded_polyline: polyToSave,
          point_count: saveCount,
          timestamps: tsToSave,
          saved_to_route: true,
        });
        // Update offline DB
        const { offlineDB } = await import('../utils/offlineDatabase').catch(() => ({ offlineDB: null }));
        if (offlineDB) {
          const existing = await offlineDB.getById(offlineDB.STORES.DELIVERY_BREADCRUMBS, item.id).catch(() => null);
          if (existing) {
            await offlineDB.save(offlineDB.STORES.DELIVERY_BREADCRUMBS, { ...existing, encoded_polyline: polyToSave, point_count: points.length, timestamps: tsToSave, saved_to_route: true }).catch(() => {});
          }
        }
        const updatedItem = { ...item, encoded_polyline: polyToSave, point_count: points.length, timestamps: tsToSave, saved_to_route: true };
        setBreadcrumbs(prev => prev.map(b => b.id === item.id ? updatedItem : b));
        setFocusedItem(updatedItem);
        pendingCleanRef.current = null;
        setIsCleaningMode(false);
        setIsBrushPickMode(false);
        setCleanedPoints([]);
        setUndoStack([]);
        toast.success(`Route overview breadcrumb saved (${saveCount} pts).`);
      } catch (e) {
        toast.error(`Save failed: ${e.message}`);
      } finally {
        setIsSavingCrumb(false);
      }
      return;
    }

    // ── Regular stop breadcrumb: save breadcrumb + update matching Delivery polyline ──
    try {
      const { offlineDB } = await import('../utils/offlineDatabase').catch(() => ({ offlineDB: null }));
      // Persist the actual decoded point count + polyline to the online
      // breadcrumb record too — previously only the Delivery record + offline
      // DB were updated, so the breadcrumb's point_count stayed stale (e.g. 5
      // while the polyline actually decoded to 273).
      const sliceCount = savePointCount(item, points, polyToSave, saveIsBreadcrumb);
      const tsToSaveSlice = buildTimestampList(item, sliceCount, null, await resolveOnDutyMs(item));
      const onlineBcUpdate = base44.entities.DeliveryBreadcrumbs
        .update(item.id, { encoded_polyline: polyToSave, point_count: sliceCount, timestamps: tsToSaveSlice, saved_to_route: true })
        .catch(e => console.warn('[PolylineViewer] breadcrumb point_count persist failed', e?.message));
      const [res] = await Promise.all([
        saveCrumbPolylineToDelivery({
          driverId: item.driver_id,
          deliveryDate: item.delivery_date,
          stopOrder: item.stop_order,
          cleanedEncodedPolyline: polyToSave,
        }),
        onlineBcUpdate,
        offlineDB
          ? offlineDB.getById(offlineDB.STORES.DELIVERY_BREADCRUMBS, item.id)
              .then(existing => existing
                ? offlineDB.save(offlineDB.STORES.DELIVERY_BREADCRUMBS, { ...existing, encoded_polyline: polyToSave, point_count: sliceCount, timestamps: tsToSaveSlice, saved_to_route: true })
                : Promise.resolve()
              ).catch(() => {})
          : Promise.resolve(),
      ]);
      if (res?.data?.success) {
        const travelDistKm = res.data.travelDistKm;
        const deliveryId = res.data.deliveryId;
        if (res.data.deliveryMissing) {
          // Delivery was deleted/renumbered after the crumb leg was recorded —
          // the cleaned polyline is persisted on the breadcrumb record only.
          toast.success(`Stop #${item.stop_order} saved to breadcrumb only — matching delivery no longer exists (stop deleted/renumbered).`);
        } else {
          toast.success(`Stop #${item.stop_order} saved — ${travelDistKm != null ? travelDistKm.toFixed(2) + ' km' : ''}`);
        }
        pendingCleanRef.current = null;
        const updatedItem = { ...item, encoded_polyline: polyToSave, point_count: sliceCount, timestamps: tsToSaveSlice, saved_to_route: true, imported_from_delivery: false };
        setBreadcrumbs(prev => prev.map(b => b.id === item.id ? updatedItem : b));
        setFocusedItem(updatedItem);
        // Combined Overlay: refresh the focused group's breadcrumb immediately
        setFocusedGroup(prev => prev ? { ...prev, breadcrumb: updatedItem } : prev);
        setIsCleaningMode(false);
        setIsBrushPickMode(false);
        setCleanedPoints([]);
        setUndoStack([]);

        window.dispatchEvent(new CustomEvent('breadcrumbSavedToDelivery', {
          detail: { breadcrumbId: item.id, deliveryId, stopOrder: item.stop_order, driverId: item.driver_id, deliveryDate: item.delivery_date, travelDistKm }
        }));

        import('../utils/offlineDatabase').then(async ({ offlineDB }) => {
          if (!deliveryId) return;
          try {
            const nowIso = new Date().toISOString();
            // Use server's re-encoded 1e5 polyline for the Delivery entity.
            // polyToSave is at breadcrumb precision (1e5) — Delivery entity expects 1e5.
            const deliveryPoly = res?.data?.deliveryEncodedPolyline || (saveIsBreadcrumb ? encodePolyline(points) : polyToSave);
            // OWNER RULE (Dec 11 2026): the saved crumb IS this stop's leg now, so
            // any deviation point the new line no longer passes through is cleared
            // in the same write. A point left behind would keep splicing the
            // current leg back through a detour that is no longer drawn.
            const devDelivery = deliveryById.get(deliveryId) || null;
            // OWNER RULE (Dec 15 2026): a saved breadcrumb clears THIS stop's
            // deviation points outright — the line just saved is the leg, so a
            // leftover detour point would keep splicing the current leg back
            // through a detour that is no longer drawn.
            const devRaw = Array.isArray(devDelivery?.deviation_waypoints) ? devDelivery.deviation_waypoints : [];
            const survivors = [];
            const devChanged = devRaw.length > 0;
            await base44.entities.Delivery.update(deliveryId, {
              encoded_polyline: deliveryPoly,
              travel_dist: travelDistKm ?? undefined,
              polyline_saved_at: nowIso,
              ...(devChanged ? { deviation_waypoints: survivors } : {}),
            }).catch(() => {});
            let existing = await offlineDB.getById(offlineDB.STORES.DELIVERIES, deliveryId).catch(() => null);
            if (!existing) existing = await base44.entities.Delivery.get(deliveryId).catch(() => null);
            const updatedDelivery = existing
              ? { ...existing, travel_dist: travelDistKm ?? existing.travel_dist, encoded_polyline: deliveryPoly, polyline_saved_at: nowIso, ...(devChanged ? { deviation_waypoints: survivors } : {}) }
              : { id: deliveryId, encoded_polyline: deliveryPoly, travel_dist: travelDistKm, polyline_saved_at: nowIso, ...(devChanged ? { deviation_waypoints: survivors } : {}) };
            await offlineDB.save(offlineDB.STORES.DELIVERIES, updatedDelivery).catch(() => {});
            if (devChanged) {
              toast.success(`Cleared ${devRaw.length} deviation point(s) for stop #${item.stop_order} — the saved breadcrumb is the leg now.`);
            }
            // Combined Overlay: refresh the deliveries state + focused group's delivery
            // so the planned polyline re-renders on the map with the saved breadcrumb path.
            setDeliveries(prev => prev.map(d => d.id === deliveryId
              ? { ...d, encoded_polyline: deliveryPoly, travel_dist: travelDistKm ?? d.travel_dist, polyline_saved_at: nowIso, ...(devChanged ? { deviation_waypoints: survivors } : {}) }
              : d));
            setFocusedGroup(prev => {
              if (!prev || !prev.delivery) return prev;
              return { ...prev, delivery: { ...prev.delivery, encoded_polyline: deliveryPoly, travel_dist: travelDistKm ?? prev.delivery.travel_dist, polyline_saved_at: nowIso, ...(devChanged ? { deviation_waypoints: survivors } : {}) } };
            });
            broadcastMutation('Delivery', 'update', deliveryId, updatedDelivery);
            window.dispatchEvent(new CustomEvent('pullToSyncDataReady', {
              detail: { source: 'breadcrumbSave', deliveryId, driverId: item.driver_id, deliveryDate: item.delivery_date }
            }));
          } catch (_) {}
          window.dispatchEvent(new CustomEvent('refreshDeliveryStats'));
        }).catch(() => {});
      } else {
        toast.error(`Save failed: ${res?.data?.error || 'Unknown error'}`);
      }
    } catch (e) {
      toast.error(`Save failed: ${e.message}`);
    } finally {
      setIsSavingCrumb(false);
    }
  };

  // ── Import delivery polyline → breadcrumb ────────────────────────────────
  const handleImportDeliveryToCrumb = async (item) => {
    const candidates = deliveries.filter(d =>
      d.driver_id === item.driver_id &&
      d.delivery_date === item.delivery_date &&
      d.stop_order === item.stop_order
    );
    // Mirror the backend's preference: a real stop beats a cycling marker when
    // both share the stop_order (legacy cycling-marker stop_order bug).
    const matchingDelivery = candidates.find(d => !d.is_cycling_marker) || candidates[0];
    if (!matchingDelivery) {
      toast.error(`Stop #${item.stop_order}: no matching Delivery record (stop was deleted or renumbered) — nothing to import.`);
      return;
    }
    if (!matchingDelivery.encoded_polyline) {
      toast.error(`Stop #${item.stop_order}: the Delivery has no planned polyline to import (polyline was never generated for this stop).`);
      return;
    }
    setIsImportingCrumb(true);
    // Delivery polyline is 1e5 (HERE/Google); breadcrumb records are 1e7. Re-encode.
    const pts = decodePolyline(matchingDelivery.encoded_polyline);
    const newPoly = encodeBreadcrumbPolyline(pts);
    try {
      // Update online entity — mark as imported (not yet saved back)
      await base44.entities.DeliveryBreadcrumbs.update(item.id, {
        encoded_polyline: newPoly,
        point_count: pts.length,
        saved_to_route: false,
        imported_from_delivery: true,
      });
      // Update offline DB
      const { offlineDB } = await import('../utils/offlineDatabase').catch(() => ({ offlineDB: null }));
      if (offlineDB) {
        const existing = await offlineDB.getById(offlineDB.STORES.DELIVERY_BREADCRUMBS, item.id).catch(() => null);
        if (existing) {
          await offlineDB.save(offlineDB.STORES.DELIVERY_BREADCRUMBS, { ...existing, encoded_polyline: newPoly, point_count: pts.length, saved_to_route: false, imported_from_delivery: true });
        }
      }
      // Update local state
      const updatedItem = { ...item, encoded_polyline: newPoly, point_count: pts.length, saved_to_route: false, imported_from_delivery: true };
      setBreadcrumbs(prev => prev.map(b => b.id === item.id ? updatedItem : b));
      if (focusedItem?.id === item.id) setFocusedItem(updatedItem);
      // Combined Overlay: refresh the focused group so the map re-renders the imported polyline
      setFocusedGroup(prev => prev ? { ...prev, breadcrumb: updatedItem } : prev);
      toast.success(`Stop #${item.stop_order} — Delivery polyline imported (${pts.length} pts).`);
    } catch (e) {
      toast.error(`Import failed: ${e.message}`);
    } finally {
      setIsImportingCrumb(false);
      setPendingImportItem(null);
    }
  };

  // ── Import delivery polyline → new (or existing 0-crumb) breadcrumb ──────
  // Used from Combined Overlay when a stop has a Delivery polyline but no
  // breadcrumb record attached. Creates a breadcrumb, or fills in an existing
  // 0-crumb breadcrumb record for the same driver/date/stop if one exists.
  const handleImportDeliveryToNewCrumb = async (group) => {
    const { delivery, driver_id, delivery_date, stop_order } = group;
    if (!delivery?.encoded_polyline) {
      toast.error(`Stop #${stop_order}: the Delivery has no planned polyline to import.`);
      return;
    }
    setIsImportingCrumb(true);
    // Delivery polyline is 1e5 (HERE/Google); breadcrumb records are 1e7. Re-encode.
    const pts = decodePolyline(delivery.encoded_polyline);
    const newPoly = encodeBreadcrumbPolyline(pts);
    try {
      const existing = breadcrumbs.find(b =>
        b.driver_id === driver_id && b.delivery_date === delivery_date && b.stop_order === stop_order
      );
      const { offlineDB } = await import('../utils/offlineDatabase').catch(() => ({ offlineDB: null }));
      if (existing) {
        await base44.entities.DeliveryBreadcrumbs.update(existing.id, {
          encoded_polyline: newPoly,
          point_count: pts.length,
          saved_to_route: false,
          imported_from_delivery: true,
          transport_mode: delivery.transport_mode || existing.transport_mode || 'driving',
        });
        if (offlineDB) {
          const rec = await offlineDB.getById(offlineDB.STORES.DELIVERY_BREADCRUMBS, existing.id).catch(() => null);
          if (rec) await offlineDB.save(offlineDB.STORES.DELIVERY_BREADCRUMBS, { ...rec, encoded_polyline: newPoly, point_count: pts.length, saved_to_route: false, imported_from_delivery: true }).catch(() => {});
        }
        const updated = { ...existing, encoded_polyline: newPoly, point_count: pts.length, saved_to_route: false, imported_from_delivery: true };
        setBreadcrumbs(prev => prev.map(b => b.id === existing.id ? updated : b));
        setFocusedGroup(prev => prev ? { ...prev, breadcrumb: updated } : prev);
        toast.success(`Stop #${stop_order} — Delivery polyline imported (${pts.length} pts).`);
      } else {
        const created = await base44.entities.DeliveryBreadcrumbs.create({
          driver_id,
          delivery_date,
          stop_order: stop_order ?? 0,
          encoded_polyline: newPoly,
          point_count: pts.length,
          transport_mode: delivery.transport_mode || 'driving',
          saved_to_route: false,
          imported_from_delivery: true,
        });
        if (offlineDB && created) {
          await offlineDB.save(offlineDB.STORES.DELIVERY_BREADCRUMBS, { ...created, saved_to_route: false, imported_from_delivery: true }).catch(() => {});
        }
        setBreadcrumbs(prev => [...prev, created]);
        setFocusedGroup(prev => prev ? { ...prev, breadcrumb: created } : prev);
        toast.success(`Stop #${stop_order} — Delivery polyline imported to new breadcrumb (${pts.length} pts).`);
      }
    } catch (e) {
      toast.error(`Import failed: ${e.message}`);
    } finally {
      setIsImportingCrumb(false);
      setPendingImportItem(null);
    }
  };

  // ── Resegment all stops from master breadcrumb ───────────────────────────
  // Opens a dialog listing every stop with checkboxes (unsaved auto-checked).
  // The actual backend call happens in handleResegmentConfirmed once the user
  // picks which stops to re-clip.
  const handleResegment = (item) => {
    setResegmentDialog({ item });
  };

  // User confirmed the stop list — re-clip the selected stop_orders.
  const handleResegmentConfirmed = async (selectedStopOrders) => {
    const item = resegmentDialog?.item;
    if (!item || !Array.isArray(selectedStopOrders) || selectedStopOrders.length === 0) {
      setResegmentDialog(null);
      return;
    }
    setIsResegmenting(true);
    try {
      // The backend reads the master from the DB and uses pickBestMaster to
      // prefer the is_snapped master (and delete stale raw duplicates), so we
      // don't pass master_polyline here — the backend dedup is authoritative.
      const res = await base44.functions.invoke('consolidateBreadcrumbSegment', {
        driver_id: item.driver_id,
        delivery_date: item.delivery_date,
        selected_stop_orders: selectedStopOrders,
      });
      const data = res?.data ?? res;
      if (data?.success) {
        const count = data.segments?.length ?? selectedStopOrders.length;
        toast.success(`Reclipped ${count} stop${count !== 1 ? 's' : ''} from master trail.`);
        setResegmentDialog(null);
        // Refresh breadcrumbs for this driver/date without wiping the rest of the page
        const fresh = await base44.entities.DeliveryBreadcrumbs.filter({
          driver_id: item.driver_id,
          delivery_date: item.delivery_date,
        });
        if (fresh?.length) {
          setBreadcrumbs(prev => {
            const map = new Map(prev.map(b => [b.id, b]));
            fresh.forEach(b => map.set(b.id, b));
            return Array.from(map.values());
          });
          // CRITICAL: Update focusedItem + focusedGroup snapshots so the map
          // re-renders with the freshly re-clipped polyline. Without this,
          // the map keeps showing the stale snapshot from before the reclip.
          const freshById = new Map(fresh.map(b => [b.id, b]));
          setFocusedItem(prev => prev ? (freshById.get(prev.id) || prev) : prev);
          setFocusedGroup(prev => {
            if (!prev) return prev;
            return {
              ...prev,
              breadcrumb: prev.breadcrumb ? (freshById.get(prev.breadcrumb.id) || prev.breadcrumb) : prev.breadcrumb,
            };
          });
        }
      } else {
        toast.error(`Reclip failed: ${data?.error || 'Unknown error'}`);
      }
    } catch (e) {
      toast.error(`Reclip failed: ${e.message}`);
    } finally {
      setIsResegmenting(false);
    }
  };

  // ── Auto-snap STEP 1: Analyze gaps (no API calls, no save) ──────────────
  const handleImportSnapTest = async (item) => {
    try {
      const res = await base44.functions.invoke('matchMasterTrail', { driver_id: item.driver_id, delivery_date: item.delivery_date });
      const d = res?.data || res || {};
      if (d.error) { alert(`TEST /v8/import failed
${d.error} (status ${d.status || '?'})
${String(d.body || '').slice(0, 200)}`); return; }
      alert(`TEST /v8/import ok
raw ${d.rawPoints} -> trace ${d.tracePoints} pts (${d.sampleM} m / ${d.turnDeg} deg)
matched ${d.matchedPoints} pts, ${d.matchedKm} km, ${d.sections} sections
deviation mean ${d.meanDevM} m / max ${d.maxDevM} m
stops used ${d.stopsUsed} (skipped ${d.skippedStops}), vias ${d.viaCount}`);
      if (!confirm('Save this snapped master? The current polyline is stashed in pre_snap_polyline first.')) return;
      const res2 = await base44.functions.invoke('matchMasterTrail', { driver_id: item.driver_id, delivery_date: item.delivery_date, save: true });
      const s2 = res2?.data || res2 || {};
      if (s2.error) { alert('Save failed: ' + s2.error); return; }
      if (s2.saved) alert(`Saved. ${s2.snappedPoints} points, ${s2.snappedTs} stamps, ${s2.matchedKm} km. Reload the viewer to see it.`);
      else alert('Not saved: ' + (s2.saveErr || 'point/stamp count mismatch'));
    } catch (e) {
      alert('TEST /v8/import error: ' + (e?.message || e));
    }
  };;

  const handleSnapAnalyze = async (item) => {
    setIsAnalyzing(true);
    try {
      const res = await base44.functions.invoke('snapMasterTimeline', {
        driver_id: item.driver_id,
        delivery_date: item.delivery_date,
        analyze_only: true,
      });
      const data = res?.data ?? res;
      if (data?.success) {
        setSnapAnalysis({ item, ...data });
      } else {
        toast.error(`Analysis failed: ${data?.error || 'Unknown error'}`);
      }
    } catch (e) {
      toast.error(`Analysis failed: ${e.message}`);
    } finally {
      setIsAnalyzing(false);
    }
  };

  // ── STEP 2: User confirmed — run surgical snapping (preview, then accept) ─
  const handleSnapConfirmed = async () => {
    if (!snapAnalysis) return;
    const item = snapAnalysis.item;
    setIsSnappingMaster(true);
    try {
      const res = await base44.functions.invoke('snapMasterTimeline', {
        driver_id: item.driver_id,
        delivery_date: item.delivery_date,
        preview_only: true,
        run_consolidate: false,
      });
      const data = res?.data ?? res;
      if (data?.success && data?.snapped_polyline) {
        // Decode only the per-zone bridging segments for the blue overlay
        const zoneSegments = (data.preview_zone_segments || []).map(z => ({
          ...z,
          coords: decodeBreadcrumbPolyline(z.encoded_polyline),
        })).filter(z => z.coords.length > 1);
        setSnapAnalysis(null);
        setSnapPreview({
          itemId: item.id,
          item,
          zoneSegments,                          // only the gap bridges
          encodedPolyline: data.snapped_polyline, // full merged — kept for save step
          timestamps: data.snapped_timestamps || '',
          pointCount: data.snapped_point_count,
          zonesSnapped: data.zones_snapped,
          isSaving: false,
        });
        toast.info(`Preview ready — ${data.zones_snapped} zone(s) snapped. Accept or cancel.`);
      } else {
        toast.error(`Snap failed: ${data?.error || 'Unknown error'}`);
        setSnapAnalysis(null);
      }
    } catch (e) {
      toast.error(`Snap failed: ${e.message}`);
      setSnapAnalysis(null);
    } finally {
      setIsSnappingMaster(false);
    }
  };

  // ── STEP 3a: Accept preview — save the pre-computed polyline + re-consolidate ─
  // Passes the already-snapped polyline from the preview so the backend skips all
  // HERE API calls and just saves + re-consolidates. Then refreshes from the SERVER
  // (not offline) so the re-consolidated stop segments appear immediately.
  const handleSnapAccept = async () => {
    if (!snapPreview) return;
    setSnapPreview(p => ({ ...p, isSaving: true }));
    try {
      // OWNER REQUEST (Dec 26 2026): Confirm Import must leave every snapped point
      // with a time. The server returns times for the points it bridged, but a
      // re-encoded master can come back with holes; fill them before saving.
      const snappedPointCount = Number(snapPreview.pointCount)
        || (decodeBreadcrumbPolyline(snapPreview.encodedPolyline) || []).length;
      const snappedTimestamps = buildTimestampList(snapPreview.item, snappedPointCount, snapPreview.timestamps, await resolveOnDutyMs(snapPreview.item));
      const res = await base44.functions.invoke('snapMasterTimeline', {
        driver_id: snapPreview.item.driver_id,
        delivery_date: snapPreview.item.delivery_date,
        master_id: snapPreview.item.id,
        save_polyline: snapPreview.encodedPolyline,
        save_timestamps: snappedTimestamps,
        save_point_count: snapPreview.pointCount,
        save_zones_snapped: snapPreview.zonesSnapped,
        run_consolidate: true,
        force_replace: true,
      });
      const data = res?.data ?? res;
      if (data?.success) {
        toast.success(`Saved — ${data.zones_snapped} zone(s) snapped, ${data.snapped_point_count} pts. Segments re-consolidated.`);

        // Clear preview + cleaning state first so the viewer returns to regular breadcrumb view
        setSnapPreview(null);
        setIsCleaningMode(false);
        setCleanedPoints([]);
        setUndoStack([]);
        // Ensure we're in breadcrumbs view
        setViewMode('breadcrumbs');

        // Refresh breadcrumbs from the SERVER so the re-consolidated stop segments
        // appear immediately (offline DB may be stale until the next sync).
        const [freshCrumbs, freshDels] = await Promise.all([
          base44.entities.DeliveryBreadcrumbs.filter({ driver_id: snapPreview.item.driver_id, delivery_date: snapPreview.item.delivery_date }, '-stop_order', 200).catch(() => []),
          base44.entities.Delivery.filter({ driver_id: snapPreview.item.driver_id, delivery_date: snapPreview.item.delivery_date }, 'stop_order', 200).catch(() => []),
        ]);
        if (freshCrumbs?.length) {
          setBreadcrumbs(prev => {
            const map = new Map(prev.map(b => [b.id, b]));
            freshCrumbs.forEach(c => { if (c?.id) map.set(c.id, c); });
            return Array.from(map.values());
          });
        }
        if (freshDels?.length) {
          setDeliveries(prev => {
            const map = new Map(prev.map(d => [d.id, d]));
            freshDels.forEach(d => { if (d?.id) map.set(d.id, d); });
            return Array.from(map.values());
          });
        }

        // Focus on the master breadcrumb (stop_order = -1) for this driver/date.
        // Prefer the is_snapped one in case stale duplicate masters still exist on
        // this device's offline cache — the backend dedup removes them server-side,
        // but the local cache may lag.
        const masterCrumbs = (freshCrumbs || []).filter(c => c.stop_order === -1);
        const masterCrumb = masterCrumbs.find(c => c.is_snapped) || masterCrumbs[0] || null;
        setFocusedItem(masterCrumb);

        // Broadcast the master update so other devices/views (Dashboard map,
        // other PolylineViewer instances) refresh their breadcrumb display
        // immediately instead of waiting for the next poll.
        if (masterCrumb) {
          broadcastMutation('DeliveryBreadcrumbs', 'update', masterCrumb.id, masterCrumb);
        }
      } else {
        toast.error(`Save failed: ${data?.error || 'Unknown error'}`);
        setSnapPreview(p => ({ ...p, isSaving: false }));
      }
    } catch (e) {
      toast.error(`Save failed: ${e.message}`);
      setSnapPreview(p => ({ ...p, isSaving: false }));
    }
  };

  // ── STEP 3b: Cancel preview ───────────────────────────────────────────────
  const handleSnapCancel = () => setSnapPreview(null);

  // ── Brush cleanup: toggle "pick a spot on the map" mode ─────────────────
  // When active, the next map click removes all points within 25 m of that location.
  const handleToggleBrushMode = () => {
    setIsBrushPickMode(prev => {
      if (!prev) toast.info('Click anywhere on the route to remove points within 25 m of that spot.');
      return !prev;
    });
  };

  // ── List item renderer ────────────────────────────────────────────────────
  const renderListItem = (item, inSheet = false) => {
    const isBreadcrumb = breadcrumbs.some(b => b.id === item.id);
    const isFocused = focusedItem?.id === item.id;
    // Deviation count, resolved once and used in two places: bottom right while the
    // card is collapsed, and on the action row beside the edit controls once it
    // expands (owner request Dec 11 2026).
    const devCount = getDeviationPoints(resolveDeliveryForRecord(item)).length;
    const isSelected = selectedIds.has(item.id);
    return (
      <div
        key={item.id}
        className={`p-3 border-b transition-colors cursor-pointer ${
          isFocused ? 'bg-blue-50 dark:bg-blue-950 border-l-4 border-l-blue-500 text-slate-900 dark:text-slate-100' : 'bg-white text-slate-900 border-slate-200 hover:bg-slate-50 dark:bg-slate-900 dark:text-slate-100 dark:border-slate-700 dark:hover:bg-slate-800'
        }`}
      >
        <div className="flex items-start gap-2">
          <Checkbox
            checked={isSelected}
            onCheckedChange={checked => handleSelect(item.id, checked)}
            onClick={e => e.stopPropagation()}
            className="mt-1 flex-shrink-0"
          />
          <div className="flex-1 min-w-0">
            <div
              onClick={async () => {
                if (!isFocused && isCleaningMode && pendingCleanRef.current) {
                  await autoSavePendingClean();
                  setIsCleaningMode(false);
                  setCleanedPoints([]);
                  setUndoStack([]);
                } else if (isFocused && isCleaningMode && pendingCleanRef.current) {
                  // Deselecting — auto-save then clear
                  await autoSavePendingClean();
                  setIsCleaningMode(false);
                  setCleanedPoints([]);
                  setUndoStack([]);
                } else if (!isFocused) {
                  setIsCleaningMode(false);
                  setCleanedPoints([]);
                  setUndoStack([]);
                }
                setFocusedItem(isFocused ? null : item);
                if (inSheet) setSheetOpen(false);
              }}
            >
              <div className="flex items-center justify-between gap-2 mb-1">
                <span className="font-medium text-sm truncate">{getDriverName(item.driver_id)}</span>
                {isBreadcrumb && item.imported_from_delivery && !item.saved_to_route && (
                  <Badge className="text-xs flex-shrink-0 ml-auto bg-purple-100 text-purple-700 dark:bg-purple-900 dark:text-purple-200 border-0">↓ Imported</Badge>
                )}
                {isBreadcrumb && item.saved_to_route && (
                  <Badge className="text-xs flex-shrink-0 ml-auto bg-green-600 text-white border-0">✓ Saved</Badge>
                )}
                <Badge variant={isBreadcrumb ? 'secondary' : 'outline'} className={`text-xs flex-shrink-0 ${!item.saved_to_route && !item.imported_from_delivery ? 'ml-auto' : ''}`}>
                  {isBreadcrumb ? '🛤 BC' : '🗺 Poly'}
                </Badge>
              </div>
              <div className="text-xs text-slate-600 dark:text-slate-400 space-y-0.5">
                <div className="flex items-center justify-between gap-2">
                  <span>📅 {item.delivery_date ? format(new Date(item.delivery_date + 'T00:00:00'), 'MMM d, yyyy') : '—'}</span>
                  {isBreadcrumb && item.stop_order != null && <span className="text-slate-500 dark:text-slate-400">Stop #{item.stop_order} · {item.point_count || 0} pts</span>}
                  {!isBreadcrumb && item.stop_order != null && <span className="text-slate-500 dark:text-slate-400">Stop #{item.stop_order}</span>}
                </div>
                {!isBreadcrumb && (item.estimated_distance_km || item.estimated_duration_minutes) && (
                  <div className="flex items-center justify-between gap-2">
                    <span>🕒 {item.estimated_duration_minutes?.toFixed(0) || '?'} min</span>
                    <span className="text-slate-500 dark:text-slate-400">📏 {item.estimated_distance_km?.toFixed(2) || '?'} km</span>
                  </div>
                )}
                {isBreadcrumb && (() => {
                   // Breadcrumb trails are 1e7-encoded — use the breadcrumb decoder
                   // (with robust auto-detect + null-island filter), NOT the 1e5
                   // delivery decoder, or distances inflate 100x.
                   const pts = decodeBreadcrumbPolyline(item.encoded_polyline);
                   const distKm = calcPolylineDistanceKm(pts);
                  const distStr = distKm >= 1 ? `${distKm.toFixed(2)} km` : `${(distKm * 1000).toFixed(0)} m`;
                  const matchingDelivery = deliveries.find(d => d.driver_id === item.driver_id && d.delivery_date === item.delivery_date && d.stop_order === item.stop_order);
                  const activeMode = matchingDelivery?.transport_mode || item.transport_mode;
                  // OWNER SPEC (Nov 28 2026): an imported crumb (saved_to_route false +
                  // imported_from_delivery) is an UNSAVED change, so the row swaps the
                  // Edit pencil for the Save disk until it is written back to the route.
                  const needsImportSave = !!item.imported_from_delivery && item.saved_to_route === false;
                  return (
                    <>
                      <div className="flex items-center justify-between gap-1">
                        <span>{activeMode ? `${activeMode === 'cycling' ? '🚲' : activeMode === 'pedestrian' ? '🚶' : '🚗'} ${activeMode}` : ''}</span>
                        <span className="text-slate-500 dark:text-slate-400">📏 {distStr}</span>
                      </div>
                      {isFocused && (
                        <div className="flex items-center gap-1 mt-1.5 pt-1.5 border-t border-slate-100 dark:border-slate-700" onClick={e => e.stopPropagation()}>
                          {/* OWNER SPEC (Nov 28 2026): the selected-card row is state driven.
                              • Card selected, not editing  → Edit + Import only (no Save yet)
                              • Edit mode (cleaning)        → Undo, Save, Bulk delete (brush), point count
                              Save is meaningless before Edit is pressed, so it no longer
                              appears on a plain selection. */}
                          {!(isCleaningMode && focusedItem?.id === item.id) && !needsImportSave && (
                            <button
                              title="Edit crumb points manually"
                              onClick={e => { e.stopPropagation(); handleToggleCleaningMode(item); }}
                              className="p-1 rounded hover:bg-orange-100 dark:hover:bg-orange-900/40 text-orange-600 dark:text-orange-400 transition-colors"
                            >
                              <Pencil className="w-3.5 h-3.5" />
                            </button>
                          )}
                          {/* Undo — edit mode, only when there is something to undo */}
                          {isCleaningMode && focusedItem?.id === item.id && undoStack.length > 0 && (
                            <button
                              title={`Undo last removal (${undoStack.length} steps)`}
                              onClick={e => { e.stopPropagation(); handleUndo(); }}
                              className="p-1 rounded hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-400 transition-colors"
                            >
                              <Undo2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                          {/* OWNER REQUEST (Dec 9 2026): Save sits in the same slot as the
                              Import / Confirm Import buttons, at the right end of the action row,
                              instead of beside Edit, and the point count always trails it to the
                              right. The rightmost slot holds the primary action for the card's
                              current state. */}
                          {/* OWNER REQUEST (Dec 10 2026): an imported polyline that is
                              still unsaved keeps its Edit pencil, sitting immediately left
                              of Save on the right, so the imported points can be cleaned
                              before they are written back to the route. */}
                          {needsImportSave && (
                            <button
                              title="Edit crumb points manually"
                              onClick={e => { e.stopPropagation(); handleToggleCleaningMode(item); }}
                              className="p-1 rounded hover:bg-orange-100 dark:hover:bg-orange-900/40 text-orange-600 dark:text-orange-400 transition-colors"
                            >
                              <Pencil className="w-3.5 h-3.5" />
                            </button>
                          )}
            {/* Imported but not saved yet → Save, in the right-hand slot */}
                          {!(isCleaningMode && focusedItem?.id === item.id) && needsImportSave && (
                            <button
                              title="Save imported polyline to delivery"
                              onClick={e => { e.stopPropagation(); handleSaveCrumbToDelivery(item); }}
                              disabled={isSavingCrumb}
                              className="p-1 rounded bg-green-50 hover:bg-green-100 dark:bg-green-900/30 dark:hover:bg-green-900/40 text-green-700 dark:text-green-400 ring-1 ring-green-300 dark:ring-green-700 disabled:opacity-50 transition-colors"
                            >
                              {isSavingCrumb ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
                            </button>
                          )}
                          {/* Save — EDIT MODE ONLY, and not while the brush is armed.
                              Dec 9 2026: moved to the right-hand slot so it lands where the
                              Import / Confirm Import buttons sit. */}
                          {isCleaningMode && focusedItem?.id === item.id && !isBrushPickMode && (
                            <button
                              title="Save crumb polyline to delivery"
                              onClick={e => { e.stopPropagation(); handleSaveCrumbToDelivery(item); }}
                              disabled={isSavingCrumb}
                              className="p-1 rounded hover:bg-green-100 dark:hover:bg-green-900/40 text-green-700 dark:text-green-400 disabled:opacity-50 transition-colors"
                            >
                              {isSavingCrumb ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
                            </button>
                          )}
                          {/* Bulk delete (brush) — EDIT MODE ONLY, now to the RIGHT of
                              Save (owner request Dec 11 2026: "in edit mode I want the
                              bulk delete and save buttons swapped order"). */}
                          {isCleaningMode && focusedItem?.id === item.id && (
                            <button
                              title={isBrushPickMode ? 'Cancel brush — back to point edit' : 'Bulk delete: click map to remove points within 5 m'}
                              onClick={e => { e.stopPropagation(); handleToggleBrushMode(); }}
                              className={`p-1 rounded transition-colors ${isBrushPickMode ? 'bg-amber-200 text-amber-900 ring-1 ring-amber-500' : 'hover:bg-amber-100 dark:hover:bg-amber-900/40 text-amber-700'}`}
                            >
                              <Brush className="w-3.5 h-3.5" />
                            </button>
                          )}
                          {/* Point count — EDIT MODE ONLY. Owner request (Dec 9 2026):
                              always to the RIGHT of Save, so it trails the Save button. */}
                          {isCleaningMode && focusedItem?.id === item.id && (
                            <span className="text-xs text-orange-700 dark:text-orange-300 font-medium ml-1">
                              {cleanedPoints.length} pts
                            </span>
                          )}
                          {/* Import — only when NOT in cleaning mode */}
                          {!(isCleaningMode && focusedItem?.id === item.id) && !needsImportSave && (
                            pendingImportItem?.id === item.id ? (
                              <ImportConfirmInline
                                show
                                stopOrder={item.stop_order}
                                onConfirm={() => { handleImportDeliveryToCrumb(item); }}
                                onCancel={() => setPendingImportItem(null)}
                                isImporting={isImportingCrumb}
                              />
                            ) : (
                              <button
                                title="Import Delivery polyline → Breadcrumb"
                                onClick={e => { e.stopPropagation(); setPendingImportItem(item); }}
                                disabled={isImportingCrumb}
                                className="p-1 rounded hover:bg-purple-100 dark:hover:bg-purple-900/40 text-purple-700 dark:text-purple-400 disabled:opacity-50 transition-colors"
                              >
                                {isImportingCrumb ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
                              </button>
                            )
                          )}
                          {item.stop_order === -1 && (
                            snapPreview?.itemId === item.id ? (
                              // Preview mode — show Accept (✓) and Cancel (✗)
                              <>
                                <span className="text-xs text-cyan-700 dark:text-cyan-300 font-medium mr-0.5">{snapPreview.pointCount}pts</span>
                                <button
                                  title="Accept snapped route & save"
                                  onClick={e => { e.stopPropagation(); handleSnapAccept(); }}
                                  disabled={snapPreview.isSaving}
                                  className="p-1 rounded bg-green-100 hover:bg-green-200 text-green-700 dark:text-green-400 disabled:opacity-50 transition-colors ml-auto"
                                >
                                  {snapPreview.isSaving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
                                </button>
                                <button
                                  title="Cancel — discard preview"
                                  onClick={e => { e.stopPropagation(); handleSnapCancel(); }}
                                  disabled={snapPreview.isSaving}
                                  className="p-1 rounded bg-red-100 hover:bg-red-200 text-red-700 disabled:opacity-50 transition-colors"
                                >
                                  <X className="w-3.5 h-3.5" />
                                </button>
                              </>
                            ) : snapAnalysis?.item?.id === item.id ? (
                              // Analysis shown — confirm regeneration (✓) or cancel (✗) BEFORE any API calls
                              <>
                                <button
                                  title="Confirm — regenerate missing segments via HERE API"
                                  onClick={e => { e.stopPropagation(); handleSnapConfirmed(); }}
                                  disabled={isSnappingMaster}
                                  className="p-1 rounded bg-green-100 hover:bg-green-200 text-green-700 dark:bg-green-900 dark:hover:bg-green-800 dark:text-green-300 disabled:opacity-50 transition-colors ml-auto"
                                >
                                  {isSnappingMaster ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
                                </button>
                                <button
                                  title="Cancel — discard analysis"
                                  onClick={e => { e.stopPropagation(); setSnapAnalysis(null); }}
                                  disabled={isSnappingMaster}
                                  className="p-1 rounded bg-red-100 hover:bg-red-200 text-red-700 dark:bg-red-900 dark:hover:bg-red-800 dark:text-red-300 disabled:opacity-50 transition-colors"
                                >
                                  <X className="w-3.5 h-3.5" />
                                </button>
                              </>
                            ) : (
                              // Normal — magnet + scissors, master timeline only
                              <>
                                <button
                                  title="Analyze gaps & snap master timeline to roads (HERE API)"
                                  onClick={e => { e.stopPropagation(); handleSnapAnalyze(item); }}
                                  disabled={isAnalyzing || isSnappingMaster || !!snapPreview || !!snapAnalysis}
                                  className="p-1 rounded hover:bg-cyan-100 text-cyan-700 disabled:opacity-50 transition-colors ml-auto"
                                >
                                  {isAnalyzing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Magnet className="w-3.5 h-3.5" />}
                                </button>
                                <button
                                  title="TEST: snap the whole master trace in ONE HERE /v8/import call"
                                  onClick={e => { e.stopPropagation(); handleImportSnapTest(item); }}
                                  className="p-1 rounded hover:bg-purple-100 dark:hover:bg-purple-900/40 text-purple-700 transition-colors"
                                >
                                  <Zap className="w-3.5 h-3.5" />
                                </button>
                                <button
                                  title="Resegment all stops from master breadcrumb timeline"
                                  onClick={e => { e.stopPropagation(); handleResegment(item); }}
                                  disabled={isResegmenting || !!snapPreview || !!snapAnalysis}
                                  className="p-1 rounded hover:bg-orange-100 dark:hover:bg-orange-900/40 text-orange-600 disabled:opacity-50 transition-colors"
                                >
                                  {isResegmenting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Scissors className="w-3.5 h-3.5" />}
                                </button>
                              </>
                            )
                          )}
                          {devCount > 0 && (
                            <span className="ml-auto inline-flex items-center gap-1 text-xs font-medium text-orange-600 dark:text-orange-400">
                              <span className="inline-block w-2 h-2 rounded-full bg-orange-500 ring-1 ring-white dark:ring-slate-900" />
                              Dev: {devCount}
                            </span>
                          )}
                        </div>
                      )}
                    </>
                  );
                })()}
                {/* Bottom-right while collapsed. A breadcrumb card grows an action
                    row when it expands, so the count moves up there instead of
                    sitting under the edit controls. */}
                {devCount > 0 && !(isBreadcrumb && isFocused) && (
                  <div className="flex justify-end">
                    <span className="inline-flex items-center gap-1 text-xs font-medium text-orange-600 dark:text-orange-400">
                      <span className="inline-block w-2 h-2 rounded-full bg-orange-500 ring-1 ring-white dark:ring-slate-900" />
                      Dev: {devCount}
                    </span>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  };

  // ── Combined stop card renderer ───────────────────────────────────────────
  const renderCombinedStopCard = (group, inSheet = false) => {
    const { key, delivery, breadcrumb, driver_id, delivery_date, stop_order } = group;
    const isFocused = focusedGroup?.key === key;
    const crumb = breadcrumb;
    // Same rule as the breadcrumb card: collapsed = bottom right, expanded = on
    // the action row with the edit controls (owner request Dec 11 2026).
    const devCount = getDeviationPoints(delivery || resolveDeliveryForRecord(crumb)).length;
    const isCrumbFocused = isFocused && crumb; // breadcrumb editing context
    const isEditingCrumb = isCleaningMode && crumb && focusedItem?.id === crumb.id;

    const handleClick = async () => {
      if (isFocused) {
        // Deselect — auto-save pending clean first
        if (isEditingCrumb && pendingCleanRef.current) {
          await autoSavePendingClean();
          setIsCleaningMode(false);
          setCleanedPoints([]);
          setUndoStack([]);
        }
        setFocusedGroup(null);
        setFocusedItem(null);
        return;
      }
      if (isCleaningMode && pendingCleanRef.current) {
        await autoSavePendingClean();
        setIsCleaningMode(false);
        setCleanedPoints([]);
        setUndoStack([]);
      }
      setFocusedGroup(group);
      setFocusedItem(crumb || delivery || null);
      if (inSheet) setSheetOpen(false);
    };

    const hasPoly = !!delivery?.encoded_polyline;
    const hasCrumb = !!crumb?.encoded_polyline;
    const crumbPts = crumb ? (isEditingCrumb ? cleanedPoints : decodeBreadcrumbPolyline(crumb.encoded_polyline)) : [];
    const crumbDistKm = calcPolylineDistanceKm(crumbPts);
    const crumbDistStr = crumbDistKm >= 1 ? `${crumbDistKm.toFixed(2)} km` : `${(crumbDistKm * 1000).toFixed(0)} m`;

    return (
      <div
        key={key}
        className={`p-3 border-b transition-colors cursor-pointer ${
          isFocused ? 'bg-blue-50 dark:bg-blue-950 border-l-4 border-l-blue-500 text-slate-900 dark:text-slate-100' : 'bg-white text-slate-900 border-slate-200 hover:bg-slate-50 dark:bg-slate-900 dark:text-slate-100 dark:border-slate-700 dark:hover:bg-slate-800'
        }`}
      >
        <div onClick={handleClick}>
          <div className="flex items-center justify-between gap-2 mb-1">
            <span className="font-medium text-sm truncate">{getDriverName(driver_id)}</span>
            <div className="flex items-center gap-1 flex-shrink-0">
              {hasPoly && <Badge variant="outline" className="text-xs py-0 px-1.5">🗺 Poly</Badge>}
              {hasCrumb && (
                <Badge variant="secondary" className={`text-xs py-0 px-1.5 ${crumb.saved_to_route ? 'bg-green-600 text-white' : crumb.imported_from_delivery ? 'bg-purple-600 text-white' : ''}`}>
                  {crumb.saved_to_route ? '✓ BC' : crumb.imported_from_delivery ? '↓ BC' : '🛤 BC'}
                </Badge>
              )}
            </div>
          </div>
          <div className="text-xs text-slate-600 dark:text-slate-400 space-y-0.5">
            <div className="flex items-center justify-between gap-2">
              <span>📅 {delivery_date ? format(new Date(delivery_date + 'T00:00:00'), 'MMM d, yyyy') : '—'}</span>
              {stop_order != null && <span className="text-slate-500 dark:text-slate-400">Stop #{stop_order}</span>}
            </div>
            {hasPoly && delivery && (delivery.estimated_distance_km || delivery.estimated_duration_minutes) && (
              <div className="flex items-center justify-between gap-2 text-blue-700 dark:text-blue-300">
                <span>🕒 {delivery.estimated_duration_minutes?.toFixed(0) || '?'} min</span>
                <span>📏 {delivery.estimated_distance_km?.toFixed(2) || '?'} km (planned)</span>
              </div>
            )}
            {hasCrumb && (
              <div className="flex items-center justify-between gap-2 text-green-700">
                <span>{(() => { const m = delivery?.transport_mode || crumb.transport_mode; return m ? `${m === 'cycling' ? '🚲' : m === 'pedestrian' ? '🚶' : '🚗'} ${m}` : '🛤 Crumb'; })()}</span>
                <span>📏 {crumbDistStr} · {isEditingCrumb ? cleanedPoints.length : (crumb.point_count || 0)} pts</span>
              </div>
            )}
            {/* A crumb-only group borrows the points from the Delivery it was
                sliced from. Collapsed = bottom right, expanded = action row. */}
            {devCount > 0 && !isFocused && (
              <div className="flex justify-end">
                <span className="inline-flex items-center gap-1 text-xs font-medium text-orange-600 dark:text-orange-400">
                  <span className="inline-block w-2 h-2 rounded-full bg-orange-500 ring-1 ring-white dark:ring-slate-900" />
                  Dev: {devCount}
                </span>
              </div>
            )}
          </div>
        </div>

        {/* Breadcrumb editing buttons — only when this group is focused and has a crumb */}
        {isFocused && crumb && (
          <div className="flex items-center gap-1 mt-1.5 pt-1.5 border-t border-slate-100 dark:border-slate-700" onClick={e => e.stopPropagation()}>
            {/* Same state-driven row as the selected card.
                Selected → Edit + Import. Edit mode → Undo, Save, Bulk delete (brush),
                then the point count trailing Save (Dec 9 2026). */}
            {!isEditingCrumb && !(crumb.imported_from_delivery && crumb.saved_to_route === false) && (
              <button title="Edit crumb points manually" onClick={e => { e.stopPropagation(); handleToggleCleaningMode(crumb); setFocusedGroup(group); }} className="p-1 rounded hover:bg-orange-100 dark:hover:bg-orange-900/40 text-orange-600 dark:text-orange-400 transition-colors">
                <Pencil className="w-3.5 h-3.5" />
              </button>
            )}
            {/* Undo — edit mode, only when there is something to undo */}
            {isEditingCrumb && undoStack.length > 0 && (
              <button title={`Undo (${undoStack.length} steps)`} onClick={e => { e.stopPropagation(); handleUndo(); }} className="p-1 rounded hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-400 transition-colors">
                <Undo2 className="w-3.5 h-3.5" />
              </button>
            )}
            {/* OWNER REQUEST (Dec 9 2026): Save moved into the Import / Confirm Import
                slot at the right end of the action row — same treatment as the
                breadcrumb card above. */}
            {/* OWNER REQUEST (Dec 10 2026): keep Edit beside Save while an imported
                polyline is still unsaved — same as the breadcrumb card above. */}
            {crumb.imported_from_delivery && crumb.saved_to_route === false && (
              <button title="Edit crumb points manually" onClick={e => { e.stopPropagation(); handleToggleCleaningMode(crumb); setFocusedGroup(group); }} className="p-1 rounded hover:bg-orange-100 dark:hover:bg-orange-900/40 text-orange-600 dark:text-orange-400 transition-colors">
                <Pencil className="w-3.5 h-3.5" />
              </button>
            )}
            {/* Imported but not saved yet → Save, in the right-hand slot */}
            {!isEditingCrumb && crumb.imported_from_delivery && crumb.saved_to_route === false && (
              <button title="Save imported polyline to delivery" onClick={e => { e.stopPropagation(); handleSaveCrumbToDelivery(crumb); }} disabled={isSavingCrumb} className="p-1 rounded bg-green-50 hover:bg-green-100 dark:bg-green-900/30 dark:hover:bg-green-900/40 text-green-700 dark:text-green-400 ring-1 ring-green-300 dark:ring-green-700 disabled:opacity-50 transition-colors">
                {isSavingCrumb ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
              </button>
            )}
            {isEditingCrumb && (
              <button title="Save crumb polyline to delivery" onClick={e => { e.stopPropagation(); handleSaveCrumbToDelivery(crumb); }} disabled={isSavingCrumb} className="p-1 rounded hover:bg-green-100 dark:hover:bg-green-900/40 text-green-700 dark:text-green-400 disabled:opacity-50 transition-colors">
                {isSavingCrumb ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
              </button>
            )}
            {/* Bulk delete (brush) — now to the RIGHT of Save, matching the
                breadcrumb card (owner request Dec 11 2026). */}
            {isEditingCrumb && (
              <button
                title={isBrushPickMode ? 'Cancel brush' : 'Bulk delete: click map to remove nearby points'}
                onClick={e => { e.stopPropagation(); handleToggleBrushMode(); }}
                className={`p-1 rounded transition-colors ${isBrushPickMode ? 'bg-amber-200 text-amber-900 ring-1 ring-amber-500' : 'hover:bg-amber-100 dark:hover:bg-amber-900/40 text-amber-700'}`}
              >
                <Brush className="w-3.5 h-3.5" />
              </button>
            )}
            {/* Point count — edit mode only, always last in the row
                (owner request Dec 9 2026; trails the brush since the Dec 11
                swap put Save ahead of bulk delete). */}
            {isEditingCrumb && (
              <span className="text-xs text-orange-700 dark:text-orange-300 font-medium ml-1">{cleanedPoints.length} pts</span>
            )}
            {!isEditingCrumb && !(crumb.imported_from_delivery && crumb.saved_to_route === false) && (
              pendingImportItem?.id === crumb.id ? (
                <ImportConfirmInline
                  show
                  stopOrder={crumb.stop_order}
                  onConfirm={() => { handleImportDeliveryToCrumb(crumb); }}
                  onCancel={() => setPendingImportItem(null)}
                  isImporting={isImportingCrumb}
                />
              ) : (
                <button title="Import Delivery polyline → Breadcrumb" onClick={e => { e.stopPropagation(); setPendingImportItem(crumb); }} disabled={isImportingCrumb} className="p-1 rounded hover:bg-purple-100 dark:hover:bg-purple-900/40 text-purple-700 dark:text-purple-400 disabled:opacity-50 transition-colors">
                  {isImportingCrumb ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
                </button>
              )
            )}
            {crumb.stop_order === -1 && (
              snapPreview?.itemId === crumb.id ? (
                <>
                  <span className="text-xs text-cyan-700 dark:text-cyan-300 font-medium mr-0.5">{snapPreview.pointCount}pts</span>
                  <button title="Accept snapped route & save" onClick={e => { e.stopPropagation(); handleSnapAccept(); }} disabled={snapPreview.isSaving} className="p-1 rounded bg-green-100 hover:bg-green-200 text-green-700 dark:text-green-400 disabled:opacity-50 transition-colors ml-auto">
                    {snapPreview.isSaving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
                  </button>
                  <button title="Cancel preview" onClick={e => { e.stopPropagation(); handleSnapCancel(); }} disabled={snapPreview.isSaving} className="p-1 rounded bg-red-100 hover:bg-red-200 text-red-700 disabled:opacity-50 transition-colors">
                    <X className="w-3.5 h-3.5" />
                  </button>
                </>
              ) : snapAnalysis?.item?.id === crumb.id ? (
                <>
                  <button title="Confirm — regenerate missing segments via HERE API" onClick={e => { e.stopPropagation(); handleSnapConfirmed(); }} disabled={isSnappingMaster} className="p-1 rounded bg-green-100 hover:bg-green-200 text-green-700 dark:bg-green-900 dark:hover:bg-green-800 dark:text-green-300 disabled:opacity-50 transition-colors ml-auto">
                    {isSnappingMaster ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
                  </button>
                  <button title="Cancel — discard analysis" onClick={e => { e.stopPropagation(); setSnapAnalysis(null); }} disabled={isSnappingMaster} className="p-1 rounded bg-red-100 hover:bg-red-200 text-red-700 dark:bg-red-900 dark:hover:bg-red-800 dark:text-red-300 disabled:opacity-50 transition-colors">
                    <X className="w-3.5 h-3.5" />
                  </button>
                </>
              ) : (
                <>
                  <button title="Analyze gaps & snap master timeline" onClick={e => { e.stopPropagation(); handleSnapAnalyze(crumb); }} disabled={isAnalyzing || isSnappingMaster || !!snapPreview || !!snapAnalysis} className="p-1 rounded hover:bg-cyan-100 text-cyan-700 disabled:opacity-50 transition-colors ml-auto">
                    {isAnalyzing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Magnet className="w-3.5 h-3.5" />}
                  </button>
                  <button title="Resegment all stops from master breadcrumb" onClick={e => { e.stopPropagation(); handleResegment(crumb); }} disabled={isResegmenting || !!snapPreview || !!snapAnalysis} className="p-1 rounded hover:bg-orange-100 dark:hover:bg-orange-900/40 text-orange-600 disabled:opacity-50 transition-colors">
                    {isResegmenting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Scissors className="w-3.5 h-3.5" />}
                  </button>
                </>
              )
            )}
            {devCount > 0 && (
              <span className="ml-auto inline-flex items-center gap-1 text-xs font-medium text-orange-600 dark:text-orange-400">
                <span className="inline-block w-2 h-2 rounded-full bg-orange-500 ring-1 ring-white dark:ring-slate-900" />
                Dev: {devCount}
              </span>
            )}
          </div>
        )}

        {/* Import button — Combined Overlay: stop has a Delivery polyline but no
            breadcrumb record. Creates a breadcrumb (or fills an existing 0-crumb one). */}
        {isFocused && !crumb && hasPoly && (
          <div className="flex items-center gap-1 mt-1.5 pt-1.5 border-t border-slate-100 dark:border-slate-700" onClick={e => e.stopPropagation()}>
            {pendingImportItem?.id === delivery?.id ? (
              <ImportConfirmInline
                show
                stopOrder={stop_order}
                onConfirm={() => { handleImportDeliveryToNewCrumb(group); }}
                onCancel={() => setPendingImportItem(null)}
                isImporting={isImportingCrumb}
              />
            ) : (
              <button
                title="Import Delivery polyline → Breadcrumb"
                onClick={e => { e.stopPropagation(); setPendingImportItem(delivery); }}
                disabled={isImportingCrumb}
                className="p-1 rounded hover:bg-purple-100 dark:hover:bg-purple-900 text-purple-700 dark:text-purple-300 disabled:opacity-50 transition-colors"
              >
                {isImportingCrumb ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
              </button>
            )}
            {devCount > 0 && (
              <span className="ml-auto inline-flex items-center gap-1 text-xs font-medium text-orange-600 dark:text-orange-400">
                <span className="inline-block w-2 h-2 rounded-full bg-orange-500 ring-1 ring-white dark:ring-slate-900" />
                Dev: {devCount}
              </span>
            )}
          </div>
        )}
      </div>
    );
  };

// Segmented control (owner report Nov 8 2026). The active segment used the
// 'default' Button variant, which resolves to a near-white primary surface in
// dark mode — the selected "Delivery Polylines" / "Online" segment rendered as
// a blank white box with invisible text. Both states are explicit now.
const SEG_ACTIVE = 'bg-white text-slate-900 shadow-sm hover:bg-white dark:bg-slate-600 dark:text-white dark:hover:bg-slate-600';
const SEG_IDLE = 'text-slate-600 hover:bg-white/60 dark:text-slate-300 dark:hover:bg-slate-700/60';
// Native date fields keep the UA's white widget in dark mode (owner report
// Nov 8 2026) — the surface and the text are pinned per theme here.
const DATE_INPUT_CLS = 'bg-white text-slate-900 border-slate-300 dark:bg-slate-800 dark:text-slate-100 dark:border-slate-600';
  // ── Controls bar (shared desktop + sheet) ─────────────────────────────────
  const renderControls = () => (
    <div className="space-y-3">
      {/* View mode */}
      <div className="flex gap-1 bg-slate-100 dark:bg-slate-800 p-1 rounded-lg">
        {VIEW_MODES.map(m => (
          <Button
            key={m.id}
            variant="ghost"
            size="sm"
            onClick={() => setViewMode(m.id)}
            className={`flex-1 h-8 text-xs ${viewMode === m.id ? SEG_ACTIVE : SEG_IDLE}`}
          >
            {m.id === 'combined' && <Layers className="w-3 h-3 mr-1" />}
            {m.label}
          </Button>
        ))}
      </div>
      {/* Data source */}
      <div className="flex gap-1 bg-slate-100 dark:bg-slate-800 p-1 rounded-lg">
        <Button variant="ghost" size="sm" onClick={() => setDataSource('online')} className={`flex-1 h-8 ${dataSource === 'online' ? SEG_ACTIVE : SEG_IDLE}`}>Online</Button>
        <Button variant="ghost" size="sm" onClick={() => setDataSource('offline')} className={`flex-1 h-8 ${dataSource === 'offline' ? SEG_ACTIVE : SEG_IDLE}`}>Offline</Button>
      </div>
      {/* Driver filter */}
      <Select value={driverFilter} onValueChange={setDriverFilter}>
        <SelectTrigger className="w-full"><SelectValue placeholder="All Drivers" /></SelectTrigger>
        <SelectContent>
          <SelectItem value="all">All Drivers</SelectItem>
          {availableDrivers.map(d => <SelectItem key={d.id} value={d.id}>{d.name}</SelectItem>)}
        </SelectContent>
      </Select>
      {/* Date range filter */}
      <div className="flex flex-col gap-1.5">
        <label className="text-xs text-slate-500 dark:text-slate-400 font-medium">From date</label>
        <Input type="date" value={dateFrom} onChange={e => handleDateFromChange(e.target.value)} className={`w-full ${DATE_INPUT_CLS}`} />
        <label className="text-xs text-slate-500 dark:text-slate-400 font-medium">To date</label>
        <Input type="date" value={dateTo} onChange={e => handleDateToChange(e.target.value)} className={`w-full ${DATE_INPUT_CLS}`} />
      </div>
      {(driverFilter !== 'all' || dateFrom || dateTo) && (
        <Button variant="outline" size="sm" className="w-full" onClick={() => { setDriverFilter('all'); setDateFrom(''); setDateTo(''); }}>Clear Filters</Button>
      )}
    </div>
  );

  // ═════════════════════════════════════════════════════════════════════════
  // Sep 14 2026 fix: TabsContent (parent) is now an explicit flex column with
  // a real height (calc(100vh - 220px) on mobile/desktop). "h-full" (height:
  // 100%) silently failed to fill that box because the parent wasn't a flex
  // container — a plain block parent's height doesn't propagate to a
  // percentage-height child the way flex-grow does here. flex-1 + min-h-0
  // matches the same pattern already used successfully by every descendant
  // below (CardContent, the map/list row, the map div all use flex-1
  // min-h-0) — this was the one broken link at the top of that chain, which
  // is why the whole card rendered short with dead space above and below it.
  return (
    <Card className="flex-1 flex flex-col min-h-0">
      <CardHeader className="flex-shrink-0">
        <CardTitle className="flex items-center justify-between flex-wrap gap-2">
          <div className="flex items-center gap-2 flex-wrap">
            <MapPin className="w-5 h-5" />
            <span>Route Viewer</span>
            <Badge variant="outline">{viewMode === 'combined' ? `${combinedStopGroups.length} stops` : activeItems.length + ' records'}</Badge>
            {viewMode === 'combined' && <Badge className="bg-amber-100 !text-amber-800 border-0 dark:bg-amber-900/40 dark:!text-amber-200">Combined Mode</Badge>}
            {/* OWNER REQUEST (Dec 30 2026): driving and cycling stops with their
                own km and the overall route total, beside the stop count. */}
            {routeTotals.drivingStops + routeTotals.cyclingStops > 0 && (
              <div className="flex items-center gap-1.5 flex-wrap text-[11px] md:text-xs font-medium">
                <span className="inline-flex items-center gap-1 rounded-full border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 px-2 py-0.5 text-slate-700 dark:text-slate-200">
                  <Car className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
                  {routeTotals.drivingStops} driving · {routeTotals.drivingKm.toFixed(1)} km
                </span>
                <span className="inline-flex items-center gap-1 rounded-full border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 px-2 py-0.5 text-slate-700 dark:text-slate-200">
                  <Bike className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                  {routeTotals.cyclingStops} cycling · {routeTotals.cyclingKm.toFixed(1)} km
                </span>
                <span className="inline-flex items-center gap-1 rounded-full border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 px-2 py-0.5 font-semibold text-slate-900 dark:text-slate-100">
                  Total {routeTotals.totalKm.toFixed(1)} km
                </span>
              </div>
            )}
          </div>
          <div className="flex gap-2 flex-wrap">
            <Button variant="outline" size="sm" onClick={loadData} disabled={isLoading} className="gap-2">
              <RefreshCw className={`w-4 h-4 ${isLoading ? 'animate-spin' : ''}`} />
              Refresh
            </Button>
            {selectedIds.size > 0 && (
              <Button variant="destructive" size="sm" onClick={handleDeleteSelected} disabled={isDeleting} className="gap-2">
                <Trash2 className="w-4 h-4" />
                {isDeleting ? 'Deleting…' : `Delete (${selectedIds.size})`}
              </Button>
            )}
          </div>
        </CardTitle>
      </CardHeader>

      <CardContent className="flex-1 flex flex-col min-h-0 gap-3">
        {/* Snap gap analysis dialog — fixed overlay, lives here for simplicity */}
        {snapAnalysis && (
          <SnapAnalysisDialog
            analysis={snapAnalysis}
            isSnapping={isSnappingMaster}
            isAnalyzing={isAnalyzing}
            onCancel={() => setSnapAnalysis(null)}
            onRefresh={() => handleSnapAnalyze(snapAnalysis.item)}
          />
        )}

        {/* Resegment stops dialog — pick which stops to re-clip from the master trail */}
        {resegmentDialog && (
          <ResegmentStopsDialog
            masterItem={resegmentDialog.item}
            deliveries={deliveries}
            breadcrumbs={breadcrumbs}
            isResegmenting={isResegmenting}
            onConfirm={handleResegmentConfirmed}
            onCancel={() => setResegmentDialog(null)}
          />
        )}

        {/* Progress */}
        {(isDeleting) && opProgress.total > 0 && (
          <div className="flex items-center gap-2 p-3 bg-slate-50 dark:bg-slate-800 border rounded text-sm text-slate-700 dark:text-slate-300">
            <Loader2 className="w-4 h-4 animate-spin" />
            {opProgress.label} {opProgress.processed}/{opProgress.total}
          </div>
        )}

        {isLoading ? (
          <div className="flex-1 flex justify-center items-center">
            <Loader2 className="w-8 h-8 animate-spin text-emerald-500" />
            <span className="ml-3 text-slate-600 dark:text-slate-400">Loading route data…</span>
          </div>
        ) : (
          <div className="flex flex-col gap-3 flex-1 min-h-0">
            {/* Mobile controls */}
            <div className="flex gap-2 md:hidden">
              <Sheet open={controlsOpen} onOpenChange={setControlsOpen}>
                <SheetTrigger asChild>
                  <Button variant="outline" size="sm" className="gap-2">
                    <Filter className="w-4 h-4" /> Controls
                  </Button>
                </SheetTrigger>
                <SheetContent side="bottom" className="h-[85vh] overflow-y-auto">
                  <SheetHeader><SheetTitle>Route Controls</SheetTitle></SheetHeader>
                  <div className="pt-4">{renderControls()}</div>
                </SheetContent>
              </Sheet>
              <Sheet open={sheetOpen} onOpenChange={setSheetOpen}>
                <SheetTrigger asChild>
                  <Button variant="outline" size="sm" className="gap-2">
                    <ChevronDown className="w-4 h-4" /> {viewMode === 'combined' ? `Stops (${combinedStopGroups.length})` : `Records (${activeItems.length})`}
                  </Button>
                </SheetTrigger>
                <SheetContent side="bottom" className="h-[80vh] p-0">
                  <SheetHeader className="p-4 pb-2 border-b">
                    <div className="flex items-center gap-3">
                      <Checkbox checked={isAllSelected} onCheckedChange={handleSelectAll} className={isSomeSelected ? 'data-[state=checked]:bg-slate-500' : ''} />
                      <SheetTitle>Records ({activeItems.length})</SheetTitle>
                    </div>
                  </SheetHeader>
                  <div className="h-[calc(80vh-73px)] overflow-y-auto">
                    {viewMode === 'combined'
                      ? combinedStopGroups.slice(0, visibleCount).map(g => renderCombinedStopCard(g, true))
                      : activeItems.slice(0, visibleCount).map(item => renderListItem(item, true))
                    }
                  </div>
                </SheetContent>
              </Sheet>
            </div>

            {/* Desktop controls */}
            <div className="hidden md:flex gap-3 items-start flex-wrap">
              {/* View mode */}
              <div className="flex gap-1 bg-slate-100 dark:bg-slate-800 p-1 rounded-lg">
                {VIEW_MODES.map(m => (
                  <Button key={m.id} variant="ghost" size="sm" onClick={() => setViewMode(m.id)} className={`h-8 text-xs gap-1 ${viewMode === m.id ? SEG_ACTIVE : SEG_IDLE}`}>
                    {m.id === 'combined' && <Layers className="w-3 h-3" />}
                    {m.label}
                  </Button>
                ))}
              </div>
              {/* Data source */}
              <div className="flex gap-1 bg-slate-100 dark:bg-slate-800 p-1 rounded-lg">
                <Button variant="ghost" size="sm" onClick={() => setDataSource('online')} className={`h-8 ${dataSource === 'online' ? SEG_ACTIVE : SEG_IDLE}`}>Online</Button>
                <Button variant="ghost" size="sm" onClick={() => setDataSource('offline')} className={`h-8 ${dataSource === 'offline' ? SEG_ACTIVE : SEG_IDLE}`}>Offline</Button>
              </div>
              {/* Driver filter */}
              <Select value={driverFilter} onValueChange={setDriverFilter}>
                <SelectTrigger className="w-44"><SelectValue placeholder="All Drivers" /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All Drivers</SelectItem>
                  {availableDrivers.map(d => <SelectItem key={d.id} value={d.id}>{d.name}</SelectItem>)}
                </SelectContent>
              </Select>
              {/* Date range filter */}
              <div className="flex items-center gap-1.5">
                <span className="text-xs text-slate-500 dark:text-slate-400 whitespace-nowrap">From</span>
                <Input type="date" value={dateFrom} onChange={e => handleDateFromChange(e.target.value)} className={`w-36 ${DATE_INPUT_CLS}`} />
                <span className="text-xs text-slate-500 dark:text-slate-400 whitespace-nowrap">To</span>
                <Input type="date" value={dateTo} onChange={e => handleDateToChange(e.target.value)} className={`w-36 ${DATE_INPUT_CLS}`} />
              </div>
              {(driverFilter !== 'all' || dateFrom || dateTo) && (
                <Button variant="outline" size="sm" onClick={() => { setDriverFilter('all'); setDateFrom(''); setDateTo(''); }}>Clear Filters</Button>
              )}
            </div>

            {/* Brush pick mode banner */}
            {isBrushPickMode && (
              <div className="flex items-center gap-2 px-3 py-2 bg-amber-50 dark:bg-amber-950 border border-amber-300 rounded-lg text-sm text-amber-800">
                <Brush className="w-4 h-4 flex-shrink-0" />
                <span><strong>Brush active</strong> — click any dot on the route to remove that dot and all consecutive points within 25 m of it. Click the Brush button again to exit.</span>
              </div>
            )}

            {/* Main content: list + map */}
            <div className="flex flex-col md:flex-row gap-3 flex-1 min-h-0">
              {/* List — desktop only */}
              <div className="hidden md:flex md:w-72 xl:w-80 flex-col border rounded-lg overflow-hidden flex-shrink-0 min-h-0">
                <div className="bg-slate-100 dark:bg-slate-800 px-3 py-2 border-b flex items-center gap-2 flex-shrink-0">
                  <Checkbox
                    checked={isAllSelected}
                    onCheckedChange={handleSelectAll}
                    className={isSomeSelected ? 'data-[state=checked]:bg-slate-500' : ''}
                  />
                  <span className="font-semibold text-sm text-slate-700 dark:text-slate-300 truncate">
                    {viewMode === 'combined'
                      ? `${combinedStopGroups.length} stop${combinedStopGroups.length !== 1 ? 's' : ''}`
                      : `${unsavedItems.length} record${unsavedItems.length !== 1 ? 's' : ''}`}
                  </span>
                  {isAppOwner(currentUser) && fewCrumbItems.length > 0 && (
                    <label className="ml-auto flex items-center gap-1.5 cursor-pointer flex-shrink-0">
                      <Checkbox
                        checked={allFewCrumbsSelected}
                        onCheckedChange={handleSelectFewCrumbs}
                        className="border-amber-400 data-[state=checked]:bg-amber-500 data-[state=checked]:border-amber-500"
                      />
                      <span className="text-xs text-amber-700 dark:text-amber-400 font-medium whitespace-nowrap">&lt; 5 crumbs ({fewCrumbItems.length})</span>
                    </label>
                  )}
                </div>
                <div className="flex-1 overflow-y-auto" onScroll={handleListScroll} ref={listRef}>
                  {viewMode === 'combined' ? (
                    combinedStopGroups.length === 0
                      ? <div className="p-6 text-center text-slate-400 dark:text-slate-400 text-sm">No records found</div>
                      : combinedStopGroups.slice(0, visibleCount).map(g => renderCombinedStopCard(g))
                  ) : (
                    activeItems.length === 0
                      ? <div className="p-6 text-center text-slate-400 dark:text-slate-400 text-sm">No records found</div>
                      : activeItems.slice(0, visibleCount).map(item => renderListItem(item))
                  )}
                  {viewMode === 'combined'
                    ? visibleCount < combinedStopGroups.length && (
                        <div className="p-3 text-center text-xs text-slate-400 dark:text-slate-400">Scroll for more ({combinedStopGroups.length - visibleCount} remaining)</div>
                      )
                    : visibleCount < activeItems.length && (
                        <div className="p-3 text-center text-xs text-slate-400 dark:text-slate-400">Scroll for more ({activeItems.length - visibleCount} remaining)</div>
                      )
                  }
                </div>
              </div>

              {/* Map */}
              <div className={`polyline-viewer-map flex-1 border rounded-lg overflow-hidden min-h-[380px] md:min-h-0 ${isBrushPickMode ? 'is-brush-mode ring-2 ring-amber-400' : ''}`}>
                {mapSegments.length > 0 ? (
                  <MapContainer
                    center={mapSegments[0]?.coords?.[0] || [53.5, -113.5]}
                    zoom={13}
                    maxZoom={18}
                    zoomDelta={0.5}
                    style={{ height: '100%', width: '100%' }}
                    key={`map-${viewMode}-${mapSegments.map(s => s.id).join('-')}-${tileKey}`}
                    doubleClickZoom={false}
                  >
                    {tileLayerUrl && (
                      <CachedTileLayer
                        key={`here-${tileKey}`}
                        url={tileLayerUrl}
                        attribution='&copy; <a href="https://www.here.com/">HERE</a>'
                        tileSize={512}
                        zoomOffset={-1}
                        // OWNER REPORT (Nov 28 2026): the editor burned 3,063 tiles
                        // at z17.8 on a 2048px desktop screen because it had NO native
                        // zoom cap — it pulled a whole HERE z18 level the dashboard
                        // never requests (the dashboard upscales z17). Capping native
                        // zoom at 17 upscales cached z17 tiles instead of buying z18,
                        // which is ~4x fewer tiles per level and reuses driver-cached
                        // tiles. Matches the dashboard's maxNativeZoom.
                        maxNativeZoom={17}
                        updateWhenZooming={false}
                        keepBuffer={1}
                      />
                    )}
                    {/* Tile spend on the breadcrumb editor (owner request Nov 27 2026) */}
                    <HereTileUsageTracker mapStyle="explore" apiKeyReady={!!tileLayerUrl} surface="breadcrumb_editor" />

                    {mapSegments.map((seg) => {
                      const isActiveCleaning = isCleaningMode && focusedItem?.id === seg.item.id && seg.isBreadcrumb;
                      const displayCoords = isActiveCleaning ? cleanedPoints : seg.coords;
                      const first = displayCoords[0];
                      const last  = displayCoords[displayCoords.length - 1];
                      const destStop   = seg.item.stop_order ?? null;
                      const originStop = destStop != null ? destStop - 1 : null;
                      // Master breadcrumb trail (stop_order = -1): show POINT indices
                      // instead of stop numbers — start = 0, end = the final point
                      // count of the displayed path (owner, Oct 25 2026; was -2/-1).
                      const isMasterTrail = Number(seg.item.stop_order) === -1;
                      const finalPointCount = displayCoords.length;
                      const startLabel = isMasterTrail ? '0' : (originStop != null ? originStop : '▶');
                      const endLabel   = isMasterTrail ? finalPointCount : (destStop != null ? destStop : '■');

                      // Combined-mode layering (owner fix, Sep 29 2026): in Combined
                      // breadcrumb + polyline view, EVERY segment renders its own
                      // Start/End pair — the breadcrumb leg and the delivery polyline
                      // leg share the same physical start/end points, so their markers
                      // stack dead-center on each other. The polyline markers sat on
                      // top (rendered later, same offsets) but are NOT draggable/
                      // editable there, permanently burying the editable BREADCRUMB
                      // markers underneath. Breadcrumb start/end markers now get a
                      // HIGHER zIndexOffset than polyline ones so they always win the
                      // click/drag in Combined mode. In single-mode views there is no
                      // overlap pair, so the bump is harmless.
                      const segStartZ = seg.isBreadcrumb ? 1900 : 1400;
                      const segEndZ   = seg.isBreadcrumb ? 1800 : 1100;
                      return (
                        <MapSegment key={seg.id}>
                          <Polyline
                            positions={displayCoords}
                            color={isActiveCleaning ? '#ef4444' : seg.color}
                            weight={seg.isBreadcrumb ? 3 : 4}
                            opacity={seg.isBreadcrumb ? 0.75 : 0.85}
                            dashArray={seg.isBreadcrumb ? '8,6,2,6' : undefined}
                          />

                          {isActiveCleaning && (
                            <CulledCleanDotMarkers
                              points={cleanedPoints}
                              onMove={handleMovePoint}
                              onRemove={handleRemovePoint}
                              onBrushRemove={handleBrushRemove}
                              isBrushMode={isBrushPickMode}
                            />
                          )}

                          {first && (
                            <Marker
                              position={first}
                              icon={getMarkerIcon('#16a34a', startLabel)}
                              zIndexOffset={segStartZ}
                              draggable={isActiveCleaning}
                              eventHandlers={isActiveCleaning ? {
                                dragstart: () => { draggingRef.current = true; },
                                dragend: (e) => {
                                  const { lat, lng } = e.target.getLatLng();
                                  handleMovePoint(0, lat, lng);
                                  setTimeout(() => { draggingRef.current = false; }, 50);
                                },
                                click: () => { if (!draggingRef.current && displayCoords.length > 2) handleRemovePoint(0); },
                              } : {}}
                            >
                              <Popup>
                                <strong>{seg.isBreadcrumb ? 'Breadcrumb Start' : 'Route Start'}</strong><br />
                                Driver: {getDriverName(seg.item.driver_id)}<br />
                                {isMasterTrail
                                  ? <span>Master Trail Point: 0 of {finalPointCount}<br /></span>
                                  : <span>Origin Stop: #{originStop}<br />Dest Stop: #{destStop}<br /></span>}
                                {seg.isBreadcrumb && <span>Points: {isActiveCleaning ? cleanedPoints.length : seg.item.point_count}<br /></span>}
                                {first[0].toFixed(6)}, {first[1].toFixed(6)}<br />
                                {isActiveCleaning && <em style={{color:'#16a34a'}}>Drag to move origin</em>}
                                {isActiveCleaning && displayCoords.length > 2 && <span><br /><em style={{color:'#ef4444'}}>Click to remove</em></span>}
                              </Popup>
                            </Marker>
                          )}
                          {last && last !== first && (
                            <Marker
                              position={last}
                              icon={getMarkerIcon(seg.isBreadcrumb ? '#16a34a' : '#dc2626', endLabel)}
                              zIndexOffset={segEndZ}
                              draggable={isActiveCleaning}
                              eventHandlers={isActiveCleaning ? {
                                dragstart: () => { draggingRef.current = true; },
                                dragend: (e) => {
                                  const { lat, lng } = e.target.getLatLng();
                                  handleMovePoint(displayCoords.length - 1, lat, lng);
                                  setTimeout(() => { draggingRef.current = false; }, 50);
                                },
                                click: () => { if (!draggingRef.current && displayCoords.length > 2) handleRemovePoint(displayCoords.length - 1); },
                              } : {}}
                            >
                              <Popup>
                                <strong>{seg.isBreadcrumb ? 'Breadcrumb End' : 'Route End'}</strong><br />
                                {seg.isBreadcrumb && (isMasterTrail
                                  ? <span>Master Trail Point: {finalPointCount} (final)<br /></span>
                                  : <span>Stop: #{destStop}<br /></span>)}
                                {last[0].toFixed(6)}, {last[1].toFixed(6)}<br />
                                {isActiveCleaning && <em style={{color:'#16a34a'}}>Drag to move destination</em>}
                                {isActiveCleaning && displayCoords.length > 2 && <span><br /><em style={{color:'#ef4444'}}>Click to remove</em></span>}
                              </Popup>
                            </Marker>
                          )}
                        </MapSegment>
                      );
                    })}

                    {/* Deviation points — orange dots with a white ring, one per
                        stored deviation point on every stop currently drawn
                        (owner request Dec 11 2026). Decorative: no handlers, so
                        cleaning-mode clicks and drags pass straight through. */}
                    {mapDeviationDots.map(dot => (
                      <CircleMarker
                        key={dot.key}
                        center={[dot.lat, dot.lng]}
                        radius={5}
                        pathOptions={{ color: '#ffffff', weight: 2, fillColor: '#ea580c', fillOpacity: 1 }}
                      >
                        <Popup>
                          <div style={{ minWidth: '150px' }}>
                            <strong>Deviation point</strong><br />
                            Stop #{dot.stop_order ?? '—'} · {getDriverName(dot.driver_id)}<br />
                            {dot.timestamp && <span>{format(new Date(dot.timestamp), 'MMM d, HH:mm:ss')}<br /></span>}
                            {dot.lat.toFixed(6)}, {dot.lng.toFixed(6)}
                            {/* OWNER REQUEST (Dec 11 2026): icon-only delete in the
                                info bubble. First tap arms it red, second deletes. */}
                            <div className="mt-1.5 flex justify-end">
                              <button
                                type="button"
                                aria-label="Delete deviation point"
                                title={confirmDevKey === dot.key ? 'Tap again to delete this deviation point' : 'Delete this deviation point'}
                                disabled={deletingDevKey === dot.key}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  if (deletingDevKey === dot.key) return;
                                  if (confirmDevKey !== dot.key) { setConfirmDevKey(dot.key); return; }
                                  handleDeleteDeviationPoint(dot);
                                }}
                                className={`inline-flex items-center justify-center w-6 h-6 rounded border transition-colors ${
                                deletingDevKey === dot.key ? 'bg-slate-200 border-slate-300 text-slate-500' :
                                confirmDevKey === dot.key ? 'bg-red-600 border-red-700 text-white' :
                                'bg-white border-slate-300 text-slate-600 hover:text-red-600 hover:border-red-400'}`
                                }>
                                {deletingDevKey === dot.key ?
                                <Loader2 className="w-3.5 h-3.5 animate-spin" /> :
                                <Trash2 className="w-3.5 h-3.5" />}
                              </button>
                            </div>
                          </div>
                        </Popup>
                      </CircleMarker>
                    ))}

                    {/* Stop dot markers on master timeline (stop_order === -1) */}
                    {stopMarkers.map(m => (
                      <Marker
                        key={`stop-dot-${m.stop_order}`}
                        position={[m.lat, m.lon]}
                        icon={makeStopDotIcon(m.stop_order)}
                        zIndexOffset={800}
                      >
                        <Popup>
                          <strong>Stop #{m.stop_order}</strong><br />
                          Status: {m.status}<br />
                          {m.lat.toFixed(6)}, {m.lon.toFixed(6)}
                        </Popup>
                      </Marker>
                    ))}

                    {/* Snap preview — blue overlays on top of original breadcrumb, one per gap zone */}
                    {snapPreview && (snapPreview.zoneSegments || []).map(z => (
                      <Polyline
                        key={`snap-zone-${z.zone_index}`}
                        positions={z.coords}
                        color="#2563eb"
                        weight={4}
                        opacity={0.9}
                      />
                    ))}

                    {/* Snap analysis — dashed blue straight lines marking each detected gap
                        so the user can see where the gaps are and edit the short ones before
                        committing to HERE API calls. */}
                    {snapAnalysis && (snapAnalysis.zone_details || []).flatMap((z, zi) =>
                      (z.gap_segments || []).map((g, gi) => (
                        <Polyline
                          key={`snap-gap-${zi}-${gi}`}
                          positions={[g.from, g.to]}
                          color="#3b82f6"
                          weight={4}
                          opacity={0.95}
                          dashArray="6,8"
                        />
                      ))
                    )}

                    {/* Gap distance badges — inline midpoint pills per blue gap
                        line, only once the user is zoomed in (see component). */}
                    <GapDistanceBadges snapAnalysis={snapAnalysis} />

                    <MapClickHandler
                      isActive={isCleaningMode && !isBrushPickMode}
                      onAddPoint={handleAddPoint}
                    />
                    <MapUpdater
                      allPoints={allMapPoints}
                      fitKey={mapSegments.map(s => s.id).join('-') + (focusedItem?.id || '')}
                    />
                  </MapContainer>
                ) : (
                  <div className="h-full flex flex-col items-center justify-center bg-slate-50 dark:bg-slate-800 text-slate-400 dark:text-slate-400 gap-2">
                    <MapPin className="w-10 h-10 opacity-30" />
                    <p className="text-sm">
                      {activeItems.length === 0
                        ? 'No route data found. Try switching data source or adjusting filters.'
                        : 'Click a record in the list, or check multiple records to compare on the map.'}
                    </p>
                    {viewMode === 'combined' && (
                      <p className="text-xs text-slate-500 dark:text-slate-400">
                        Combined mode shows Delivery Polylines (solid) + GPS Breadcrumbs (dashed)
                      </p>
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* Legend */}
            {(viewMode === 'combined' || mapDeviationDots.length > 0) && (
              <div className="hidden md:flex items-center gap-4 text-xs text-slate-500 dark:text-slate-400 px-1">
                {viewMode === 'combined' && (
                  <>
                    <div className="flex items-center gap-1.5">
                      <div className="w-8 h-1 bg-blue-600 rounded" />
                      <span>Delivery Polyline (HERE API)</span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <div className="w-8 h-0.5 border-t-2 border-dashed border-green-600" />
                      <span>GPS Breadcrumb (actual path)</span>
                    </div>
                  </>
                )}
                {mapDeviationDots.length > 0 && (
                  <div className="flex items-center gap-1.5">
                    <div className="w-2.5 h-2.5 rounded-full bg-orange-500 ring-2 ring-white dark:ring-slate-900" />
                    <span>Deviation point ({mapDeviationDots.length})</span>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}