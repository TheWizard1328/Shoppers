/**
 * Utility for updating patient GPS coordinates based on either the map crosshair or device location.
 * Ensures we use the preferred source and updates Patient + distance_from_store.
 */

import { base44 } from "@/api/base44Client";
import { toast } from "sonner";
import { locationTracker } from "@/components/utils/locationTracker";
import { updatePatientLocal } from "@/components/utils/offlineMutations";
import { stampGpsIntent } from "@/components/utils/patientGpsWatcher";
import { updateStoreLocal, updateInterStoreLocationLocal } from "@/components/utils/offlineMutations";
import { indexInterStoreLocation } from "@/components/utils/interStoreDisplayName";
import { offlineDB } from "@/components/utils/offlineDatabase";

// Simple in-module throttle to prevent rapid repeated GPS updates
let _gpsUpdateInFlight = false;
let _gpsUpdateLastAt = 0;

// Haversine distance in KM — used only as fallback when HERE routing fails
// Consolidated into geoUtils — same math; toFixed(2) rounding preserved
// from the original local implementation.
import { haversineKm as geoHaversineKm } from '@/components/utils/geoUtils';
const haversineKm = (lat1, lon1, lat2, lon2) => +(geoHaversineKm(lat1, lon1, lat2, lon2)).toFixed(2);

// Get driving distance via the dedicated getPatientDistanceFromStore backend function (HERE Router API)
// Returns { km, source } so the caller can tell a REAL road distance from the
// straight-line fallback (owner report Dec 9 2026): the fallback used to be
// indistinguishable, so a HERE hiccup during an Update GPS tap silently replaced
// a saved road distance with the crow-flies number.
const getHereRoutingDistanceKm = async (storeLat, storeLon, patientLat, patientLon) => {
  try {
    const response = await base44.functions.invoke('getPatientDistanceFromStore', {
      originLat: storeLat,
      originLng: storeLon,
      destLat: patientLat,
      destLng: patientLon,
    });
    const data = response?.data || response;
    const distKm = Number(data?.distance_km);
    if (Number.isFinite(distKm) && distKm > 0) {
      console.log(`[patientGPSUpdater] HERE distance: ${distKm} km (source: ${data?.source})`);
      return { km: distKm, source: String(data?.source || 'here') };
    }
  } catch (err) {
    console.warn('[patientGPSUpdater] getPatientDistanceFromStore failed, falling back to haversine:', err?.message);
  }
  return { km: haversineKm(storeLat, storeLon, patientLat, patientLon), source: 'crow' };
};

// Get a fresh device location via the locationTracker — it has a cached
// fallback (lastPosition) so it still returns coordinates after backgrounding
// when a bare getCurrentPosition would time out while GPS re-acquires.
const getFreshDeviceLocation = async (requireFresh = false) => {
  // requireFresh (owner fix Dec 2 2026): ask for a real antenna fix and refuse a
  // cached one, so an Update GPS tap can never save a point the phone recorded
  // minutes ago (typically the stop the driver was parked at before).
  const pos = await locationTracker.getFreshPosition({ timeout: 10000, maximumAge: 0, enableHighAccuracy: true, requireFresh });
  if (pos) {
    return {
      latitude: pos.latitude,
      longitude: pos.longitude,
      accuracy: pos.accuracy,
      timestamp: Date.now(),
    };
  }
  throw new Error(requireFresh
    ? "No fresh GPS fix — wait for the phone to get a lock, then try again"
    : "Failed to get device location — GPS not available");
};

/**
 * Update patient GPS using either the map crosshair or a fresh device location.
 * @param {Object} params
 * @param {string} params.patientId
 * @param {string} params.storeId
 * @param {Array} params.stores - full stores list to look up coordinates
 * @param {{latitude:number, longitude:number}|null} [params.mapCrosshairCoords]
 * @param {boolean} [params.preferCrosshair=false]
 * @param {{latitude?:number, longitude?:number}|null} [params.currentPatientCoords]
 * @returns {Promise<{success:boolean, message:string, distance?:number}>}
 */
