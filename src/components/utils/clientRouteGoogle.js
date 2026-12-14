// Google Directions API multi-stop route generator.
//
// Google's Directions REST endpoint does NOT support CORS, so it cannot be called
// directly from the browser. This module delegates to the backend function
// `getGoogleDirectionsPolyline`, which calls Google server-side and returns the
// same { sections, usedFallbackPolyline } shape as getMultiStopRouteHere.
//
// Each section: { encoded_polyline, estimated_distance_km, estimated_duration_minutes, transport_mode }.
// One section per leg (points.length - 1), matching getMultiStopRouteHere's shape.

import { base44 } from '@/api/base44Client';
import { notifyApiUsageChanged } from '@/components/utils/apiCountsCache';

// Consolidated into geoUtils — identical math, single source of truth.
import { haversineKm } from './geoUtils';
const calculateCrowFliesDistance = (lat1, lng1, lat2, lng2) => haversineKm(lat1, lng1, lat2, lng2);

function encodePolylineValue(value) {
  let v = value < 0 ? (-value * 2 - 1) : (value * 2);
  let result = '';
  while (v >= 0x20) {
    result += String.fromCharCode((0x20 + (v % 0x20)) + 63);
    v = Math.floor(v / 0x20);
  }
  result += String.fromCharCode(v + 63);
  return result;
}

function encodeGooglePolyline(points) {
  let lastLat = 0, lastLng = 0, encoded = '';
  for (const [lat, lng] of points) {
    const latE5 = Math.round(lat * 1e5);
    const lngE5 = Math.round(lng * 1e5);
    encoded += encodePolylineValue(latE5 - lastLat);
    encoded += encodePolylineValue(lngE5 - lastLng);
    lastLat = latE5;
    lastLng = lngE5;
  }
  return encoded;
}

/**
 * @param {Array<{lat:number,lon:number}>} points
 * @param {string} transportMode 'driving'|'cycling'|'pedestrian'
 * @param {string} _googleApiKey UNUSED — the backend resolves the Google key server-side.
 * @param {{driverId?:string, userName?:string, purpose?:string}} _opts purpose is forwarded to the backend for the Maps API usage log
 */
export async function getMultiStopRouteGoogle(points, transportMode, _googleApiKey, _opts = {}) {
  // WINTER MODE (owner rule Dec 1 2026): a cycling leg is routed as WALKING while
  // winter mode is on, so Google gets 'pedestrian' (-> walking) instead of bicycle.
  // Imported lazily to keep this module dependency-light.
  try {
    const { winterAdjustedTravelMode } = await import('@/components/utils/winterModeSettings');
    transportMode = winterAdjustedTravelMode(transportMode);
  } catch (_) { /* keep the given mode */ }
  const validPoints = (points || []).filter((p) => Number.isFinite(p?.lat) && Number.isFinite(p?.lon));
  if (validPoints.length < 2) return { sections: [], usedFallbackPolyline: false };

  try {
    const res = await base44.functions.invoke('getGoogleDirectionsPolyline', {
      points: validPoints,
      transportMode,
      ...(_opts?.purpose ? { purpose: _opts.purpose } : {}),
      // OWNER REQUEST (Oct 29 2026): traffic + route preference toggles from the
      // Route Optimization Settings panel ride along with every polyline call.
      trafficAware: _opts?.trafficAware === true,
      routePreference: _opts?.routePreference || 'fastest',
    });
    const data = res?.data || res || {};
    let sections = Array.isArray(data.sections) ? data.sections : [];
    let usedFallbackPolyline = !!data.usedFallbackPolyline;

    // The backend logs this call with metadata.source='backend', and service-role
    // writes emit no WebSocket event, so the API usage badge would keep showing
    // yesterday's number until its 5-minute window expired (owner report
    // Dec 14 2026). Mark the cached counts stale so a mounted badge refetches.
    try { notifyApiUsageChanged(); } catch (_) {}

    return { sections, usedFallbackPolyline };
  } catch (err) {
    console.warn('[clientRouteGoogle] backend Google Directions call failed, using local crow-flies:', err?.message || err);
    // Local crow-flies fallback so routing degrades gracefully if the backend call fails.
    const allSections = [];
    for (let i = 0; i < validPoints.length - 1; i++) {
      const from = validPoints[i], to = validPoints[i + 1];
      const d = calculateCrowFliesDistance(from.lat, from.lon, to.lat, to.lon);
      allSections.push({
        encoded_polyline: encodeGooglePolyline([[from.lat, from.lon], [to.lat, to.lon]]),
        estimated_distance_km: Number(d.toFixed(3)),
        estimated_duration_minutes: Math.ceil((d / 40) * 60),
        transport_mode: transportMode || 'driving',
      });
    }
    return { sections: allSections, usedFallbackPolyline: true };
  }
}