import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useCompanyStoreScope, filterDeliveriesByCompanyScope } from '@/components/utils/companyScope';
import { isFirstDeliveryForDisplay } from '../utils/SpecialSymbolsBadges';
import { haversineMeters } from '@/components/utils/geoUtils';
import { isAppDarkTheme } from '@/lib/utils';
import { MapContainer, Pane, Polyline } from "react-leaflet";
import "leaflet-rotate";
import '@/components/utils/leafletPatch';

// OWNER-APPROVED FIX (Dec 7 2026, Robert: "go for it"): the re-fly guard below
// used to be an ABSOLUTE test (0.08 zoom / 12 px), but the same GPS wobble moves
// the fitted zoom far more the closer the corner is. Measured for a 3 m wobble:
// 0.07 zoom at 60 m out, 0.10 at 40 m, 0.14 at 30 m. So far from the turn the
// guard held and the map was calm, while at a red light right before the corner
// it tripped on EVERY tick and restarted a 0.85 s glide - the "jitter" Robert
// reported that "gets worse the closer I get to the actual turn". The hold is
// now measured in METRES ON THE GROUND, which does not change with range: while
// the driver and the corner have each stayed put (only GPS noise), the framing
// is still valid and the map is left completely alone. A real move of 12 m, or a
// new corner, re-frames as before.
// 12 m is deliberately above parked GPS scatter (an 8 m-radius random walk),
// which a 6 m hold did NOT survive: measured over 20 simulated ticks parked at a
// red light, 6 m re-framed 10 times, 10 m re-framed 6 times, and 12 m re-framed
// once, while a car actually driving 8 m per tick still re-frames every other
// tick and a 1 m/tick creep still re-frames within 12 m of travel.
const TURN_HOLD_DRIVER_M = 12;  // driver drift ignored while framing a corner
const TURN_HOLD_CORNER_M = 3;   // corner drift ignored while framing it
const metersBetweenPoints = (a, b) => {
  const dLat = (b[0] - a[0]) * 111320;
  const dLng = (b[1] - a[1]) * 111320 * Math.cos((((a[0] + b[0]) / 2) * Math.PI) / 180);
  return Math.hypot(dLat, dLng);
};
import { getMapHeading } from "@/components/utils/mapHeading";
import "leaflet/dist/leaflet.css";
import L from "leaflet";
import { CachedTileLayer } from "../utils/hereTileCache";
import { base44 } from "@/api/base44Client";


const buildHereLightTileUrl = (apiKey) => `https://maps.hereapi.com/v3/base/mc/{z}/{x}/{y}/png?style=explore.day&size=512&apiKey=${apiKey}`;
const buildHereDarkTileUrl = (apiKey) => `https://maps.hereapi.com/v3/base/mc/{z}/{x}/{y}/png?style=explore.night&size=512&apiKey=${apiKey}`;
const buildHereSatelliteTileUrl = (apiKey) => `https://maps.hereapi.com/v3/base/mc/{z}/{x}/{y}/jpeg?style=satellite.day&size=512&apiKey=${apiKey}`;
const buildHereHybridBaseTileUrl = (apiKey) => `https://maps.hereapi.com/v3/base/mc/{z}/{x}/{y}/jpeg?style=satellite.day&size=512&apiKey=${apiKey}`;
const buildHereHybridOverlayTileUrl = (apiKey) => `https://maps.hereapi.com/v3/base/mc/{z}/{x}/{y}/png?style=hybrid.day&size=512&apiKey=${apiKey}`;
import { isMobileDevice, getUserAgentInfo } from "../utils/deviceUtils";
import { getHereApiKey } from "../utils/hereApiKeyStore";
import { getStoreColor } from "../utils/colorGenerator";
import { userHasRole, isAppOwner } from "../utils/userRoles";
import { sortUsers } from "../utils/sorting";
import { getPolylineColorForDriver } from "../utils/polylineColors";
import MapCrosshair from "./MapCrosshair";
import { fabControlEvents } from "@/components/utils/fabControlEvents";
import { buildMapPadding } from "./DashboardHelpers";
import { getRadiusFitZoom, DEFAULT_MAP_MAX_ZOOM, COMPLETED_ROUTE_RADIUS_KM } from "./completedRouteView";
import MapController from "./MapController";
import DriverLocationMarkers from "./DriverLocationMarkers";
import LiveDriverLocationMarker from "./LiveDriverLocationMarker";
import { computeOverlayUnhide } from "@/components/utils/mapOverlayUnhide";
import { fitPaddingAvoidingPanel } from '@/components/utils/mapFitAvoidPanel';
import { collectOverlayRects, collectMarkerRects, planCorrection } from '@/components/utils/mapMarkerOcclusion';
import { logMapFitDiag } from '@/components/dashboard/mapFitDiag';
import { decodeGooglePolyline } from "../utils/dynamicPolylineManager";
import HereTileUsageTracker from "./HereTileUsageTracker";
import { reconcileCyclingMarkers } from '@/components/utils/cyclingMarkerCoordSync';
import { getCyclingLocationsCached } from '@/components/utils/cyclingLocationCache';
import UnifiedRoutePolylines from "./UnifiedRoutePolylines";
import PickupMarkers from "./PickupMarkers";
import ClusterBadgeMarkers from "./ClusterBadgeMarkers";
import DeliveryMarkers from "./DeliveryMarkers";
import HomeMarkers from "./HomeMarkers";
import InterStoreMarkers from "./InterStoreMarkers";
import MapBreadcrumbs from "./MapBreadcrumbs";
import { createLiveLocationDot, bucketZoom } from "./MapIcons";
import { useRouteRecalcSignal } from "./useRouteRecalcSignal";
import { getInterStoreLocationSync, getInterStoreLocationForRecordSync, getInterStoreKindOf, isInterStoreDelivery, parseInterStoreDeliveryId } from "../utils/interStoreDisplayName";
import { interStoreKindFromPatientName } from '../utils/interStoreDisplayName';
import { countLegendStops } from "./legendStopCounter";
import { getCurrentDevice } from "../utils/deviceManager";
import { stopNumber } from '@/components/utils/stopNumber';

delete L.Icon.Default.prototype._getIconUrl;
L.Icon.Default.mergeOptions({
  iconRetinaUrl: "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.7.1/images/marker-icon-2x.png",
  iconUrl: "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.7.1/images/marker-icon.png",
  shadowUrl: "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.7.1/images/marker-shadow.png"
});

const DRIVER_COLORS = [
  "", 
  "#1E90FF", 
  "#FF69B4", 
  "#8A2BE2", 
  "#00CED1", 
  "#4B0082", 
  "#A0522D"
  ];
const FINISHED_STATUSES = ["completed", "failed", "cancelled"];
const ZOOM_LEVELS = { HIDE_ROUTES: 8, SIMPLIFY_ROUTES: 12, HIDE_NUMBERS: 11, HIDE_CIRCLES: 11, FULL_DETAIL: 13 };
// OWNER REQUEST (Oct 30 2026): co-located markers fan out like flower petals
// automatically at this zoom — 15 on phones, 16 on larger screens, the same
// levels the cycling start/end pins use.
const AUTO_FAN_ZOOM_DESKTOP = 16;
const AUTO_FAN_ZOOM_MOBILE = 15;
const autoFanZoom = (isMobile) => (isMobile ? AUTO_FAN_ZOOM_MOBILE : AUTO_FAN_ZOOM_DESKTOP);
const getDistanceMeters = (previousLocation, nextLocation) => {
  if (!previousLocation?.latitude || !previousLocation?.longitude) return Infinity;
  if (!nextLocation?.latitude || !nextLocation?.longitude) return 0;
  // Consolidated into geoUtils — identical math, single source of truth.
  return haversineMeters(previousLocation.latitude, previousLocation.longitude, nextLocation.latitude, nextLocation.longitude);
};

const hasDriverMovedEnoughForPhase2 = (previousLocation, nextLocation, minimumMeters = 50) => {
  if (!nextLocation?.latitude || !nextLocation?.longitude) return false;
  if (!previousLocation?.latitude || !previousLocation?.longitude) return true;
  return getDistanceMeters(previousLocation, nextLocation) > minimumMeters;
};

const getEdmDate = () => {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Edmonton",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date());
  return `${parts.find((p) => p.type === "year").value}-${parts.find((p) => p.type === "month").value}-${parts.find((p) => p.type === "day").value}`;
};

export const getDriverColor = (driver) => {
  if (!driver?.id) return "#607D8B";
  const paletteSize = DRIVER_COLORS.length - 1;
  let index = driver.sort_order;
  if (!(typeof index === "number" && index > 0 && index <= paletteSize)) {
    let hash = 0;
    for (const char of String(driver.id)) hash = char.charCodeAt(0) + ((hash << 5) - hash);
    index = (Math.abs(hash) % paletteSize) + 1;
  }
  return DRIVER_COLORS[index] || "#607D8B";
};

const getLocationKey = (lat, lng, zoom, capPrecision = null) => {
  let precision = zoom >= ZOOM_LEVELS.FULL_DETAIL ? 6 : zoom >= ZOOM_LEVELS.SIMPLIFY_ROUTES ? 4 : zoom >= ZOOM_LEVELS.HIDE_NUMBERS ? 3 : 2;
  // PENDING markers use a coarser cap (~10m tolerance) so multiple pending markers in
  // the same building/area stay clustered even when zoomed in past FULL_DETAIL.
  if (capPrecision != null && precision > capPrecision) precision = capPrecision;
  return `${Number(lat).toFixed(precision)},${Number(lng).toFixed(precision)}`;
};
// Helper: pending markers cap at precision 3 (~110m) so they stay clustered
// through ALL zoom levels. Precision 4 (owner report Oct 23 2026) was finer
// than the zoom 11-12 band: two pendings 11-110m apart (same building, not
// exact same coords) merged below 12 but SPLIT into separate keys at zoom
// 12+ — the stacked pins lost their count badge exactly at zoom 12, while
// active/finished markers (identical coords) never split. Cap 3 keeps the
// pending group key shared at every zoom, so badge + stacking + tap-fanning
// behave like active/finished clusters. Below zoom 12 the natural band
// precision is already <= 3, so nothing changes there.
const LOCATION_KEY_CAP_FOR_PENDING = 3;
const getLocationKeyCapForStatus = (status) => (status === 'pending' ? LOCATION_KEY_CAP_FOR_PENDING : null);

const dedupeById = (items) => {
  const map = new Map();
  (items || []).forEach((item) => {
    if (!item?.id) return;
    const existing = map.get(item.id);
    if (!existing) {
      map.set(item.id, item);
      return;
    }
    const existingTime = new Date(existing.updated_date || existing.location_updated_at || existing.created_date || 0).getTime();
    const nextTime = new Date(item.updated_date || item.location_updated_at || item.created_date || 0).getTime();
    if (nextTime >= existingTime) {
      map.set(item.id, item);
    }
  });
  return Array.from(map.values());
};

const getAppUserTimestamp = (user) => {
  const value = user?.location_updated_at || user?.updated_date || user?.created_date;
  return value ? new Date(value).getTime() : 0;
};

const mergeAppUsersByFreshness = (currentUsers = [], incomingUsers = []) => {
  const merged = new Map((currentUsers || []).map((user) => [user?.id || user?.user_id, user]).filter(([key]) => !!key));
  (incomingUsers || []).forEach((user) => {
    const key = user?.id || user?.user_id;
    if (!key) return;
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, user);
      return;
    }
    if (getAppUserTimestamp(user) < getAppUserTimestamp(existing)) return;
    // Accept every incoming location update — the map follow and marker position
    // must update on every GPS tick, even for small movements. The old 50m gate was
    // causing the shared marker to freeze until the driver moved 50m, making Phase 2/3
    // pan only every ~10 updates. Removed: marker dedup is handled upstream by the
    // GPS upload interval (15-30s cadence), not here in the render path.
    // Merge incoming over existing, but never let a location-only echo regress
    // driver_status.  If the incoming record's driver_status differs from existing
    // AND the incoming location_updated_at is identical (same WS tick), keep the
    // existing status — it was likely set by an explicit status-toggle write that
    // hasn't been reflected in this location-only echo yet.
    const mergedUser = { ...existing, ...user };
    if (existing.driver_status &&
        user.driver_status &&
        existing.driver_status !== user.driver_status) {
      // Protect against stale status echoes from the poller. The poller reads
      // from the server and may lag behind explicit status-change events by
      // several seconds. If the existing status was set recently (within 15s),
      // NEVER let a different incoming status overwrite it unless the incoming
      // record has a strictly newer updated_date (genuine server-side update).
      const existingTs = new Date(existing.location_updated_at || existing.updated_date || 0).getTime();
      const incomingTs = new Date(user.location_updated_at || user.updated_date || 0).getTime();
      const existingUpdatedTs = new Date(existing.updated_date || 0).getTime();
      const incomingUpdatedTs = new Date(user.updated_date || 0).getTime();
      const now = Date.now();
      const RECENT_STATUS_CHANGE_MS = 15000;

      // If the existing status was set very recently (within 15s), it came from
      // an explicit status-change event — protect it from any poller echo that
      // doesn't have a strictly newer updated_date.
      if ((now - existingUpdatedTs) < RECENT_STATUS_CHANGE_MS && incomingUpdatedTs <= existingUpdatedTs) {
        mergedUser.driver_status = existing.driver_status;
      }
      // Also protect active→off_duty regressions when timestamps are equal
      // (same-tick WS echo, common with location-only updates).
      else if (existing.driver_status === 'on_duty' || existing.driver_status === 'on_break') {
        if (user.driver_status === 'off_duty' && incomingTs <= existingTs) {
          mergedUser.driver_status = existing.driver_status;
        }
      }
    }
    merged.set(key, mergedUser);
  });
  return Array.from(merged.values());
};