export const updatePatientGPS = async ({
  patientId, storeId, stores, mapCrosshairCoords = null, preferCrosshair = false, currentPatientCoords = null,
  // OWNER FIX (Dec 2 2026): a patient marker was being moved kilometres away
  // because Update GPS wrote whatever point it could get — the map crosshair,
  // or a cached fix from minutes ago at the previous stop. requireFresh makes
  // the call use a real antenna fix and ignore the crosshair entirely (the
  // stop-card face button always passes it); confirmed lets the caller re-run
  // after the driver approves a long move in the confirmation dialog;
  // driverCoords is where the phone physically is right now, so a point that
  // is not near the driver can be caught even when the stored coords are junk.
  requireFresh = false, confirmed = false, driverCoords = null,
}) => {
  const now = Date.now();
  if (_gpsUpdateInFlight || now - _gpsUpdateLastAt < 4000) {
    toast("Please wait... GPS update in progress");
    return { success: false, message: "GPS update already in progress" };
  }
  _gpsUpdateInFlight = true;
  _gpsUpdateLastAt = now;
  try {
    if (!patientId) throw new Error("Missing patientId");
    if (!storeId) throw new Error("Select a store before updating GPS");

    const store = Array.isArray(stores) ? stores.find((s) => s && s.id === storeId) : null;
    if (!store?.latitude || !store?.longitude) throw new Error("Selected store has no coordinates");

    const hasCrosshairCoords = Number.isFinite(mapCrosshairCoords?.latitude) && Number.isFinite(mapCrosshairCoords?.longitude);

    // requireFresh forbids the crosshair outright: the face button must write
    // where the phone is, never where the map happens to be centred.
    const useCrosshair = !requireFresh && preferCrosshair && hasCrosshairCoords;
    const fresh = useCrosshair ? null : await getFreshDeviceLocation(requireFresh);

    // 2) Choose best coordinates
    let nextLatitude = fresh?.latitude;
    let nextLongitude = fresh?.longitude;
    let updateSource = 'device';

    if (hasCrosshairCoords && preferCrosshair && !requireFresh) {
      nextLatitude = mapCrosshairCoords.latitude;
      nextLongitude = mapCrosshairCoords.longitude;
      updateSource = 'crosshair';
    } else if (
      !requireFresh &&
      hasCrosshairCoords &&
      fresh &&
      Number.isFinite(currentPatientCoords?.latitude) &&
      Number.isFinite(currentPatientCoords?.longitude) &&
      haversineKm(fresh.latitude, fresh.longitude, currentPatientCoords.latitude, currentPatientCoords.longitude) > 0.1
    ) {
      nextLatitude = mapCrosshairCoords.latitude;
      nextLongitude = mapCrosshairCoords.longitude;
      updateSource = 'crosshair';
    }

    if (!Number.isFinite(nextLatitude) || !Number.isFinite(nextLongitude)) {
      throw new Error('No valid coordinates available for GPS update');
    }

    const existingPatient = await offlineDB.getById(offlineDB.STORES.PATIENTS, patientId).catch(() => null);

    // ── MOVE GUARD (owner spec Dec 2 2026) ──────────────────────────────────
    // Two checks, both 150 m as the crow flies, run BEFORE anything is written:
    //   A) how far the new point is from the coords the patient holds now;
    //   B) how far the new point is from where the phone physically is.
    // A move that is under 150 m on both counts is an ordinary correction and
    // applies silently. If either is over, nothing is written and the caller
    // shows the confirmation dialog, then re-runs with confirmed: true.
    // Check B needs no geocoding: the driver standing at the door IS the
    // physical address, so a point far from the driver is a wrong point even
    // when the stored coords are already junk.
    // Number(null) is 0, which would read as a real coordinate at the equator and
    // turn every update on a patient with no stored coords into a false "huge
    // move" prompt, so missing values must stay missing.
    const coordOrNull = (value) => {
      if (value === null || value === undefined || value === '') return null;
      const n = Number(value);
      return Number.isFinite(n) && n !== 0 ? n : null;
    };
    const storedLat = coordOrNull(currentPatientCoords?.latitude) ?? coordOrNull(existingPatient?.latitude);
    const storedLon = coordOrNull(currentPatientCoords?.longitude) ?? coordOrNull(existingPatient?.longitude);
    const driverLat = coordOrNull(driverCoords?.latitude);
    const driverLon = coordOrNull(driverCoords?.longitude);
    if (!confirmed) {
      // OWNER REPORT (Dec 11 2026): "we have map markers moving without anyone
      // doing anything ... the system is saying Jerry Moberly was moved Dec 10
      // 2026 at 955am which happens to be the exact time the stop was completed."
      // Jerry's pin moved 110 m from the CROSSHAIR at that moment and applied
      // silently, because the Dec 2 move guard only asks for confirmation past
      // 150 m. A crosshair point is the map centre, never a physical fix, so a
      // stray tap on the face button (it swaps from Navigate to Update GPS as soon
      // as the driver is within 100 m) can quietly drag a marker off the address.
      // Crosshair moves now confirm past 25 m; a real device-GPS fix keeps the
      // owner's 150 m rule.
      const MOVE_CONFIRM_KM = updateSource === 'crosshair' ? 0.025 : 0.15;
      const moveFromStoredKm = (storedLat !== null && storedLon !== null)
        ? geoHaversineKm(storedLat, storedLon, nextLatitude, nextLongitude) : null;
      const moveFromDriverKm = (driverLat !== null && driverLon !== null)
        ? geoHaversineKm(driverLat, driverLon, nextLatitude, nextLongitude) : null;
      const overStored = moveFromStoredKm != null && moveFromStoredKm > MOVE_CONFIRM_KM;
      const overDriver = moveFromDriverKm != null && moveFromDriverKm > MOVE_CONFIRM_KM;
      if (overStored || overDriver) {
        _gpsUpdateInFlight = false;
        // Clear the 4s throttle too: the driver has to read the dialog and press
        // "Update anyway", and the confirmed replay must not be swallowed as a
        // duplicate.
        _gpsUpdateLastAt = 0;
        return {
          success: false,
          needsConfirm: true,
          message: 'Confirm GPS move',
          moveFromStoredKm,
          moveFromDriverKm,
          oldLatitude: storedLat,
          oldLongitude: storedLon,
          newLatitude: nextLatitude,
          newLongitude: nextLongitude,
          source: updateSource,
        };
      }
    }

    // 3) Compute driving distance from store via HERE API (falls back to haversine if unavailable)
    const distanceResult = await getHereRoutingDistanceKm(store.latitude, store.longitude, nextLatitude, nextLongitude);
    let distanceKm = distanceResult.km;

    // NEVER DOWNGRADE A ROAD DISTANCE TO CROW FLIES (owner report Dec 9 2026):
    // when HERE failed and the pin did not actually move, keep the distance the
    // record already holds — the old value is a real road measurement and the
    // fallback would silently replace it with the straight line.
    const coordsMoved = (storedLat === null || storedLon === null)
      ? true
      : geoHaversineKm(storedLat, storedLon, nextLatitude, nextLongitude) > 0.01;
    const keepStoredDistance = distanceResult.source === 'crow' && !coordsMoved &&
      Number.isFinite(Number(existingPatient?.distance_from_store)) && Number(existingPatient?.distance_from_store) > 0;
    if (keepStoredDistance) {
      distanceKm = Number(existingPatient.distance_from_store);
      console.warn(`[patientGPSUpdater] HERE distance unavailable and the pin did not move — keeping the saved distance ${distanceKm} km for patient ${patientId} (crow-flies ${distanceResult.km} km discarded)`);
    } else if (distanceResult.source === 'crow') {
      console.warn(`[patientGPSUpdater] HERE distance unavailable — writing crow-flies ${distanceResult.km} km for patient ${patientId} (pin moved, saved value was stale)`);
    }

    // 4) Update ONLY the selected patient through the durable local-first queue.
    stampGpsIntent(preferCrosshair && mapCrosshairCoords ? 'crosshair' : 'gps_update');
    await updatePatientLocal(patientId, {
      latitude: nextLatitude,
      longitude: nextLongitude,
      distance_from_store: distanceKm,
    }, { source: 'user', action: preferCrosshair && mapCrosshairCoords ? 'crosshair' : 'gps_update' });

    // 4b) CRITICAL (Sep 6 2026): Register the self-write for WS echo suppression
    // (same pattern as broadcastMutation / __localDeliveryWrites). Without this, the
    // server's WS echo of this 3-field partial update arrives unsuppressed and the
    // realtime handlers save it over the local record. They now merge defensively,
    // but suppression avoids the redundant processing entirely.
    try {
      if (typeof window !== 'undefined') {
        if (!window.__localPatientWrites || !(window.__localPatientWrites instanceof Map)) {
          window.__localPatientWrites = new Map();
        }
        window.__localPatientWrites.set(patientId, Date.now());
      }
    } catch {}

    // Local IDB/cache refresh is handled by updatePatientLocal.

    // 5) Log this as a "Direct Change" pending admin review for bulk propagation —
    //    but ONLY if there are other patients sharing the same address (otherwise no bulk update is needed).
    try {
      const currentUser = await base44.auth.me();

      // Check if any other patients share the same address in the same store
      const storePatients = await base44.entities.Patient.filter({ store_id: storeId });
      const sourceAddress = (existingPatient?.address || '').toLowerCase().trim();
      const hasMatchingPatients = (storePatients || []).some(
        (p) => p && p.id !== patientId && (p.address || '').toLowerCase().trim() === sourceAddress
      );

      if (hasMatchingPatients) {
        await base44.entities.PatientGPSLog.create({
          source_patient_id: patientId,
          patient_id: patientId,
          patient_name: existingPatient?.full_name || '',
          patient_address: existingPatient?.address || '',
          store_id: storeId,
          is_source_patient: true,
          old_latitude: existingPatient?.latitude ?? null,
          old_longitude: existingPatient?.longitude ?? null,
          new_latitude: nextLatitude,
          new_longitude: nextLongitude,
          updated_by_user_id: currentUser?.id || '',
          updated_by_user_name: currentUser?.full_name || currentUser?.email || 'Unknown',
          normalized_address: existingPatient?.address || '',
          related_patients_updated_count: 0,
          matched_patient_ids: [],
        });
      }
    } catch (logErr) {
      console.warn('[patientGPSUpdater] Failed to write GPS log:', logErr.message);
    }

    try {
      window.dispatchEvent(new CustomEvent('patientGpsUpdated', {
        detail: {
          patientId,
          latitude: nextLatitude,
          longitude: nextLongitude,
          distance_from_store: distanceKm,
          source: updateSource,
          updatedCount: 1,
          patients: [],
        }
      }));
    } catch {}

    // 6) Notify UI
    toast.success("Patient GPS Updated", {
      description: `Location saved from ${updateSource === 'crosshair' ? 'map crosshair' : 'device GPS'}. Distance from store: ${distanceKm} km.`,
    });

    _gpsUpdateInFlight = false;
    return {
      success: true,
      message: "GPS updated",
      distance: distanceKm,
      latitude: nextLatitude,
      longitude: nextLongitude,
      source: updateSource,
      updatedCount: 1,
      patients: [],
    };
  } catch (error) {
    if (error?.response?.status === 429 || (error?.message && /429|rate limit/i.test(error.message))) {
      try { window._setRateLimitError?.(true); } catch {}
    }
    toast.error("Failed to Update GPS", { description: error.message || "Could not update location" });
    _gpsUpdateInFlight = false;
    return { success: false, message: error.message || "Failed to update GPS" };
  }
};

