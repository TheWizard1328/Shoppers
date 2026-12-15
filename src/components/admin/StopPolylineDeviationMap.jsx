/**
 * StopPolylineDeviationMap — App Owner debug tool inside the Route Management
 * "Stop Details" panel (owner request Oct 30 2026).
 *
 * Shows ONLY the selected stop's stored leg polyline (Delivery.encoded_polyline)
 * on a zoomable/pannable map, marks every deviation waypoint
 * (Delivery.deviation_waypoints), and lets the owner:
 *   • delete a point (click marker, or the row's trash button),
 *   • add a point (arm "Add point", then click the map),
 *   • redraw the route so the stored polylines update from the new data.
 *
 * Writes go through entityMutations.updateDelivery (single write gateway, so
 * realtime broadcasts and IDB stay consistent) and the redraw goes through the
 * client route optimizer with forceRegenerate, exactly like the manual FAB.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MapContainer, Polyline, CircleMarker, Tooltip, useMapEvents } from 'react-leaflet';
import { getActiveHereApiKey } from '@/functions/getActiveHereApiKey';
import { getDeliveryCoords } from '@/components/utils/clientRouteEngine';
import { CachedTileLayer } from '../utils/hereTileCache';
import HereTileUsageTracker from '@/components/dashboard/HereTileUsageTracker';
import '@/components/utils/leafletPatch';

// Tiles: the app shell blocks the public OSM tile hosts, so use the same HERE
// basemap every other map uses (owner report Oct 30 2026: blank map).
const buildHereLightTileUrl = (k) => `https://maps.hereapi.com/v3/base/mc/{z}/{x}/{y}/png?style=explore.day&size=512&apiKey=${k}`;
const buildHereDarkTileUrl = (k) => `https://maps.hereapi.com/v3/base/mc/{z}/{x}/{y}/png?style=explore.night&size=512&apiKey=${k}`;
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import {
  Map as MapIcon, Plus, Trash2, RefreshCw, Crosshair, Loader2, Code2,
  RotateCw,
} from 'lucide-react';
import { toast } from 'sonner';
import { base44 } from '@/api/base44Client';
import 'leaflet/dist/leaflet.css';
import { isAppDarkTheme } from '@/lib/utils';

const MAX_WAYPOINTS = 3; // schema: max 3 chronological via points per leg

// Google-encoded polyline decoder (1e5 precision — the app's route standard).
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
  if (!encoded || typeof encoded !== 'string') return [];
  const points = [];
  let index = 0;
  let lat = 0;
  let lng = 0;
  try {
    while (index < encoded.length) {
      let result = 0;
      let shift = 0;
      let byte;
      do {
        byte = encoded.charCodeAt(index++) - 63;
        result += (byte & 0x1f) * Math.pow(2, shift);
        shift += 5;
      } while (byte >= 0x20);
      const dlat = ((result % 2) !== 0 ? -((result + 1) / 2) : (result / 2));
      lat += dlat;
      result = 0;
      shift = 0;
      do {
        byte = encoded.charCodeAt(index++) - 63;
        result += (byte & 0x1f) * Math.pow(2, shift);
        shift += 5;
      } while (byte >= 0x20);
      const dlng = ((result % 2) !== 0 ? -((result + 1) / 2) : (result / 2));
      lng += dlng;
      points.push([lat / 1e5, lng / 1e5]);
    }
  } catch (_) {
    return [];
  }
  return rescuePolylinePrecision(points.filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b)));
};

const readWaypoints = (delivery) =>
  Array.isArray(delivery?.deviation_waypoints)
    ? delivery.deviation_waypoints
        .filter((w) => Number.isFinite(Number(w?.lat)) && Number.isFinite(Number(w?.lng)))
        .map((w) => ({ lat: Number(w.lat), lng: Number(w.lng), timestamp: w.timestamp || null }))
    : [];

// Fits the map to the leg + its waypoints whenever they change.
function FitToData({ positions }) {
  const map = useMapEvents({});
  // The panel animates in, so the container often has no size at first paint —
  // Leaflet then keeps a 0x0 canvas and paints no tiles at all. Force a size
  // read on mount, after the open animation, and whenever the data settles.
  useEffect(() => {
    const settle = [80, 320, 700].map((ms) => setTimeout(() => {
      try { map.invalidateSize(); } catch (_) {}
    }, ms));
    return () => settle.forEach(clearTimeout);
  }, [map]);
  useEffect(() => {
    if (!positions.length) return;
    try {
      map.invalidateSize();
      map.fitBounds(positions, { padding: [24, 24], maxZoom: 16 });
    } catch (_) {}
  }, [positions.map((p) => p.join(',')).join('|')]); // eslint-disable-line react-hooks/exhaustive-deps
  return null;
}

function MapClickCatcher({ active, onPick }) {
  useMapEvents({
    click(e) {
      if (!active) return;
      onPick({ lat: Number(e.latlng.lat.toFixed(6)), lng: Number(e.latlng.lng.toFixed(6)) });
    },
  });
  return null;
}

export default function StopPolylineDeviationMap({ delivery, onChanged, mapHeight = 240 }) {
  const [waypoints, setWaypoints] = useState(() => readWaypoints(delivery));
  const [encoded, setEncoded] = useState(delivery?.encoded_polyline || '');
  const [addMode, setAddMode] = useState(false);
  const [busy, setBusy] = useState(false);
  // HERE basemap key — same resolution as the other maps (settings override,
  // refreshed when settings change; tiles only render once a key exists).
  const [hereApiKey, setHereApiKey] = useState(null);
  const [tileKey, setTileKey] = useState(0);

  // ── Fresh local polyline wins for a short window (owner report Nov 17 2026) ──
  // "Whenever I add or delete a point ... the map actually updates the polyline
  // but then it reverts back ... yet the deviation point that was added is still
  // there." Two stale reads did that, both right after the redraw write:
  //   1. refreshStop() re-reads the stop immediately, and updateDelivery is
  //      IDB-first, so the server copy could still carry the OLD encoded string;
  //   2. the parent keeps its opening snapshot of this stop, so the live-adoption
  //      effect below stamped that old polyline straight back over the new one
  //      (the waypoints had changed, so the fingerprint looked like a real edit).
  // A polyline this panel just drew is therefore authoritative for the stop for
  // LOCAL_POLYLINE_TTL_MS; waypoints still adopt from the server as usual.
  const LOCAL_POLYLINE_TTL_MS = 25000;
  const localPolylineRef = useRef({ id: '', encoded: '', at: 0 });
  const keepLocalPolyline = useCallback((record) => {
    if (!record) return record;
    const lock = localPolylineRef.current;
    if (!lock.encoded) return record;
    if (String(lock.id) !== String(record.id || delivery?.id || '')) return record;
    if (Date.now() - lock.at > LOCAL_POLYLINE_TTL_MS) return record;
    if ((record.encoded_polyline || '') === lock.encoded) return record;
    return { ...record, encoded_polyline: lock.encoded };
  }, [delivery?.id]);

  // ── Live adoption of remote edits (owner request Nov 13 2026) ────────────
  // A deviation point added or deleted on another device reaches this one as a
  // fresh Delivery record, but the waypoints/encoded state above is initialised
  // once, so the panel kept showing its opening snapshot until it was reopened.
  // Adopt any incoming change (unless this device is mid-write) so both devices
  // stay in step.
  const liveFingerprint = useMemo(() => {
    try {
      return JSON.stringify({
        w: readWaypoints(delivery) || [],
        e: delivery?.encoded_polyline || '',
        s: delivery?.updated_date || '',
      });
    } catch (_) { return ''; }
  }, [delivery]);
  const lastLiveRef = useRef(liveFingerprint);
  useEffect(() => {
    if (busy) return;                       // never stomp a local write in flight
    if (liveFingerprint === lastLiveRef.current) return;
    lastLiveRef.current = liveFingerprint;
    const incoming = keepLocalPolyline(delivery);
    setWaypoints(readWaypoints(incoming));
    setEncoded(incoming?.encoded_polyline || '');
    setTileKey((k) => k + 1);               // repaint markers/polyline from the new data
  }, [liveFingerprint, busy, delivery, keepLocalPolyline]);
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
  useEffect(() => { if (hereApiKey) setTileKey((k) => k + 1); }, [hereApiKey]);
  const tileLayerUrl = useMemo(() => {
    if (!hereApiKey) return null;
    let dark = false;
    try { dark = isAppDarkTheme(); } catch (_) { dark = false; }
    return dark ? buildHereDarkTileUrl(hereApiKey) : buildHereLightTileUrl(hereApiKey);
  }, [hereApiKey]);
  const [selectedIdx, setSelectedIdx] = useState(null);
  const [showRaw, setShowRaw] = useState(false);
  // Driver's home — the fallback origin when the selected stop has no finished
  // stop or predecessor in front of it.
  const [driverHome, setDriverHome] = useState(null);
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      if (!delivery?.driver_id) return;
      try {
        const rows = await base44.entities.AppUser.filter({ user_id: delivery.driver_id });
        const au = Array.isArray(rows) ? rows[0] : null;
        if (!cancelled && au && au.home_latitude != null && au.home_longitude != null) {
          setDriverHome({ lat: Number(au.home_latitude), lon: Number(au.home_longitude) });
        }
      } catch (_) { /* no home → later fallbacks */ }
    };
    load();
    return () => { cancelled = true; };
  }, [delivery?.driver_id]);

  // Panel switches stop → adopt that stop's data.
  useEffect(() => {
    const incoming = keepLocalPolyline(delivery);
    setWaypoints(readWaypoints(incoming));
    setEncoded(incoming?.encoded_polyline || '');
    setAddMode(false);
    setSelectedIdx(null);
    // Keyed on the stop only. Re-running on every encoded_polyline change let a
    // stale prop overwrite a polyline this panel had just redrawn.
  }, [delivery?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const path = useMemo(() => decodePolyline(encoded), [encoded]);

  // CONTEXT MARKERS (owner request Nov 8 2026): the debug map only drew the leg
  // polyline and its deviation points, so the patient's door and the store were
  // invisible. Both are fetched by id and drawn as labelled markers below.
  const [patientPos, setPatientPos] = useState(null);
  const [storePos, setStorePos] = useState(null);
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        if (delivery?.patient_id) {
          const rows = await base44.entities.Patient.filter({ id: delivery.patient_id });
          const p = rows?.[0];
          const lat = Number(p?.latitude ?? p?.patient_latitude);
          const lon = Number(p?.longitude ?? p?.patient_longitude);
          if (alive && Number.isFinite(lat) && Number.isFinite(lon)) {
            setPatientPos({ lat, lon, name: p?.full_name || p?.name || 'Patient' });
          } else if (alive) setPatientPos(null);
        } else if (alive) setPatientPos(null);
        if (delivery?.store_id) {
          const rows = await base44.entities.Store.filter({ id: delivery.store_id });
          const st = rows?.[0];
          const lat = Number(st?.latitude);
          const lon = Number(st?.longitude);
          if (alive && Number.isFinite(lat) && Number.isFinite(lon)) {
            setStorePos({ lat, lon, name: st?.name || 'Store' });
          } else if (alive) setStorePos(null);
        } else if (alive) setStorePos(null);
      } catch (err) {
        console.warn('[StopPolylineDeviationMap] context markers failed:', err?.message || err);
      }
    })();
    return () => { alive = false; };
  }, [delivery?.patient_id, delivery?.store_id]);

  const allPositions = useMemo(() => {
    // (patientPos / storePos are appended after the base list is built)
    const pts = [...path, ...waypoints.map((w) => [w.lat, w.lng])];
    // Fit the view to the store and the patient door too, so neither marker can sit
    // outside the visible bounds when the stored polyline is short or missing.
    if (storePos) pts.push([storePos.lat, storePos.lon]);
    if (patientPos) pts.push([patientPos.lat, patientPos.lon]);
    return pts.length ? pts : [[53.5461, -113.4938]];
  }, [path, waypoints, storePos, patientPos]);

  const start = path[0] || null;
  const end = path[path.length - 1] || null;

  // Refresh this stop's stored data after a write / redraw.
  const refreshStop = useCallback(async () => {
    try {
      const fresh = (await base44.entities.Delivery.filter({ id: delivery.id }, '-updated_date', 1))?.[0];
      if (fresh) {
        const merged = keepLocalPolyline(fresh);
        setWaypoints(readWaypoints(merged));
        setEncoded(merged.encoded_polyline || '');
        onChanged?.(merged);
      }
    } catch (err) {
      console.warn('[StopPolylineDeviationMap] refresh failed:', err?.message);
    }
  }, [delivery?.id, onChanged, keepLocalPolyline]);

  // ── Redraw THIS stop's leg with the origin reassigned to the selected stop ──
  // Owner request Oct 30 2026: Redraw must re-anchor the leg on the selected
  // stop, not on the route-wide origin. Priority:
  //   1. the most recent FINISHED stop (completed/failed) that precedes it,
  //   2. else the previous stop in the route (an active predecessor),
  //   3. else the driver's home,
  //   4. else the driver's live position.
  // One request: origin → this stop's deviation points → (live GPS when this is
  // the stop being driven to) → the stop itself.
  // Deliveries do NOT carry coordinates — they live on the Patient / Store
  // records — so every origin candidate is resolved through the engine's own
  // getDeliveryCoords with the local IDB mirrors (owner report Oct 30 2026:
  // Redraw kept failing "neither origin nor deviation points" because every
  // candidate resolved to null).
  const loadRouteContext = useCallback(async () => {
    const { offlineDB } = await import('@/components/utils/offlineDatabase');
    const safe = async (store) => {
      try { return (await offlineDB.getAll(store)) || []; } catch (_) { return []; }
    };
    const [patients, stores, appUsers] = await Promise.all([
      safe(offlineDB.STORES.PATIENTS),
      safe(offlineDB.STORES.STORES),
      safe(offlineDB.STORES.APP_USERS),
    ]);
    return {
      patientMap: new Map((patients || []).filter(Boolean).map((p) => [p.id, p])),
      storeMap: new Map((stores || []).filter(Boolean).map((st) => [st.id, st])),
      driverRow: (appUsers || []).find((au) => au?.user_id === delivery?.driver_id) || null,
    };
  }, [delivery?.driver_id]);

  // ── Which point does THIS stop's leg start from? (owner report Dec 14 2026) ──
  // "Stop #16 seems to be originating from stop 14 instead of stop 15. And stop
  // #15 is originating from #17 instead of 14. This seems to be an issue with
  // the cycling route markers."
  //
  // Two defects in the old resolver:
  //   1. It threw cycling markers out of the candidate list, so a stop inside a
  //      loop skipped its own start marker and re-anchored on the last DRIVING
  //      stop before the loop (#16 drawn from #14 instead of #15).
  //   2. When the target stop had no usable stop_order, `before()` returned true
  //      for EVERY delivery, so the "most recent finished stop" rule could pick
  //      a stop that comes AFTER it (#15 drawn from #17).
  //
  // The leg into a stop always starts where the stop immediately before it in
  // the committed route ends, whether that predecessor is finished, pending or
  // a cycling marker. So: sort the route by committed stop_order, find this
  // stop's position in that order, and walk BACKWARDS from it to the first
  // predecessor whose coordinates resolve. Cycling markers resolve through
  // cycling_latitude/cycling_longitude (getDeliveryCoords handles them). Only
  // when nothing precedes it (it is first, or it is not in the list at all) do
  // home and then the driver's live position come into play.
  const resolveOriginForStop = useCallback(async (deliveries, ctx) => {
    const coordsOf = (d) => {
      const direct = {
        lat: Number(d?.latitude ?? d?.patient_latitude),
        lon: Number(d?.longitude ?? d?.patient_longitude),
      };
      if (Number.isFinite(direct.lat) && Number.isFinite(direct.lon) && direct.lat !== 0) return direct;
      try {
        const c = getDeliveryCoords(d, ctx?.patientMap || new Map(), ctx?.storeMap || new Map());
        if (c && Number.isFinite(Number(c.lat)) && Number.isFinite(Number(c.lng ?? c.lon))) {
          return { lat: Number(c.lat), lon: Number(c.lng ?? c.lon) };
        }
      } catch (_) { /* unresolved */ }
      return null;
    };
    const statusOf = (d) => String(d?.status || '').toLowerCase();
    const orderOf = (d) => {
      const n = Number(d?.stop_order);
      return Number.isFinite(n) && n > 0 ? n : null;
    };

    // Committed route order. Stops with a real stop_order first, in that order;
    // anything without one trails in creation order so it can still be a
    // predecessor for a stop that also has no order.
    const orderedAll = [...(deliveries || [])].filter(Boolean).sort((a, b) => {
      const oa = orderOf(a);
      const ob = orderOf(b);
      if (oa != null && ob != null) return oa - ob;
      if (oa != null) return -1;
      if (ob != null) return 1;
      return String(a.created_date || '').localeCompare(String(b.created_date || ''));
    });

    const idx = orderedAll.findIndex((d) => d?.id === delivery?.id);
    let predecessors = [];
    if (idx > 0) {
      predecessors = orderedAll.slice(0, idx).reverse();
    } else if (idx === 0) {
      predecessors = [];
    } else {
      // Target not in the list handed in — fall back to its own stop_order.
      const order = orderOf(delivery);
      if (order != null) {
        predecessors = orderedAll.
        filter((d) => { const o = orderOf(d); return o != null && o < order; }).
        reverse();
      }
    }

    for (const cand of predecessors) {
      const c = coordsOf(cand);
      if (!c) continue;
      const source = cand?.is_cycling_marker
        ? 'cycling_marker'
        : (['completed', 'failed', 'cancelled'].includes(statusOf(cand)) ? 'finished_stop' : 'previous_stop');
      return { origin: c, source, originStopOrder: orderOf(cand), originId: cand.id };
    }

    const rowHome = (ctx?.driverRow && ctx.driverRow.home_latitude != null && ctx.driverRow.home_longitude != null)
      ? { lat: Number(ctx.driverRow.home_latitude), lon: Number(ctx.driverRow.home_longitude) }
      : null;
    const home = rowHome || driverHome;
    if (home && Number.isFinite(Number(home.lat)) && Number.isFinite(Number(home.lon))) {
      return { origin: home, source: 'home' };
    }

    const stopCoords = coordsOf(delivery);
    const gpsLat = Number(ctx?.driverRow?.current_latitude ?? NaN);
    const gpsLng = Number(ctx?.driverRow?.current_longitude ?? NaN);
    if (Number.isFinite(gpsLat) && Number.isFinite(gpsLng) && stopCoords) {
      const far = Math.hypot(gpsLat - stopCoords.lat, gpsLng - stopCoords.lon) > 0.002;
      if (far) return { origin: { lat: gpsLat, lon: gpsLng }, source: 'live_gps' };
    }
    return { origin: null, source: 'none' };
  }, [delivery, driverHome]);

  const [redrawMsg, setRedrawMsg] = useState(null); // { ok, text } — shown under the buttons
  const redrawRoute = useCallback(async () => {
    const { generateRoutePolylines } = await import('@/components/utils/routePolylineGenerator');
    // getOrFetchHereApiKey lives in hereApiKeyStore, NOT in polylineKeyStore —
    // importing both from the same module threw "getOrFetchHereApiKey is not a
    // function" on every Redraw (owner report Nov 13 2026).
    const { getOrFetchPolylineConfig } = await import('@/components/utils/polylineKeyStore');
    const { getOrFetchHereApiKey } = await import('@/components/utils/hereApiKeyStore');

    const mirror = Array.isArray(window.__appDeliveries) ? window.__appDeliveries : [];
    let deliveries = mirror.filter(
      (d) => d?.driver_id === delivery.driver_id && d?.delivery_date === delivery.delivery_date
    );
    if (deliveries.length === 0) {
      deliveries = (await base44.entities.Delivery.filter({
        driver_id: delivery.driver_id,
        delivery_date: delivery.delivery_date,
      })) || [];
    }

    const ctx = await loadRouteContext();
    const { origin, source: originSource, originStopOrder } = await resolveOriginForStop(deliveries, ctx);
    if (!origin) return { success: false, error: 'no usable origin (no finished stop, predecessor, home or GPS)' };

    const stopResolved = getDeliveryCoords(delivery, ctx.patientMap, ctx.storeMap);
    const stopLat = Number(stopResolved?.lat);
    const stopLng = Number(stopResolved?.lng ?? stopResolved?.lon);
    if (!Number.isFinite(stopLat) || !Number.isFinite(stopLng)) {
      return { success: false, error: 'this stop has no resolvable coordinates (patient/store record missing)' };
    }
    if (Math.hypot(origin.lat - stopLat, origin.lon - stopLng) < 0.0009) {
      return { success: false, error: `origin (${originSource}) is on the stop itself — nothing to draw` };
    }

    const hereApiKey = await getOrFetchHereApiKey().catch(() => null);
    if (!hereApiKey) return { success: false, error: 'no HERE API key resolved' };
    let polylineProvider = 'here';
    let polylineApiKey = null;
    try {
      const cfg = await getOrFetchPolylineConfig();
      polylineProvider = cfg?.provider || 'here';
      polylineApiKey = cfg?.apiKey || null;
    } catch (_) { /* defaults */ }

    const map = await generateRoutePolylines({
      orderUnchanged: false,
      forceRegenerate: true,
      stops: [{ delivery, lat: stopLat, lng: stopLng }],
      // This stop is the explicit admin target — completed/failed/pending stops
      // are not polyline-eligible for the route engine, which is why Redraw used
      // to come back empty on an already-finished stop (owner report Nov 12 2026).
      forceStopIds: [delivery.id],
      originPoint: { lat: origin.lat, lon: origin.lon },
      cyclingSegmentOnly: false,
      hereApiKey,
      polylineProvider,
      polylineApiKey,
      driverId: delivery.driver_id,
      source: 'admin_stop_origin_redraw',
      fallbackTravelMode: String(delivery.transport_mode || '').toLowerCase() === 'cycling' ? 'cycling' : 'driving',
    });
    const seg = map?.get?.(delivery.id) || map?.[delivery.id] || null;
    const encoded = seg?.encodedPolyline || null;
    if (!encoded) return { success: false, error: `nothing returned (origin ${originSource})` };

    const { updateDelivery } = await import('@/components/utils/entityMutations');
    await updateDelivery(delivery.id, {
      encoded_polyline: encoded,
      polyline_from_order: Number.isFinite(Number(delivery.stop_order)) ? Number(delivery.stop_order) : null,
      ...(Number.isFinite(Number(seg.estimatedDistanceKm)) ? { estimated_distance_km: Number(seg.estimatedDistanceKm) } : {}),
      ...(Number.isFinite(Number(seg.estimatedDurationMinutes)) ? { estimated_duration_minutes: Number(seg.estimatedDurationMinutes) } : {}),
    }, { skipSmartRefresh: true });
    localPolylineRef.current = { id: delivery.id, encoded, at: Date.now() };
    setEncoded(encoded);
    return { success: true, originSource, originStopOrder, points: decodePolyline(encoded).length };
  }, [delivery, resolveOriginForStop]);

  const persist = useCallback(
    async (nextWaypoints, { redraw = true, label = 'Saved' } = {}) => {
      setBusy(true);
      try {
        const { updateDelivery } = await import('@/components/utils/entityMutations');
        await updateDelivery(delivery.id, { deviation_waypoints: nextWaypoints }, { skipSmartRefresh: true });
        setWaypoints(nextWaypoints);
        if (redraw) {
          const res = await redrawRoute();
          await refreshStop();
          if (res && res.success === false) toast.warning(`${label} — polyline redraw failed (${res.error || res.skipped || 'unknown'})`);
          else toast.success(`${label} — polyline redrawn`);
        } else {
          await refreshStop();
          toast.success(label);
        }
      } catch (err) {
        console.error('[StopPolylineDeviationMap] save failed:', err);
        toast.error(`Could not save: ${err?.message || 'unknown error'}`);
      } finally {
        setBusy(false);
        setAddMode(false);
        setSelectedIdx(null);
      }
    },
    [delivery?.id, redrawRoute, refreshStop]
  );

  const addPoint = (pt) => {
    if (waypoints.length >= MAX_WAYPOINTS) {
      toast.error(`This leg already has ${MAX_WAYPOINTS} deviation points — delete one first`);
      setAddMode(false);
      return;
    }
    const next = [...waypoints, { lat: pt.lat, lng: pt.lng, timestamp: new Date().toISOString() }];
    persist(next, { label: 'Deviation point added' });
  };

  const removePoint = (idx) => {
    const next = waypoints.filter((_, i) => i !== idx);
    persist(next, { label: 'Deviation point deleted' });
  };

  return (
    <div className="rounded-xl border bg-surface border-surface p-3 space-y-2">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <p className="text-xs font-semibold flex items-center gap-1.5 text-body-2">
          <MapIcon className="w-3.5 h-3.5" />
          Polyline &amp; Deviation Points
          <Badge className="text-[9px] bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/40">
            App Owner Only
          </Badge>
        </p>
        <div className="flex items-center gap-1.5">
          <Button
            size="sm"
            variant="outline"
            className="h-7 px-2 text-[11px] gap-1"
            onClick={() => setShowRaw((v) => !v)}
            title="Show the raw encoded polyline"
          >
            <Code2 className="w-3 h-3" /> Encoded
          </Button>
          <Button
            size="sm"
            variant={addMode ? 'default' : 'outline'}
            className="h-7 px-2 text-[11px] gap-1"
            disabled={busy || waypoints.length >= MAX_WAYPOINTS}
            onClick={() => setAddMode((v) => !v)}
            title="Arm, then click the map to add a deviation point"
          >
            <Plus className="w-3 h-3" /> {addMode ? 'Click map…' : 'Add point'}
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="h-7 px-2 text-[11px] gap-1"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              setRedrawMsg(null);
              try {
                const res = await redrawRoute();
                await refreshStop();
                if (res && res.success === false) {
                  const why = res.error || res.skipped || 'unknown';
                  setRedrawMsg({ ok: false, text: `Redraw failed: ${why}` });
                  toast.warning(`Redraw failed (${why})`);
                } else {
                  const src = String(res?.originSource || 'selected stop').replace(/_/g, ' ');
                  // Name the predecessor by its stop number so the origin is
                  // verifiable at a glance (owner report Dec 14 2026: #16 was
                  // drawing from #14 and #15 from #17).
                  const from = res?.originStopOrder != null ? `stop #${res.originStopOrder}` : src;
                  setRedrawMsg({ ok: true, text: `Redrawn from ${from} (${src}) — ${res?.points ?? '?'} points` });
                  toast.success(`Polyline redrawn — origin: ${src}`);
                }
              } catch (err) {
                const why = err?.message || 'unknown';
                setRedrawMsg({ ok: false, text: `Redraw failed: ${why}` });
                toast.error(`Redraw failed: ${why}`);
              } finally {
                setBusy(false);
              }
            }}
            title="Redraw THIS stop's leg, re-anchored on the selected stop (last finished stop, else previous stop, else home)"
          >
            {busy ? <Loader2 className="w-3 h-3 animate-spin" /> : <RefreshCw className="w-3 h-3" />} Redraw
          </Button>
          {/* OWNER REQUEST (Nov 17 2026): "either fix this or add a refresh
              button as well". Both: the stale-read guard above stops the
              snap-back, and this button lets the owner pull the latest stored
              polyline + deviation points for the stop on demand. */}
          <Button
            size="sm"
            variant="outline"
            className="h-7 px-2 text-[11px] gap-1"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              setRedrawMsg(null);
              try {
                localPolylineRef.current = { id: '', encoded: '', at: 0 };
                await refreshStop();
                setTileKey((k) => k + 1);
                setRedrawMsg({ ok: true, text: 'Reloaded the stored polyline and deviation points' });
                toast.success('Map reloaded from the saved stop');
              } catch (err) {
                const why = err?.message || 'unknown';
                setRedrawMsg({ ok: false, text: `Reload failed: ${why}` });
                toast.error(`Reload failed: ${why}`);
              } finally {
                setBusy(false);
              }
            }}
            title="Reload the stored polyline and deviation points for this stop"
          >
            <RotateCw className="w-3 h-3" /> Reload
          </Button>
        </div>
        {redrawMsg &&
        <div className={`mt-1.5 text-[11px] leading-snug ${redrawMsg.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400'}`}>
          {redrawMsg.text}
        </div>}
      </div>

      <div className="relative rounded-lg overflow-hidden border border-surface" style={{ height: mapHeight }}>
        <MapContainer
          center={allPositions[0]}
          zoom={14}
          style={{ height: '100%', width: '100%' }}
          scrollWheelZoom
          dragging
          doubleClickZoom
        >
          {tileLayerUrl && (
            <CachedTileLayer
              key={`stop-dev-${tileKey}`}
              url={tileLayerUrl}
              attribution='&copy; <a href="https://www.here.com/">HERE</a>'
              tileSize={512}
              zoomOffset={-1}
              keepBuffer={0}
            />
          )}
          {/* Tile spend on the deviation point editor (owner request Nov 27 2026) */}
          <HereTileUsageTracker mapStyle="explore" apiKeyReady={!!tileLayerUrl} surface="deviation_editor" />
          <FitToData positions={allPositions} />
          <MapClickCatcher active={addMode} onPick={addPoint} />

          {path.length > 1 && (
            <Polyline positions={path} pathOptions={{ color: '#3b82f6', weight: 5, opacity: 0.9 }} />
          )}
          {start && (
            <CircleMarker center={start} radius={6} pathOptions={{ color: '#fff', weight: 2, fillColor: '#22c55e', fillOpacity: 1 }}>
              <Tooltip>Leg start</Tooltip>
            </CircleMarker>
          )}
          {end && (
            <CircleMarker center={end} radius={6} pathOptions={{ color: '#fff', weight: 2, fillColor: '#ef4444', fillOpacity: 1 }}>
              <Tooltip>Stop</Tooltip>
            </CircleMarker>
          )}
          {storePos && (
            <CircleMarker center={storePos} radius={7} pathOptions={{ color: '#fff', weight: 2, fillColor: '#f59e0b', fillOpacity: 1 }}>
              <Tooltip>{storePos.name} (store)</Tooltip>
            </CircleMarker>
          )}
          {patientPos && (
            <CircleMarker center={patientPos} radius={7} pathOptions={{ color: '#fff', weight: 2, fillColor: '#2563eb', fillOpacity: 1 }}>
              <Tooltip>{patientPos.name} (patient)</Tooltip>
            </CircleMarker>
          )}
          {waypoints.map((w, i) => (
            <CircleMarker
              key={`${w.lat},${w.lng},${i}`}
              center={[w.lat, w.lng]}
              radius={selectedIdx === i ? 10 : 7}
              pathOptions={{
                color: '#fff',
                weight: 2,
                fillColor: selectedIdx === i ? '#f97316' : '#fb923c',
                fillOpacity: 1,
              }}
              eventHandlers={{ click: () => setSelectedIdx(i) }}
            >
              <Tooltip>
                Deviation {i + 1}
                {w.timestamp ? ` · ${new Date(w.timestamp).toLocaleString()}` : ''}
              </Tooltip>
            </CircleMarker>
          ))}
        </MapContainer>
        {addMode && (
          <div className="absolute top-2 left-2 z-[500] rounded bg-orange-500 px-2 py-1 text-[11px] font-medium text-white shadow">
            Click the map to drop a deviation point
          </div>
        )}
      </div>

      <div className="flex items-center gap-2 text-[11px] text-soft flex-wrap">
        <span className="inline-flex items-center gap-1"><Crosshair className="w-3 h-3" /> {path.length} polyline points</span>
        <span>·</span>
        <span>{waypoints.length}/{MAX_WAYPOINTS} deviation points</span>
        {!encoded && <span className="text-amber-600 dark:text-amber-400">· no stored polyline for this leg</span>}
      </div>

      {showRaw && (
        <div className="rounded border border-surface bg-slate-950/90 p-2 max-h-24 overflow-auto">
          <p className="text-[10px] font-mono break-all text-slate-300">{encoded || '—'}</p>
        </div>
      )}

      {waypoints.length > 0 && (
        <div className="space-y-1">
          {waypoints.map((w, i) => (
            <div
              key={`${w.lat},${w.lng},${i}`}
              className={`flex items-center justify-between gap-2 rounded px-2 py-1 text-[11px] ${selectedIdx === i ? 'ring-1 ring-orange-400' : ''}`}
              style={{ background: 'var(--bg-slate-50)' }}
              onClick={() => setSelectedIdx(i)}
            >
              <span className="font-mono text-body-2">
                {i + 1}. {w.lat.toFixed(5)}, {w.lng.toFixed(5)}
              </span>
              <span className="text-soft shrink-0">
                {w.timestamp ? new Date(w.timestamp).toLocaleTimeString() : '—'}
              </span>
              <Button
                size="sm"
                variant="ghost"
                className="h-6 w-6 p-0 text-red-500 hover:text-red-600"
                disabled={busy}
                onClick={(e) => { e.stopPropagation(); removePoint(i); }}
                title="Delete this deviation point and redraw"
              >
                <Trash2 className="w-3 h-3" />
              </Button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