function DeliveryMap({
  deliveries = [],
  allDeliveriesForDate = [],
  selectedDriverId = null,
  overlayDriverId = null,
  selectedDate = null,
  patients = [],
  stores = [],
  users = [],
  currentUser,
  driverLocations = [],
  showOtherDriverDeliveries = false,
  currentDriverLocation = null,
  deliveriesForLocationFilter = [],
  center = [53.5461, -113.4938],
  zoom = 12,
  setMapCenter = null,
  setMapZoom = null,
  shouldFitBounds = null,
  onBoundsFitted = null,
  onMarkerClick,
  mapMode = "auto-follow",
  onMapModeChange,
  autoFitBounds = true,
  showRoutes = true,
  showLegend = false,
  areCardsVisible = false,
  onLegendInteraction = () => {},
  onMapInteraction = () => {},
  onDoubleTap = () => {},
  retractClustersRef,
  stopCardsHeight = 75,
  currentToNextPolyline = null,
  showBreadcrumbs = false,
  breadcrumbsData = { historical: [], current: [] },
  statsCardPositioning = "",
  isStatsCardExpanded = false,
  statsCardRect = null,
  highlightedDeliveryId = null,
  areStopCardsVisible = false,
  onDriverRoutesCalculated = () => {},
  onMapReady = () => {},
  mapViewPhase = 1,
  isMapViewLocked = false,
  isRouteComplete = false,
  completedRouteCity = null,
  topOverlayHeight = 0,
  statsContainerBaseHeight = 0,
  immersiveHidden = false,
  mapStyle = "explore",
  statsOverlayElRef = null,
}) {
  const safeDeliveries = Array.isArray(deliveries) ? deliveries : [];
  const safeAllDeliveriesForDate = Array.isArray(allDeliveriesForDate) ? allDeliveriesForDate : [];
  const safePatients = Array.isArray(patients) ? patients : [];
  const safeStores = Array.isArray(stores) ? stores : [];
  // BOOT PERF (Oct 22 2026): the marker memo below resolved patient/store with
  // Array.find per delivery (O(deliveries x patients)). Boot rebuilds markers
  // several times while thousands of patients stream in, so those linear scans
  // were a big slice of the ~10s map-fill lag. Index once per list change.
  const patientById = useMemo(() => {
    const m = new Map();
    for (const p of safePatients) if (p?.id) m.set(p.id, p);
    return m;
  }, [safePatients]);
  const storeById = useMemo(() => {
    const m = new Map();
    for (const st of safeStores) if (st?.id) m.set(st.id, st);
    return m;
  }, [safeStores]);
  const isMobile = useMemo(() => isMobileDevice(), []);
  const [map, setMap] = useState(null);
  const [mapReady, setMapReady] = useState(false);
  const headingMapRef = useRef(null);

  // HEADS-UP TEST (owner request Nov 24 2026): keep the travel direction up
  // while the turn preview is active, and ease back to north when it ends.
  // The earlier attempt jittered because it set the bearing straight from raw
  // GPS heading every tick; this one uses a deadband plus a capped step per
  // frame, so it only moves when the heading really changed and never snaps
  // left/right. window.__mapBearing exposes the applied angle for debugging.
  useEffect(() => {
    if (!mapReady) return;
    const wrap = (deg) => ((deg + 540) % 360) - 180;
    // OWNER REPORTS (Nov 24 2026):
    //   1. the map kept turning while driving through the corner -> the bearing
    //      is latched to the turn (key), not tracked from live heading;
    //   2. the turn was taken the long way round (270 instead of 90) -> the
    //      eased multi-step sweep is gone. Each latch is now ONE absolute
    //      setBearing call, so there is no path to travel and no direction to
    //      get wrong; the map is simply at the new orientation.
    let applied = 0;
    let lockedKey = null;
    // OWNER REPORT (Nov 26 2026): pinch rotation snapped straight back to north in
    // every phase. Cause: this gate ran on every tick and forced bearing 0 whenever
    // heads-up was not allowed, which is always true outside Phase 2 — and it also
    // wiped the driver's own rotation. The fallback is now EDGE triggered: it fires
    // only when the FAB leaves Phase 2 or is unlocked by a manual pan/zoom.
    const readPhase = () => {
      try { return Number(window.__fabPhase); } catch { return NaN; }
    };
    const readLocked = () => {
      try { return window.__fabIsLocked === true; } catch { return false; }
    };
    // A pinch rotation (touchRotate) is the driver's own choice: hold it in every
    // phase until the compass is tapped or the FAB changes phase.
    let manualRotation = false;
    let programmaticAt = 0;
    let prevPhase = null;
    let prevLocked = null;
    // Owner rule Dec 4 2026: losing the FAB lock while still in Phase 2 stops
    // heads-up, and the map goes back north up once (not every tick).
    let unlockedNorthDone = false;
    // OWNER REQUEST (Nov 26 2026): returning north-up is ANIMATED, not a snap, so
    // the map swings back instead of jumping. One shared path for the FAB click,
    // the phase/lock fallback and the compass tap.
    let animating = false;
    let animStart = 0;
    let heldLoggedAt = 0;
    const goNorth = (duration = 340) => {
      const m = headingMapRef.current;
      // A turn-rotation swing must never keep writing the bearing under the
      // north-up swing (owner request Dec 14 2026 added the animated turn swing).
      stopRotAnim();
      manualRotation = false;
      // OWNER REPORT (Dec 4 2026): "tapping the compass returns the map almost
      // north up". Clearing lockedKey made the very next 120 ms tick see a NEW
      // corner key and rotate straight back to the turn heading. Latch the corner
      // that is already framed instead, so the reset HOLDS and only the next turn
      // re-rotates.
      try { lockedKey = (getMapHeading() || {}).key ?? null; } catch { lockedKey = null; }
      if (!m || typeof m.setBearing !== "function") {
        applied = 0;
        window.__mapBearing = 0;
        return;
      }
      const nowMs = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());
      const from = wrap(Number(typeof m.getBearing === 'function' ? m.getBearing() : applied) || 0);
      if (Math.abs(from) < 0.5) {
        animating = false;
        applied = 0;
        programmaticAt = Date.now();
        m.setBearing(0);
        window.__mapBearing = 0;
        return;
      }
      animating = true;
      animStart = Date.now();
      const t0 = nowMs();
      const ease = (t) => 1 - Math.pow(1 - t, 3);
      const frame = () => {
        const p = Math.min(1, (nowMs() - t0) / duration);
        const val = from * (1 - ease(p));
        programmaticAt = Date.now();
        try { m.setBearing(val); } catch { /* ignore */ }
        window.__mapBearing = p < 1 ? val : 0;
        if (p < 1) {
          requestAnimationFrame(frame);
        } else {
          animating = false;
          applied = 0;
        }
      };
      requestAnimationFrame(frame);
    };
    // ── TURN ROTATION ANIMATION (owner request Dec 14 2026) ────────────────
    // "the zoom in seems to have a fairly decent animation ... but what we don't
    // have animation on is the rotate. If the map stays zoomed in at one corner
    // and then rotates because the next turn is really close it snaps the map on
    // the map rotate instead of animating it." Each heading latch used to be ONE
    // absolute setBearing, so a chained corner jumped 30-90 degrees in a single
    // frame. The swing now eases over ROTATE_MS along the SHORTEST arc, retargets
    // from the live bearing when another corner arrives mid-swing, and refreshes
    // programmaticAt every frame so the driver's own pinch is never mistaken for
    // a programmatic rotation.
    const ROTATE_MS = 420;
    let rotFrame = null;
    const stopRotAnim = () => {
      if (rotFrame != null) {
        try { cancelAnimationFrame(rotFrame); } catch { /* ignore */ }
        rotFrame = null;
      }
    };
    const animateBearingTo = (mapInst, target, duration = ROTATE_MS) => {
      const nowMs = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());
      const from = wrap(Number(typeof mapInst.getBearing === 'function' ? mapInst.getBearing() : applied) || 0);
      const delta = wrap(target - from);          // shortest signed arc, -180..180
      stopRotAnim();
      if (Math.abs(delta) < 0.5) {
        applied = target;
        programmaticAt = Date.now();
        try { mapInst.setBearing(target); } catch { /* ignore */ }
        window.__mapBearing = target;
        return;
      }
      const t0 = nowMs();
      const ease = (t) => 1 - Math.pow(1 - t, 3);
      const frame = () => {
        const p = Math.min(1, (nowMs() - t0) / duration);
        const val = wrap(from + delta * ease(p));
        programmaticAt = Date.now();
        try { mapInst.setBearing(val); } catch { /* ignore */ }
        window.__mapBearing = p < 1 ? val : target;
        if (p < 1) {
          rotFrame = requestAnimationFrame(frame);
        } else {
          rotFrame = null;
          applied = target;
        }
      };
      applied = target;                            // latch now: step() must not re-fire mid-swing
      rotFrame = requestAnimationFrame(frame);
    };
    const step = () => {
      const map = headingMapRef.current;
      if (!map || typeof map.setBearing !== "function") return;
      if (animating) {
        // OWNER REPORT (Dec 1 2026): "it stopped rotating at these two moments".
        // A north-up swing that never gets its last animation frame (throttled or
        // occluded tab) left `animating` true forever, which killed every later
        // rotation for the rest of the session. The swing is 340 ms, so anything
        // still flagged after 1.5 s is abandoned.
        if (Date.now() - animStart > 1500) {
          // OWNER REPORT (Dec 4 2026, the same "almost north up"): abandoning the
          // swing used to reset the internal angle to 0 while leaving the map at
          // the last partial frame it applied, so the map sat a few degrees off
          // north with the state claiming it was already there. Finish it.
          animating = false;
          applied = 0;
          programmaticAt = Date.now();
          try { map.setBearing(0); } catch { /* ignore */ }
          window.__mapBearing = 0;
        }
        else return;   // let the north-up swing finish undisturbed
      }
      const phase = readPhase();
      const locked = readLocked();
      // HEADS-UP IS A PHASE-2 BEHAVIOUR, NOT A LOCK BEHAVIOUR (owner report
      // Dec 1 2026: the turn/arrival rotation stopped while the zoom kept
      // working). `isMapViewLocked` is only a short "don't let the map's own
      // echo fight the user" window and it flips false on a manual pan or a lock
      // timeout while the map is STILL in Phase 2 - gating the bearing on it
      // meant one unlock silenced the turn preview and the arrival rotation for
      // the rest of the drive, because the phase never changed to re-arm it.
      const inPhase2 = phase === 2;
      const leftPhase2 = prevPhase === 2 && phase !== 2;
      const enteredPhase2 = inPhase2 && prevPhase !== 2;
      const userControlling = (() => {
        try {
          return (window._userMapControlUntil || 0) > Date.now() || window._isUserTouchingMap === true;
        } catch { return false; }
      })();
      prevPhase = phase;
      prevLocked = locked;
      if (leftPhase2) {
        // North-up fallback, once, on the transition only, animated.
        goNorth();
        return;
      }
      if (enteredPhase2) {
        // Re-arm heads-up for the new turn preview.
        manualRotation = false;
        lockedKey = null;
        unlockedNorthDone = false;
      }
      const headingState = getMapHeading() || {};
      // Diagnostics for the "rotation stopped" report: only a held heading is
      // logged (never a quiet tick), at most once every 30 s.
      const heldHeading = headingState.heading != null;
      const logHeld = (why) => {
        if (!heldHeading) return;
        const nowMs = Date.now();
        if (nowMs - heldLoggedAt < 30000) return;
        heldLoggedAt = nowMs;
        console.warn(`[HeadsUp] held (${why}) phase=${phase} locked=${locked} manual=${manualRotation} user=${userControlling}`);
      };
      // OWNER RULE (Dec 4 2026): heads-up is a LOCKED-Phase-2 behaviour, not a
      // Phase-2 behaviour. "When the map cycle FAB is in Phase 2 but not locked
      // it's still attempting to rotate and zoom at a turn; this is only
      // supposed to run when it is locked." Unlocking comes from a manual pan or
      // zoom, so losing the lock also puts the map back north up, once.
      if (inPhase2 && !locked) {
        if (!unlockedNorthDone) { unlockedNorthDone = true; goNorth(); }
        logHeld('phase 2 unlocked');
        return;
      }
      if (inPhase2 && locked) unlockedNorthDone = false;
      if (manualRotation) { logHeld('driver pinched'); return; }   // hold whatever the driver pinched to
      if (!inPhase2) { logHeld('not phase 2'); return; }           // outside Phase 2 the map stays where it is
      if (userControlling) { logHeld('driver panning'); return; }
      const heading = headingState.heading;
      const key = headingState.key;
      let target = null;
      if (heading == null) {
        target = 0;
        lockedKey = null;
      } else if (key !== lockedKey) {
        lockedKey = key;
        // CSS rotate is clockwise-positive, so a compass heading of H points up
        // when the map is rotated by -H.
        target = wrap(-heading);
      }
      if (target == null) return;          // latched: leave the map alone
      if (wrap(target - applied) === 0) return;
      // Animated swing to the latched turn heading (owner request Dec 14 2026):
      // the zoom already eases in, so the rotation does too instead of snapping
      // when the next corner is close. animateBearingTo latches `applied`,
      // refreshes programmaticAt and tracks window.__mapBearing per frame.
      animateBearingTo(map, target);
    };
    // OWNER REQUEST (Nov 25 2026): the immersive north needle above the map-cycle
    // FAB reads the live rotation through this getter, so it always points at true
    // north no matter which way the turn preview has the map facing.
    try {
      window.__getMapBearing = () => {
        const m = headingMapRef.current;
        if (m && typeof m.getBearing === 'function') {
          const v = Number(m.getBearing());
          if (Number.isFinite(v)) return v;
        }
        const appliedNow = Number(window.__mapBearing);
        return Number.isFinite(appliedNow) ? appliedNow : 0;
      };
    } catch { /* no window */ }
    // Tap-to-north: the compass calls this. It also re-arms heads-up, so in
    // Phase 2 the next turn latch turns the map to the travel direction again.
    try {
      window.__resetMapNorth = () => goNorth();
      // Manual rotation detection: leaflet-rotate fires 'rotate' for a pinch. A
      // change we did not just cause is the driver's, so hold it.
      const onRotate = () => {
        const m = headingMapRef.current;
        if (!m || typeof m.getBearing !== 'function') return;
        const live = Number(m.getBearing());
        if (!Number.isFinite(live)) return;
        if (Date.now() - programmaticAt < 900) return;
        if (Math.abs(wrap(live - applied)) < 0.5) return;
        manualRotation = true;
        window.__mapBearing = live;
      };
      if (headingMapRef.current) headingMapRef.current.on('rotate', onRotate);
    } catch { /* no window */ }
    const timer = setInterval(step, 120);
    return () => {
      clearInterval(timer);
      stopRotAnim();
      try { delete window.__getMapBearing; } catch { /* ignore */ }
      try { delete window.__resetMapNorth; } catch { /* ignore */ }
      try { headingMapRef.current?.off?.('rotate'); } catch { /* ignore */ }
    };
  }, [mapReady]);
  const fanCanvasRenderer = useRef(null);
  const [fanRendererReady, setFanRendererReady] = useState(false);
  // OWNER REPORT (Nov 27 2026): "when the map rotates the clustered markers still
  // expand towards the north instead of upward in the new map rotation angle".
  // The petal spread is computed in PROJECTED pixels, which are geographic, so a
  // rotated map carried the fan round with it. This tick tracks the live map
  // bearing so the fan can be counter-rotated to stay upright ON SCREEN.
  const [mapBearingDeg, setMapBearingDeg] = useState(0);
  useEffect(() => {
    if (!mapReady) return;
    const readBearing = () => {
      try {
        const v = Number(typeof window.__getMapBearing === 'function' ? window.__getMapBearing() : window.__mapBearing);
        return Number.isFinite(v) ? v : 0;
      } catch (_) { return 0; }
    };
    const tick = () => {
      const b = readBearing();
      setMapBearingDeg((prev) => {
        const delta = ((b - prev + 540) % 360) - 180;
        return Math.abs(delta) < 1 ? prev : b;
      });
    };
    tick();
    const t = setInterval(tick, 250);
    return () => clearInterval(t);
  }, [mapReady]);
  const [currentZoom, setCurrentZoom] = useState(zoom);
  const [visibleBounds, setVisibleBounds] = useState(null);
  const [showZoomOverlay, setShowZoomOverlay] = useState(false);
  const zoomOverlayTimeoutRef = useRef(null);
  const interStoreWarnedRef = useRef(new Set());
  const markerRefs = useRef({});
  // ── Stats-overlay unhide candidates (owner spec Oct 16 2026) ────────────────
  // Live/self driver dot, shared driver dots, and INCOMPLETE stop markers
  // (anything not terminal). Kept in a ref so the shouldFitBounds executor
  // always reads fresh data without joining its dependency array.
  const unhideCandidatesRef = useRef([]);
  // TRUE rendered shared-dot list, reported by DriverLocationMarkers (merged
  // WS/SmartRefresh state — can be fresher than the `users` prop). Used for the
  // stats-overlay unhide check so the selected driver's / other drivers' shared
  // dots are checked at their ACTUAL painted positions.
  const sharedVisibleDriversRef = useRef([]);
  const [sharedLocationMarkersTick, setSharedLocationMarkersTick] = useState(0);

  // OWNER BUG (Nov 20 2026): Update GPS on an InterStore stop saved the new
  // coords but the map marker never moved. The marker memo below reads the
  // InterStoreLocation cache synchronously, and nothing in its dependency list
  // changed when that cache was re-indexed, so the old coords were reused.
  // This tick is bumped by the update events and added to the memo deps.
  const [interStoreGpsTick, setInterStoreGpsTick] = useState(0);
  useEffect(() => {
    const bump = () => setInterStoreGpsTick((v) => v + 1);
    window.addEventListener('interStoreGpsUpdated', bump);
    window.addEventListener('storeGpsUpdated', bump);
    return () => {
      window.removeEventListener('interStoreGpsUpdated', bump);
      window.removeEventListener('storeGpsUpdated', bump);
    };
  }, []);
  const handleVisibleDriversChange = useCallback((list) => {
    sharedVisibleDriversRef.current = Array.isArray(list) ? list : [];
    setSharedLocationMarkersTick((v) => v + 1);
  }, []);
  const popupTimeoutsRef = useRef({});
  const lastTappedRef = useRef({ id: null, time: 0 });
  const legendRef = useRef(null);
  const [legendLeft, setLegendLeft] = useState(null);
  const [fannedLocationKey, setFannedLocationKey] = useState(null);
  const [fadedMarkerHighlights, setFadedMarkerHighlights] = useState(new Set());
  const [realtimeAppUsers, setRealtimeAppUsers] = useState(Array.isArray(users) ? users : []);
  const [otherDriverDeliveries, setOtherDriverDeliveries] = useState([]);
  const [routeRenderKey, setRouteRenderKey] = useState(0);
  const [polylineRenderKey, setPolylineRenderKey] = useState(0);
  const [measuredTopOverlayHeight, setMeasuredTopOverlayHeight] = useState(0);
  // Seed immediately from the singleton — prevents blank map on first render
  const [hereApiKey, setHereApiKey] = useState(() => getHereApiKey() || null);
  const [tileLayerInstanceKey, setTileLayerInstanceKey] = useState(0);
  // ── MAP BOOT WATCHDOG (Oct 22 2026) ──────────────────────────────────────────
  // Owner report: APK dashboard loads fine but the map stays blank with a
  // spinner — no tiles, no markers, no polylines. That combination means one of
  // three boot gates never opened: Leaflet whenReady (map init), the HERE key,
  // or the map container collapsed to 0 size. This watchdog fires once 12s
  // after mount and reports exactly which gate stalled. console.log is
  // stripped by Terser in production builds, so the healthy line is local-only;
  // the STALL line is a console.warn so remoteLogger ships it to RemoteLogEntry
  // (one line per stalled boot — no storm when healthy).
  // Self-heal (owner request Nov 8 2026): a stalled boot is not just reported,
  // it is retried. First a size invalidation (the usual cause is a container
  // measured at 0 before the dashboard chrome settled), then, if the map still
  // never reports ready with stops on screen, one full remount. Empty
  // dashboards stay quiet: a dispatch station with no stops today has nothing
  // to paint, and repeating that line every couple of minutes buried the real
  // signal in the hourly digest.
  const [mapRemountKey, setMapRemountKey] = useState(0);
  const mapHealRef = useRef({ invalidated: 0, remounted: 0 });
  const mapBootWatchRef = useRef({ map: null, mapReady: false, key: null, deliveries: 0 });
  mapBootWatchRef.current.map = map || null;
  mapBootWatchRef.current.mapReady = mapReady || false;
  mapBootWatchRef.current.key = hereApiKey || null;
  mapBootWatchRef.current.deliveries = safeDeliveries?.length || 0;
  useEffect(() => {
    const mountedAt = Date.now();
    const tm = setTimeout(() => {
      try {
        const st = mapBootWatchRef.current;
        const el = document.querySelector('.leaflet-container');
        const sizeStr = el ? `${el.clientWidth}x${el.clientHeight}` : 'none';
        const line =
          `[MapBoot] whenReady=${st.map ? 'fired' : 'NOT-FIRED'} key=${st.key ? 'present' : 'MISSING'} ` +
          `mapReady=${st.mapReady ? 'yes' : 'no'} container=${sizeStr} deliveries=${st.deliveries} ` +
          `t=${Math.round((Date.now() - mountedAt) / 1000)}s`;
        const healthy = !!(st.map && st.key && st.mapReady && el && el.clientHeight > 0);
        if (healthy) {
          console.log(`[MapBoot] OK ${line}`);
          return;
        }
        if (st.deliveries === 0) {
          // Nothing to paint on this dashboard — local note only, never shipped.
          console.log(`[MapBoot] idle ${line}`);
          return;
        }
        console.warn(`[MapBoot] STALL ${line}`);
        // Retry in escalating steps instead of leaving a dead map on screen.
        try {
          const heal = mapHealRef.current;
          if (st.map && el && el.clientWidth > 0 && heal.invalidated < 2) {
            heal.invalidated += 1;
            try {
              st.map.invalidateSize();
              console.warn(`[MapBoot] HEAL invalidateSize #${heal.invalidated}`);
            } catch (e) {
              console.warn(`[MapBoot] HEAL invalidateSize #${heal.invalidated} THREW ${e?.message || e}`);
            }
            setTimeout(() => {
              const now = mapBootWatchRef.current;
              const el2 = document.querySelector('.leaflet-container');
              if (!now.mapReady && now.deliveries > 0 && el2 && el2.clientHeight > 0 && mapHealRef.current.remounted < 1) {
                mapHealRef.current.remounted += 1;
                console.warn('[MapBoot] HEAL remount #1');
                setMapRemountKey((k) => k + 1);
              }
            }, 6000);
          } else if (!st.mapReady && heal.remounted < 1) {
            heal.remounted += 1;
            console.warn('[MapBoot] HEAL remount #1');
            setMapRemountKey((k) => k + 1);
          }
        } catch { /* healing must never throw */ }
      } catch { /* watchdog must never throw */ }
    }, 12000);
    return () => clearTimeout(tm);
  }, []);
  const prevTileConfigRef = useRef({ style: null, base: null, overlay: null });
  // Track last non-zero stopCardsHeight so the crosshair position doesn't shift when
  // immersive mode zeros it out (areStopCardsVisible → false → stopCardsHeight prop → 0)
  const stableCrosshairHeightRef = useRef(stopCardsHeight > 0 ? stopCardsHeight : 75);
  if (stopCardsHeight > 0) stableCrosshairHeightRef.current = stopCardsHeight;
  // Stable BASE (non-expanded) stats container height. On mobile the map's
  // fit-bounds padding (getMapPadding) uses the stats CONTAINER's full height
  // (offsetTop + offsetHeight — includes the panel's top offset within the
  // dashboard), NOT just the inner card's height. Mirror that here by
  // preferring statsContainerBaseHeight over topOverlayHeight (inner card only),
  // and freeze the value whenever the stats card is expanded so the crosshair
  // never shifts on expand.
  const stableBaseStatsHeightRef = useRef(0);
  const stableStatsSource = statsContainerBaseHeight > 0 ? statsContainerBaseHeight : topOverlayHeight;
  if (!immersiveHidden && !isStatsCardExpanded && stableStatsSource > 0) {
    stableBaseStatsHeightRef.current = stableStatsSource;
  }
  const hasNotifiedMapReady = useRef(false);
  const prevDriverHomeMarkersRef = useRef([]);
  const prevDriverLocationMarkersRef = useRef([]);
  const prevDriverRoutesRef = useRef([]);

  const isViewingCurrentDate = useMemo(() => !selectedDate || selectedDate === getEdmDate(), [selectedDate]);
  const isAllDriversMode = useMemo(() => {
    // Treat empty string as "no driver selected" for dispatchers — NOT as all-drivers mode
    if (selectedDriverId === "all") return true;
    if (!selectedDriverId) return false;
    return new Set(safeDeliveries.map((d) => d?.driver_id).filter(Boolean)).size > 1;
  }, [selectedDriverId, safeDeliveries]);

  const { routeLocationSnapshot, routeRecalcVersion } = useRouteRecalcSignal({
    currentDriverLocation,
    realtimeAppUsers,
    currentUserId: currentUser?.id
  });

  useEffect(() => {
    if (Array.isArray(users) && users.length > 0) {
      setRealtimeAppUsers((prev) => mergeAppUsersByFreshness(prev, users));
    }
  }, [users]);

  useEffect(() => {
    let mounted = true;

    const loadHereApiKey = async () => {
      const { getOrFetchHereApiKey, clearHereApiKeyCache } = await import('@/components/utils/hereApiKeyStore');
      const key = await getOrFetchHereApiKey();
      if (mounted && key) {
        // Only update state (and thus re-render tiles) when the actual key value changes
        setHereApiKey(prev => (prev === key ? prev : key));
      }
    };

    const handleAppSettingsUpdated = async () => {
      // API key selection changed — bust the cache and re-fetch
      const { clearHereApiKeyCache, getOrFetchHereApiKey } = await import('@/components/utils/hereApiKeyStore');
      clearHereApiKeyCache();
      const key = await getOrFetchHereApiKey();
      if (mounted && key) {
        setHereApiKey(prev => (prev === key ? prev : key));
      }
    };

    loadHereApiKey();
    window.addEventListener("appSettingsUpdated", handleAppSettingsUpdated);

    return () => {
      mounted = false;
      window.removeEventListener("appSettingsUpdated", handleAppSettingsUpdated);
    };
  }, []);

  useEffect(() => {
    if (!retractClustersRef) return;
    retractClustersRef.current = () => setFannedLocationKey(null);
  }, [retractClustersRef]);

  useEffect(() => {
    if (routeRecalcVersion === 0 || mapViewPhase !== 2) return;
    setPolylineRenderKey((value) => value + 1);
  }, [routeRecalcVersion, mapViewPhase]);

  const effectiveTopOverlayHeight = topOverlayHeight || measuredTopOverlayHeight;
  useEffect(() => {
    const measureTopOverlay = () => {
      const anchor = document.querySelector('[data-spotlight-anchor]');
      const overlayContainer = anchor?.parentElement;
      const nextHeight = overlayContainer?.offsetHeight || anchor?.offsetHeight || 0;
      if (nextHeight > 0) {
        setMeasuredTopOverlayHeight(nextHeight);
      }
    };

    measureTopOverlay();
    window.addEventListener('resize', measureTopOverlay);
    return () => window.removeEventListener('resize', measureTopOverlay);
  }, [isStatsCardExpanded, highlightedDeliveryId]);

  useEffect(() => {
    const handleDriverLocationUpdate = (event) => {
      const appUsers = event?.detail?.appUsers;
      if (!Array.isArray(appUsers) || appUsers.length === 0) return;
      setRealtimeAppUsers((prev) => mergeAppUsersByFreshness(prev, appUsers));
    };

    const handleDeliveriesUpdate = () => {
      prevDriverRoutesRef.current = [];
      setRouteRenderKey((value) => value + 1);
      setFannedLocationKey(null);
    };

    // Center map on store when Accept All / Assign All is triggered
    const handleCenterMapOnStore = (event) => {
      const { lat, lng, radiusKm = 3 } = event.detail || {};
      if (!map || !Number.isFinite(lat) || !Number.isFinite(lng)) return;
      // Convert radius in km to a zoom level: zoom = log2(earth_circumference_px / (radiusKm * 2 * tile_size_ratio))
      // Practical approximation: 3km radius ≈ zoom 13.5 for most screen sizes
      const radiusZoom = Math.round((14.5 - Math.log2(radiusKm)) * 10) / 10;
      window._lastProgrammaticMapMove = Date.now();
      map.setView([lat, lng], radiusZoom, { animate: true, duration: 0.6 });
    };

    // Listen for explicit driver_status changes (On Duty / Off Duty / On Break)
    // and merge them immediately into realtimeAppUsers. This prevents the poller
    // from overwriting a fresh status change with stale off_duty data, which
    // causes the driver's shared location marker to flicker on other devices.
    const handleAppUserUpdated = (event) => {
      const appUser = event?.detail?.appUser;
      if (!appUser?.id && !appUser?.user_id) return;
      setRealtimeAppUsers((prev) => mergeAppUsersByFreshness(prev, [appUser]));
    };

    window.addEventListener("driverLocationsUpdated", handleDriverLocationUpdate);
    window.addEventListener("deliveriesUpdated", handleDeliveriesUpdate);
    window.addEventListener("routeOptimizationComplete", handleDeliveriesUpdate);
    window.addEventListener("centerMapOnStore", handleCenterMapOnStore);
    window.addEventListener("appUserUpdated", handleAppUserUpdated);
    return () => {
      window.removeEventListener("driverLocationsUpdated", handleDriverLocationUpdate);
      window.removeEventListener("deliveriesUpdated", handleDeliveriesUpdate);
      window.removeEventListener("routeOptimizationComplete", handleDeliveriesUpdate);
      window.removeEventListener("appUserUpdated", handleAppUserUpdated);
      window.removeEventListener("centerMapOnStore", handleCenterMapOnStore);
    };
  }, [map]);

  useEffect(() => {
    if (!selectedDate || !showOtherDriverDeliveries || !selectedDriverId || selectedDriverId === "all") {
      setOtherDriverDeliveries([]);
      return;
    }
    (async () => {
      try {
        const { offlineDB } = await import("./../../components/utils/offlineDatabase");
        let rows = await offlineDB.getByDate(offlineDB.STORES.DELIVERIES, selectedDate);
        if (!rows || rows.length === 0) {
          rows = await base44.entities.Delivery.filter({ delivery_date: selectedDate });
          await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, rows || []);
        }
        let others = (rows || []).filter((row) => row?.driver_id && row.driver_id !== selectedDriverId);
        // Overlay state (B): when an overlay driver is selected, restrict the "other drivers"
        // markers/routes to ONLY that driver's stops, instead of all other drivers.
        if (overlayDriverId) {
          others = others.filter((row) => row.driver_id === overlayDriverId);
        }
        setOtherDriverDeliveries(others);
      } catch {
        setOtherDriverDeliveries([]);
      }
    })();
  }, [selectedDate, selectedDriverId, showOtherDriverDeliveries, overlayDriverId]);

  const safeUsers = useMemo(() => {
    const mergedUsers = Array.isArray(realtimeAppUsers) && realtimeAppUsers.length > 0 ? [...realtimeAppUsers] : [...(Array.isArray(users) ? users : [])];
    const selectedDriverKey = selectedDriverId && selectedDriverId !== "all" ? selectedDriverId : null;
    if (selectedDriverKey && currentUser?.id === selectedDriverKey) {
      // CRITICAL: currentUser is served from a 30-minute TTL cache (auth.jsx
      // getEffectiveUser). Its TRANSIENT driver fields go stale immediately after
      // a DriverStatusToggle — the toggle updates the AppUser record + appUsers
      // state but deliberately never re-fetches the effective user (that would
      // trigger a full data reload). Spreading raw currentUser over the fresh
      // AppUser record made offDutyDriverIds (UnifiedRoutePolylines) see a stale
      // off_duty/on_break status, permanently suppressing the blue current-leg
      // polyline even after the driver returned on duty. Strip the transient
      // fields so the AppUser-sourced record (which receives live status toggles,
      // GPS uploads, and WS sync) stays the sole authority for them.
      const {
        driver_status, location_tracking_enabled, location_updated_at,
        current_latitude, current_longitude, last_seen_at,
        // HOME COORDS (Oct 22 2026): the AppUser record is the sole authority —
        // the cached effective user can carry stale or foreign home coords
        // (owner report: Robert's own-route view lost his home marker because
        // the merge overwrote his record's home coords from the 30-min-TTL /
        // persisted cache). Strip them like the transient fields above.
        home_latitude, home_longitude,
        ...stableCurrentUser
      } = currentUser || {};
      const existingIndex = mergedUsers.findIndex((user) => user?.id === selectedDriverKey || user?.user_id === selectedDriverKey);
      if (existingIndex >= 0) {
        mergedUsers[existingIndex] = { ...mergedUsers[existingIndex], ...stableCurrentUser };
      } else {
        // Driver not in appUsers yet — push stable fields only. No driver_status
        // means offDutyDriverIds fails OPEN (leg renders), which is correct:
        // a missing record must never guess the driver off duty. Home coords
        // are re-added here: they were stripped from stableCurrentUser for the
        // OVERWRITE branch (AppUser record stays the authority), but in this
        // push branch there is no record to protect — fall back to the cached
        // user's coords so the home marker still renders.
        mergedUsers.push({ ...stableCurrentUser,
          ...(currentUser?.home_latitude != null && currentUser?.home_longitude != null
            ? { home_latitude: currentUser.home_latitude, home_longitude: currentUser.home_longitude }
            : {}) });
      }
    }
    return mergedUsers;
  }, [realtimeAppUsers, users, currentUser, selectedDriverId]);

  const driverTravelModes = useMemo(() => {
    const modes = {};
    safeUsers.forEach((user) => {
      const mode = user?.preferred_travel_mode;
      if (user?.id) modes[user.id] = mode;
      if (user?.user_id) modes[user.user_id] = mode;
    });
    return modes;
  }, [safeUsers]);

  const driverLookupMap = useMemo(() => {
    const map = new Map();
    safeUsers.forEach((user) => {
      if (user?.id) map.set(user.id, user);
      if (user?.user_id) map.set(user.user_id, user);
    });
    return map;
  }, [safeUsers]);

  // Selected company's stores (app owner only; null = every company).
  const { storeIds: companyStoreIds, companyIds: activeCompanyIds } = useCompanyStoreScope();

  const deliveriesToShow = useMemo(() => {
    // COMPANY GATE (owner report Dec 15 2026): the Show-All path below merges
    // otherDriverDeliveries and the whole date slice, both of which ignore the
    // dashboard's own filter, so the map kept pinning another company's stops.
    // Every row the map draws passes through the company scope last.
    const _scope = (rows) => filterDeliveriesByCompanyScope(rows, companyStoreIds, activeCompanyIds);
    if (!showOtherDriverDeliveries) {
      return _scope(safeDeliveries);
    }

    const fallbackDeliveriesForSelectedDate = selectedDate
      ? safeAllDeliveriesForDate.filter((delivery) => delivery?.delivery_date === selectedDate)
      : safeAllDeliveriesForDate;
    const baseDeliveries = safeDeliveries.length > 0 ? safeDeliveries : fallbackDeliveriesForSelectedDate;
    if (otherDriverDeliveries.length === 0) return _scope(baseDeliveries);
    return _scope(dedupeById([...baseDeliveries, ...otherDriverDeliveries]));
  }, [safeDeliveries, safeAllDeliveriesForDate, otherDriverDeliveries, showOtherDriverDeliveries, selectedDate, companyStoreIds]);

  const driverNameLookupMap = useMemo(() => {
    const map = new Map();
    safeUsers.forEach((user) => {
      const resolvedName = user?.user_name || user?.full_name || user?.driverName || user?.driver_name;
      if (!resolvedName) return;
      if (user?.id) map.set(user.id, resolvedName);
      if (user?.user_id) map.set(user.user_id, resolvedName);
    });
    deliveriesToShow.forEach((delivery) => {
      const resolvedName = delivery?.driver_name || delivery?.driver?.user_name || delivery?.driver?.full_name;
      if (!resolvedName || !delivery?.driver_id || map.has(delivery.driver_id)) return;
      map.set(delivery.driver_id, resolvedName);
    });
    return map;
  }, [safeUsers, deliveriesToShow]);

  // Step 1: Build stable marker objects — does NOT depend on currentZoom.
  // This prevents zoom changes from rebuilding all markers and flickering the map.
  const { rawPickupMarkers, rawDeliveryMarkers, hasIncompleteStops } = useMemo(() => {
    const pickups = [];
    const deliveriesOut = [];
    const hasIncomplete = deliveriesToShow.some((delivery) => delivery && !FINISHED_STATUSES.includes(delivery.status));

    deliveriesToShow.forEach((delivery) => {
      if (!delivery) return;

      if (delivery.is_cycling_marker) {
        // Prefer dedicated cycling_latitude/longitude; fall back to plain latitude/longitude
        // so markers still render even if the backend omits the cycling_ prefix fields.
        const cycLat = Number(delivery.cycling_latitude ?? delivery.latitude);
        const cycLng = Number(delivery.cycling_longitude ?? delivery.longitude);
        if (!Number.isFinite(cycLat) || !Number.isFinite(cycLng)) {
          console.warn('[DeliveryMap] cycling marker missing coords, skipped:', delivery.id, {
            cycling_latitude: delivery.cycling_latitude,
            cycling_longitude: delivery.cycling_longitude,
            latitude: delivery.latitude,
            longitude: delivery.longitude,
          });
          return;
        }
        const driver = driverLookupMap.get(delivery.driver_id) || (delivery.driver_name ? { id: delivery.driver_id, user_name: delivery.driver_name, full_name: delivery.driver_name } : null);
        const isStart = delivery.delivery_notes === 'Cycling Route Start';
        deliveriesOut.push({
          ...delivery,
          latitude: cycLat,
          longitude: cycLng,
          driver,
          pinColor: isStart ? '#16a34a' : '#dc2626',
          number: stopNumber(delivery, 0),
          markerType: 'cycling',
          isOtherDriver: !!(selectedDriverId && selectedDriverId !== "all" && delivery.driver_id !== selectedDriverId),
        });
        return;
      }

      const store = storeById.get(delivery.store_id) || null;
      const driver = driverLookupMap.get(delivery.driver_id) || (delivery.driver_name ? { id: delivery.driver_id, user_name: delivery.driver_name, full_name: delivery.driver_name } : null);
      const isOtherDriver = !!(selectedDriverId && selectedDriverId !== "all" && delivery.driver_id !== selectedDriverId);
      // A store owner gets the same placeholder rule as a dispatcher (owner
      // directive Dec 15 2026: store-owner map markers act like a dispatcher's).
      const isCurrentUserDispatcher = currentUser &&
        (userHasRole(currentUser, "dispatcher") || userHasRole(currentUser, "store_owner"));
      const isStopInDispatcherStore = !!(isCurrentUserDispatcher && currentUser?.store_ids?.includes(delivery.store_id));
      const useDispatcherPlaceholder = isCurrentUserDispatcher && !isStopInDispatcherStore;

      // ── INTERSTORE DROP-OFF IS A DELIVERY, NOT A STORE PICKUP ─────────────
      // OWNER REPORT Nov 16 2026: "my interstore deliveries keep changing to store
      // pickups instead of being left like a regular delivery marker and using the
      // interstore locations database for their data." An ISD- stop has no patient_id,
      // so it used to fall through to the pickup branch below and render as a store
      // pickup at the destination store. It is a normal DELIVERY marker whose name,
      // address and coordinates come from the InterStoreLocation entity.
      // ISP- (interstore PICKUP at the source store) is genuinely a pickup and keeps
      // the pickup branch.
      const _interStoreKind = getInterStoreKindOf(delivery);
      const _isInterStoreId = !!_interStoreKind;
      const _isInterStorePickupStop = _interStoreKind === 'ISP';
      if (!delivery.patient_id && _isInterStoreId && !_isInterStorePickupStop) {
        // OWNER REPORT Nov 16 2026: a recreated InterStore drop-off is saved with a plain
        // DID- delivery_id, so phone-based lookup fails. Resolve by the entity id stored on
        // the record (_interstore_dest_id), then fall back to the record's own coords.
        const _loc = getInterStoreLocationForRecordSync(delivery);
        let _lat = Number(_loc?.store_latitude ?? delivery.latitude);
        let _lng = Number(_loc?.store_longitude ?? delivery.longitude);
        if (!Number.isFinite(_lat) || !Number.isFinite(_lng) || _lat === 0 || _lng === 0) {
          if (!interStoreWarnedRef.current.has(delivery.id || delivery.delivery_id)) {
            interStoreWarnedRef.current.add(delivery.id || delivery.delivery_id);
            console.warn('[DeliveryMap] InterStore drop-off has no location coords yet:', delivery.delivery_id);
          }
          return;
        }
        deliveriesOut.push({
          ...delivery,
          latitude: _lat,
          longitude: _lng,
          patient: null,
          driver,
          store: _loc ? {
            ...(store || {}),
            name: _loc.store_name || (store || {}).name,
            store_name: _loc.store_name || (store || {}).store_name,
            address: _loc.store_address || (store || {}).address,
            store_address: _loc.store_address || (store || {}).store_address,
            phone: _loc.store_phone || (store || {}).phone,
            phone_number: _loc.store_phone || (store || {}).phone_number,
            isInterStoreLocation: true
          } : store,
          pinColor: isAllDriversMode
            ? getPolylineColorForDriver(delivery.driver_id, (driver || driverLookupMap.get(delivery.driver_id))?.sort_order)
            : (store ? getStoreColor(store) : '#6B7280'),
          number: stopNumber(delivery, 0),
          isFirstTime: !!delivery.first_delivery,
          isNextInLine: !!delivery.isNextDelivery,
          isDriverOnDuty: driver?.driver_status === 'on_duty',
          markerType: 'delivery',
          isInterStoreDelivery: true,
          isInterStoreDropoff: true,
          useSimpleCircle: (showOtherDriverDeliveries && isOtherDriver) || useDispatcherPlaceholder,
          isOtherDriver: isOtherDriver || useDispatcherPlaceholder,
          isReturn: false
        });
        return;
      }

      if (delivery.patient_id) {
        const patient = patientById.get(delivery.patient_id) || null;
        if (!patient?.latitude || !patient?.longitude) return;
        deliveriesOut.push({
          ...delivery,
          latitude: patient.latitude,
          longitude: patient.longitude,
          patient,
          driver,
          store,
          pinColor: isAllDriversMode
              ? getPolylineColorForDriver(delivery.driver_id, (driver || driverLookupMap.get(delivery.driver_id))?.sort_order)
              : (store ? getStoreColor(store) : "#6B7280"),
          number: stopNumber(delivery, 0),
          // OWNER REPORT (Nov 23 2026): the marker showed the new-delivery icon
          // for patients with real history because it read the raw
          // first_delivery flag while the stop card stayed quiet. Both now use
          // the shared rule, so patient history always wins.
          isFirstTime: isFirstDeliveryForDisplay(delivery, patient),
          isNextInLine: !!delivery.isNextDelivery,
          isDriverOnDuty: driver?.driver_status === 'on_duty',
          markerType: "delivery",
          useSimpleCircle: (showOtherDriverDeliveries && isOtherDriver) || useDispatcherPlaceholder,
          isOtherDriver: isOtherDriver || useDispatcherPlaceholder,
          isReturn: `${patient?.full_name || delivery.patient_name || ""}`.toLowerCase().includes("return"),
          // OWNER REQUEST (Nov 23 2026): a stop typed in with (ISP)/(ISD) inside
          // the patient name is still a patient row (real coords, real
          // patient_id) but it must be highlighted like every other inter-store
          // stop. The tag rides on the marker; coords and record type are
          // untouched, so map bounds and routing behave exactly as before.
          interStoreNameTag: interStoreKindFromPatientName({ patient, delivery })
        });
        return;
      }

      let pickupLat = store?.latitude;
      let pickupLng = store?.longitude;
      const isInterStore = isInterStoreDelivery(delivery.delivery_id);
      if (isInterStore) {
        const interStoreLoc = getInterStoreLocationSync(delivery.delivery_id);
        if (interStoreLoc?.store_latitude && interStoreLoc?.store_longitude) {
          pickupLat = interStoreLoc.store_latitude;
          pickupLng = interStoreLoc.store_longitude;
        }
      }
      if (!pickupLat || !pickupLng) return;
      // For interstore pickups, resolve the source store via the delivery_id's
      // assignedStorePhone — same logic as StopCard.jsx's ispSourceStore — so the
      // marker color matches the stop card's store badge instead of using the
      // origin store (delivery.store_id) which may be a different store.
      let markerStore = store;
      let markerColor = getStoreColor(store);
      if (isInterStore) {
        const parsed = parseInterStoreDeliveryId(delivery.delivery_id);
        const toPhone = parsed?.assignedStorePhone;
        if (toPhone) {
          const byPhone = safeStores.find((s) => s?.phone && String(s.phone).replace(/\D/g, '') === toPhone);
          if (byPhone) {
            markerStore = byPhone;
            markerColor = getStoreColor(byPhone);
          }
        }
      }
      pickups.push({
        ...delivery,
        latitude: pickupLat,
        longitude: pickupLng,
        store: markerStore,
        driver,
        pinColor: markerColor,
        number: stopNumber(delivery, 0),
        markerType: "pickup",
        isInterStorePickup: isInterStore,
        useSimpleCircle: false,
        isOtherDriver,
        isDriverOnDuty: driver?.driver_status === 'on_duty'
      });
    });

    return { rawPickupMarkers: pickups, rawDeliveryMarkers: deliveriesOut, hasIncompleteStops: hasIncomplete };
  }, [deliveriesToShow, safeStores, safePatients, patientById, storeById, driverLookupMap, selectedDriverId, currentUser, showOtherDriverDeliveries, isAllDriversMode, interStoreGpsTick]);

  // Step 2: Apply zoom-dependent duplicate counts and grouping maps separately.
  // Zoom changes only recompute counts/groups — the stable marker objects from Step 1 are reused.
  // CRITICAL: bucket `currentZoom` so the memo reference only shifts when the zoom band
  // actually changes. Within a band (e.g. 13+ or 12–13) precision + baseSize are identical
  // so the marker set is reusable — no React re-render of the marker tree, no icon
  // re-creation, no Leaflet DOM churn on every fractional wheel tick.
  const bucketedZoom = bucketZoom(currentZoom);
  const { pickupMarkers, groupedPickupMarkers, deliveryMarkers, groupedDeliveryMarkers } = useMemo(() => {
    const allMarkers = [...rawPickupMarkers, ...rawDeliveryMarkers];
    const clusterKeyByMarker = new Map();
    const counts = new Map();

    // OWNER SPEC (Oct 23 2026): a pending marker sitting at the EXACT same
    // coordinates as an active/finished/pickup marker must cluster with it at
    // EVERY zoom level. The old blanket pending cap (precision 4) split them
    // at FULL_DETAIL (active markers use precision 6): the pending pin hid
    // behind the in-transit pin with NO badge and NO fan access at high zoom.
    // Fix: pending markers join their exact-precision key when a non-pending
    // marker already holds it; otherwise they keep the coarser pending cap so
    // same-building pending markers stay clustered at high zoom (unchanged).
    const isCyclingMarker = (m) => m.is_cycling_marker || m.markerType === 'cycling';
    const isPendingMarker = (m) => m.status === 'pending' && !isCyclingMarker(m);
    const bandKey = (m) => getLocationKey(m.latitude, m.longitude, bucketedZoom, null);
    const pendingCappedKey = (m) => getLocationKey(m.latitude, m.longitude, bucketedZoom, LOCATION_KEY_CAP_FOR_PENDING);

    // Pass 1: non-pending markers (pickups, active, finished) at band precision.
    // OWNER REPORT (Nov 2 2026): cycling start/end markers must NEVER join a
    // cluster — they carry their own paired start/end visuals and their own
    // fan-out at larger zoom levels, so a red count badge on top of them and
    // petal spokes radiating out of them were double-coding the same thing.
    // Each cycling marker gets a UNIQUE cluster key: count 1, so no badge, no
    // spokes, no generic fan, and the pair rendering is untouched.
    allMarkers.forEach((marker, markerIndex) => {
      if (!marker || isPendingMarker(marker)) return;
      const key = isCyclingMarker(marker)
        ? `cycling::${marker.id || marker.delivery_id || `idx-${markerIndex}`}`
        : bandKey(marker);
      clusterKeyByMarker.set(marker, key);
      counts.set(key, (counts.get(key) || 0) + 1);
    });

    // Pass 2: pending markers — exact key if a non-pending marker is already
    // there (identical coordinates), otherwise the coarser pending cap.
    allMarkers.forEach((marker) => {
      if (!marker || !isPendingMarker(marker)) return;
      const exactKey = bandKey(marker);
      const cappedKey = pendingCappedKey(marker);
      const key = exactKey !== cappedKey && counts.has(exactKey) ? exactKey : cappedKey;
      clusterKeyByMarker.set(marker, key);
      counts.set(key, (counts.get(key) || 0) + 1);
    });

    const groupedPickupsMap = new Map();
    const groupedDeliveriesMap = new Map();

    const pickupMarkersWithCounts = rawPickupMarkers.map((marker) => {
      const key = clusterKeyByMarker.get(marker) || bandKey(marker);
      if (!groupedPickupsMap.has(key)) groupedPickupsMap.set(key, []);
      const withCount = { ...marker, duplicateCount: counts.get(key) || 1, locationKey: key };
      groupedPickupsMap.get(key).push(withCount);
      return withCount;
    });

    const deliveryMarkersWithCounts = rawDeliveryMarkers.map((marker) => {
      const key = clusterKeyByMarker.get(marker) || bandKey(marker);
      if (!groupedDeliveriesMap.has(key)) groupedDeliveriesMap.set(key, []);
      const withCount = { ...marker, duplicateCount: counts.get(key) || 1, locationKey: key };
      groupedDeliveriesMap.get(key).push(withCount);
      return withCount;
    });

    return {
      pickupMarkers: pickupMarkersWithCounts,
      groupedPickupMarkers: groupedPickupsMap,
      deliveryMarkers: deliveryMarkersWithCounts,
      groupedDeliveryMarkers: groupedDeliveriesMap,
    };
  }, [rawPickupMarkers, rawDeliveryMarkers, bucketedZoom]);

  // OWNER RULE (Nov 27 2026): cycling markers always take the saved
  // CyclingLocation coords, and the delivery copy is rewritten when it differs.
  // Runs once per distinct marker-coordinate fingerprint (debounced) so the
  // convergence write can never loop on itself.
  const cyclingFingerprint = useMemo(() => (deliveriesToShow || [])
    .filter((d) => d?.is_cycling_marker)
    .map((d) => `${d.id}:${d.cycling_latitude ?? d.latitude}:${d.cycling_longitude ?? d.longitude}:${d.cycling_location_name || ''}`)
    .sort()
    .join('|'), [deliveriesToShow]);
  const cyclingSyncedFingerprintRef = useRef('');
  useEffect(() => {
    if (!cyclingFingerprint) return;
    if (cyclingSyncedFingerprintRef.current === cyclingFingerprint) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const markers = (deliveriesToShow || []).filter((d) => d?.is_cycling_marker);
        if (!markers.length) return;
        const locations = await getCyclingLocationsCached();
        if (cancelled) return;
        const moved = await reconcileCyclingMarkers({ deliveries: markers, locations });
        if (cancelled) return;
        cyclingSyncedFingerprintRef.current = cyclingFingerprint;
        if (moved.length) {
          console.log('[DeliveryMap] cycling markers pulled to saved spot coords:', moved.length);
        }
      } catch (err) {
        console.warn('[DeliveryMap] cycling marker coord sync skipped:', err?.message);
      }
    }, 1800);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [cyclingFingerprint, deliveriesToShow]);


  // ONE count badge per co-located group (owner spec Oct 23 2026), centered
  // on the group's centroid — pickups + deliveries combined (a location can
  // hold both). Stays at the center point when the cluster fans out, so it
  // must live OUTSIDE the fanned marker positions. Count = the same number
  // the old per-marker badges showed (group size at the shared cluster key).
  const clusterBadges = useMemo(() => {
    const badges = [];
    const keys = new Set([...groupedPickupMarkers.keys(), ...groupedDeliveryMarkers.keys()]);
    for (const key of keys) {
      const all = [
        ...(groupedPickupMarkers.get(key) || []),
        ...(groupedDeliveryMarkers.get(key) || []),
      ];
      if (all.length < 2) continue;
      let lat = 0;
      let lng = 0;
      let valid = 0;
      for (const m of all) {
        const mLat = Number(m?.latitude);
        const mLng = Number(m?.longitude);
        if (Number.isFinite(mLat) && Number.isFinite(mLng)) {
          lat += mLat;
          lng += mLng;
          valid++;
        }
      }
      if (valid === 0) continue;
      badges.push({
        key,
        lat: lat / valid,
        lng: lng / valid,
        count: all.length,
      });
    }
    return badges;
  }, [groupedPickupMarkers, groupedDeliveryMarkers]);

  // ── CLUSTER FAN ORIGIN (owner bug report Oct 30 2026) ──────────────────────
  // The petal spokes and the petals themselves MUST radiate from the same point,
  // otherwise they detach. They didn't: pending markers cluster on a key rounded
  // to ~110m (LOCATION_KEY_CAP_FOR_PENDING = 3), the spokes were drawn from THAT
  // rounded coordinate while each pin fanned out from its own real position — up
  // to ~80m apart at zoom 16 (~55px). Result: two properly fanned pending pins,
  // and a floating dashed V somewhere else. Both now use ONE origin per cluster:
  // the true centroid of the markers in it (same point the count badge sits on).
  const clusterOrigins = useMemo(() => {
    const origins = new Map();
    const keys = new Set([...groupedPickupMarkers.keys(), ...groupedDeliveryMarkers.keys()]);
    for (const key of keys) {
      const all = [
        ...(groupedPickupMarkers.get(key) || []),
        ...(groupedDeliveryMarkers.get(key) || []),
      ];
      if (all.length < 2) continue; // single marker fans from its own coords
      let lat = 0;
      let lng = 0;
      let valid = 0;
      for (const m of all) {
        const mLat = Number(m?.latitude);
        const mLng = Number(m?.longitude);
        if (Number.isFinite(mLat) && Number.isFinite(mLng)) {
          lat += mLat;
          lng += mLng;
          valid++;
        }
      }
      if (valid > 0) {
        origins.set(key, { lat: lat / valid, lng: lng / valid });
        continue;
      }
      const [kLat, kLng] = String(key).split(',').map(Number);
      if (Number.isFinite(kLat) && Number.isFinite(kLng)) origins.set(key, { lat: kLat, lng: kLng });
    }
    return origins;
  }, [groupedPickupMarkers, groupedDeliveryMarkers]);

  const driverLocationMarkers = useMemo(() => {
    const today = getEdmDate();
    if (selectedDate && selectedDate < today) {
      prevDriverLocationMarkersRef.current = [];
      return [];
    }

    const isAdmin = currentUser && userHasRole(currentUser, "admin");
    const _isAppOwner = isAppOwner(currentUser);
    const isDriver = currentUser && userHasRole(currentUser, "driver");
    const isDispatcher = currentUser && userHasRole(currentUser, "dispatcher") && !isAdmin && !isDriver;
    // OWNER DIRECTIVE (Dec 15 2026): "map markers for Store Owners should act the
    // same as they do for Dispatchers." A store_owner-only account used to fall
    // through every branch below as an unknown role and lose every other driver's
    // live dot, so it is treated exactly like a dispatcher here: all on-duty and
    // on-break drivers in its city, no Share Location gate, and never narrowed by
    // the selected-driver filter.
    const isStoreOwnerViewer = currentUser && userHasRole(currentUser, "store_owner") && !isAdmin && !isDriver;
    const isDispatcherLike = isDispatcher || isStoreOwnerViewer;
    const currentUserId = currentUser?.id;
    const currentUserCityId = currentUser?.city_id;
    const now = Date.now();
    const fiveMinutesMs = 5 * 60 * 1000;
    // Location markers should NOT be filtered by selectedDriverId for admins,
    // app owner, dispatchers, or drivers — they always see all eligible drivers' live GPS
    // dots per the role-based visibility rules above (city/on_duty/location_tracking_enabled).
    // The selectedDriverId filter only applies to delivery stop markers (stops, routes, polylines).
    const skipDriverSelectionFilter = isAdmin || _isAppOwner || isDispatcherLike || isDriver;

    const markers = safeUsers.map((user) => {
      if (!user?.id || user.status === "inactive") return null;
      if (!user.current_latitude || !user.current_longitude) return null;
      const isSelf = user.id === currentUserId || user.user_id === currentUserId;

      // ── GLOBAL HEARTBEAT CHECK — non-self markers require location update within 5 min ──
      // OWNER REPORT (Dec 12 2026): a driver on break dropped off the map entirely.
      // An ACTIVE-DUTY driver (on duty or on break) is exempt from this gate: the
      // Oct 16 rule is that a stale active driver stays visible and turns ORANGE
      // (createDriverIcon already does that). Break is active duty, and a
      // backgrounded WebView throttles the 15s heartbeat, so the old gate here
      // deleted the marker before the staleness colour could ever apply.
      if (!isSelf) {
        const locUpdatedAt = user.location_updated_at ? new Date(user.location_updated_at).getTime() : 0;
        const _activeDutyDriver = user.driver_status === 'on_duty' || user.driver_status === 'on_break';
        if (!locUpdatedAt || ((now - locUpdatedAt) > fiveMinutesMs && !_activeDutyDriver)) return null;
      }

      // ── VISIBILITY RULES (single source of truth for location marker visibility) ──
      // App Owner: sees ANY driver with a recent heartbeat — no gate on driver_status,
      // location_tracking_enabled, or city. Marker COLOR reflects duty status/staleness.
      if (_isAppOwner && !isSelf) {
        // No status/city/location_tracking_enabled check — app owner sees all broadcasting drivers
        // (heartbeat recency already checked above, inactive already filtered above)
      } else if (isAdmin && !isSelf) {
        // Admin: sees all on-duty and on-break drivers for the selected city
        if (user.driver_status !== 'on_duty' && user.driver_status !== 'on_break') return null;
      } else if (isDispatcherLike && !isSelf) {
        // Dispatcher (and a store owner, same rule): sees all on-duty and on-break
        // drivers in their same city — no Share Location gate.
        if (user.driver_status !== 'on_duty' && user.driver_status !== 'on_break') return null;
      } else if (isDriver && !isSelf) {
        // Driver: sees same-city drivers with Share Location ON — no On Duty gate.
        // Location sharing auto-turns off when off duty/break, but can be left on manually.
        if (!user.location_tracking_enabled) return null;
        // Same-city check for drivers
        if (currentUserCityId && user.city_id && user.city_id !== currentUserCityId) return null;
      } else if (!isSelf) {
        return null; // Unknown role — no visibility
      }

      // City filter for admins (not app owner — app owner sees all regardless of city)
      if (isAdmin && !_isAppOwner && currentUserCityId && user.city_id && user.city_id !== currentUserCityId) return null;

      // Driver selection filter — only applies to non-admin/app-owner/dispatcher viewers
      // (admins, app owner, dispatchers always see ALL eligible driver location markers)
      if (!skipDriverSelectionFilter) {
        if (!showOtherDriverDeliveries && selectedDriverId && selectedDriverId !== "all" && !isSelf && user.id !== selectedDriverId && user.user_id !== selectedDriverId) return null;
        if (!showOtherDriverDeliveries && selectedDriverId && selectedDriverId !== "all" && isSelf && selectedDriverId !== currentUserId) return null;
        // Overlay state: when an overlay driver is selected, only show the active driver's,
        // the overlay driver's, and the current user's own location markers.
        if (showOtherDriverDeliveries && overlayDriverId && selectedDriverId && selectedDriverId !== "all") {
          const matchesActive = user.id === selectedDriverId || user.user_id === selectedDriverId;
          const matchesOverlay = user.id === overlayDriverId || user.user_id === overlayDriverId;
          if (!isSelf && !matchesActive && !matchesOverlay) return null;
        }
      }

      const resolvedDriverName = driverNameLookupMap.get(user.id) || driverNameLookupMap.get(user.user_id) || user.user_name || user.full_name || "Driver";

      if (isDispatcherLike && !isSelf) {
        // Dispatcher (and a store owner) sees any on_duty driver in their same city —
        // no delivery/store matching required (that gate was replaced by the
        // same-city check above).
        const dispatcherCityId = currentUser?.city_id;
        const dispatcherCityIds = currentUser?.city_ids || (dispatcherCityId ? [dispatcherCityId] : []);
        const userCityIds = user.city_ids || (user.city_id ? [user.city_id] : []);
        const isSameCity = dispatcherCityIds.length === 0 || userCityIds.some((cityId) => dispatcherCityIds.includes(cityId));
        if (!isSameCity) return null;
      }

      if (!isAdmin && !isDriver && !isDispatcherLike && !_isAppOwner) return null;

      return {
        id: user.id,
        user_id: user.user_id || user.id,
        driver_id: user.id,
        driverId: user.id,
        latitude: user.current_latitude,
        longitude: user.current_longitude,
        current_latitude: user.current_latitude,
        current_longitude: user.current_longitude,
        location_updated_at: user.location_updated_at,
        user_name: resolvedDriverName,
        full_name: resolvedDriverName,
        driver: user,
        driverColor: getPolylineColorForDriver(user.id || user.user_id, user?.sort_order),
        driverName: resolvedDriverName,
        driverInitial: resolvedDriverName.charAt(0).toUpperCase(),
        isSelf,
        driver_status: user.driver_status,
        location_tracking_enabled: user.location_tracking_enabled,
        // CRITICAL FIX (Sep 2, 2026): Expose city at the marker top level.
        // DriverLocationMarkers.shouldShowMarker() driver branch requires user.city_id /
        // user.city_ids to exist on the record it receives. Marker objects previously only
        // nested city under `driver: user`, so the driver branch's strict same-city
        // some() check computed userCityIds=[] and rejected EVERY non-self marker for
        // pure drivers — while admins (no city check) and dispatchers (WS-event records
        // carry city) still saw everyone. This made drivers 100% dependent on WS events.
        city_id: user.city_id,
        city_ids: user.city_ids,
        isStaleLocation: !user.location_updated_at || now - new Date(user.location_updated_at).getTime() > fiveMinutesMs,
        isOnBreak: user.driver_status === "on_break" && isSelf
      };
    }).filter(Boolean);

    if (markers.length > 0) {
      prevDriverLocationMarkersRef.current = markers;
      return markers;
    }
    return prevDriverLocationMarkersRef.current;
  }, [safeUsers, currentUser, deliveriesForLocationFilter, selectedDate, isMobile, driverNameLookupMap, overlayDriverId, selectedDriverId, showOtherDriverDeliveries]);

  // FOLDABLE FIX (Sep 30 2026): getUserAgentInfo() classifies Android by
  // innerWidth (>768px => 'Tablet'), so a Z Fold opened to its inner screen
  // is 'Tablet', not 'Mobile'. isMobileDevice() === (deviceType === 'Mobile')
  // is memoized ONCE per module load, and this component memoizes it again
  // with [] deps — so the app booted while unfolded kept isMobile=false for
  // the whole session and the driver's OWN blue dot (this marker) vanished,
  // even after folding closed, until the app was restarted on the outer
  // screen. The dot's visibility must follow the PHYSICAL device (any
  // handheld: phone OR tablet), never the viewport-width classification —
  // only real desktop browsers should be excluded.
  const isHandheldDevice = useMemo(() => {
    try {
      const { deviceType } = getUserAgentInfo();
      return deviceType === 'Mobile' || deviceType === 'Tablet';
    } catch (_) {
      return isMobileDevice();
    }
  }, []);

  // ── PRIMARY-DEVICE RESOLUTION (Sep 30 2026 owner directive) ─────────────────
  // The driver's OWN blue dot renders on the registered PRIMARY device ONLY —
  // phone, tablet, foldable inner/outer screen, portrait or landscape are all
  // irrelevant; only primary-device status decides. Mirrors Dashboard.jsx's
  // canonical rule exactly: null device record => primary (unregistered =
  // assume primary); inactive or explicit is_primary_tracker === false =>
  // non-primary. Non-primary devices see the driver through the shared
  // DriverLocationMarkers self marker (server-synced coords from the primary
  // phone), which is exactly what they should show. Initialized from
  // window.__isPrimaryDevice (set by Dashboard.jsx / locationTracker when
  // known) so the dot never flickers in on a non-primary device.
  const [isPrimaryTrackerDevice, setIsPrimaryTrackerDevice] = useState(() =>
    typeof window !== "undefined" ? window.__isPrimaryDevice === true : false
  );
  useEffect(() => {
    if (!currentUser?.id) return;
    let cancelled = false;
    let retryTimer = null;
    const resolvePrimary = (attempt = 1) => {
      getCurrentDevice(currentUser.id).then((device) => {
        if (cancelled) return;
        if (device === null && attempt === 1) {
          // null on first attempt could be a stale cache hit — retry once after 5s
          retryTimer = setTimeout(() => resolvePrimary(2), 5000);
          return;
        }
        const primary = device === null
          || (device.status !== "inactive" && device.is_primary_tracker !== false);
        setIsPrimaryTrackerDevice(primary);
      }).catch(() => {
        if (!cancelled) setIsPrimaryTrackerDevice(true);
      });
    };
    resolvePrimary(1);
    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [currentUser?.id]);

  const currentDriverMarker = useMemo(() => {
    if (!currentUser) return null;
    const today = getEdmDate();
    if (selectedDate && selectedDate < today) return null;

    const isCurrentUserDriver = userHasRole(currentUser, "driver");
    const isCurrentUserAdmin = userHasRole(currentUser, "admin");
    const isCurrentUserDispatcher = userHasRole(currentUser, "dispatcher");
    const isPureDispatcher = isCurrentUserDispatcher && !isCurrentUserDriver && !isCurrentUserAdmin;
    if (!(isCurrentUserDriver || isCurrentUserAdmin) || isPureDispatcher) return null;

    // Drivers: PRIMARY-device gate ONLY (owner directive Sep 30 2026). Screen
    // size, fold state, and orientation are irrelevant — the blue self-dot
    // shows on the driver's primary device and nowhere else. Secondary
    // devices follow the driver via the shared server-synced marker.
    if (isCurrentUserDriver && !isPrimaryTrackerDevice) return null;
    // Admins (non-driver): keep the handheld gate — desktop admin browsers
    // stay excluded; an admin's own location rarely exists anyway.
    if (!isCurrentUserDriver && !isHandheldDevice) return null;

    let locationData = currentDriverLocation;
    if (!locationData?.latitude || !locationData?.longitude) {
      const appUser = safeUsers.find((user) => user && (user.user_id === currentUser.id || user.id === currentUser.id));
      if (appUser?.current_latitude && appUser?.current_longitude) {
        locationData = { latitude: appUser.current_latitude, longitude: appUser.current_longitude, timestamp: appUser.location_updated_at };
      } else if (currentUser.current_latitude && currentUser.current_longitude) {
        locationData = { latitude: currentUser.current_latitude, longitude: currentUser.current_longitude, timestamp: currentUser.location_updated_at };
      } else {
        return null;
      }
    }

    return { ...locationData, driver: currentUser, driverId: currentUser.id, driver_id: currentUser.id };
  }, [currentDriverLocation, safeUsers, currentUser, isHandheldDevice, isPrimaryTrackerDevice, selectedDate]);

  // ── Road geometry for the self-marker polyline-follow interpolation ──────────
  // The next stop's leg polyline (origin → stop, including the live-GPS via
  // point) is the road path the driver is currently driving. LiveDriverLocationMarker
  // uses it to glide the blue dot ALONG THE ROAD between 5s GPS fixes instead of
  // stepping (Sep 18 2026 battery work: native fixes reduced 1s → 5s + 10m filter).
  // Display-only — nothing here feeds geofences, ETAs, breadcrumbs, or the DB.
  const livePathCoords = useMemo(() => {
    try {
      const selfId = currentUser?.id;
      if (!selfId) return null;
      const mine = [...pickupMarkers, ...deliveryMarkers].filter(
        (stop) => stop && stop.driver_id === selfId
          && !FINISHED_STATUSES.includes(stop.status)
          && stop.status !== "pending"
          && !stop.is_cycling_marker
      );
      if (!mine.length) return null;
      mine.sort((a, b) => (a.stop_order || 0) - (b.stop_order || 0));
      const next = mine.find((stop) => stop.isNextDelivery === true) || mine[0];
      // Delivery records store the leg geometry in `encoded_polyline` (the
      // legacy bare `polyline` field is never written). Reading the wrong
      // field here left livePathCoords null, so the self-marker ran in
      // straight-line mode and arced off-route through every turn (Sep 21 fix).
      const encoded = next?.encoded_polyline || next?.polyline;
      if (!encoded || typeof encoded !== "string") return null;
      const coords = decodeGooglePolyline(encoded);
      return Array.isArray(coords) && coords.length > 1 ? coords : null;
    } catch (_) {
      return null;
    }
  }, [pickupMarkers, deliveryMarkers, currentUser?.id]);

  // NOTE (Robert, Sep 4 2026): the routeLocationSnapshot override on driver
  // location markers was REMOVED. The snapshot is gated to 150m/10s (its job is
  // to signal ROUTE RECALCS via useRouteRecalcSignal, not to position markers),
  // and overriding live marker coords with it made the dots feel frozen behind
  // a minimum-distance gate. Markers now always render the freshest coordinates
  // available: live GPS (~1s) for the driver's own dot, server coords for peers.
  const routeAwareDriverLocationMarkers = driverLocationMarkers;

  // Refresh the stats-overlay unhide candidates whenever any marker data changes.
  useEffect(() => {
    const terminal = ['completed', 'failed', 'cancelled'];
    const cands = [];
    // Live self dot (primary device) — icon is centered on the point.
    if (currentDriverMarker?.latitude && currentDriverMarker?.longitude) {
      cands.push({ lat: currentDriverMarker.latitude, lng: currentDriverMarker.longitude, r: 13, yOff: 0 });
    }
    // Shared driver dots (server-synced from each driver's primary device) —
    // use the RENDERED list reported by DriverLocationMarkers (exact painted
    // positions), not the possibly-lagging `users` prop.
    (sharedVisibleDriversRef.current || []).forEach((u) => {
      if (u?.current_latitude && u?.current_longitude) {
        cands.push({ lat: u.current_latitude, lng: u.current_longitude, r: 12, yOff: 0 });
      }
    });
    // Incomplete stop markers — classic teardrop icons anchor at the tip
    // (bottom-center) and extend ~16px up, so the visual body sits above the point.
    (deliveryMarkers || []).forEach((m) => {
      if (m?.latitude && m?.longitude && !terminal.includes(m.status)) {
        cands.push({ lat: m.latitude, lng: m.longitude, r: 15, yOff: -16 });
      }
    });
    (pickupMarkers || []).forEach((m) => {
      if (m?.latitude && m?.longitude && !terminal.includes(m.status)) {
        cands.push({ lat: m.latitude, lng: m.longitude, r: 15, yOff: -16 });
      }
    });
    unhideCandidatesRef.current = cands;
  }, [currentDriverMarker, routeAwareDriverLocationMarkers, deliveryMarkers, pickupMarkers, sharedLocationMarkersTick]);

  const [isDarkTheme, setIsDarkTheme] = useState(() => isAppDarkTheme());

  useEffect(() => {
    const observer = new MutationObserver(() => {
      const dark = isAppDarkTheme();
      setIsDarkTheme(prev => prev === dark ? prev : dark);
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, []);

  const tileLayerConfig = useMemo(() => {
    if (!hereApiKey) return null;
    if (mapStyle === "satellite") {
      return { base: buildHereSatelliteTileUrl(hereApiKey), overlay: null };
    }
    if (mapStyle === "hybrid") {
      return {
        base: buildHereHybridBaseTileUrl(hereApiKey),
        overlay: buildHereHybridOverlayTileUrl(hereApiKey)
      };
    }
    return {
      base: isDarkTheme ? buildHereDarkTileUrl(hereApiKey) : buildHereLightTileUrl(hereApiKey),
      overlay: null
    };
  }, [hereApiKey, mapStyle, isDarkTheme]);

  const driversWithCompleteRoute = useMemo(() => {
    const byDriver = new Map();
    [...deliveryMarkers, ...pickupMarkers].forEach((stop) => {
      if (!stop?.driver_id) return;
      if (!byDriver.has(stop.driver_id)) byDriver.set(stop.driver_id, { complete: 0, incomplete: 0 });
      // OWNER REPORT Nov 6 2026: finished markers stayed FULL opacity while the
      // driver still had work left. `pending` stops were skipped entirely, so a
      // route whose only remaining stops were still pending (the normal mid-route
      // state) was counted as COMPLETE — the fade gate then said "route finished"
      // and every completed marker rendered at full strength. A pending stop is
      // unfinished work, so it counts now.
      if (FINISHED_STATUSES.includes(stop.status)) byDriver.get(stop.driver_id).complete += 1;
      else byDriver.get(stop.driver_id).incomplete += 1;
    });
    // Normalize BOTH id forms into the set: Delivery.driver_id stores the
    // platform user id (AppUser.user_id — verified live: Sharuk's deliveries
    // carry 696825d8...), while home-marker driverKey uses AppUser.id
    // (6968265f...). Without both forms the home marker's isRouteComplete
    // never matched, so a driver's own "Go Home" button never appeared.
    const result = new Set();
    byDriver.forEach((value, key) => {
      if (value.incomplete === 0 && value.complete > 0) {
        result.add(key);
        const u = driverLookupMap.get(key);
        if (u?.id && u.id !== key) result.add(u.id);
        if (u?.user_id && u.user_id !== key) result.add(u.user_id);
      }
    });
    return result;
  }, [deliveryMarkers, pickupMarkers, driverLookupMap]);

  const driverHomeVisibilityById = useMemo(() => {
    const byDriver = new Map();

    safeUsers.forEach((user) => {
      const driverKey = user?.id || user?.user_id;
      const hasHomeCoords = Number.isFinite(Number(user?.home_latitude)) && Number.isFinite(Number(user?.home_longitude));
      if (driverKey && hasHomeCoords) {
        byDriver.set(driverKey, { completed: 0, remainingPickups: 0, remainingDeliveries: 0 });
      }
    });

    [...deliveryMarkers, ...pickupMarkers].forEach((stop) => {
      if (!stop?.driver_id) return;
      if (!byDriver.has(stop.driver_id)) byDriver.set(stop.driver_id, { completed: 0, remainingPickups: 0, remainingDeliveries: 0 });
      const state = byDriver.get(stop.driver_id);
      if (FINISHED_STATUSES.includes(stop.status)) state.completed += 1;
      else if (stop.markerType === "pickup") state.remainingPickups += 1;
      else if (stop.markerType === "delivery") state.remainingDeliveries += 1;
    });

    const visibilityMap = new Map();
    byDriver.forEach((state, driverId) => {
      const driver = safeUsers.find((user) => (user?.id || user?.user_id) === driverId);
      const isOnDuty = ['on_duty', 'online'].includes(String(driver?.driver_status || '').toLowerCase());
      const isCurrentDriver = driverId === currentUser?.id;
      visibilityMap.set(driverId, {
        ...state,
        shouldShowHomeMarker: isCurrentDriver || isOnDuty || state.completed === 0 || (state.remainingPickups === 0)
      });
    });
    return visibilityMap;
  }, [deliveryMarkers, pickupMarkers, safeUsers, currentUser, selectedDriverId]);

  const driverHomeMarkers = useMemo(() => {
    const isPureDriver = currentUser && userHasRole(currentUser, "driver") && !userHasRole(currentUser, "admin") && !userHasRole(currentUser, "dispatcher");

    if (!showRoutes || !currentUser || (selectedDate && selectedDate < getEdmDate())) {
      prevDriverHomeMarkersRef.current = [];
      return [];
    }

    const visibleDriverIds = new Set([...deliveryMarkers, ...pickupMarkers].map((stop) => stop?.driver_id).filter(Boolean));
    const routeDriverIds = new Set(Array.from(driverHomeVisibilityById.entries()).filter(([, state]) => (state.completed > 0 || state.remainingPickups > 0 || state.remainingDeliveries > 0)).map(([driverId]) => driverId));
    const isDispatcher = currentUser && userHasRole(currentUser, "dispatcher") && !userHasRole(currentUser, "admin") && !userHasRole(currentUser, "driver");
    // Same parity rule as the live dots: a store owner follows the dispatcher path.
    const isStoreOwnerViewer = currentUser && userHasRole(currentUser, "store_owner") && !userHasRole(currentUser, "admin") && !userHasRole(currentUser, "driver");
    const isDispatcherLike = isDispatcher || isStoreOwnerViewer;
    const items = safeUsers.filter((user) => {
      const driverKey = user?.id || user?.user_id;
      const hasHomeCoords = Number.isFinite(Number(user?.home_latitude)) && Number.isFinite(Number(user?.home_longitude));
      if (!driverKey || !hasHomeCoords) return false;
      const homeVisibility = driverHomeVisibilityById.get(driverKey);
      const hasVisibleStops = visibleDriverIds.has(driverKey) || routeDriverIds.has(driverKey);
      const isCurrentDriverUser = driverKey === currentUser.id && userHasRole(currentUser, "driver");
      const isSelectedDriver = !!(selectedDriverId && selectedDriverId !== "all" && driverKey === selectedDriverId);
      const isAdminViewer = currentUser && userHasRole(currentUser, "admin");
      const isAppOwnerViewer = isAppOwner(currentUser);
      if (isCurrentDriverUser) {
        return true;
      }
      // ── ADMIN/APP-OWNER HOME MARKER RULE (Sep 11 2026): Home markers for ALL active
      // drivers regardless of duty status (on_duty/off_duty/on_break) and regardless of
      // view mode (individual driver selected, show-all, all-drivers). 'Active' =
      // has the driver role + status not 'inactive'. Admins are scoped to their city
      // (same convention as location markers: users without a city_id pass); the App
      // Owner sees all cities, matching the location-marker owner convention.
      const userIsDriverRole = Array.isArray(user?.app_roles) && user.app_roles.includes('driver');
      const userIsActive = user?.status !== 'inactive';
      if (isAdminViewer) {
        const viewerCityId = currentUser?.city_id;
        const cityOk = !viewerCityId || !user?.city_id || user.city_id === viewerCityId;
        if (userIsDriverRole && userIsActive && cityOk) return true;
      } else if (isAppOwnerViewer) {
        if (userIsDriverRole && userIsActive) return true;
      }
      if (!homeVisibility?.shouldShowHomeMarker) return false;
      if (isAdminViewer && isSelectedDriver) return true;
      if (isPureDriver && driverKey !== currentUser.id && !(showOtherDriverDeliveries || isAllDriversMode)) return false;
      if (isDispatcherLike) {
        if (!(showOtherDriverDeliveries || isAllDriversMode)) return false;
        return hasVisibleStops;
      }
      if (showOtherDriverDeliveries || isAllDriversMode) return hasVisibleStops;
      return hasVisibleStops;
    }).map((user) => {
      const driverKey = user?.id || user?.user_id;
      return {
        id: `home-${driverKey}`,
        driverId: driverKey,
        driver: user,
        latitude: Number(user.home_latitude),
        longitude: Number(user.home_longitude),
        driverColor: getPolylineColorForDriver(driverKey, user?.sort_order),
        driverName: user.user_name || user.full_name || "Unknown Driver",
        excludeFromBounds: false,
        isRouteComplete: driversWithCompleteRoute.has(driverKey)
      };
    });

    prevDriverHomeMarkersRef.current = items;
    return items;
  }, [showRoutes, currentUser, selectedDate, deliveryMarkers, pickupMarkers, safeUsers, selectedDriverId, showOtherDriverDeliveries, isAllDriversMode, driversWithCompleteRoute, driverHomeVisibilityById]);

  useEffect(() => {
    window.__mapHomeMarkers = driverHomeMarkers;
    window.__mapDriverLocationMarkers = routeAwareDriverLocationMarkers;
    window.__mapDeliveryMarkers = deliveryMarkers;
    window.__mapPickupMarkers = pickupMarkers;
    return () => {
      delete window.__mapHomeMarkers;
      delete window.__mapDriverLocationMarkers;
      delete window.__mapDeliveryMarkers;
      delete window.__mapPickupMarkers;
    };
  }, [driverHomeMarkers, routeAwareDriverLocationMarkers, deliveryMarkers, pickupMarkers]);

  const driverRoutes = useMemo(() => {
    if ((!showRoutes && !showBreadcrumbs) || currentZoom < ZOOM_LEVELS.HIDE_ROUTES) {
      prevDriverRoutesRef.current = [];
      return [];
    }

    const byDriver = new Map();
    [...pickupMarkers, ...deliveryMarkers].forEach((stop) => {
      if (!stop?.driver_id) return;
      if (!byDriver.has(stop.driver_id)) {
        const driver = driverLookupMap.get(stop.driver_id) || stop.driver || { id: stop.driver_id };
        byDriver.set(stop.driver_id, {
          driverId: stop.driver_id,
          driverName: driver.user_name || driver.full_name || stop.driver_name || "Unknown",
          driver,
          color: getPolylineColorForDriver(stop.driver_id, driver?.sort_order),
          sortOrder: driver.sort_order ?? 9999,
          stops: []
        });
      }
      byDriver.get(stop.driver_id).stops.push(stop);
    });

    const routes = sortUsers(Array.from(byDriver.values()).map((route) => ({
      ...route,
      user_name: route.driver?.user_name || route.driver?.full_name || route.driverName,
      sort_order: route.driver?.sort_order ?? route.sortOrder,
    }))).map((route) => {
      const stops = [...route.stops].sort((a, b) => (a.stop_order || 0) - (b.stop_order || 0));
      const incomplete = stops.filter((stop) => !FINISHED_STATUSES.includes(stop.status) && stop.status !== "pending");
      const completed = stops.filter((stop) => FINISHED_STATUSES.includes(stop.status));
      const isRouteCompleted = incomplete.length === 0 && completed.length > 0;
      const coordinates = (isRouteCompleted ? stops : incomplete).map((stop) => [stop.latitude, stop.longitude]);
      const firstStop = (isRouteCompleted ? stops : incomplete)[0] || null;
      const lastStop = (isRouteCompleted ? stops : incomplete).slice(-1)[0] || null;
      const routeLocation = routeLocationSnapshot[route.driverId];
      const shouldShowDriverHomeMarker = driverHomeVisibilityById.get(route.driverId)?.shouldShowHomeMarker === true;
      const startPoint = routeLocation ? [routeLocation.latitude, routeLocation.longitude] : (shouldShowDriverHomeMarker && route.driver?.home_latitude && route.driver?.home_longitude ? [route.driver.home_latitude, route.driver.home_longitude] : null);
      return {
        ...route,
        coordinates,
        lastStopCoordinates: lastStop ? [lastStop.latitude, lastStop.longitude] : null,
        shouldShowHomeRoute: shouldShowDriverHomeMarker && !!lastStop && !isRouteCompleted && isViewingCurrentDate,
        startToFirstStopCoordinates: startPoint && firstStop ? [startPoint, [firstStop.latitude, firstStop.longitude]] : null,
        isOriginLine: completed.length > 0,
        hasPickup: stops.some((stop) => stop.markerType === "pickup"),
        isCompleted: isRouteCompleted,
        isRouteStarted: completed.length > 0 || incomplete.length > 0,
        pickupCount: stops.filter((stop) => stop.markerType === "pickup").length,
        totalStops: countLegendStops(stops, { requireMarkerTypeDelivery: true }),
        routeWeight: currentZoom < ZOOM_LEVELS.SIMPLIFY_ROUTES ? (isMobile ? 1.875 : 1.5) : (currentZoom >= ZOOM_LEVELS.FULL_DETAIL ? (isMobile ? 3.75 : 3) : (isMobile ? 2.5 : 2)),
        routeOpacity: currentZoom < ZOOM_LEVELS.SIMPLIFY_ROUTES ? 0.6 : currentZoom >= ZOOM_LEVELS.FULL_DETAIL ? 0.9 : 0.8,
        showWaypoints: currentZoom >= ZOOM_LEVELS.SIMPLIFY_ROUTES
      };
    });

    prevDriverRoutesRef.current = routes;
    return routes;
  }, [pickupMarkers, deliveryMarkers, driverLookupMap, showRoutes, showBreadcrumbs, currentZoom, isMobile, routeLocationSnapshot, isViewingCurrentDate, driverHomeVisibilityById]);

  useEffect(() => {
    onDriverRoutesCalculated?.(driverRoutes);
  }, [driverRoutes, onDriverRoutesCalculated]);

  const completedRouteDriverIds = useMemo(() => new Set((driverRoutes || []).filter((route) => route?.isCompleted).map((route) => route.driverId).filter(Boolean)), [driverRoutes]);
  const completedRouteDriverRoutes = useMemo(() => (driverRoutes || []).filter((route) => route?.isCompleted), [driverRoutes]);
  const completedRouteDeliveryMarkers = useMemo(() => (deliveryMarkers || []).filter((marker) => completedRouteDriverIds.has(marker?.driver_id)), [deliveryMarkers, completedRouteDriverIds]);
  const completedRoutePickupMarkers = useMemo(() => (pickupMarkers || []).filter((marker) => completedRouteDriverIds.has(marker?.driver_id)), [pickupMarkers, completedRouteDriverIds]);

  useEffect(() => {
    if (hasNotifiedMapReady.current || !map) return;
    if (deliveryMarkers.length > 0 || pickupMarkers.length > 0 || safeDeliveries.length === 0) {
      hasNotifiedMapReady.current = true;
      onMapReady?.();
    }
  }, [map, deliveryMarkers.length, pickupMarkers.length, safeDeliveries.length, onMapReady]);

  useEffect(() => {
    if (!statsCardRect) return setLegendLeft(null);
    const centerX = statsCardRect.left + statsCardRect.width / 2;
    setLegendLeft(legendRef.current ? centerX - legendRef.current.offsetWidth / 2 : centerX);
  }, [statsCardRect, driverRoutes.length, isStatsCardExpanded]);

  // Guards against overlapping animated fitBounds calls: if GPS/shared-marker ticks
  // arrive faster than the current pan/zoom animation can finish, calling fitBounds
  // again immediately makes Leaflet cancel and restart the transition mid-flight —
  // which visually looks like the map freezing/stuttering instead of following.
  // Fix: never start a second animation while one is in flight. Instead, remember
  // the newest request and apply it the instant the in-flight one settles (via
  // Leaflet's own 'moveend' event) — so the map always converges on the truly
  // latest position with zero dropped updates and no artificial delay/timer.
  const fitBoundsInFlightRef = useRef(false);
  // Last turn-preview framing actually applied: { driver: [lat,lng], corner: [lat,lng] }.
  const turnHoldRef = useRef(null);
  const latestFitBoundsRef = useRef(null);
  // Generation counter: incremented on cancelInFlight so the old settle() from a
  // cancelled animation knows it's been superseded and does not call runFit(latest)
  // (which would start a second ghost animation - the double-zoom bug).
  const fitGenerationRef = useRef(0);

  useEffect(() => {
    if (!map || !shouldFitBounds) return;
    // CRITICAL: Don't reposition the map while the user is actively panning/zooming.
    // GPS ticks fire every 1-5s and would otherwise fight with the user's touch gestures,
    // causing visible jitter and false pinch-to-zoom detection.
    if ((window._userMapControlUntil || 0) > Date.now()) {
      onBoundsFitted?.();
      return;
    }
    latestFitBoundsRef.current = shouldFitBounds;

    if (fitBoundsInFlightRef.current) {
      // Phase 1 (full-route overview) always takes priority — cancel the in-flight
      // animation immediately so the zoom-out completes correctly. Without this,
      // a Phase 2/3 GPS-follow animation in progress will silently absorb the Phase 1
      // request and the map stays stuck at the tight Phase 2/3 zoom level.
      if (shouldFitBounds.cancelInFlight) {
        map.stop(); // abort the current Leaflet pan/zoom animation
        fitBoundsInFlightRef.current = false;
        fitGenerationRef.current++; // invalidate any pending settle() from the cancelled animation
        // fall through to runFit below
      } else {
        // An animation from a very recent tick is still playing — the in-flight
        // handler below will pick up this newer target the moment it settles.
        onBoundsFitted?.();
        return;
      }
    }

    const runFit = (request) => {
      const myGeneration = fitGenerationRef.current;
      try {
        const bounds = L.latLngBounds((Array.isArray(request.bounds) ? request.bounds : []).filter((point) => Array.isArray(point) && point.length === 2 && Number.isFinite(point[0]) && Number.isFinite(point[1])));
        if (!bounds.isValid()) return;

        const opts = request.options || {};
        const requestedMaxZoom = typeof opts.maxZoom === 'number' ? opts.maxZoom : 18;
        let paddingTopLeft    = opts.paddingTopLeft    || [60, 60];
        let paddingBottomRight= opts.paddingBottomRight|| [60, 60];
        const currentZoom = map.getZoom();

        // ── STATS PANEL IS AN OBSTACLE, NOT A CORNER BADGE ──────────────────────
        // OWNER REPORT (Dec 19 2026): "map markers are still fall behind the
        // statscard panel" after the map cycle FAB auto-pans and zooms.
        // buildMapPadding gives DESKTOP a fixed 35px top padding and ignores the
        // stats card height on the assumption that "plenty of screen space means
        // the stats card doesn't obscure map markers" — false once the panel is a
        // 385px card pinned over the map's top-left. The old post-fit nudge
        // (computeOverlayUnhide, below) only shifted the centre, never the zoom,
        // was capped at 30% of the axis, and only ran while a phase lock held, so
        // an ordinary refit or a short window left markers under the panel.
        // Fit into the larger of the two rectangles the panel leaves free
        // (full width below it, or full height to its right) so the ZOOM accounts
        // for the panel and no point can land inside it. Desktop only: mobile
        // already reserves the panel height as full-width top padding.
        // TEMPORARY diagnostic state (owner report Dec 20 2026): 'skipped' also
        // tells us whether the panel ref or the mobile gate stopped the fix.
        let _diagMode = isMobile ? 'mobile-skip' : (!statsOverlayElRef?.current ? 'no-panel-ref' : 'none');
        if (!isMobile && statsOverlayElRef?.current) {
          try {
            const _pr = statsOverlayElRef.current.getBoundingClientRect();
            const _cr = map.getContainer().getBoundingClientRect();
            const _avoid = fitPaddingAvoidingPanel({
              mapSize: map.getSize(),
              panelRect: {
                left: _pr.left - _cr.left,
                top: _pr.top - _cr.top,
                right: _pr.right - _cr.left,
                bottom: _pr.bottom - _cr.top,
              },
              basePaddingTopLeft: paddingTopLeft,
              basePaddingBottomRight: paddingBottomRight,
            });
            // OWNER RULE (Dec 20 2026): "it is making sure that the markers
            // never go higher than the stats card panel even if no markers are
            // behind it." The up-front reservation shrank the fit rectangle for
            // EVERY fit, so markers were held below the panel's bottom edge on
            // wide maps where the whole area beside it was free. It is now
            // measure-only (the mode is still logged): the base padding is kept,
            // and the post-fit occlusion pass below is the only thing that
            // pushes, and only when a marker's real position is under an
            // overlay.
            _diagMode = _avoid.mode;
          } catch { /* never block a fit over panel geometry */ }
        }
        // TEMPORARY (owner report Dec 20 2026): measure the REAL overlay geometry
        // after this fit settles. Delete with mapFitDiag.js.
        logMapFitDiag({
          map,
          mode: _diagMode,
          pads: { ptl: paddingTopLeft, pbr: paddingBottomRight },
          boundsCount: Array.isArray(request.bounds) ? request.bounds.length : 0,
        });

        // BUG FIX: the old check only asked "is the map CURRENTLY zoomed in near max?" —
        // it never asked "do the NEW bounds actually need that same tight zoom?". That meant
        // cycling from a tight Phase 2/3 view (e.g. zoom 17.9 on one stop) to Phase 1 (which
        // needs to zoom OUT to fit the whole city) would wrongly take the "just pan, keep zoom"
        // shortcut below — recentering correctly but leaving the zoom stuck at the old tight level.
        // Fix: compute what zoom Leaflet would ACTUALLY pick for the new bounds (via
        // getBoundsZoom, which is a pure calculation — it doesn't move the map), clamped to
        // requestedMaxZoom. Only take the "skip fitBounds" shortcut when that computed zoom is
        // ALSO already at/above max — i.e. the new bounds genuinely want the same tight zoom we're
        // already at, so a real fitBounds call would get clamped and silently skip the pan anyway.
        let targetZoomForBounds = requestedMaxZoom;
        try {
          // CRITICAL: Leaflet getBoundsZoom uses Math.floor returning an INTEGER
          // even with zoomSnap=0. This caused whole-number zoom jumps instead of
          // smooth fractional changes. We compute the fractional zoom ourselves:
          // project bounds at zoom 0, compute scale ratio against padded map size,
          // convert via log2 - no rounding.
          const nw = bounds.getNorthWest();
          const se = bounds.getSouthEast();
          const mapSize = map.getSize();
          const padX = (paddingTopLeft[0] + paddingBottomRight[0]);
          const padY = (paddingTopLeft[1] + paddingBottomRight[1]);
          const boundsSize = map.project(se, 0).subtract(map.project(nw, 0));
          const availX = Math.max(1, mapSize.x - padX);
          const availY = Math.max(1, mapSize.y - padY);
          // BUG FIX: was Math.max(1, ...) — clamping the zoom-0 projected bounds size to a
          // MINIMUM of 1 pixel. At zoom 0 the entire world is only 256px wide (~156km/px at
          // the equator), so any realistic driver-to-next-stop distance (a few km, sometimes
          // even a full city, ~20-50km) projects to WELL UNDER 1 pixel at zoom 0. Clamping
          // that to exactly 1 massively overestimated the zoom-0 bounds size, which
          // underestimated the scale/zoom needed — causing the map to zoom out far more than
          // necessary on EVERY phase (Phase 2/3 tight driver+stop views were hit hardest since
          // their true zoom-0 size is smallest, e.g. 0.03px vs the clamped 1px = 33x error).
          // Use a near-zero epsilon instead — only guards against exact divide-by-zero for a
          // truly degenerate single-point/zero-size bounds case, where the resulting huge scale
          // correctly clamps to requestedMaxZoom via Math.min below.
          const EPS = 1e-6;
          const bsX = Math.max(EPS, Math.abs(boundsSize.x));
          const bsY = Math.max(EPS, Math.abs(boundsSize.y));
          const scale = Math.min(availX / bsX, availY / bsY);
          if (isFinite(scale) && scale > 0) {
            const fractionalZoom = Math.log2(scale);
            targetZoomForBounds = Math.min(fractionalZoom, requestedMaxZoom);
          }
        } catch {}
        // ── EDGE BUFFER (Sep 11 2026) ─────────────────────────────────────────
        // Phase 2/3 fits pass edgeBufferZoom (e.g. 0.05): after the final target
        // zoom is computed, zoom OUT by that fraction so markers get a little
        // extra breathing room around the padded edges instead of sitting
        // exactly on the padding line. Subtracted AFTER the maxZoom clamp so the
        // buffer applies even on capped tight views, and applied identically on
        // every fit so GPS-tick re-fits never oscillate around it.
        if (typeof opts.edgeBufferZoom === 'number' && opts.edgeBufferZoom > 0) {
          targetZoomForBounds = Math.max(1, targetZoomForBounds - opts.edgeBufferZoom);
        }

        // ── UNIFIED PHASE 2/3 PAN RULE ──────────────────────────────────────────
        // ONE rule: if the map is already at or above the zoom the bounds need,
        // use a fast setView pan (0.5s) so every GPS tick gets through without
        // being queued behind a long fitBounds animation.  Only use fitBounds
        // (which changes zoom + pan in one animated step) when the map actually
        // NEEDS to zoom IN to fit the bounds — i.e. the initial Phase 2 entry
        // from a zoomed-out state, or when the driver+stop pair get far enough
        // apart that a higher zoom is required.
        //
        // The old code split on `alreadyAtOrAboveMaxZoom` (currentZoom >= 18
        // AND targetZoom >= 18), which meant at any typical Phase 2 zoom
        // (14–16) the map took the slow fitBounds path.  That path also called
        // a redundant setZoom(fittedZoom) that cancelled the fitBounds animation
        // and fired moveend prematurely — leaving the map in a broken state
        // where fitBoundsInFlightRef was cleared but the pan never completed,
        // effectively stalling updates until the 12s watchdog re-fired.
        // ── BIDIRECTIONAL ZOOM CHECK ────────────────────────────────────────
        // Use the fast setView pan ONLY when the current zoom is within 0.5
        // zoom levels of what the bounds actually need.  This covers the normal
        // GPS-follow case (driver moves slightly, target zoom barely changes).
        // When the zoom is significantly off in EITHER direction — too zoomed
        // out (initial Phase 2 entry from city view) OR too zoomed in (just
        // completed a stop, next stop is far away, need to zoom OUT to fit both
        // markers) — fall through to fitBounds which adjusts zoom + pan together.
        const zoomDiff = currentZoom - targetZoomForBounds;
        // CRITICAL: When the user has manually zoomed in PAST the requestedMaxZoom
        // (e.g. map maxZoom is 18 but Phase 2 caps at 18), we must NOT take the
        // fast-pan shortcut — the map needs to zoom OUT to at least requestedMaxZoom
        // so both markers are visible.  Without this, completing a stop while at
        // zoom 18 leaves the map stuck at 18 even though the bounds need 18 or less.
        const userOverZoomed = currentZoom > requestedMaxZoom + 0.01;
        // ── THREE-TIER ZOOM DECISION ──────────────────────────────────────────
        // Tier 1 (|zoomDiff| ≤ 0.08): FAST PAN — keep current zoom, just pan.
        //   With zoomSnap=0, sub-0.08 zoom changes are imperceptible (~50m
        //   visual difference), so we skip the zoom animation and just pan.
        //   This is the "driver barely moved" case.
        //
        // Tier 2 (0.08 < |zoomDiff| ≤ 1.0): SMOOTH ZOOM — use setView with the
        //   exact fractional target zoom and padding-adjusted center.  With zoomSnap=0,
        //   zoom transitions continuously on every GPS tick without snapping to
        //   discrete increments.  getPhaseBoundsMaxZoom decays at -0.15/km.
        //
        // Tier 3 (|zoomDiff| > 1.0): FITBOUNDS — full padding-aware animation
        //   for large changes (initial Phase 2 entry from city view, or driver
        //   moved far from the next stop).
        const _zoomDelta = Math.abs(zoomDiff);
        const zoomAlreadyCorrect = !userOverZoomed && _zoomDelta <= 0.08;
        const smoothZoomChange = !userOverZoomed && _zoomDelta > 0.08 && _zoomDelta <= 1.0;

        fitBoundsInFlightRef.current = true;
        let settled = false;
        let safetyTimer = null;
        // Declared before settle on purpose: settle clears it, and a `const`
        // declared further down would be in its temporal dead zone here.
        let occlusionTimer = null;
        const settle = () => {
          if (settled) return;
          settled = true;
          if (safetyTimer) clearTimeout(safetyTimer);
          if (occlusionTimer) clearTimeout(occlusionTimer);
          map.off('moveend', settle);
          fitBoundsInFlightRef.current = false;
          const latest = latestFitBoundsRef.current;
          if (latest && latest !== request) {
            // Prevent "double zoom" — if the latest queued request has nearly
            // identical bounds to what we just applied, skip the second animation.
            // "Nearly identical" now checks BOTH center distance AND span change.
            // The old check (center < 50m only) missed the case where the driver
            // is approaching the next stop: both markers converge symmetrically so
            // the center barely moves, but the span shrinks and the optimal zoom
            // increases. This caused the map to stay at a stale zoom for 30-60s
            // until enough center drift accumulated, then suddenly jump.
            try {
              const latestB = L.latLngBounds(
                (Array.isArray(latest.bounds) ? latest.bounds : []).filter(
                  (p) => Array.isArray(p) && p.length === 2 && Number.isFinite(p[0]) && Number.isFinite(p[1])
                )
              );
              const reqB = L.latLngBounds(
                (Array.isArray(request.bounds) ? request.bounds : []).filter(
                  (p) => Array.isArray(p) && p.length === 2 && Number.isFinite(p[0]) && Number.isFinite(p[1])
                )
              );
              if (latestB.isValid() && reqB.isValid()) {
                const centerDiff = latestB.getCenter().distanceTo(reqB.getCenter());
                const latestMaxZoom = (latest.options || {}).maxZoom ?? 18;
                const reqMaxZoom = (request.options || {}).maxZoom ?? 18;
                // Span comparison: if the bounds span has changed by more than 15%,
                // the optimal zoom has changed enough to warrant a re-fit, even if
                // the center hasn't moved. This catches the converging-markers case.
                const reqSpan = reqB.getNorthEast().distanceTo(reqB.getSouthWest());
                const latestSpan = latestB.getNorthEast().distanceTo(latestB.getSouthWest());
                const spanChangeRatio = reqSpan > 0 ? Math.abs(latestSpan - reqSpan) / reqSpan : 0;
                // Lower threshold from 50m → 20m: GPS accuracy is ~10-20m, so 50m
                // was far too generous and suppressed legitimate re-fits.
                const centerUnchanged = centerDiff < 20;
                const zoomUnchanged = Math.abs(latestMaxZoom - reqMaxZoom) < 0.01;
                const spanUnchanged = spanChangeRatio < 0.15;
                if (centerUnchanged && zoomUnchanged && spanUnchanged) {
                  return; // Skip — already at the target
                }
              }
            } catch {}
            // CRITICAL: If a newer runFit was started via cancelInFlight (generation
            // incremented), this settle is from a STALE animation and must NOT start
            // a second runFit - that would be the ghost double-zoom animation.
            if (myGeneration !== fitGenerationRef.current) return;
            runFit(latest);
          }
        };
        map.once('moveend', settle);
        // Safety net: 'moveend' should always fire (even a zero-distance panBy fires it
        // synchronously), but a backgrounded tab can pause/delay the animation's
        // completion indefinitely. Force-clear the in-flight flag after the requested
        // animation duration (+ margin) so a missed event can never permanently jam
        // the follow — it just picks up the latest position a little late instead.
        // A fly request owns its own duration (see the fly branch below), so the
        // safety net must wait for the whole flight, not a tier's default.
        const panDuration = opts.fly === true
          ? (opts.duration != null ? opts.duration : 0.85)
          : (zoomAlreadyCorrect ? 0.5 : (smoothZoomChange ? 0.5 : (opts.duration != null ? opts.duration : 0.9)));
        const animMs = Math.round(panDuration * 1000) + 600;
        safetyTimer = setTimeout(settle, animMs);

        // ── POST-FIT OCCLUSION CHECK (owner spec, Dec 20 2026) ────────────────
        // "it is still not checking to see if there are any markers hidden
        //  behind any other elements after the initial map set. If so then we
        //  adjust the top or left padding ... This will end up doing a double
        //  pan/zoom." So the fit is no longer trusted to be correct on paper:
        // once it settles, the REAL DOM rects are measured and ONE more padded
        // fit is issued if a marker is still covered. The double animation is
        // deliberate and preferable to a pin behind the stats card.
        //
        // This also sidesteps a measured failure: statsOverlayElRef arrives null
        // on desktop (device log Dec 20 2026, mode "no-panel-ref"), so anything
        // gated on that ref silently did nothing. The overlays are found in the
        // DOM here instead.
        let occlusionCorrected = false;
        occlusionTimer = setTimeout(() => {
          try {
            if (myGeneration !== fitGenerationRef.current) return;
            if (occlusionCorrected) return;
            const container = map.getContainer();
            if (!container) return;
            const overlays = collectOverlayRects(container, [statsOverlayElRef?.current]);
            const markers = collectMarkerRects(container);
            if (!markers.length || !overlays.length) return;
            const plan = planCorrection({ mapSize: map.getSize(), overlays, markers });
            if (!plan.axis || !plan.extraPx) return;
            occlusionCorrected = true;
            const nextTopLeft = [
              paddingTopLeft[0] + (plan.axis === 'left' ? plan.extraPx : 0),
              paddingTopLeft[1] + (plan.axis === 'top' ? plan.extraPx : 0),
            ];
            // OWNER REPORT (Dec 20 2026): "it is now moving the map panning if
            // markers are behind the statscard panel, but it is not zooming too
            // to make sure that all the markers are still visible within the
            // view area including the stopcards."
            // This re-fitted the phase's OWN bounds. In phase 2/3 those are just
            // the driver and the next stop, so the zoom was already pinned at its
            // cap and the extra top padding simply pushed the remaining stops off
            // the bottom instead of zooming out to hold them.
            // It now fits the union of the phase bounds and every marker that is
            // currently inside the map, so the ZOOM gives way to keep them all on
            // screen, and the bottom padding is re-measured from the live stop
            // cards so nothing ends up underneath them either.
            let correctedBottom = paddingBottomRight[1];
            try {
              const stripEl = document.querySelector('[data-stop-cards-strip]') || document.querySelector('[data-stop-cards-panel]');
              if (stripEl) {
                const stripRect = stripEl.getBoundingClientRect();
                const containerRect = container.getBoundingClientRect();
                const coveredPx = Math.round(containerRect.bottom - stripRect.top);
                if (coveredPx > 0) correctedBottom = Math.max(correctedBottom, coveredPx + 10);
              }
            } catch { /* keep the requested bottom padding */ }
            let correctionBounds = bounds;
            try {
              const size = map.getSize();
              const union = L.latLngBounds(bounds.getSouthWest(), bounds.getNorthEast());
              markers.forEach((m) => {
                const cx = (m.left + m.right) / 2;
                const cy = (m.top + m.bottom) / 2;
                // Only markers already on screen: an off-screen stop in phase 2
                // must not drag the view back out to the whole city.
                if (cx < 0 || cy < 0 || cx > size.x || cy > size.y) return;
                union.extend(map.containerPointToLatLng(L.point(cx, cy)));
              });
              if (union.isValid()) correctionBounds = union;
            } catch { /* fall back to the phase bounds */ }
            // This pass runs AFTER the original settle(), so nothing else will
            // clear the in-flight flag. Left set, the next GPS follow is deferred
            // to a handler that already ran and the map stops following, so clear
            // it on this animation's moveend with a timeout as the safety net.
            let correctionSafety = null;
            const clearCorrectionInFlight = () => {
              if (correctionSafety) { clearTimeout(correctionSafety); correctionSafety = null; }
              fitBoundsInFlightRef.current = false;
            };
            map.once('moveend', clearCorrectionInFlight);
            correctionSafety = setTimeout(clearCorrectionInFlight, 1400);
            fitBoundsInFlightRef.current = true;
            map.fitBounds(correctionBounds, {
              paddingTopLeft: nextTopLeft,
              paddingBottomRight: [paddingBottomRight[0], correctedBottom],
              animate: true,
              duration: 0.45,
              maxZoom: requestedMaxZoom,
            });
            console.warn(`[MapOcclusion] ${plan.coveredCount} marker(s) behind ${plan.coverNames.join('+')} — +${plan.extraPx}px ${plan.axis} padding, refitting once`);
          } catch { /* never break the map over a verification pass */ }
        }, animMs + 140);

        // Compute the padding-adjusted center of the bounds — used by all three paths.
        const boundsCenter = bounds.getCenter();
        let horizShift = (paddingBottomRight[0] - paddingTopLeft[0]) / 2;
        let vertShift  = (paddingBottomRight[1] - paddingTopLeft[1]) / 2;
        const zoomForProjection = zoomAlreadyCorrect ? currentZoom : targetZoomForBounds;
        const projected = map.project(boundsCenter, zoomForProjection);
        let adjusted  = map.unproject(L.point(projected.x + horizShift, projected.y + vertShift), zoomForProjection);

        // ── STATS OVERLAY UNHIDE (owner spec Oct 16 2026) ─────────────────────
        // Phase fits (map cycle FAB phase 1/2/3, map LOCKED, stats card
        // collapsed) must not leave the driver dot, shared driver dots, or
        // incomplete stop markers underneath the stats-cards parent container.
        // Each candidate marker's post-fit screen position is computed
        // analytically (exact linear projection — no waiting for the
        // animation), and if any would sit under the overlay, grow the TOP or
        // LEFT padding — whichever needs the SMALLER shift — so exactly ONE
        // padding value changes and the markers clear the panel. Zoom is kept
        // (the center just shifts), so there is no oscillation: the math is
        // computed against the final post-fit geometry. Free-floating/
        // unlocked maps, expanded stats cards, and immersive mode are never
        // affected.
        const _unhideGateOn =
          [1, 2, 3].includes(mapViewPhase) &&
          isMapViewLocked &&
          !isStatsCardExpanded &&
          !immersiveHidden &&
          (window._userMapControlUntil || 0) <= Date.now();
        if (_unhideGateOn && statsOverlayElRef?.current && map._container) {
          try {
            const _overlayRect = statsOverlayElRef.current.getBoundingClientRect();
            const _containerRect = map.getContainer().getBoundingClientRect();
            const _oRect = {
              left:   _overlayRect.left   - _containerRect.left,
              top:    _overlayRect.top    - _containerRect.top,
              right:  _overlayRect.right  - _containerRect.left,
              bottom: _overlayRect.bottom - _containerRect.top,
            };
            const _ms = map.getSize();
            // Post-fit container-pixel position of each candidate marker.
            const _centerPx = map.project(adjusted, zoomForProjection);
            const _cands = (unhideCandidatesRef.current || []).map((c) => {
              const _px = map.project(L.latLng(c.lat, c.lng), zoomForProjection);
              return {
                x: _px.x - _centerPx.x + _ms.x / 2,
                // Stop-marker icons anchor at the tip (bottom-center) and extend
                // ~16px up; driver dots are centered. Candidate carries yOff.
                y: _px.y - _centerPx.y + _ms.y / 2 + (c.yOff || 0),
                r: c.r,
              };
            });
            const _unhide = computeOverlayUnhide({ overlayRect: _oRect, mapSize: _ms, points: _cands });
            if (_unhide.axis && _unhide.shiftPx > 0) {
              const _padDelta = 2 * _unhide.shiftPx; // padding delta = 2x the content shift
              if (_unhide.axis === 'top') vertShift -= _unhide.shiftPx;
              else horizShift -= _unhide.shiftPx;
              adjusted = map.unproject(L.point(projected.x + horizShift, projected.y + vertShift), zoomForProjection);
              console.log(`[MapUnhide] ${_unhide.hiddenCount} marker(s) under stats panel — +${_padDelta}px ${_unhide.axis} padding (shift ${_unhide.shiftPx}px, phase ${mapViewPhase})`);
            }
          } catch (_) { /* unhide is best-effort — never block the fit */ }
        }

        // OWNER REPORT (Dec 2 2026): "sitting at a red light, the map zoomed and
        // rotated to the next turn and there is a big jitter". The turn preview
        // asks for a FLY on every GPS tick, and at a standstill the dot wobbles a
        // few metres, so each tick started a fresh 0.85 s flyTo toward a slightly
        // different centre/zoom. A flight is only worth it when the framing really
        // changes (a new corner, or a zoom that is meaningfully off); a wobble
        // inside ~0.08 zoom and ~12 px of centre takes the quiet tier-1 path.
        let _flyNeeded = opts.fly === true;
        // Distance hold (owner-approved Dec 7 2026): the turn preview re-issues
        // the same driver+corner framing on every GPS tick. While neither the
        // driver nor the corner has actually moved, that is pure GPS noise and
        // re-flying it is what shakes the map at a red light. Hold instead.
        let _holdFraming = false;
        if (_flyNeeded && Array.isArray(opts.holdDriver) && Array.isArray(opts.holdCorner)) {
          try {
            const _prev = turnHoldRef.current;
            const _drvMoved = _prev ? metersBetweenPoints(_prev.driver, opts.holdDriver) : Infinity;
            const _corMoved = _prev ? metersBetweenPoints(_prev.corner, opts.holdCorner) : Infinity;
            if (_prev && _drvMoved < TURN_HOLD_DRIVER_M && _corMoved < TURN_HOLD_CORNER_M) {
              _flyNeeded = false;
              _holdFraming = true;
            } else {
              turnHoldRef.current = { driver: opts.holdDriver, corner: opts.holdCorner };
            }
          } catch (_) { /* fall through to the pixel guard below */ }
        } else if (!_flyNeeded) {
          // Preview released (or an ordinary Phase 2 follow): the next corner
          // must re-frame from scratch.
          turnHoldRef.current = null;
        }
        if (_flyNeeded) {
          try {
            const _cPx = map.project(map.getCenter(), currentZoom);
            const _tPx = map.project(adjusted, currentZoom);
            const _movePx = Math.hypot(_tPx.x - _cPx.x, _tPx.y - _cPx.y);
            const _sameZoom = Math.abs(currentZoom - targetZoomForBounds) <= 0.08;
            const _mapNotFlying = !map._flyToFrame;
            if (_sameZoom && _movePx <= 12 && !userOverZoomed && _mapNotFlying) _flyNeeded = false;
          } catch (_) { /* fall back to flying */ }
        }
        if (_holdFraming) {
          // Driver and corner both stayed put: leave the map exactly where it is
          // and let the DOM marker glide. Same clean finish as the tier-1 wobble
          // hold so no in-flight state is left armed.
          fitBoundsInFlightRef.current = false;
          settled = true;
          if (safetyTimer) clearTimeout(safetyTimer);
          map.off('moveend', settle);
        } else if (_flyNeeded) {
          // ── FLY (owner request Dec 1 2026) ────────────────────────────────
          // "Can the zoom in and zoom back out on turns be a little more animated
          // instead of sudden and abrupt?" Leaflet's setView zoom is a CSS
          // transition HARD-CAPPED at 250 ms (leaflet.css `.leaflet-zoom-anim
          // .leaflet-zoom-animated`, and Map._animateZoom also arms a 250 ms
          // setTimeout that ends the animation), so the zoom part of a fit was a
          // quarter-second snap no matter what duration we passed - the pan eased
          // and the zoom jumped. flyTo is JS-driven: it interpolates zoom and
          // center per animation frame for the full duration, so the zoom glides.
          // Used ONLY for the turn preview and the release back to Phase 2, never
          // for the per-tick GPS follow (a flight every tick would redraw the
          // canvas continuously on a phone).
          const flyDuration = opts.duration != null ? opts.duration : 0.85;
          map.flyTo(adjusted, targetZoomForBounds, {
            animate: true,
            duration: flyDuration,
            easeLinearity: opts.easeLinearity != null ? opts.easeLinearity : 0.25,
          });
          window._lastProgrammaticMapMove = Date.now();
        } else if (zoomAlreadyCorrect) {
          // ── TIER 1: FAST PAN (every GPS tick) ─────────────────────────────
          // Map is already at or near the zoom the bounds need.  Just pan to
          // the new padding-adjusted center with a short 0.5s animation.
          // Turn-preview requests (opts.fly) at a standstill: a sub-12 px
          // centre change is GPS wobble, not movement, so the map holds still
          // instead of re-panning every tick (owner report Dec 2 2026).
          let _wobble = false;
          if (opts.fly === true) {
            try {
              const _cPx2 = map.project(map.getCenter(), currentZoom);
              const _tPx2 = map.project(adjusted, currentZoom);
              _wobble = Math.hypot(_tPx2.x - _cPx2.x, _tPx2.y - _cPx2.y) <= 12;
            } catch (_) { _wobble = false; }
          }
          if (!_wobble) {
            map.setView(adjusted, currentZoom, { animate: opts.animate !== false, duration: 0.5 });
            window._lastProgrammaticMapMove = Date.now();
          } else {
            fitBoundsInFlightRef.current = false;
            settled = true;
            if (safetyTimer) clearTimeout(safetyTimer);
            map.off('moveend', settle);
          }
        } else if (smoothZoomChange) {
          // ── TIER 2: SMOOTH ZOOM (incremental zoom adjustment) ───────────────────
          // Zoom needs to change slightly (0.25–1.0 levels).  Use setView with
          // the target zoom and padding-adjusted center for a smooth 0.5s
          // transition.  This avoids the heavier fitBounds animation and
          // prevents zoomSnap-discretized jumps on small GPS movements.
          map.setView(adjusted, targetZoomForBounds, { animate: opts.animate !== false, duration: 0.5 });
          window._lastProgrammaticMapMove = Date.now();
        } else {
          // ── TIER 3: FITBOUNDS (large zoom change) ─────────────────────────
          // Either the map is too zoomed out (initial entry) or too zoomed in
          // (driver moved away from next stop, bounds expanded significantly).
          // Use setView with the exact fractional target zoom and padding-adjusted center.
          // CRITICAL: Leaflet fitBounds internally calls getBoundsZoom which uses
          // Math.floor, snapping to integer zoom even with zoomSnap=0. By using setView
          // with our pre-computed fractional targetZoomForBounds, we get smooth continuous
          // zoom transitions on every GPS tick - no whole-number jumps.
          const tier3Duration = opts.duration != null ? opts.duration : 0.9;
          map.setView(adjusted, targetZoomForBounds, { animate: opts.animate !== false, duration: tier3Duration, easeLinearity: opts.easeLinearity != null ? opts.easeLinearity : 0.25 });
          window._lastProgrammaticMapMove = Date.now();
        }
      } catch {
        fitBoundsInFlightRef.current = false;
      }
    };

    runFit(shouldFitBounds);
    onBoundsFitted?.();
  }, [map, shouldFitBounds, onBoundsFitted]);

  // TILE ATTRIBUTION (owner request Nov 12 2026): stamp the live map zoom so
  // the tile log can show WHICH zoom level was fetching tiles. If a device is
  // cycling zoom levels (turn auto-zoom / follow re-fit), that is visible as
  // batches alternating between zoom levels on the same device.
  useEffect(() => {
    if (!map) return;
    const stamp = () => {
      try { window.__rxTileZoom = map.getZoom(); } catch (_) { /* map gone */ }
    };
    stamp();
    map.on('zoomend', stamp);
    map.on('moveend', stamp);
    return () => {
      try { map.off('zoomend', stamp); map.off('moveend', stamp); } catch (_) { /* non-fatal */ }
    };
  }, [map]);

  useEffect(() => {
    if (!map || !tileLayerConfig?.base || !map._loaded || !map._container || !map._mapPane) return;
    const prev = prevTileConfigRef.current;
    // Only remount TileLayer when style or URL actually changes — never on initial load
    const styleChanged = prev.style !== null && prev.style !== mapStyle;
    const baseChanged = prev.base !== null && prev.base !== tileLayerConfig.base;
    const overlayChanged = prev.overlay !== null && prev.overlay !== (tileLayerConfig.overlay ?? null);
    prevTileConfigRef.current = { style: mapStyle, base: tileLayerConfig.base, overlay: tileLayerConfig.overlay ?? null };
    if (styleChanged || baseChanged || overlayChanged) {
      setTileLayerInstanceKey((value) => value + 1);
    }
  }, [mapStyle, tileLayerConfig?.base, tileLayerConfig?.overlay, map]);

  // This effect fires when mapCenter/mapZoom state changes. In practice, the only source
  // of non-null mapCenter/mapZoom is MapController's moveend handler echoing the map's
  // current center/zoom back into React state after a fitBounds/setView animation completes.
  //
  // CRITICAL: In Phase 2/3 the fitBounds path (with padding) is the SOLE authority for map
  // positioning. The moveend echo from MapController writes raw center/zoom into mapCenter/mapZoom
  // state, which would re-enter here and call setView WITHOUT padding — an "extra zoom" that
  // pushes markers behind the stats card and stop cards on mobile. This was previously guarded
  // only by `isMapViewLocked`, but when the FAB lock EXPIRES (after unlockMs) `isMapViewLocked`
  // flips to false while the map is still in Phase 2/3 — the moveend echo leaks through and the
  // setView effect fires a second, unpadded zoom on every subsequent GPS tick / watchdog re-fire.
  // Fix: block setView for ALL of Phase 2/3, locked or unlocked. The fitBounds path handles it.
  // REMOVED: setView echo effect. The map's center/zoom state was being echoed
  // back to the map after every moveend, producing a 500ms "drift-back" animation
  // whenever a passive trigger (GPS, smart refresh, immersive re-fit) bumped the
  // Dashboard's mapViewTrigger after the user's pan settled. The fitBounds path
  // (shouldFitBounds) is the sole authority for map positioning post-gesture; the
  // moveend echoes that fed this effect were also stripped from MapController.
  // The `center`/`zoom` props are still consumed by <MapContainer> for initial
  // mount only (react-leaflet ignores them after that).
  useEffect(() => {
    // no-op — positioning is owned by the fitBounds trigger (shouldFitBounds).
  }, [map, center, zoom, mapViewPhase, isMapViewLocked]);

  useEffect(() => {
    if (!map) return;
    let rafId = null;

    const compute = () => {
      rafId = null;
      const topObscured = isMobile ? (immersiveHidden ? 0 : (effectiveTopOverlayHeight || (isStatsCardExpanded ? 216 : 116))) : 0;
      const bottomObscured = immersiveHidden ? 0 : ((areStopCardsVisible && !immersiveHidden) ? stopCardsHeight : 0);
      const verticalShift = Math.round((bottomObscured - topObscured) / 2) + 5;
      const size = map.getSize();
      const point = L.point(size.x / 2, size.y / 2 - verticalShift);
      const latLng = map.containerPointToLatLng(point);
      window.__mapCrosshairCoords = {
        latitude: latLng.lat,
        longitude: latLng.lng
      };
    };

    // rAF throttle — multiple rapid `move` events during a single drag coalesce
    // into one rAF instead of running map.containerPointToLatLng on every tick.
    const schedule = () => {
      if (rafId != null) return;
      rafId = requestAnimationFrame(compute);
    };

    schedule();
    map.on('move', schedule);
    // 'zoom' omitted — zooming keeps the map center fixed, so a crosshair pinned to
    // the visible-region midpoint doesn't move during a pure zoom; 'move' covers
    // the pan case and 'resize' covers window/layout changes.
    map.on('resize', schedule);

    return () => {
      if (rafId != null) cancelAnimationFrame(rafId);
      map.off('move', schedule);
      map.off('resize', schedule);
    };
  }, [map, isMobile, isStatsCardExpanded, areStopCardsVisible, stopCardsHeight, effectiveTopOverlayHeight]);

  // PHASE 1 ASPECT-CHANGE RE-FIT (Sep 19, 2026): Leaflet fires 'resize' when the
  // map container's size/aspect changes (rotation, window resize, invalidateSize).
  // Phases 2/3 stay fresh via GPS ticks + the useDriverLocationSync watchdog, but
  // Phase 1's fitBounds is one-shot — an aspect change after the fit leaves markers
  // occluded by the stats card / stop cards. Relay a debounced window event so
  // Dashboard can re-fire the Phase 1 fit. fitBounds never changes the container
  // size, so this cannot loop.
  useEffect(() => {
    if (!map) return;
    let aspectTimer = null;
    const handleMapResize = () => {
      if (aspectTimer != null) clearTimeout(aspectTimer);
      aspectTimer = setTimeout(() => {
        aspectTimer = null;
        window.dispatchEvent(new CustomEvent('mapAspectChanged'));
      }, 250);
    };
    map.on('resize', handleMapResize);
    return () => {
      if (aspectTimer != null) clearTimeout(aspectTimer);
      map.off('resize', handleMapResize);
    };
  }, [map]);

  // Delegated marker hover: replaces the per-marker `:has()` selectors that were
  // too costly for Chrome/Safari's compositor to re-evaluate during every paint
  // while panning/zooming (a `.leaflet-marker-icon:has(.delivery-marker:hover)`
  // rule was previously injected into every marker's icon DOM). A single
  // delegated listener on the marker pane toggles a class on the parent
  // `.leaflet-marker-icon` element; the hover rule lives in index.css.
  useEffect(() => {
    if (!map) return;
    const markerPane = map.getPanes().markerPane;
    if (!markerPane) return;
    const HOVER_115 = 'marker-hover-scale-115';
    const HOVER_125 = 'marker-hover-scale-125';
    const over = (e) => {
      const tgt = e.target;
      if (!tgt || !tgt.closest) return;
      const iconEl = tgt.closest('.leaflet-marker-icon');
      if (!iconEl) return;
      if (tgt.closest('.inter-store-marker')) iconEl.classList.add(HOVER_125);
      else if (tgt.closest('.delivery-marker, .store-marker, .home-marker')) iconEl.classList.add(HOVER_115);
    };
    const out = (e) => {
      const tgt = e.target;
      if (!tgt || !tgt.closest) return;
      const iconEl = tgt.closest('.leaflet-marker-icon');
      if (!iconEl) return;
      iconEl.classList.remove(HOVER_115);
      iconEl.classList.remove(HOVER_125);
    };
    markerPane.addEventListener('mouseover', over, { passive: true });
    markerPane.addEventListener('mouseout', out, { passive: true });
    return () => {
      markerPane.removeEventListener('mouseover', over);
      markerPane.removeEventListener('mouseout', out);
    };
  }, [map]);

  const calculateFannedPositionWrapperWrapper = useCallback((originalLat, originalLng, markerIndex, totalMarkers) => {
    const arcWidth = totalMarkers <= 2 ? 90 : totalMarkers === 3 ? 120 : totalMarkers === 4 ? 140 : Math.min(180, 140 + (totalMarkers - 4) * 10);
    const arcWidthRad = (arcWidth * Math.PI) / 180;
    const startAngle = Math.PI / 2 - arcWidthRad / 2;
    const endAngle = Math.PI / 2 + arcWidthRad / 2;
    const _baseAngle = totalMarkers === 1 ? Math.PI / 2 : startAngle + ((totalMarkers - 1 - markerIndex) * ((endAngle - startAngle) / (totalMarkers - 1)));
    // OWNER RULE (Nov 27 2026): the fan must open UPWARD on the screen, not toward
    // geographic north. Projected pixels are geographic, so the spread is rotated
    // by the live map bearing: with the map facing west, the petal that used to
    // point north now points west (up on screen) instead of to the right.
    const angle = _baseAngle + (Number(mapBearingDeg) || 0) * (Math.PI / 180);

    // OWNER REQUEST (Oct 30 2026): the petals must look the same at every zoom,
    // so the spread is defined in PIXELS (like the cycling pins which fan via
    // icon offsets) and projected onto the map instead of using a fixed
    // lat/lng radius. The old 0.0024° radius at zoom 16 threw markers ~265 m
    // apart — half the viewport — while zoom 18 packed them together.
    const petalPx = totalMarkers <= 2 ? 34 : totalMarkers === 3 ? 38 : 42;
    try {
      if (map && typeof map.project === 'function') {
        const z = map.getZoom();
        const originPx = map.project([originalLat, originalLng], z);
        const pt = L.point(
          originPx.x + petalPx * Math.cos(angle),
          originPx.y - petalPx * Math.sin(angle)
        );
        const un = map.unproject(pt, z);
        return [un.lat, un.lng];
      }
    } catch (_) { /* fall through to the degree-based spread */ }

    // Fallback (map not ready): keep the previous behaviour.
    const radius = 0.0008 + (18 - currentZoom) * 0.0008;
    return [originalLat + radius * Math.sin(angle), originalLng + radius * Math.cos(angle)];
  }, [currentZoom, map, mapBearingDeg]);

  const handleMarkerDragEnd = useCallback(() => {}, []);

  // Pan map so marker appears slightly below center (accounts for stop cards at bottom)
  const panToMarkerOffset = useCallback((lat, lng, opts = {}) => {
    if (!map) return;
    window._lastProgrammaticMapMove = Date.now();
    // OWNER REQUEST (Nov 18 2026): tapping a clustered pin must zoom in exactly as
    // far as the level where the cluster fans out on its own (autoFanZoom: 16 on
    // desktop, 15 on a phone — the same threshold DeliveryMarkers/PickupMarkers use
    // for isAutoFannedCluster). The old hardcoded 15 floor left desktop clusters
    // still stacked after the tap. A lone marker keeps the gentler 15 floor so the
    // map does not dive in tight around a single stop.
    const zoomFloor = opts?.fanOut ? autoFanZoom(isMobile) : 15;
    const targetZoom = Math.max(currentZoom, zoomFloor);
    const size = map.getSize();
    const topObscured = isMobile ? (immersiveHidden ? 0 : (effectiveTopOverlayHeight || 116)) : 0;
    const bottomObscured = immersiveHidden ? 0 : (areStopCardsVisible ? stopCardsHeight : 0);
    // Keep the selected marker in the unobscured map area, clear of the
    // stop-card controls and the temp badge floating above them.
    const markerY = topObscured + (size.y - topObscured - bottomObscured) * 0.58;
    const point = map.project([lat, lng], targetZoom);
    // Screen marker position = projected marker - projected map center + half
    // the viewport. The old subtraction here mirrored markerY around the
    // viewport midpoint and pushed clicked markers down behind the badge.
    const newCenter = map.unproject(L.point(point.x, point.y + size.y / 2 - markerY), targetZoom);
    map.setView(newCenter, targetZoom, { animate: true });
  }, [map, currentZoom, isMobile, effectiveTopOverlayHeight, areStopCardsVisible, stopCardsHeight, immersiveHidden]);

  // ── EXPANDED-CARD CENTER (owner request Dec 1 2026) ───────────────────────
  // Expanding a stop card used to do nothing to the map. The owner wants the
  // phone to centre that stop's marker exactly as a marker tap does, and the
  // wider layouts to fit the stop AND its originating store into the map area
  // that is still visible above the expanded card. Exposed on window because
  // the card state lives in Dashboard.jsx, not here.
  useEffect(() => {
    window.__rxPanToStopPoint = (lat, lng) => {
      const _lat = Number(lat);
      const _lng = Number(lng);
      if (!Number.isFinite(_lat) || !Number.isFinite(_lng)) return false;
      panToMarkerOffset(_lat, _lng);
      return true;
    };
    return () => {
      try { delete window.__rxPanToStopPoint; } catch (_) { /* ignore */ }
    };
  }, [panToMarkerOffset]);

  // Owner directive Oct 15 2026: tapping ANY map marker temporarily disables
  // immersive mode. MapSection listens for this event and runs the same 30s
  // override used by the double-tap (onImmersiveMapTap -> forceShowUI).
  const onMarkerClickWithImmersive = useCallback((m, t) => {
    window.dispatchEvent(new CustomEvent('rxMarkerTapped'));
    // OWNER (Dec 7 2026): tapping a map marker collapses any expanded stop card.
    try { window.dispatchEvent(new CustomEvent('collapseAllStopCards', {})); } catch (_) {}
    onMarkerClick?.(m, t);
  }, [onMarkerClick]);

  // treatAsSingle (owner report Nov 19 2026): a FANNED-OUT petal of a cluster must behave
  // like the stop it represents — tapping it opens that patient's info panel and centres its
  // own stop card. Previously the fanned branch in DeliveryMarkers.jsx bypassed this handler
  // entirely and called the plain onMarkerClick, which only opens the patient panel for
  // dispatchers, so on a fanned cluster the panel never opened at all.
  const handleMarkerClickForFanning = useCallback((marker, markerType, opts = {}) => {
    window.dispatchEvent(new CustomEvent('rxMarkerTapped'));
    // Same rule for a fanned-out cluster petal: the expanded card collapses.
    try { window.dispatchEvent(new CustomEvent('collapseAllStopCards', {})); } catch (_) {}
    const locationKey = getLocationKey(marker.latitude, marker.longitude, currentZoom);
    const now = Date.now();
    const SECOND_INTERACTION_MS = isMobile ? 600 : 2000;
    const isSecondTap = lastTappedRef.current.id === locationKey && (now - lastTappedRef.current.time) < SECOND_INTERACTION_MS;
    lastTappedRef.current = { id: locationKey, time: now };

    // --- CLUSTERED ---
    if (marker.duplicateCount > 1 && !opts?.treatAsSingle) {
      onMapInteraction?.();

      // PENDING PIN INSIDE A CLUSTER (owner report Oct 30 2026): tapping a
      // clustered / auto-fanned pending marker must behave exactly like a lone
      // pending marker — open the patient history panel when it has a patient,
      // then centre its own stop card (or the pickup it belongs to) — instead
      // of only re-centring the cluster's lowest-order stop card. Once the pins
      // fanned out, the panel never opened at all.
      // Fan toggling stays available on the SECOND tap of the same pin.
      if (marker.status === 'pending') {
        if (marker.patient_id) {
          window.dispatchEvent(new CustomEvent('openPatientHistoryPanel', {
            detail: { patientId: marker.patient_id, patient: marker.patient || null }
          }));
        }
        const assignedPickup = marker.puid
          ? pickupMarkers.find((pickup) => pickup?.stop_id === marker.puid)
          : null;
        const pendingTarget = assignedPickup || marker;
        if (pendingTarget?.id) {
          window.dispatchEvent(new CustomEvent('centerStopCard', { detail: { deliveryId: pendingTarget.id, fromMarkerClick: true } }));
        }
        onMarkerClick?.(pendingTarget, markerType);
        panToMarkerOffset(marker.latitude, marker.longitude, { fanOut: true });
        if (isSecondTap) {
          if (fannedLocationKey === locationKey) setFannedLocationKey(null);
          else setFannedLocationKey(locationKey);
        }
        return;
      }

      // Desktop: first click centers/zooms AND fans out; clicking again collapses
      if (!isMobile) {
        if (fannedLocationKey === locationKey) return setFannedLocationKey(null);
        // Scroll stop card + pan/zoom to marker
        const deliveriesAtLocation = groupedDeliveryMarkers.get(locationKey) || [];
        const pickupsAtLocation = groupedPickupMarkers.get(locationKey) || [];
        const allAtLocation = [...pickupsAtLocation, ...deliveriesAtLocation].sort((a, b) => (a.stop_order || 0) - (b.stop_order || 0));
        const incompleteAtLocation = allAtLocation.filter(m => !FINISHED_STATUSES.includes(m.status));
        const targetStop = incompleteAtLocation[0] || allAtLocation[0];
        if (targetStop?.id) {
          window.dispatchEvent(new CustomEvent('centerStopCard', { detail: { deliveryId: targetStop.id, fromMarkerClick: true } }));
          onMarkerClick?.(targetStop, markerType);
        }
        panToMarkerOffset(marker.latitude, marker.longitude, { fanOut: true });
        setTimeout(() => setFannedLocationKey(locationKey), 550);
        return;
      }

      // Mobile: second tap fans out
      if (isSecondTap) {
        if (fannedLocationKey === locationKey) return setFannedLocationKey(null);
        setFannedLocationKey(locationKey);
        return;
      }

      // Mobile: first tap — center the lowest-order incomplete stop card + pan map
      const deliveriesAtLocation = groupedDeliveryMarkers.get(locationKey) || [];
      const pickupsAtLocation = groupedPickupMarkers.get(locationKey) || [];
      const allAtLocation = [...pickupsAtLocation, ...deliveriesAtLocation].sort((a, b) => (a.stop_order || 0) - (b.stop_order || 0));
      const incompleteAtLocation = allAtLocation.filter(m => !FINISHED_STATUSES.includes(m.status));
      const targetStop = incompleteAtLocation[0] || allAtLocation[0];
      if (targetStop?.id) {
        window.dispatchEvent(new CustomEvent('centerStopCard', { detail: { deliveryId: targetStop.id, fromMarkerClick: true } }));
        onMarkerClick?.(targetStop, markerType);
      }
      panToMarkerOffset(marker.latitude, marker.longitude, { fanOut: true });
      return;
    }

    // --- NON-CLUSTERED ---
    setFannedLocationKey(null);

    if (isSecondTap) {
      // Second tap: open popup
      const refKey = markerType === 'pickup' ? `pickup-${marker.id}` : `delivery-${marker.id}`;
      const markerRef = markerRefs.current[refKey];
      if (markerRef) markerRef.openPopup();
      return;
    }

    // First tap: center stop card + pan map, no popup
    if (marker.status === "pending" && marker.puid) {
      // If this pending delivery has a patient, open the patient history panel before redirecting to pickup
      if (marker.patient_id) {
        window.dispatchEvent(new CustomEvent('openPatientHistoryPanel', {
          detail: { patientId: marker.patient_id, patient: marker.patient || null }
        }));
      }
      const assignedPickup = pickupMarkers.find((pickup) => pickup?.stop_id === marker.puid);
      if (assignedPickup) {
        if (assignedPickup?.id) window.dispatchEvent(new CustomEvent('centerStopCard', { detail: { deliveryId: assignedPickup.id, fromMarkerClick: true } }));
        onMarkerClick?.(assignedPickup);
        panToMarkerOffset(marker.latitude, marker.longitude);
        return;
      }
    }
    if (marker?.id) {
        window.dispatchEvent(new CustomEvent('centerStopCard', { detail: { deliveryId: marker.id, fromMarkerClick: true } }));
      }
      onMarkerClick?.(marker, markerType);
      panToMarkerOffset(marker.latitude, marker.longitude);
      onMapInteraction?.();
  }, [currentZoom, fannedLocationKey, groupedDeliveryMarkers, groupedPickupMarkers, calculateFannedPositionWrapperWrapper, map, onMarkerClick, onMapInteraction, pickupMarkers, isMobile, panToMarkerOffset, effectiveTopOverlayHeight, areStopCardsVisible, stopCardsHeight]);

  // Crosshair sits at the center of the SAME padded region the map uses for
  // fit-bounds (buildMapPadding). Both inputs are stable BASE heights (frozen
  // while the stats card or a stop card is expanded), so the crosshair never
  // shifts on expand — it only follows the real layout, immersive & platform
  // (mobile vs desktop) rules for the stats card container.
  const crosshairPadding = useMemo(
    () => buildMapPadding({
      isMobile,
      isImmersiveModeOn: immersiveHidden,
      statsCardHeight: stableBaseStatsHeightRef.current,
      stopCardsBaseHeight: stableCrosshairHeightRef.current,
    }),
    [isMobile, immersiveHidden, topOverlayHeight, stopCardsHeight, isStatsCardExpanded, statsContainerBaseHeight]
  );

  // Completed route → lock the map's maxZoom to the 20km-radius overview so the
  // driver can pan/zoom OUT freely but cannot zoom back IN past the overview.
  // Restores the default (18) when the route is no longer finished.
  // Drivers-only: AppOwners, admins, and dispatchers keep full free zoom on
  // any finished route so they can review stops up close.
  const driverZoomLockEligible =
    userHasRole(currentUser, "driver") &&
    !isAppOwner(currentUser) &&
    !userHasRole(currentUser, "admin") &&
    !userHasRole(currentUser, "dispatcher");
  useEffect(() => {
    if (!map) return;
    if (driverZoomLockEligible && isRouteComplete && completedRouteCity?.latitude != null) {
      const size = map.getSize();
      const padX = ((crosshairPadding.paddingTopLeft?.[0]) || 0) + ((crosshairPadding.paddingBottomRight?.[0]) || 0);
      const padY = (crosshairPadding.topPadding || 0) + (crosshairPadding.bottomPadding || 0);
      const lockZoom = getRadiusFitZoom({ latitude: completedRouteCity.latitude, radiusKm: COMPLETED_ROUTE_RADIUS_KM, mapSize: size, padX, padY });
      map.setMaxZoom(Number.isFinite(lockZoom) ? lockZoom : DEFAULT_MAP_MAX_ZOOM);
    } else {
      map.setMaxZoom(DEFAULT_MAP_MAX_ZOOM);
    }
  }, [map, isRouteComplete, completedRouteCity, crosshairPadding, driverZoomLockEligible]);

  return (
    <div className="absolute inset-0">
      <HereTileUsageTracker mapStyle={mapStyle} apiKeyReady={!!tileLayerConfig?.base} currentUser={currentUser} surface="dashboard" />
      <MapContainer
        key={`map-${mapRemountKey}`}
        center={center || [53.5461, -113.4938]}
        zoom={zoom || (safeDeliveries.length === 0 ? 11 : 12)}
        maxZoom={18}
        // zoomSnap=0 enables fully continuous fractional zoom — no snapping to
        // 0.25 multiples. This allows incremental zoom adjustments on every
        // GPS tick in Phase 2/3, instead of only when the target crosses a
        // snap boundary (which made zoom feel like it only changed at whole numbers).
        zoomSnap={0}
        zoomDelta={0.5}
        // ~0.5 zoom per mouse-wheel notch instead of the default ~1.0.
        // wheelPxPerZoomLevel scales scroll-pixels → zoom-level delta; 2× the
        // default (60) gives a half-zoom step per notch. zoomSnap stays 0 so
        // Phase 2/3 GPS-follow incremental zoom is unaffected.
        wheelPxPerZoomLevel={120}
        style={{ height: "100%", width: "100%" }}
        zoomControl={false}
        doubleClickZoom={false}
        // HEADS-UP TEST (owner request Nov 24 2026): leaflet-rotate lets the map
        // turn so the travel direction points up. Only programmatic bearing is
        // used — touch/shift rotation and the compass control stay off so the
        // driver cannot rotate the map by accident mid-route.
        rotate={true}
        bearing={0}
        rotateControl={false}
        // OWNER REQUEST (Nov 26 2026): the driver may pinch to rotate the map,
        // but a single pinch must do ONE thing. leaflet-rotate's own touchRotate
        // drove zoom AND rotation off the same pinch (a pinch to zoom also
        // twisted the map), so it is off and a classifier below commits each
        // pinch to either zoom or rotate.
        touchRotate={false}
        shiftKeyRotate={false}
        onClick={() => setFannedLocationKey(null)}
        whenReady={(instance) => {
          if (!instance?.target?._loaded || !instance?.target?._container || !instance?.target?._panes) return;
          const mapInst = instance.target;
          headingMapRef.current = mapInst;

          // Guard against Leaflet's _onZoomTransitionEnd firing after unmount.
          // When the map pane is gone, _leaflet_pos is undefined and getPosition throws.
          // Patching _getMapPanePos to bail early is the safest fix.
          const origGetMapPanePos = mapInst._getMapPanePos.bind(mapInst);
          mapInst._getMapPanePos = function () {
            try {
              const pane = this._mapPane;
              if (!pane || !pane._leaflet_pos) return L.point(0, 0);
              return origGetMapPanePos();
            } catch {
              return L.point(0, 0);
            }
          };

          setMap(mapInst);
          setCurrentZoom(mapInst.getZoom());
          setVisibleBounds(mapInst.getBounds());
          // Defer one animation frame so Leaflet fully settles pixel/world bounds
          // before any vector layer children mount and call _clipPoints / addLayer.
          if (!fanCanvasRenderer.current) {
            fanCanvasRenderer.current = L.canvas({ padding: 0.5, tolerance: 5 });
          }
          // ── FRAME-INDEPENDENT READY (owner report Nov 9 2026) ────────────
          // mapReady used to flip ONLY inside requestAnimationFrame. On the
          // Meadows store computer that frame never arrives (window occluded /
          // background tab / disconnected session), so whenReady fired, the
          // HERE key was present, the container measured 1039x950, and the map
          // still stayed blank all day while every other device was fine.
          // The frame is still preferred (it lets Leaflet settle its bounds
          // before vector children mount), but a 250 ms timer now wins the race
          // so a machine that never paints a frame cannot keep the map dead.
          let _mapSettled = false;
          const settleMap = () => {
            if (_mapSettled) return;
            _mapSettled = true;
            setFanRendererReady(true);
            setMapReady(true);
          };
          requestAnimationFrame(settleMap);
          setTimeout(settleMap, 250);

          // ── TWO-FINGER GESTURE SPLIT (owner report Nov 26 2026) ─────────
          // "pinch to zoom and pinch to rotate keep combining into a single pinch
          // command". Each pinch now commits to ONE gesture, decided once from
          // whichever the fingers changed more (scale % vs angle deg) and held
          // for the rest of that pinch: zoom leaves Leaflet's TouchZoom alone,
          // rotate suppresses it and drives setBearing here. Rotation still
          // latches heads-up off (the 'rotate' listener) and raises the compass.
          try {
            const gc = mapInst.getContainer();
            const wrapDeg = (deg) => { const v = deg % 360; return v > 180 ? v - 360 : v < -180 ? v + 360 : v; };
            let gs = null;
            let zoomSuppressed = false;
            const twoDist = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
            const twoAngle = (t) => Math.atan2(t[1].clientY - t[0].clientY, t[1].clientX - t[0].clientX) * 180 / Math.PI;
            const releaseTouchZoom = () => {
              if (!zoomSuppressed) return;
              zoomSuppressed = false;
              try { mapInst.touchZoom?.enable?.(); } catch { /* ignore */ }
            };
            const onTS = (e) => {
              if (e.touches.length !== 2) return;
              const b = typeof mapInst.getBearing === 'function' ? Number(mapInst.getBearing()) || 0 : 0;
              gs = { mode: null, d0: twoDist(e.touches), a0: twoAngle(e.touches), b0: b };
            };
            const onTM = (e) => {
              if (!gs || e.touches.length !== 2) return;
              const d = twoDist(e.touches);
              const a = twoAngle(e.touches);
              const scalePct = gs.d0 > 0 ? Math.abs(d / gs.d0 - 1) * 100 : 0;
              const rotDeg = Math.abs(wrapDeg(a - gs.a0));
              if (!gs.mode) {
                if (scalePct < 4 && rotDeg < 5) return;   // undecided: let it ride
                gs.mode = rotDeg > scalePct * 1.6 ? 'rotate' : 'zoom';
                if (gs.mode === 'rotate') {
                  try { mapInst.touchZoom?.disable?.(); zoomSuppressed = true; } catch { /* ignore */ }
                }
                // OWNER CORRECTION (Nov 26 2026): BOTH pinches unlock the FAB —
                // it is a manual gesture. A zoom pinch unlocks through Leaflet's
                // zoomstart; a rotate pinch suppresses TouchZoom, so it has to
                // unlock here or it would be the one gesture that leaves the FAB
                // locked. Nothing re-locks it on a timer: only a FAB tap does.
                window._userMapControlUntil = Date.now() + 4000;
                window._lastUserGestureStart = Date.now();
                try { fabControlEvents.notifyUserMapInteraction(); } catch { /* ignore */ }
              }
              if (gs.mode !== 'rotate') return;           // a zoom pinch stays a zoom
              if (e.cancelable) e.preventDefault();
              // Hold the GPS refit off while the driver is twisting the map.
              window._userMapControlUntil = Date.now() + 1200;
              const next = wrapDeg(gs.b0 + wrapDeg(a - gs.a0));
              try { mapInst.setBearing(next); } catch { /* ignore */ }
              window.__mapBearing = next;
            };
            const onTE = (e) => {
              if (e.touches && e.touches.length >= 2) return;
              releaseTouchZoom();
              gs = null;
            };
            gc.addEventListener('touchstart', onTS, { passive: true });
            gc.addEventListener('touchmove', onTM, { passive: false });
            gc.addEventListener('touchend', onTE, { passive: true });
            gc.addEventListener('touchcancel', onTE, { passive: true });
            // Safety net: a gesture that ends off-map must never leave pinch-zoom
            // disabled (that would read as "pinch to zoom stopped working").
            setInterval(() => { if (!gs) releaseTouchZoom(); }, 1500);
          } catch { /* gesture split is optional */ }

          // ── EMERGENCY LONG-PRESS (owner spec Nov 14 2026) ──────────────
          // A 5-second press on the map arms the emergency screen. The map has
          // no other long-press gesture, so tap / double-tap / pinch / swipe and
          // every marker interaction stay untouched. Moving more than 12 px
          // cancels (that is a pan), and the whole thing no-ops unless the
          // owner-only EmergencyController has armed it via window.__rxEmergencyArmed.
          try {
            const container = mapInst.getContainer();
            // Attach ONCE per container. The map-init callback can run again on a
            // style / tile-key change, and every extra set of listeners multiplied
            // the timers behind one tap.
            if (container.dataset.rxEmergencyHold === '1') return;
            container.dataset.rxEmergencyHold = '1';
            let holdTimer = null;
            let progressTimer = null;
            let revealTimer = null;
            let startPoint = null;
            let holding = false;
            // OWNER REPORT (Dec 8 2026): "every single tiny tap on the screen
            // started the crash detection test touch like I was holding the screen
            // for 5 seconds." A pointerup that never reached the map container
            // (swallowed by a Leaflet handler, a marker, or an overlay) left
            // startPoint set, so the 5 s timer fired off a tap. The hold now
            // requires a pointer that is provably still down, and every release
            // is caught on window capture as well as on the container.
            let pointerIsDown = false;
            // A plain tap must NOT show the arm fill. The legend only starts
            // filling after the finger has stayed down for HOLD_REVEAL_MS, so a
            // quick click/tap produces no visual at all (owner report Nov 14 2026).
            const HOLD_REVEAL_MS = 400;

            const clearHold = (notify = true) => {
              pointerIsDown = false;
              if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
              if (progressTimer) { clearInterval(progressTimer); progressTimer = null; }
              if (revealTimer) { clearTimeout(revealTimer); revealTimer = null; }
              startPoint = null;
              if (holding && notify) window.dispatchEvent(new CustomEvent('rx-emergency-hold-end'));
              holding = false;
            };

            const onPointerDown = (event) => {
              if (!window.__rxEmergencyArmed) return;
              if (event.button != null && event.button !== 0) return;
              startPoint = { x: event.clientX, y: event.clientY, at: Date.now() };
              pointerIsDown = true;
              holding = false; // becomes true only once the press proves it is a hold
              // The hold is 5 SECONDS MEASURED FROM THE PRESS (owner confirmed
              // Nov 14 2026) — the 400 ms reveal below only hides the first
              // sliver of the sweep so a quick tap never shows anything.
              holdTimer = setTimeout(() => {
                const fired = startPoint;
                const stillDown = pointerIsDown;
                clearHold(true);
                if (!fired || !stillDown) return;
                try { if (navigator.vibrate) navigator.vibrate([40, 60, 40]); } catch { /* ignore */ }
                window.dispatchEvent(new CustomEvent('rx-emergency-trigger', { detail: { source: 'manual', alertType: 'accident' } }));
              }, 5000);
              revealTimer = setTimeout(() => {
                revealTimer = null;
                if (!startPoint || !pointerIsDown) return;
                holding = true;
                window.dispatchEvent(new CustomEvent('rx-emergency-hold-start'));
                progressTimer = setInterval(() => {
                  if (!startPoint || !pointerIsDown) return;
                  const progress = Math.min(1, (Date.now() - startPoint.at) / 5000);
                  window.dispatchEvent(new CustomEvent('rx-emergency-hold-progress', { detail: { progress } }));
                }, 80);
              }, HOLD_REVEAL_MS);
            };

            const onPointerMove = (event) => {
              if (!startPoint) return;
              const dx = event.clientX - startPoint.x;
              const dy = event.clientY - startPoint.y;
              if (Math.hypot(dx, dy) > 12) clearHold();
            };

            const onPointerUp = () => clearHold();
            // Release that happens off the map (over a stop card, the sidebar, a
            // dialog) must still end the hold.
            const onWindowUp = () => { if (startPoint || pointerIsDown) clearHold(); };
            const onWindowHide = () => { if (startPoint || pointerIsDown) clearHold(); };

            container.addEventListener('pointerdown', onPointerDown);
            container.addEventListener('pointermove', onPointerMove);
            container.addEventListener('pointerup', onPointerUp);
            container.addEventListener('pointercancel', onPointerUp);
            container.addEventListener('pointerleave', onPointerUp);
            window.addEventListener('pointerup', onWindowUp, true);
            window.addEventListener('pointercancel', onWindowUp, true);
            window.addEventListener('blur', onWindowHide);
            document.addEventListener('visibilitychange', onWindowHide);

            mapInst.once('unload', () => {
              clearHold(false);
              container.removeEventListener('pointerdown', onPointerDown);
              container.removeEventListener('pointermove', onPointerMove);
              container.removeEventListener('pointerup', onPointerUp);
              container.removeEventListener('pointercancel', onPointerUp);
              container.removeEventListener('pointerleave', onPointerUp);
              window.removeEventListener('pointerup', onWindowUp, true);
              window.removeEventListener('pointercancel', onWindowUp, true);
              window.removeEventListener('blur', onWindowHide);
              document.removeEventListener('visibilitychange', onWindowHide);
              delete container.dataset.rxEmergencyHold;
            });
          } catch (err) {
            console.warn('[DeliveryMap] emergency long-press hook unavailable:', err?.message || err);
          }
        }}
      >
        {tileLayerConfig?.base && (
          <CachedTileLayer
            key={`base-${mapStyle}-${tileLayerInstanceKey}-${tileLayerConfig.base}`}
            attribution='&copy; <a href="https://www.here.com/">HERE</a>'
            url={tileLayerConfig.base}
            tileSize={512}
            zoomOffset={-1}
            maxNativeZoom={17}
            updateWhenZooming={false}
            keepBuffer={isMobile ? 1 : 2}
            className="integer-zoom-tile-layer"
          />
        )}
        {tileLayerConfig?.overlay && (
          <CachedTileLayer
            key={`overlay-${mapStyle}-${tileLayerInstanceKey}-${tileLayerConfig.overlay}`}
            url={tileLayerConfig.overlay}
            tileSize={512}
            zoomOffset={-1}
            maxNativeZoom={17}
            opacity={1}
            updateWhenZooming={false}
            keepBuffer={isMobile ? 1 : 2}
            className="integer-zoom-tile-layer"
          />
        )}

        <MapController
          onMapInteraction={onMapInteraction}
          onDoubleTap={onDoubleTap}
          currentZoom={currentZoom}
          setCurrentZoom={setCurrentZoom}
          setShowZoomOverlay={setShowZoomOverlay}
          zoomOverlayTimeoutRef={zoomOverlayTimeoutRef}
          setMapCenter={setMapCenter}
          setMapZoom={setMapZoom}
          setVisibleBounds={setVisibleBounds}
          setFannedLocationKey={setFannedLocationKey}
          mapViewPhase={mapViewPhase}
          isMapViewLocked={isMapViewLocked}
          currentUser={currentUser}
          immersiveHidden={immersiveHidden}

        />

        <Pane name="routeBasePane" style={{ zIndex: 430 }} />
        <Pane name="activeRoutePane" style={{ zIndex: 450 }} />
        <Pane name="completedBreadcrumbPane" style={{ zIndex: 460 }} />
        <Pane name="currentLegPane" style={{ zIndex: 620 }} />

        {/* CRITICAL: Driver markers pane — must render above ALL other markers
            (delivery, pickup, home, interstore — markerPane=600) and ALL polylines
            (route/breadcrumb panes ≤460, currentLegPane=620), but BELOW the popup
            (popupPane=700) and tooltip (tooltipPane=650) panes so stop-marker info
            balloons and driver popups always paint ON TOP of the live/shared dots.
            630 keeps driver dots above every marker & polyline while letting any
            open Popup (which lives in popupPane=700) correctly cover the dot. */}
        {/* COD "$" badges live above every marker so no pin can paint over them
            (owner report Nov 7 2026). */}
        <Pane name="codBadgePane" style={{ zIndex: 690 }} />
        <Pane name="driverMarkerPane" style={{ zIndex: 630 }}>
          {currentDriverMarker && (
            <LiveDriverLocationMarker
              marker={currentDriverMarker}
              pathCoords={livePathCoords}
              onMarkerClick={onMarkerClickWithImmersive}
            />
          )}

          {mapReady && (
            <DriverLocationMarkers users={routeAwareDriverLocationMarkers} currentUser={currentUser} activeDriver={null} deliveries={deliveriesForLocationFilter} selectedDate={selectedDate} selectedDriverId={selectedDriverId} showOtherDriverDeliveries={showOtherDriverDeliveries} overlayDriverId={overlayDriverId} onVisibleDriversChange={handleVisibleDriversChange} />
          )}
        </Pane>

        {mapReady && !showBreadcrumbs && (showRoutes || (typeof window !== "undefined" && localStorage.getItem("rxdeliver_show_routes") === "true")) && (
          <UnifiedRoutePolylines
            key={`unified-${selectedDriverId}-${selectedDate}-${showOtherDriverDeliveries ? "all" : "single"}`}
            deliveryMarkers={deliveryMarkers}
            pickupMarkers={pickupMarkers}
            allDriverDeliveries={safeAllDeliveriesForDate}
            driverHomeMarkers={driverHomeMarkers}
            selectedDriverId={selectedDriverId}
            showAll={isAllDriversMode || showOtherDriverDeliveries}
            appUsers={safeUsers}
            driverTravelModes={driverTravelModes}
            selectedDate={selectedDate}
          />
        )}

        {mapReady && (
          <HomeMarkers driverHomeMarkers={driverHomeMarkers} map={map} isMobile={isMobile} onMarkerClick={onMarkerClickWithImmersive} currentUser={currentUser} />
        )}

        {mapReady && (
          <InterStoreMarkers />
        )}

        {/* Fan lines: draw lines from cluster origin to each fanned marker */}
        {mapReady && fanRendererReady && (fannedLocationKey || currentZoom >= autoFanZoom(isMobile)) && (() => {
          // OWNER REQUEST (Oct 30 2026): co-located markers fan out like flower
          // petals automatically at high zoom, so the petal spokes must be drawn
          // for EVERY auto-fanned cluster — not only the one that was tapped.
          // Capped so a dense pending-route view can never spam polylines.
          const _autoKeys = currentZoom >= autoFanZoom(isMobile)
            ? Array.from(new Set([
                ...Array.from(groupedDeliveryMarkers.keys()),
                ...Array.from(groupedPickupMarkers.keys()),
              ])).filter((k) => {
                const list = [...(groupedDeliveryMarkers.get(k) || []), ...(groupedPickupMarkers.get(k) || [])];
                return list.length > 1;
              }).slice(0, 40)
            : [];
          // Tapped cluster: keep the auto-fanned spokes too (the old ternary
          // DROPPED every spoke when the tapped cluster was also auto-fanned,
          // so fanned pins at high zoom could sit without any lines), and add
          // the tapped key when it is below the auto-fan threshold.
          const _fanKeys = fannedLocationKey
            ? (_autoKeys.includes(fannedLocationKey) ? _autoKeys : [..._autoKeys, fannedLocationKey])
            : _autoKeys;
          return _fanKeys.filter(Boolean).flatMap((key) => {
          const [originLat, originLng] = key.split(',').map(Number);
          if (!originLat || !originLng) return [];
          const pickupsAtLocation = groupedPickupMarkers.get(key) || [];
          const deliveriesAtLocation = groupedDeliveryMarkers.get(key) || [];
          const allAtLocation = [...pickupsAtLocation, ...deliveriesAtLocation]
            .sort((a, b) => (a.stop_order || 0) - (b.stop_order || 0));
          // One origin per cluster (true centroid) — the same point the pins
          // fan out from and the count badge sits on.
          const _origin = clusterOrigins.get(key) || { lat: originLat, lng: originLng };
          return allAtLocation.map((marker, index) => {
            const [fanLat, fanLng] = calculateFannedPositionWrapperWrapper(_origin.lat, _origin.lng, index, allAtLocation.length);
            return (
              <Polyline
                key={`fan-line-${marker.id}`}
                positions={[[_origin.lat, _origin.lng], [fanLat, fanLng]]}
                renderer={fanCanvasRenderer.current}
                pathOptions={{ color: marker.pinColor || '#64748b', weight: 1.5, opacity: 0.5, dashArray: '4 4' }}
              />
            );
          });
          });
        })()}

        {mapReady && (
          <PickupMarkers pickupMarkers={pickupMarkers} groupedPickupMarkers={groupedPickupMarkers} groupedDeliveryMarkers={groupedDeliveryMarkers} routeRenderKey={routeRenderKey} currentZoom={currentZoom} ZOOM_LEVELS={ZOOM_LEVELS} isMobile={isMobile} fannedLocationKey={fannedLocationKey} clusterOrigins={clusterOrigins} highlightedDeliveryId={highlightedDeliveryId} fadedMarkerHighlights={fadedMarkerHighlights} setFadedMarkerHighlights={setFadedMarkerHighlights} driversWithCompleteRoute={driversWithCompleteRoute} hasIncompleteStops={hasIncompleteStops} calculateFannedPositionWrapperWrapper={calculateFannedPositionWrapperWrapper} onMarkerClick={onMarkerClickWithImmersive} handleMarkerClickForFanning={handleMarkerClickForFanning} handleMarkerDragEnd={handleMarkerDragEnd} markerRefs={markerRefs} safeStores={safeStores} safePatients={safePatients} safeUsers={safeUsers} />
        )}

        {mapReady && (
          <DeliveryMarkers deliveryMarkers={deliveryMarkers} groupedDeliveryMarkers={groupedDeliveryMarkers} groupedPickupMarkers={groupedPickupMarkers} routeRenderKey={routeRenderKey} currentZoom={currentZoom} ZOOM_LEVELS={ZOOM_LEVELS} isMobile={isMobile} fannedLocationKey={fannedLocationKey} clusterOrigins={clusterOrigins} setFannedLocationKey={setFannedLocationKey} highlightedDeliveryId={highlightedDeliveryId} fadedMarkerHighlights={fadedMarkerHighlights} setFadedMarkerHighlights={setFadedMarkerHighlights} driversWithCompleteRoute={driversWithCompleteRoute} hasIncompleteStops={hasIncompleteStops} calculateFannedPositionWrapperWrapper={calculateFannedPositionWrapperWrapper} onMarkerClick={onMarkerClickWithImmersive} handleMarkerClickForFanning={handleMarkerClickForFanning} handleMarkerDragEnd={handleMarkerDragEnd} markerRefs={markerRefs} safeStores={safeStores} safePatients={safePatients} safeUsers={safeUsers} stores={stores} />
        )}

        {mapReady && (
          <ClusterBadgeMarkers badges={clusterBadges} />
        )}

        {mapReady && showBreadcrumbs && <MapBreadcrumbs breadcrumbsData={breadcrumbsData} currentZoom={currentZoom} />}
      </MapContainer>

      <MapCrosshair
        topPadding={crosshairPadding.topPadding}
        bottomPadding={crosshairPadding.bottomPadding}
      />
    </div>
  );
}

export default React.memo(DeliveryMap);