// ── STORE PICKUP / INTERSTORE GPS UPDATES (owner feature Oct 22 2026) ────────
// Extends the delivery Update-GPS feature to store pickups and InterStore
// stops with the SAME rules: source selection (map crosshair vs fresh device
// GPS, preferCrosshair on completed stops / desktop devices, crosshair wins
// when the device fix disagrees >100m with the stored coords), the shared
// 4s throttle, and toast feedback. Targets differ by stop type:
//   - store pickup  → the Store record's latitude/longitude (Layout refreshes
//     the stores list off the 'Store' update mutation, so all cards/markers
//     re-render with the new coords).
//   - InterStore    → the InterStoreLocation record's store_latitude/store_longitude
//     (the ISP/ISD coordinate source for navigation + route optimization), plus
//     an immediate re-index of the shared location cache and an
//     'interStoreGpsUpdated' window event (useInterStoreLocation updates
//     mounted cards live).
/** Shared Update GPS source rule (crosshair vs fresh device GPS).
 *  OWNER RULE (Nov 27 2026): every marker type — patient, store, InterStore and
 *  cycling — must resolve its new coordinates through this one function, so a
 *  completed stop never jumps to the device's current position. */
export const resolveGpsUpdateCoords = async ({ mapCrosshairCoords, preferCrosshair, currentCoords }) => {
  const hasCrosshairCoords = Number.isFinite(mapCrosshairCoords?.latitude) && Number.isFinite(mapCrosshairCoords?.longitude);
  const fresh = preferCrosshair && hasCrosshairCoords ? null : await getFreshDeviceLocation();
  let nextLatitude = fresh?.latitude;
  let nextLongitude = fresh?.longitude;
  let updateSource = 'device';
  if (hasCrosshairCoords && preferCrosshair) {
    nextLatitude = mapCrosshairCoords.latitude;
    nextLongitude = mapCrosshairCoords.longitude;
    updateSource = 'crosshair';
  } else if (
    hasCrosshairCoords &&
    fresh &&
    Number.isFinite(currentCoords?.latitude) &&
    Number.isFinite(currentCoords?.longitude) &&
    haversineKm(fresh.latitude, fresh.longitude, currentCoords.latitude, currentCoords.longitude) > 0.1
  ) {
    nextLatitude = mapCrosshairCoords.latitude;
    nextLongitude = mapCrosshairCoords.longitude;
    updateSource = 'crosshair';
  }
  if (!Number.isFinite(nextLatitude) || !Number.isFinite(nextLongitude)) {
    throw new Error('No valid coordinates available for GPS update');
  }
  return { nextLatitude, nextLongitude, updateSource };
};

