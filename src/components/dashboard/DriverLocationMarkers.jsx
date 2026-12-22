import React, { useEffect, useState, useRef, useMemo, useCallback } from 'react';
import { useDevice } from '@/components/utils/DeviceContext';

const MIN_DRIVER_MOVE_METERS = 0; // 50
// Consolidated into geoUtils — identical math, single source of truth.
import { haversineMeters } from '@/components/utils/geoUtils';
const getDistanceMeters = (lat1, lon1, lat2, lon2) => {
  if (![lat1, lon1, lat2, lon2].every(Number.isFinite)) return Infinity;
  return haversineMeters(lat1, lon1, lat2, lon2);
};
import L from 'leaflet';
import { Circle, Marker, Popup } from 'react-leaflet';
import { formatDistanceToNow, format } from 'date-fns';
import { userHasRole, isAppOwner } from '../utils/userRoles';

import { getCurrentDevice } from '../utils/deviceManager';
import { formatPhoneNumber } from '../utils/phoneFormatter';
import { decodeGooglePolyline } from '../utils/dynamicPolylineManager';
import { createLiveMarkerInterpolator } from '../utils/liveMarkerInterpolator';
import { generateDriverColor, getContrastColor } from '../utils/colorGenerator';
import { edmontonTodayKey } from '@/components/utils/albertaTime';

// Create driver/dispatcher icon with border ring based on delivery status
// Marker fill color rules:
//   Green  (#16A34A): On Duty
//   Red    (#DC2626): Off Duty
//   Blue   (#2563EB): On Break
//   Orange (#F59E0B): Stale timestamp (location_updated_at older than 5 minutes) — overrides status color
const createDriverIcon = (driverColor = '#2563EB', driverStatus = 'on_duty', initial = '', isStale = false, deliveryStatus = 'incomplete') => {
  const size = 15;

  let fillColor;
  if (isStale) {
    fillColor = '#F59E0B'; // Orange - stale heartbeat (>5 min old), overrides status color
  } else if (driverStatus === 'on_break') {
    fillColor = '#2563EB'; // Blue - on break
  } else if (driverStatus === 'online' || driverStatus === 'on_duty') {
    fillColor = '#16A34A'; // Green - on duty
  } else if (driverStatus === 'off_duty') {
    fillColor = '#DC2626'; // Red - off duty
  } else {
    fillColor = '#6B7280'; // Gray - unknown status fallback
  }

  let borderColor = '#FFFFFF';
  if (deliveryStatus === 'completed') {
    borderColor = '#052E16';
  } else if (deliveryStatus === 'failed') {
    borderColor = '#7F1D1D';
  }
  const textColor = getContrastColor(fillColor);
  const borderWidth = 2;

  return L.divIcon({
    html: `
      <div class="driver-marker" style="
        position: relative;
        width: ${size}px;
        height: ${size}px;
        cursor: pointer;
        border-radius: 50%;
        background-color: ${fillColor};
        border: ${borderWidth}px solid ${borderColor};
        display: flex;
        align-items: center;
        justify-content: center;
        box-shadow: 0 3px 10px rgba(0,0,0,0.4);
        animation: driverPulse 2s infinite;
        transition: transform 0.2s ease, box-shadow 0.2s ease;
      ">
        <span style="
          font-size: 8px;
          font-weight: bold;
          color: ${textColor};
          text-transform: uppercase;
          pointer-events: none;
        ">${initial || 'D'}</span>
      </div>
      <style>
        @keyframes driverPulse {
          0%, 100% { transform: scale(1); box-shadow: 0 3px 10px rgba(0,0,0,0.4); }
          50% { transform: scale(1.15); box-shadow: 0 3px 15px rgba(0,0,0,0.5); }
        }
        .driver-marker:hover {
          z-index: 9999 !important;
          transform: scale(1.2);
          box-shadow: 0 5px 20px rgba(0,0,0,0.6) !important;
        }
        .leaflet-marker-icon:has(.driver-marker:hover) {
          z-index: 9999 !important;
        }
      </style>
    `,
    className: 'custom-driver-icon',
    iconSize: [size, size],
    iconAnchor: [size / 2, size / 2]
  });
};

const getDriverIdentityKey = (user) => String(
  user?.driver?.user_id || user?.driver?.id || user?.user_id || user?.driver_id || user?.driverId || user?.id || ''
);

const normalizeDriverRecord = (user) => {
  if (!user) return user;
  const identityKey = getDriverIdentityKey(user);
  const markerId = user?.id || user?.driver?.id || identityKey;
  return {
    ...user,
    id: markerId,
    user_id: identityKey || user?.user_id,
    driver_id: user?.driver_id || user?.driverId || markerId
  };
};

const dedupeVisibleDrivers = (drivers = []) => {
  const byIdentity = new Map();
  drivers.filter(Boolean).forEach((item) => {
    const user = normalizeDriverRecord(item);
    const key = getDriverIdentityKey(user);
    if (!key) return;
    const existing = byIdentity.get(key);
    const existingTs = new Date(existing?.location_updated_at || existing?.updated_date || 0).getTime();
    const nextTs = new Date(user?.location_updated_at || user?.updated_date || 0).getTime();
    if (!existing || nextTs >= existingTs) {
      byIdentity.set(key, user);
    }
  });
  return Array.from(byIdentity.values());
};

const mergeVisibleDriversByFreshness = (current = [], incoming = []) => {
  const merged = new Map((current || []).filter(Boolean).map((item) => {
    const user = normalizeDriverRecord(item);
    return [getDriverIdentityKey(user), user];
  }).filter(([key]) => !!key));

  (incoming || []).filter(Boolean).forEach((item) => {
    const user = normalizeDriverRecord(item);
    const key = getDriverIdentityKey(user);
    if (!key) return;
    const existing = merged.get(key);
    const existingTs = new Date(existing?.location_updated_at || existing?.updated_date || 0).getTime();
    const nextTs = new Date(user?.location_updated_at || user?.updated_date || 0).getTime();
    const moveDistance = existing
      ? getDistanceMeters(
          Number(existing?.current_latitude),
          Number(existing?.current_longitude),
          Number(user?.current_latitude),
          Number(user?.current_longitude)
        )
      : Infinity;

    if (!existing) {
      merged.set(key, user);
      return;
    }

    // FRESHNESS GUARD: never regress to an OLDER location. If the incoming record's
    // timestamp is older than what we already show, keep the existing coordinates AND
    // timestamp. This stops the marker from bouncing between a fresh DB update and a
    // stale cached value (e.g. an un-invalidated offline-DB record arriving after the
    // WebSocket update). Equal-or-newer incoming data is always accepted.
    const incomingHasCoords = user?.current_latitude && user?.current_longitude;
    // STRICT: incoming must be STRICTLY newer — equal timestamps keep existing to prevent flicker
    const incomingIsStrictlyNewer = nextTs > existingTs;
    const useIncomingCoords = incomingHasCoords && incomingIsStrictlyNewer;

    // ── DRIVER_STATUS PROTECTION ──
    // The poller reads from the server and may lag behind explicit status-change
    // events by several seconds. If the existing record's driver_status was recently
    // updated (within 15s), protect it from being overwritten by a stale echo with a
    // different status — unless the incoming record has a strictly newer updated_date
    // (genuine server-side update). This prevents the marker from flickering between
    // the correct status (on_duty) and the stale status (off_duty) on the driver's
    // other devices and on dispatcher screens.
    const now = Date.now();
    const existingUpdatedTs = new Date(existing?.updated_date || 0).getTime();
    const incomingUpdatedTs = new Date(user?.updated_date || 0).getTime();
    const RECENT_STATUS_CHANGE_MS = 15000;
    const statusChanged = existing?.driver_status && user?.driver_status && existing.driver_status !== user.driver_status;
    let protectedDriverStatus = existing?.driver_status;
    if (statusChanged) {
      const isRecentExisting = (now - existingUpdatedTs) < RECENT_STATUS_CHANGE_MS;
      if (isRecentExisting && incomingUpdatedTs <= existingUpdatedTs) {
        // Existing status was set recently — protect it from stale echo
        protectedDriverStatus = existing.driver_status;
      } else {
        // Either the existing status is old, or the incoming is genuinely newer — accept it
        protectedDriverStatus = user.driver_status;
      }
    } else {
      protectedDriverStatus = user?.driver_status || existing?.driver_status;
    }

    merged.set(key, {
      ...existing,
      ...user,
      driver_status: protectedDriverStatus,
      current_latitude: useIncomingCoords ? user.current_latitude : existing?.current_latitude,
      current_longitude: useIncomingCoords ? user.current_longitude : existing?.current_longitude,
      location_updated_at: incomingIsStrictlyNewer
        ? (user?.location_updated_at || existing?.location_updated_at || user?.updated_date || existing?.updated_date)
        : (existing?.location_updated_at || existing?.updated_date || user?.location_updated_at)
    });
  });

  return Array.from(merged.values());
};

const mergeDriversWithCache = (current = [], incoming = [], cacheMap = new Map()) => {
  const merged = mergeVisibleDriversByFreshness(current, incoming);
  const result = new Map(merged.map((user) => [getDriverIdentityKey(user), user]).filter(([key]) => !!key));
  const now = Date.now();

  cacheMap.forEach((cachedUser, key) => {
    if (!key || result.has(key)) return;
    const updatedAt = new Date(cachedUser?.location_updated_at || cachedUser?.updated_date || 0).getTime();
    if (updatedAt > 0 && now - updatedAt <= MARKER_CACHE_TTL_MS) {
      result.set(key, { ...cachedUser, _fromLastKnownCache: true });
    }
  });

  return Array.from(result.values());
};

const MARKER_CACHE_TTL_MS = 3 * 60 * 1000;

// ── RENDER LOOP GUARD (owner report Nov 21 2026) ────────────────────────────
// "Maximum update depth exceeded" inside DriverLocationMarkers. The users-prop
// effect below calls setVisibleDrivers on every run, and the merge/dedupe always
// returned a NEW array — so any dep that changes identity each pass (a parent
// re-creating `users`/`deliveries`, a fresh currentUser object) produced
// setState -> re-render -> setState with no end. Comparing a stable fingerprint
// of the resulting marker set lets the updater return the PREVIOUS array, and
// React bails out instead of re-rendering.
const visibleDriverFingerprint = (list) => (list || [])
  .map((d) => {
    const key = getDriverIdentityKey(d) || d.id || '';
    const la = Number(d.current_latitude);
    const lng = Number(d.current_longitude);
    return `${key}:${Number.isFinite(la) ? la.toFixed(5) : '-'}:${Number.isFinite(lng) ? lng.toFixed(5) : '-'}:${d.driver_status || ''}:${d.location_updated_at || ''}:${d.isNextDelivery ? 1 : 0}`;
  })
  .sort()
  .join('|');