const _gpsThrottleGate = () => {
  const now = Date.now();
  if (_gpsUpdateInFlight || now - _gpsUpdateLastAt < 4000) {
    toast("Please wait... GPS update in progress");
    return false;
  }
  _gpsUpdateInFlight = true;
  _gpsUpdateLastAt = now;
  return true;
};

const _gpsErrorHandler = (error) => {
  if (error?.response?.status === 429 || (error?.message && /429|rate limit/i.test(error.message))) {
    try { window._setRateLimitError?.(true); } catch {}
  }
  toast.error("Failed to Update GPS", { description: error.message || "Could not update location" });
  _gpsUpdateInFlight = false;
  return { success: false, message: error.message || "Failed to update GPS" };
};

export const updateStoreGPS = async ({ storeId, mapCrosshairCoords = null, preferCrosshair = false, currentStoreCoords = null }) => {
  if (!_gpsThrottleGate()) return { success: false, message: "GPS update already in progress" };
  try {
    if (!storeId) throw new Error("Store not resolved — cannot update GPS");
    const { nextLatitude, nextLongitude, updateSource } = await resolveGpsUpdateCoords({
      mapCrosshairCoords, preferCrosshair, currentCoords: currentStoreCoords,
    });
    await updateStoreLocal(storeId, { latitude: nextLatitude, longitude: nextLongitude });
    try {
      window.dispatchEvent(new CustomEvent('storeGpsUpdated', {
        detail: { storeId, latitude: nextLatitude, longitude: nextLongitude, source: updateSource },
      }));
    } catch {}
    toast.success("Store GPS Updated", {
      description: `Store location saved from ${updateSource === 'crosshair' ? 'map crosshair' : 'device GPS'}.`,
    });
    _gpsUpdateInFlight = false;
    return { success: true, message: "GPS updated", latitude: nextLatitude, longitude: nextLongitude, source: updateSource };
  } catch (error) {
    return _gpsErrorHandler(error);
  }
};

export const updateInterStoreGPS = async ({ interStoreLocation, mapCrosshairCoords = null, preferCrosshair = false, currentCoords = null }) => {
  if (!_gpsThrottleGate()) return { success: false, message: "GPS update already in progress" };
  try {
    const recordId = interStoreLocation?.id;
    if (!recordId) throw new Error("InterStore location not resolved — cannot update GPS");
    const { nextLatitude, nextLongitude, updateSource } = await resolveGpsUpdateCoords({
      mapCrosshairCoords, preferCrosshair, currentCoords,
    });
    // Write through IDB first (offline safe). If the InterStoreLocation row is
    // not in the local store yet — fresh install, or a record created after the
    // last sync — the local write throws "not found in local database" and the
    // whole update used to abort with a failure toast. Fall back to a direct
    // server write so the coords still save (owner report Nov 20 2026).
    try {
      await updateInterStoreLocationLocal(recordId, { store_latitude: nextLatitude, store_longitude: nextLongitude });
    } catch (localErr) {
      console.warn('[patientGPSUpdater] InterStore local write failed, saving to server:', localErr?.message);
      await base44.entities.InterStoreLocation.update(recordId, {
        store_latitude: nextLatitude,
        store_longitude: nextLongitude,
      });
    }
    // Re-index the shared in-memory location cache so navigation, route
    // optimization and markers resolve the NEW coords immediately (no wait
    // for the next full location fetch).
    try {
      indexInterStoreLocation({ ...interStoreLocation, store_latitude: nextLatitude, store_longitude: nextLongitude });
    } catch {}
    try {
      window.dispatchEvent(new CustomEvent('interStoreGpsUpdated', {
        detail: { id: recordId, latitude: nextLatitude, longitude: nextLongitude, source: updateSource },
      }));
    } catch {}
    toast.success("InterStore GPS Updated", {
      description: `Location saved from ${updateSource === 'crosshair' ? 'map crosshair' : 'device GPS'}.`,
    });
    _gpsUpdateInFlight = false;
    return { success: true, message: "GPS updated", latitude: nextLatitude, longitude: nextLongitude, source: updateSource };
  } catch (error) {
    return _gpsErrorHandler(error);
  }
};

export default updatePatientGPS;