const DriverLocationMarkers = ({ users, currentUser, activeDriver, deliveries = [], selectedDate = null, selectedDriverId = null, showOtherDriverDeliveries = false, overlayDriverId = null, onVisibleDriversChange = null }) => {
  const { isMobile } = useDevice();
  const [visibleDrivers, setVisibleDrivers] = useState([]);
  // Report the settled rendered shared-dot list up to the parent (DeliveryMap)
  // so the stats-overlay unhide check uses the EXACT positions being painted —
  // not the possibly-lagging `users` prop. Shared dots come from the merged
  // WS/SmartRefresh state here, which can be minutes fresher than the prop.
  useEffect(() => {
    onVisibleDriversChange?.(Array.isArray(visibleDrivers) ? visibleDrivers : []);
  }, [visibleDrivers, onVisibleDriversChange]);
  const lastPropUpdateRef = useRef(0);
  const markerRefs = useRef({});
  const prevVisibleIdsRef = useRef(new Set());
  const lastKnownDriversRef = useRef(new Map());
  const [isPrimaryDevice, setIsPrimaryDevice] = useState(true);
  const isPrimaryDeviceRef = useRef(true);

  // ── Live staleness ticker ────────────────────────────────────────────────
  // _staleness/_ageMinutes used to be computed ONCE by driverLocationPoller
  // whenever the full appUsers array was reprocessed, then carried around
  // unchanged inside merged marker state. The WS-driven `driverLocationsUpdated`
  // path (handleLocationUpdates below) never recomputed those fields at all —
  // so a marker could receive a brand new location_updated_at (fresh timestamp
  // shown in the popup) while still displaying a stale "286min old" badge left
  // over from an earlier computation. This ticker forces a re-render every 15s
  // so staleness is always recalculated fresh from the actual timestamp, in
  // sync with the "Updated: h:mm:ss a" text, and keeps counting up smoothly
  // between WS updates instead of only jumping on new data.
  const [, setStalenessTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setStalenessTick((t) => t + 1), 15000);
    return () => clearInterval(id);
  }, []);

  const computeLiveStaleness = (locationUpdatedAt) => {
    if (!locationUpdatedAt) return { staleness: 'unknown', ageMinutes: 0 };
    const lastUpdate = new Date(locationUpdatedAt).getTime();
    if (!Number.isFinite(lastUpdate) || lastUpdate <= 0) return { staleness: 'unknown', ageMinutes: 0 };
    const ageMs = Date.now() - lastUpdate;
    const ageSeconds = Math.floor(ageMs / 1000);
    const ageMinutes = Math.floor(ageMs / 60000);
    let staleness = 'fresh';
    if (ageSeconds > 60) staleness = 'heartbeat_stale';
    if (ageMinutes > 30) staleness = 'very_stale';
    else if (ageMinutes > 15) staleness = 'stale';
    else if (ageMinutes > 5) staleness = 'aging';
    return { staleness, ageMinutes };
  };

  const isAdmin = currentUser && userHasRole(currentUser, 'admin');
  const isDispatcher = currentUser && userHasRole(currentUser, 'dispatcher');
  const isDriver = currentUser && userHasRole(currentUser, 'driver');
  // OWNER DIRECTIVE (Dec 15 2026): "map markers for Store Owners should act the
  // same as they do for Dispatchers." A store_owner-only viewer follows every
  // dispatcher rule below (on-duty/on-break drivers in its city, no Share Location
  // gate, never narrowed by the selected-driver filter).
  const isStoreOwnerViewer = currentUser && userHasRole(currentUser, 'store_owner') && !isAdmin && !isDriver;
  const isDispatcherLike = isDispatcher || isStoreOwnerViewer;

  // CONSOLIDATED VISIBILITY LOGIC - Single source of truth for marker filtering
  const _isAppOwner = isAppOwner(currentUser);
  const shouldShowMarker = (user) => {
    if (!user) return false;

    const currentUserId = currentUser?.id;
    const currentUserUserId = currentUser?.user_id;
    const userId = user.id || user.user_id;
    const isSelf = user.isSelf === true ||
                   user._isSelf === true || 
                   userId === currentUserId || 
                   userId === currentUserUserId ||
                   user.user_id === currentUserId;

    // Self-marker: drivers should ALWAYS see their own location, even when off duty.
    if (isSelf && isDriver) {
      if (!user.current_latitude || !user.current_longitude) return false;
      if (isPrimaryDeviceRef.current) return false;
      return true;
    }

    // Non-driver self markers (dispatchers, admins) on primary device
    if (isSelf && isPrimaryDeviceRef.current && !isDriver) {
      if (!user.current_latitude || !user.current_longitude) return false;
      return true;
    }

    // Non-self markers require coordinates
    if (!user.current_latitude || !user.current_longitude) return false;

    // Inactive users never show as location markers (for any role except self)
    if (user.status === 'inactive') return false;

    const updatedAt = user.location_updated_at ? new Date(user.location_updated_at).getTime() : 0;
    const now = Date.now();
    const fiveMinMs = 5 * 60 * 1000;
    const hasFreshHeartbeat = updatedAt > 0 && (now - updatedAt) <= fiveMinMs;

    // Owner rule (Oct 16 2026): an ON-DUTY driver whose heartbeat went stale
    // (device offline, app backgrounded, GPS suspended) STAYS visible in ORANGE
    // instead of vanishing — the staleness icon color already handles it.
    // Off-duty/offline drivers still need a fresh heartbeat to show at all.
    //
    // OWNER REPORT (Dec 12 2026): a driver on BREAK vanished off the map even
    // though his APK was still heartbeating. Break is an active duty state (the
    // tracker keeps breadcrumbs and heartbeats through it), and a backgrounded
    // WebView throttles the 15s timer, so the timestamp slides past 5 minutes and
    // the marker blinked out and back. Break now gets the same rule as on duty:
    // stay on the map, shown orange once stale.
    const _activeDutyStatus = user.driver_status === 'on_duty' || user.driver_status === 'on_break';
    const staysVisibleWhenStale = _activeDutyStatus && user.status !== 'inactive';

    // ── ROLE-BASED VISIBILITY RULES ──
    // App Owner: sees ANY driver with a fresh heartbeat (< 5 min) — no gate on
    // driver_status or location_tracking_enabled or city. Inactive users filtered above.
    // Marker COLOR (not visibility) reflects duty status / staleness — see createDriverIcon.
    if (_isAppOwner) {
      return hasFreshHeartbeat || staysVisibleWhenStale;
    }

    // Admin: sees all on_duty drivers (fresh heartbeat OR stale-but-on-duty,
    // shown orange) — city filter applied in DeliveryMap.jsx
    if (isAdmin) {
      // Break is duty: an admin must still see a driver who is on a break.
      return (hasFreshHeartbeat || staysVisibleWhenStale) && _activeDutyStatus;
    }

    // Dispatcher (and a store owner, same rule): sees all on_duty drivers in their
    // same city — no Share Location gate.
    if (isDispatcherLike && !isSelf) {
      // Break is duty: a dispatcher must still see a driver who is on a break.
      if (!_activeDutyStatus) return false;
      if (user.status === 'inactive') return false;

      const currentUserCityId = currentUser?.city_id;
      const currentUserCityIds = currentUser?.city_ids || (currentUserCityId ? [currentUserCityId] : []);
      const userCityIds = user.city_ids || (user.city_id ? [user.city_id] : []);
      const isSameCity = currentUserCityIds.length === 0 || userCityIds.some(cityId => currentUserCityIds.includes(cityId));

      return isSameCity;
    }

    // Driver: sees same-city drivers with Share Location ON — no On Duty gate needed.
    // Location sharing auto-turns off when off duty/on break, but a driver can leave it
    // manually ON, so the toggle alone is the source of truth here.
    if (isDriver && !isSelf) {
      if (currentUser?.status === 'inactive') return false;
      if (user.status === 'inactive') return false;
      if (!user.location_tracking_enabled) return false;

      const currentUserCityId = currentUser?.city_id;
      const currentUserCityIds = currentUser?.city_ids || (currentUserCityId ? [currentUserCityId] : []);

      // CRITICAL FIX (Sep 2, 2026): Three tolerances added for parity with the
      // dispatcher branch above:
      // 1. Fall back to user.driver?.city_id — the DeliveryMap `users` prop path
      //    passes MARKER objects whose city lives under `driver` (now also mirrored
      //    top-level in DeliveryMap, this covers any other marker-shaped callers).
      // 2. Empty viewer city list => see all (same escape hatch the dispatcher
      //    branch has). Previously a viewer whose own record was missing city data
      //    saw NOBODY, while dispatchers saw everyone.
      // 3. No userCityIds at all (record shape unknown) => do NOT reject purely on
      //    city grounds — the DeliveryMap memo already enforced same-city upstream.
      const userCityIds = user.city_ids
        || (user.city_id ? [user.city_id] : null)
        || (user.driver?.city_id ? [user.driver.city_id] : null);
      const isSameCity = currentUserCityIds.length === 0
        || !userCityIds // record carries no city info — DeliveryMap memo enforced same-city upstream
        || userCityIds.some(cityId => currentUserCityIds.includes(cityId));

      return isSameCity;
    }

    return false;
  };
  // ── Driver-selection filter ───────────────────────────────────────────
  // Mirrors the selectedDriverId / showOtherDriverDeliveries / overlayDriverId
  // filtering that DeliveryMap.jsx applies to the `users` prop.  The WS event
  // handler (driverLocationsUpdated) must respect the SAME rules — otherwise
  // markers filtered out by the prop path get re-added by WS events, then
  // evicted again after the 90s grace period, causing visible flicker.
  const passesDriverSelectionFilter = (user) => {
    if (!user) return false;
    const currentUserId = currentUser?.id;
    const userId = user.id || user.user_id;
    const isSelf = userId === currentUserId || user.user_id === currentUserId;

    // Admins, app owner, dispatchers, and drivers always see ALL eligible driver location
    // markers regardless of which driver is selected. The selectedDriverId filter only
    // restricts delivery stop markers (stops, routes, polylines), NOT live GPS location dots.
    if (isAdmin || _isAppOwner || isDispatcherLike || isDriver) return true;

    // No specific driver selected or "all" mode → show everything that passes shouldShowMarker
    if (!selectedDriverId || selectedDriverId === 'all') return true;

    if (!showOtherDriverDeliveries) {
      // Only the selected driver + self (when viewing own route) should be visible
      if (!isSelf && user.id !== selectedDriverId && user.user_id !== selectedDriverId) return false;
      if (isSelf && selectedDriverId !== currentUserId) return false;
      return true;
    }

    // showOtherDriverDeliveries is true — overlay mode
    if (overlayDriverId && selectedDriverId !== 'all') {
      const matchesActive = user.id === selectedDriverId || user.user_id === selectedDriverId;
      const matchesOverlay = user.id === overlayDriverId || user.user_id === overlayDriverId;
      if (!isSelf && !matchesActive && !matchesOverlay) return false;
    }

    return true;
  };


  // Check if current device is primary tracker
  useEffect(() => {
    if (!currentUser?.id) return;

    const checkPrimary = async () => {
      const device = await getCurrentDevice(currentUser.id);
      const isPrimary = device !== null && device?.status !== 'inactive' && device?.is_primary_tracker === true;
      isPrimaryDeviceRef.current = isPrimary;
      setIsPrimaryDevice(isPrimary);
    };

    checkPrimary();
  }, [currentUser?.id]);

  useEffect(() => {
    const now = Date.now();
    visibleDrivers.forEach((user) => {
      const key = getDriverIdentityKey(user) || user.id;
      if (!key) return;
      lastKnownDriversRef.current.set(key, {
        ...user,
        _fromLastKnownCache: false,
        _lastSeenAt: now
      });
    });

    lastKnownDriversRef.current.forEach((cachedUser, key) => {
      // Only evict off_duty drivers or those whose timestamp is beyond the cache TTL
      // On-duty/on-break drivers persist indefinitely at their last known location
      const isActiveStatus = cachedUser?.driver_status === 'on_duty' || cachedUser?.driver_status === 'on_break';
      if (isActiveStatus) return; // never evict active drivers from cache
      const updatedAt = new Date(cachedUser?.location_updated_at || cachedUser?.updated_date || 0).getTime();
      if (updatedAt > 0 && now - updatedAt > MARKER_CACHE_TTL_MS) {
        lastKnownDriversRef.current.delete(key);
      }
    });
  }, [visibleDrivers]);

  // Listen for driverLocationsUpdated events to force marker refresh
  useEffect(() => {
    const handleLocationUpdates = (event) => {
      const { appUsers: updatedAppUsers, singleUpdate, forceAll, fromRealtime, fromPoller, mergeMode } = event.detail || {};
      
      if (selectedDate) {
        const todayStr = format(new Date(), 'yyyy-MM-dd');
        const selectedDateStr = selectedDate instanceof Date 
          ? edmontonTodayKey(selectedDate)
          : selectedDate;
        if (selectedDateStr < todayStr) {
          return;
        }
      }

      if (!updatedAppUsers || updatedAppUsers.length === 0) return;

      const normalizedIncoming = updatedAppUsers
        .filter(Boolean)
        .map((user) => normalizeDriverRecord(user))
        .map((user) => ({
          ...user,
          current_latitude: user.current_latitude,
          current_longitude: user.current_longitude,
          // CRITICAL: Never fabricate a timestamp. If location_updated_at is missing, leave it
          // undefined so mergeVisibleDriversByFreshness treats this record as ts=0 (oldest) and
          // will never let it overwrite a record that already has a real timestamp.
          location_updated_at: user.location_updated_at ?? undefined
        }));

      setVisibleDrivers((prev) => {
        const prevList = Array.isArray(prev) ? prev : [];
        const visibleIncoming = normalizedIncoming.filter(u => shouldShowMarker(u) && passesDriverSelectionFilter(u));

        // CRITICAL: ALWAYS merge incoming into existing state — never replace.
        // Whether this comes from a WebSocket targeted update or SmartRefresh poll,
        // replacing the full list can momentarily show stale positions for drivers
        // not included in the incoming batch, causing the flicker/jump effect.
        const merged = mergeVisibleDriversByFreshness(prevList, visibleIncoming);
        return dedupeVisibleDrivers(merged.filter(u => shouldShowMarker(u) && passesDriverSelectionFilter(u)));
      });
    };

    window.addEventListener('driverLocationsUpdated', handleLocationUpdates);
    return () => window.removeEventListener('driverLocationsUpdated', handleLocationUpdates);
  }, [currentUser, selectedDate, isAdmin, isDispatcher, isDriver, deliveries, selectedDriverId, showOtherDriverDeliveries, overlayDriverId]);

  // ── appUserUpdated listener: immediate driver_status sync ──
  // When a driver goes on/off duty or on break, the appUserUpdated event fires
  // with the correct driver_status BEFORE the poller has a chance to re-read
  // from the server. Without this listener, the poller's stale driver_status
  // (still off_duty) would overwrite the correct status in visibleDrivers,
  // causing the marker to flicker (briefly hidden or wrong color) on the
  // driver's own other devices.
  useEffect(() => {
    const handleAppUserUpdated = (event) => {
      const appUser = event?.detail?.appUser;
      if (!appUser) return;

      // Normalize the incoming record
      const normalized = normalizeDriverRecord(appUser);
      const key = getDriverIdentityKey(normalized);
      if (!key) return;

      setVisibleDrivers((prev) => {
        const prevList = Array.isArray(prev) ? prev : [];
        // Check if this driver is already visible
        const existingIdx = prevList.findIndex(d => getDriverIdentityKey(d) === key);
        if (existingIdx === -1) {
          // Driver not currently visible — if the new status makes them visible,
          // add them (if they have coordinates and pass the filters)
          if (!normalized.current_latitude || !normalized.current_longitude) return prevList;
          if (!shouldShowMarker(normalized) || !passesDriverSelectionFilter(normalized)) return prevList;
          const merged = mergeVisibleDriversByFreshness(prevList, [normalized]);
          return dedupeVisibleDrivers(merged.filter(u => shouldShowMarker(u) && passesDriverSelectionFilter(u)));
        }

        // Driver IS visible — update their status in place without removing them.
        // This is the critical anti-flicker path: we update the driver_status field
        // on the existing record so the marker color changes instantly, and the
        // shouldShowMarker re-check determines if they should stay visible.
        const updated = [...prevList];
        const existingRec = updated[existingIdx];
        const mergedRec = { ...existingRec, driver_status: normalized.driver_status || existingRec.driver_status,
                            location_tracking_enabled: normalized.location_tracking_enabled ?? existingRec.location_tracking_enabled,
                            updated_date: normalized.updated_date || existingRec.updated_date };

        // Re-check visibility with the new status
        if (!shouldShowMarker(mergedRec) || !passesDriverSelectionFilter(mergedRec)) {
          // New status means they should no longer be visible — remove them
          updated.splice(existingIdx, 1);
          return dedupeVisibleDrivers(updated);
        }

        updated[existingIdx] = mergedRec;
        return dedupeVisibleDrivers(updated);
      });
    };

    window.addEventListener('appUserUpdated', handleAppUserUpdated);
    return () => window.removeEventListener('appUserUpdated', handleAppUserUpdated);
  }, [currentUser, selectedDate, isAdmin, isDispatcher, isDriver, deliveries, selectedDriverId, showOtherDriverDeliveries, overlayDriverId]);

  useEffect(() => {
    // Normalize and filter the incoming users prop
    const validDrivers = (users || []).filter(user => {
      if (!user || !user.current_latitude || !user.current_longitude) return false;
      if (selectedDate) {
        const todayStr = format(new Date(), 'yyyy-MM-dd');
        const selectedDateStr = selectedDate instanceof Date ? edmontonTodayKey(selectedDate) : selectedDate;
        if (selectedDateStr < todayStr) return false;
      }
      return shouldShowMarker(user) && passesDriverSelectionFilter(user);
    });

    const incomingDrivers = dedupeVisibleDrivers(validDrivers);
    const incomingKeys = new Set(incomingDrivers.map(d => getDriverIdentityKey(d) || d.id).filter(Boolean));

    // UNIFIED UPDATE: same merge-by-freshness logic as the driverLocationsUpdated event handler.
    // Uses a functional updater (never reads stale closure) so there's no race between the
    // WS event path and the prop path — whichever wrote fresher coords wins and is kept.
    setVisibleDrivers((prev) => {
      const prevList = Array.isArray(prev) ? prev : [];
      // Merge: incoming advances existing if newer, existing wins if fresher (no regression)
      const merged = mergeVisibleDriversByFreshness(prevList, incomingDrivers);

      // Sync semantics: drop drivers no longer in the prop, UNLESS they have a very recent
      // timestamp that suggests a WS event updated them after this prop snapshot was taken.
      const WS_GRACE_MS = 90 * 1000;
      const result = merged.filter(d => {
        const key = getDriverIdentityKey(d) || d.id;
        if (incomingKeys.has(key)) return shouldShowMarker(d) && passesDriverSelectionFilter(d);
        // Not in prop — keep briefly if WS delivered a fresh update we shouldn't discard yet
        const ts = new Date(d.location_updated_at || d.updated_date || 0).getTime();
        return (Date.now() - ts < WS_GRACE_MS) && shouldShowMarker(d) && passesDriverSelectionFilter(d);
      });

      const nextList = dedupeVisibleDrivers(result);
      // LOOP GUARD: identical marker set -> keep the previous array reference so
      // React bails out. This is what stops "Maximum update depth exceeded".
      if (visibleDriverFingerprint(nextList) === visibleDriverFingerprint(prevList)) return prev;
      return nextList;
    });

    prevVisibleIdsRef.current = incomingKeys;
  }, [users, currentUser, isMobile, deliveries, selectedDate, isAdmin, isDispatcher, isDriver, selectedDriverId, showOtherDriverDeliveries, overlayDriverId]);

  // REF-CLEANUP FIX (owner report Oct 20 2026): the users-prop effect previously
  // deleted markerRefs entries for any driver not in the PROP list. But a driver
  // legitimately stays in visibleDrivers WITHOUT being in the prop list — e.g.
  // kept alive by the 90s WS-grace window, or fed only by WS/poller events. When
  // that happened the still-mounted Leaflet marker lost its ref and the rAF trail
  // loop could never setLatLng it again — the dot froze at its last painted
  // position while its record kept updating (legend timestamps fresh, marker
  // stuck). Clean up refs against the ACTUAL rendered set (visibleDrivers), not
  // the prop snapshot.
  useEffect(() => {
    const liveKeys = new Set((visibleDrivers || []).map((d) => getDriverIdentityKey(d) || d.id).filter(Boolean));
    Object.keys(markerRefs.current).forEach((k) => {
      if (!liveKeys.has(k)) delete markerRefs.current[k];
    });
  }, [visibleDrivers]);

  // Listen for location cleared events
  useEffect(() => {
    const handleLocationCleared = (event) => {
      const userId = event.detail?.userId;
      if (userId) {
        setVisibleDrivers(prev => prev.filter(d => d.id !== userId && d.user_id !== userId));
        delete markerRefs.current[userId];
      }
    };

    window.addEventListener('driverLocationCleared', handleLocationCleared);
    return () => window.removeEventListener('driverLocationCleared', handleLocationCleared);
  }, []);

  const getLocationAge = (locationUpdatedAt) => {
    if (!locationUpdatedAt) return 'Unknown';
    try {
      return format(new Date(locationUpdatedAt), 'h:mm:ss a');
    } catch (error) {
      return 'Invalid date';
    }
  };

  // Stable display timestamps — debounced per driver so the popup doesn't flicker
  // when two browser instances receive the same WS event at slightly different times.
  const stableTimestampsRef = useRef(new Map()); // key → { ts: string, committedAt: number }
  const TIMESTAMP_DEBOUNCE_MS = 3000; // only update displayed timestamp if >3s newer

  const getStableTimestamp = (stableKey, locationUpdatedAt) => {
    if (!locationUpdatedAt) return locationUpdatedAt;
    const entry = stableTimestampsRef.current.get(stableKey);
    const incoming = new Date(locationUpdatedAt).getTime();
    if (!entry) {
      stableTimestampsRef.current.set(stableKey, { ts: locationUpdatedAt, committedAt: Date.now() });
      return locationUpdatedAt;
    }
    const existing = new Date(entry.ts).getTime();
    // Only advance the displayed timestamp if the incoming value is meaningfully newer
    if (incoming - existing >= TIMESTAMP_DEBOUNCE_MS) {
      stableTimestampsRef.current.set(stableKey, { ts: locationUpdatedAt, committedAt: Date.now() });
      return locationUpdatedAt;
    }
    return entry.ts;
  };

  // Stable initial positions — used as the React prop for each Marker so the prop never changes
  // (position updates are applied imperatively via setLatLng in the trail loop below).
  const initialPositionsRef = useRef(new Map());

  // ── TRAIL INTERPOLATION for peer/shared driver markers ─────────────────────
  // Peer coordinates arrive every ~15s (AppUser heartbeat). A declarative
  // render (or the old 450ms hop) makes the dots teleport across the map.
  // Instead each dot now GLIDES from its previous position to the new one
  // over the full update interval, following the driver's own next-stop leg
  // polyline when available (rounds corners along the road, never cuts
  // through blocks) and falling back to a straight-line glide off-route.
  // Still one interval behind — but it flows instead of jumping. Display-only.
  const trailInterpRef = useRef(new Map());   // stableKey → { interp, la, lng }
  const trailRafRef = useRef(0);
  const trailPaintRef = useRef(0);

  // Per-driver leg geometry from the deliveries prop (full records include
  // encoded_polyline). Candidate stop per driver: isNextDelivery first, else
  // the lowest stop_order in-flight stop. Decode results cached by encoded
  // string so WS/poller re-renders don't re-decode unchanged polylines.
  const trailDecodeCacheRef = useRef(new Map());
  const driverPathCoords = useMemo(() => {
    try {
      const candidate = new Map(); // driver_id → { isNext, stop_order, encoded }
      for (const d of deliveries) {
        if (!d || !d.driver_id || d.is_cycling_marker) continue;
        if (['completed', 'failed', 'cancelled'].includes(d.status) || d.status === 'pending') continue;
        const encoded = d.encoded_polyline || d.polyline;
        if (!encoded || typeof encoded !== 'string') continue;
        const isNext = d.isNextDelivery === true;
        const so = Number(d.stop_order) || 999;
        const cur = candidate.get(d.driver_id);
        if (!cur || (isNext && !cur.isNext) || (!cur.isNext && !isNext && so < cur.stop_order)) {
          candidate.set(d.driver_id, { isNext, stop_order: so, encoded });
        }
      }
      const cache = trailDecodeCacheRef.current;
      if (cache.size > 60) cache.clear();
      const out = {};
      for (const [driverId, v] of candidate) {
        let coords = cache.get(v.encoded);
        if (!coords) {
          coords = decodeGooglePolyline(v.encoded);
          cache.set(v.encoded, coords);
        }
        if (Array.isArray(coords) && coords.length > 1) out[driverId] = coords;
      }
      return out;
    } catch (_) {
      return {};
    }
  }, [deliveries]);

  // Feed fixes: on every peer update (poller push ~15s) with CHANGED coords,
  // hand the interpolator the new position + the driver's leg geometry.
  useEffect(() => {
    visibleDrivers.forEach((user) => {
      const stableKey = getDriverIdentityKey(user) || user.id;
      const la = Number(user.current_latitude);
      const lng = Number(user.current_longitude);
      if (!Number.isFinite(la) || !Number.isFinite(lng)) return;

      if (!initialPositionsRef.current.has(stableKey)) {
        // First time we see this driver — seed the stable position (used as React prop)
        initialPositionsRef.current.set(stableKey, [la, lng]);
      }

      let entry = trailInterpRef.current.get(stableKey);
      if (!entry) {
        entry = { interp: createLiveMarkerInterpolator({ mode: 'trail' }), la: null, lng: null };
        trailInterpRef.current.set(stableKey, entry);
      }
      // Leg geometry: keyed by either ID format (User.id vs AppUser.user_id)
      const legPath = driverPathCoords[user.id] || driverPathCoords[user.user_id] || null;
      entry.interp.setPath(legPath);
      if (entry.la !== la || entry.lng !== lng) {
        entry.la = la;
        entry.lng = lng;
        // Wall-clock feed stamps, NOT location_updated_at: the heartbeat
        // timestamp advances more often than the pushed coordinates change,
        // which measured the glide span at ~5s and left the dot frozen ~10s
        // at the fix each cycle. The observable coordinate-change cadence IS
        // the interval we want the glide to span (Sep 21 report).
        entry.interp.onFix(la, lng, Date.now());
      }
    });

    // Clean up drivers that are no longer visible
    const visibleKeys = new Set(visibleDrivers.map(u => getDriverIdentityKey(u) || u.id));
    for (const key of trailInterpRef.current.keys()) {
      if (!visibleKeys.has(key)) trailInterpRef.current.delete(key);
    }
    for (const key of initialPositionsRef.current.keys()) {
      if (!visibleKeys.has(key)) initialPositionsRef.current.delete(key);
    }
  }, [visibleDrivers, driverPathCoords]);

  // rAF loop — drives every visible dot along its trail glide at ~20fps.
  useEffect(() => {
    const FRAME_MIN_MS = 50;
    const loop = () => {
      trailRafRef.current = window.requestAnimationFrame(loop);
      const now = Date.now();
      if (now - trailPaintRef.current < FRAME_MIN_MS) return;
      trailPaintRef.current = now;
      // Display-position registry (owner report Oct 5 2026): GPS hardware
      // fires every 5s but these glides paint ~20fps — the driver watched his
      // dot move several times before the Phase 2 map refit. The Dashboard's
      // Phase 2/3 follow now reads the GLIDING position from here so the map
      // pans with the dot instead of waiting for the next 5s fix.
      window.__liveMarkerDisplay = window.__liveMarkerDisplay || {};
      for (const [stableKey, entry] of trailInterpRef.current) {
        const marker = markerRefs.current[stableKey];
        const p = entry.interp.getDisplayPosition(now);
        if (!p) continue;
        window.__liveMarkerDisplay[stableKey] = { lat: p.latitude, lng: p.longitude, ts: now };
        if (!marker?.setLatLng) continue;
        marker.setLatLng([p.latitude, p.longitude]);
      }
    };
    trailRafRef.current = window.requestAnimationFrame(loop);
    return () => window.cancelAnimationFrame(trailRafRef.current);
  }, []);

  // Stable icon cache — keyed by driver identity + visual state signature.
  // Reuses the same L.divIcon object as long as staleness/status/deliveryStatus don't change,
  // so Leaflet never tears down and rebuilds the marker DOM element on location-only updates.
  const iconCacheRef = useRef(new Map());
  const getStableIcon = useCallback((stableKey, driverColor, driverStatus, initial, isStale, deliveryStatus) => {
    const iconKey = `${stableKey}|${driverColor}|${driverStatus}|${initial}|${isStale}|${deliveryStatus}`;
    if (!iconCacheRef.current.has(iconKey)) {
      // Evict any old entry for this driver before inserting the new one
      for (const k of iconCacheRef.current.keys()) {
        if (k.startsWith(`${stableKey}|`)) {
          iconCacheRef.current.delete(k);
          break;
        }
      }
      iconCacheRef.current.set(iconKey, createDriverIcon(driverColor, driverStatus, initial, isStale, deliveryStatus));
    }
    return iconCacheRef.current.get(iconKey);
  }, []);

  if (!visibleDrivers || visibleDrivers.length === 0) {
    return null;
  }

  return (
    <>
      <style>
        {`
          @keyframes pulse {
            0% { opacity: 1; transform: scale(1); }
            50% { opacity: 0.5; transform: scale(1.2); }
            100% { opacity: 1; transform: scale(1); }
          }
          .driver-location-marker {
            background: transparent;
            border: none;
          }
        `}
      </style>
      
      {visibleDrivers.map((user) => {
        const lat = Number(user?.current_latitude);
        const lng = Number(user?.current_longitude);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
        const isActive = activeDriver?.id === user.id;
        const displayName = user.user_name || user.full_name || 'Unknown Driver';
        const firstName = displayName.split(' ')[0];
        
        const stableKey = getDriverIdentityKey(user) || user.id;
        // Stable timestamp — debounced so popup doesn't flicker when WS events arrive
        // at slightly different times across browser instances
        const stableUpdatedAt = getStableTimestamp(stableKey, user.location_updated_at);

        const currentUserId = currentUser?.id;
        const currentUserUserId = currentUser?.user_id;
        const currentAppUserId = currentUser?.appUserId;
        const userId = user.id || user.user_id;
        // CRITICAL: Match all possible ID formats — AppUser.user_id vs User.id vs appUserId
        // to ensure isSelf is stable across browser instances regardless of which field arrives first
        const isSelf = user.isSelf === true || user._isSelf === true ||
          userId === currentUserId ||
          userId === currentUserUserId ||
          userId === currentAppUserId ||
          user.user_id === currentUserId ||
          user.user_id === currentUserUserId;
        const updatedAtMs = stableUpdatedAt ? new Date(stableUpdatedAt).getTime() : 0;
        const hasRecentHeartbeat = updatedAtMs > 0 && (Date.now() - updatedAtMs) <= 5 * 60 * 1000;
        const isSharedLocation = isSelf && !isPrimaryDeviceRef.current && hasRecentHeartbeat;

        // Use the stable initial position as the React prop — actual movement is applied
        // imperatively via setLatLng in the animation effect, preventing Leaflet from
        // destroying and recreating the marker DOM (and triggering tile reloads) on every update.
        const position = initialPositionsRef.current.get(stableKey) || [lat, lng];
        // Recompute staleness live from the actual (stable) timestamp every render —
        // never trust a cached user._staleness/_ageMinutes snapshot, which can go stale
        // relative to a freshly-merged location_updated_at (see ticker comment above).
        const { staleness, ageMinutes } = stableUpdatedAt
          ? computeLiveStaleness(stableUpdatedAt)
          : { staleness: user._staleness || 'unknown', ageMinutes: user._ageMinutes || 0 };
        const deliveryStatus = user._deliveryStatus || 'incomplete';
        // OWNER REPORT (Dec 22 2026): shared/live driver dots were painting OVER the
        // map info balloons. zIndexOffset only orders markers INSIDE one pane, so the
        // big 1000-6000 values bought nothing and could outrank a balloon if the dot
        // ever shared a stacking context with it. Small values keep the same order
        // (shared > active > other) and can never beat the balloon pane.
        const zIndexValue = isSharedLocation ? 30 : (isActive ? 20 : 10);
        const driverColor = generateDriverColor(displayName);

        // Use cached icon — avoids Leaflet destroying/recreating the marker DOM on every location update
        // Bucketed boolean (not raw ageMinutes) so the icon cache doesn't churn every tick —
        // only flips (and rebuilds the icon) when crossing the 5-minute threshold.
        const isStale = ageMinutes > 5;
        const stableIcon = getStableIcon(stableKey, driverColor, user.driver_status, displayName.charAt(0).toUpperCase(), isStale, deliveryStatus);

        return (
          <Marker
            key={stableKey}
            position={position}
            icon={stableIcon}
            zIndexOffset={zIndexValue}
            pane="driverMarkerPane"
            ref={(ref) => {
              if (ref) markerRefs.current[stableKey] = ref;
            }}
            eventHandlers={{
              mouseover: (e) => e.target.openPopup(),
              mouseout: (e) => e.target.closePopup(),
            }}
          >
            <Popup pane="infoBalloonPane" autoPan={false} closeButton={false} offset={[0, -10]} className="custom-popup">
              <div className="text-sm">
                <p className="font-semibold">{displayName}</p>
                {isSharedLocation && (
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 italic">
                    📍 Shared location from primary device
                  </p>
                )}
                {staleness !== 'fresh' && staleness !== 'unknown' && (
                  <p className="text-xs text-orange-600 mt-1 font-medium">
                    ⚠️ Location {ageMinutes}min old
                  </p>
                )}
                {user._fromLastKnownCache && (
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 italic">
                    📍 Showing last known location
                  </p>
                )}
                {staleness === 'unknown' && !user.location_updated_at && (
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 italic">
                    📍 Last known location (no timestamp)
                  </p>
                )}
                {/* OWNER SPEC (Nov 19 2026): never offer Goto/Call on the user's OWN
                    marker (shared or not) — you cannot navigate to or phone yourself. */}
                {!isActive && !isSharedLocation && !isSelf && (
                  <>
                    <div className="flex gap-2 mt-3">
                      <button
                        onClick={() => {
                          const url = `https://www.google.com/maps/dir/?api=1&destination=${user.current_latitude},${user.current_longitude}`;
                          window.open(url, '_blank');
                        }}
                        className="flex-1 px-2 py-2 bg-emerald-600 hover:bg-emerald-700 text-white driver-popup-action text-xs rounded transition-colors font-medium flex flex-col items-center gap-0.5"
                        title={`Navigate to ${firstName}'s location`}
                      >
                        <span>📍</span>
                        <span>Goto</span>
                      </button>
                      <button
                        onClick={() => {
                          window.location.href = `tel:${user.phone}`;
                        }}
                        className="flex-1 px-2 py-2 bg-blue-600 hover:bg-blue-700 text-white driver-popup-action text-xs rounded transition-colors font-medium flex flex-col items-center gap-0.5"
                        title={`Call ${firstName}`}
                      >
                        <span>📞</span>
                        <span>Call</span>
                      </button>
                    </div>
                  </>
                )}
                <p className="text-xs text-slate-600 dark:text-slate-400 mt-2">
                  Updated: {getLocationAge(stableUpdatedAt)}
                </p>
              </div>
            </Popup>
          </Marker>
        );
      })}
    </>
  );
};

export default DriverLocationMarkers;