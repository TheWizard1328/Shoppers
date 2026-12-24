import useMobileChromeHeights from '@/components/utils/useMobileChromeHeights';
import React, { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { readAppUserFix, matchStoreWithinRadius } from "@/components/utils/defaultStoreResolver";
import ReactDOM from "react-dom";
import { useDevice } from '@/components/utils/DeviceContext';
import { haversineKm as geoHaversineKm, haversineMeters as geoHaversineMeters } from '@/components/utils/geoUtils';
import { motion } from "framer-motion";
import { Card, CardContent, CardHeader, CardTitle, CardFooter } from "@/components/ui/card";
import useKeyboardOpen from '@/components/utils/useKeyboardOpen';
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { X, Save, UserPlus, Plus, Loader2 } from "lucide-react";
import { Checkbox } from "@/components/ui/checkbox";
import { generatePatientId, validateId, formatId } from '@/components/utils/idGenerator';
import { PhoneInput } from "@/components/ui/phone-input";
import TextBadge from "@/components/common/TextBadge";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { sortStores } from "@/components/utils/sorting";
import { userHasRole, isAppOwner } from '@/components/utils/userRoles';
import { useAppData } from '@/components/utils/AppDataContext';
import { GoogleAddressAutocomplete } from "@/components/ui/google-address-autocomplete";
import { findLocalAddressMatch } from "@/components/patients/localAddressLookup";
import { realtimeSync } from "@/components/utils/realtimeSync";
import { base44 } from "@/api/base44Client";
import { createPatientLocal, updatePatientLocal } from '../utils/entityMutations';
import AddressActionBadges from '../common/AddressActionBadges';
import StoreDistanceBadges from './StoreDistanceBadges';
import { offlineDB } from '../utils/offlineDatabase';
import { canAutoFocusFormFields } from '@/components/utils/deviceUtils';
import { globalFilters } from '@/components/utils/globalFilters';
import { abbreviateAddressDirections, normalizeStreetTypes } from '@/components/utils/addressCleaner';
import { enqueuePatientHistoryBackfill } from '../utils/patientHistoryBackfill';

const CheckboxField = ({ id, label, checked, onChange, disabled }) =>
<div className="flex items-center space-x-2">
    <Checkbox id={id} checked={checked} onCheckedChange={onChange} disabled={disabled} />
    <Label htmlFor={id} className="text-sm font-normal no-underline leading-none peer-disabled:cursor-not-allowed peer-disabled:opacity-70">
      {label}
    </Label>
  </div>;

const capitalizeName = (name) => {
  if (!name) return '';
  return name.
  split(' ').
  map((word) => {
    if (!word) return word;
    // CAPS-LOCK FIX (owner request Oct 26 2026): dispatchers often type patient
    // names with caps lock on. A FULLY-uppercase word is caps-lock noise, not
    // intentional (mixed-case names like McDonald are untouched) — normalize it
    // to Title Case, honoring hyphen/apostrophe segments (SMITH-JONES →
    // Smith-Jones, O'BRIEN → O'Brien). Words that aren't all caps keep the old
    // behavior: only the first letter is forced uppercase.
    // Extended Latin uppercase range so accented French names (ÉTIENNE) count too.
    const UPPER_RX = /[A-Z\u00C0-\u00DE]/;
    const SEG_RX = /^[A-Z\u00C0-\u00DE]+$/;
    const isAllCaps = word.length >= 2 && word === word.toUpperCase() && UPPER_RX.test(word);
    if (isAllCaps) {
      return word.split(/([-'.])/g).map((seg) =>
      SEG_RX.test(seg) ? seg.charAt(0).toUpperCase() + seg.slice(1).toLowerCase() : seg
      ).join('');
    }
    return word.charAt(0).toUpperCase() + word.slice(1);
  }).
  join(' ');
};

// Full address abbreviation: compass directions + street types (both shared utils)
const abbreviateAddress = (address) => {
  if (!address) return '';
  return normalizeStreetTypes(abbreviateAddressDirections(address));
};

const dayAbbrevs = {
  mon: 'Mon',
  tue: 'Tue',
  wed: 'Wed',
  thu: 'Thu',
  fri: 'Fri',
  sat: 'Sat',
  sun: 'Sun'
};

// OWNER REPORT (Dec 24 2026): a patient created from a scanned label kept blank
// latitude, longitude and distance. Cause: Number(null) is 0 and 0 is finite, so
// every empty coordinate read back as 0 — a blank new form looked like it already
// had coordinates and the geocode below never ran. Empty is now null, and a real
// 0 (the string '0', or a number) still parses.
const toFiniteNumber = (value) => {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

// One identity for "this store at these coordinates", shared by the distance
// effect and the ref the edit form claims with, so the two can never disagree
// about whether the distance needs re-measuring.
const distanceKeyFor = (storeId, latitude, longitude) => {
  const lat = toFiniteNumber(latitude);
  const lng = toFiniteNumber(longitude);
  return `${storeId || ''}|${lat === null ? '' : lat}|${lng === null ? '' : lng}`;
};

const calculateDistanceKm = (from, to) => {
  const fromLat = toFiniteNumber(from?.latitude);
  const fromLon = toFiniteNumber(from?.longitude);
  const toLat = toFiniteNumber(to?.latitude);
  const toLon = toFiniteNumber(to?.longitude);

  if ([fromLat, fromLon, toLat, toLon].some((value) => value === null)) {
    return null;
  }

  // Consolidated into geoUtils — same math; toFixed(2) rounding preserved
  // from the original local implementation.
  return parseFloat(geoHaversineKm(fromLat, fromLon, toLat, toLon).toFixed(2));
};

export default function PatientForm({
  patient,
  stores = [],
  onSave,
  onCancel,
  currentUser,
  cities: citiesProp = [],
  allPatients = [],
  returnPatientOnSave = false,
  duplicateMode = null,
  onCreateDuplicate = null,
  forceAppOwnerView = false,
  // The store Add to Route has resolved for the delivery being added. It arrives as a
  // LIVE prop, not just inside `patient`, because the resolution can land after this
  // dialog has already opened (owner report Dec 23 2026: the laptop has GPS, but the
  // one-shot fix logged 'inside BS radius' a second or more after the form was up, and
  // the dialog had mounted blank by then).
  defaultStoreId = null
}) {
  const { setIsFormOverlayOpen, cities: contextCities = [] } = useAppData();

  // CRITICAL: Use cities from context if available, otherwise fall back to prop
  const cities = contextCities.length > 0 ? contextCities : citiesProp;

  // CRITICAL DEBUG: Log props on mount
  useEffect(() => {
    console.log('🔍 [PatientForm] Component mounted with props:');
    console.log('   cities:', cities);
    console.log('   cities.length:', cities?.length);
    console.log('   currentUser:', currentUser);
    console.log('   currentUser.city_id:', currentUser?.city_id);
  }, []);

  const [formData, setFormData] = useState({
    patient_id: "",
    full_name: "",
    email: "",
    phone: "",
    phone_secondary: "",
    address: "",
    unit_number: "",
    notes: "",
    store_id: "",
    time_window_start: "",
    time_window_end: "",
    status: "active",
    latitude: null,
    longitude: null,
    distance_from_store: null,
    mailbox_ok: false,
    call_upon_arrival: false,
    ring_bell: false,
    dont_ring_bell: false,
    back_door: false,
    care_pros: false,
    cp_name: "",
    cp_envelopes: 0,
    last_delivery_date: "",
    delivery_history: []
  });

  const [isRecurring, setIsRecurring] = useState(false);
  const [frequency, setFrequency] = useState('');
  const [weeklyDays, setWeeklyDays] = useState([]);
  const [showWeeklyDays, setShowWeeklyDays] = useState(false);
  const [isAddressLookupActive, setIsAddressLookupActive] = useState(false);
  const isInitialLoad = useRef(true);
  // Seeds the store id the distance-recompute effect last saw (see that effect).
  const lastStoreIdForDistanceRef = useRef(undefined);
  // Once a human touches the Store dropdown, no automatic default may overwrite it.
  const storeManuallyPickedRef = useRef(false);
  const allPatientsRef = useRef(allPatients);

  const cityCenter = useMemo(() => {
    // PRIORITY: If a store is assigned, ALWAYS use that store's coordinates for distance calculations
    if (formData.store_id && stores && stores.length > 0) {
      const assignedStore = stores.find((s) => s && s.id === formData.store_id);
      if (assignedStore?.latitude && assignedStore?.longitude) {
        return {
          latitude: assignedStore.latitude,
          longitude: assignedStore.longitude
        };
      }
    }

    // Fallback: For dispatchers without assigned store, use first dispatcher store
    const isDispatcher = currentUser && userHasRole(currentUser, 'dispatcher');
    if (isDispatcher && !userHasRole(currentUser, 'admin') && stores && stores.length > 0) {
      if (currentUser.store_ids && currentUser.store_ids.length > 0) {
        const targetStore = stores.find((s) => s && s.id === currentUser.store_ids[0]);
        if (targetStore?.latitude && targetStore?.longitude) {
          return {
            latitude: targetStore.latitude,
            longitude: targetStore.longitude
          };
        }
      }
    }

    // Final fallback: Use city center
    if (currentUser?.city_id && cities && cities.length > 0) {
      const userCity = cities.find((c) => c && c.id === currentUser.city_id);
      if (userCity?.latitude && userCity?.longitude) {
        return {
          latitude: userCity.latitude,
          longitude: userCity.longitude
        };
      }
    }

    return null;
  }, [currentUser, cities, stores, formData.store_id]);

  // Store re-assignment (Sep 23 2026): changing the assigned store must refresh
  // distance_from_store — the old value was measured from the previous store and
  // used to survive saves silently (the haversine fallback at submit only fires
  // when the field is EMPTY, and it was populated with the stale distance).
  // Ref-seeded (not isInitialLoad) so it also works on brand-new patient forms,
  // where isInitialLoad never flips false: the first effect run seeds the ref with
  // the form's opening store and only SUBSEQUENT changes recompute.
  // OWNER REPORT (Dec 24 2026): the distance stayed blank on a scan-created
  // patient even once the address was filled, because this effect only watched
  // the STORE. The coordinates arrive a moment after the form opens, so nothing
  // ever measured them. It is now keyed on store + coordinates: a store change
  // still refreshes (Sep 23 2026 rule), and so does a coordinate arriving.
  useEffect(() => {
    const storeId = formData.store_id || null;
    const lat = toFiniteNumber(formData.latitude);
    const lng = toFiniteNumber(formData.longitude);
    const key = distanceKeyFor(storeId, lat, lng);
    if (lastStoreIdForDistanceRef.current === undefined) {
      lastStoreIdForDistanceRef.current = key;
      return;
    }
    if (lastStoreIdForDistanceRef.current === key) return;
    lastStoreIdForDistanceRef.current = key;
    if (!storeId || lat === null || lng === null) return;
    const assignedStore = (stores || []).find((st) => st && st.id === storeId);
    if (!assignedStore?.latitude || !assignedStore?.longitude) return;
    const origin = { latitude: assignedStore.latitude, longitude: assignedStore.longitude };
    const dest = { latitude: lat, longitude: lng };
    // Clear the stale value first so a save mid-fetch can't persist it.
    setFormData((prev) => ({ ...prev, distance_from_store: null }));
    base44.functions.invoke('getGoogleDrivingDistance', {
      originLat: origin.latitude, originLng: origin.longitude,
      destLat: dest.latitude, destLng: dest.longitude
    }).then((res) => {
      const drivingKm = res?.data?.distance_km ?? res?.distance_km;
      if (Number.isFinite(drivingKm)) {
        setFormData((prev) => ({ ...prev, distance_from_store: drivingKm }));
      } else {
        setFormData((prev) => ({ ...prev, distance_from_store: calculateDistanceKm(origin, dest) }));
      }
    }).catch(() => {
      // Haversine fallback — same last-resort the submit path already uses.
      setFormData((prev) => ({ ...prev, distance_from_store: calculateDistanceKm(origin, dest) }));
    });
  }, [formData.store_id, formData.latitude, formData.longitude]); // eslint-disable-line react-hooks/exhaustive-deps

  // Keep ref in sync with latest allPatients without triggering re-renders
  useEffect(() => {allPatientsRef.current = allPatients;}, [allPatients]);

  // CRITICAL: Generate unique PID immediately on mount for new patients
  // A scan-created patient arrives as prefilled data with _isNew, NOT as a saved
  // record. Treat it as new so the PID, coords and distance all still get built
  // (owner report Nov 9 2026: label scan produced a patient with no PID, no GPS
  // and no distance because it was mistaken for an existing patient).
  const isNewPatientRecord = !patient || patient._isNew === true;
  // OWNER REPORT (Dec 11 2026): "it is now selecting the store but it is also still
  // opening the filter for a manual selection ... The blank store filter check should
  // be after this auto set." Exactly right: the store WAS being filled in, but by an
  // effect that runs AFTER the first paint, and the auto-open below saw an empty
  // store on mount and forced the dropdown open for a manual pick that was already
  // decided. So the store a brand-new patient opens on is resolved HERE, during the
  // first render, and everything downstream sees it already set. Same evidence and
  // same 150 m rule as Add to Route: the last position the tracker uploaded onto the
  // AppUser. A pure dispatcher is exempt (they work across stores by design) and no
  // fix still means no store, exactly as ruled on Dec 7: a store is never guessed.
  const autoStoreIdRef = useRef(undefined);
  if (autoStoreIdRef.current === undefined) {
    let resolved = null;
    const pureDispatcher = userHasRole(currentUser, 'dispatcher')
      && !userHasRole(currentUser, 'admin')
      && !userHasRole(currentUser, 'driver');
    if (!pureDispatcher) {
      const fix = readAppUserFix(currentUser);
      const hit = fix ? matchStoreWithinRadius({ stores: stores || [], lat: fix.lat, lng: fix.lng }) : null;
      resolved = hit ? hit.storeId : null;
    }
    autoStoreIdRef.current = resolved;
  }
  useEffect(() => {
    if (isNewPatientRecord) {
      const newPID = generatePatientId(allPatientsRef.current.map((p) => p?.patient_id).filter(Boolean));
      setFormData((prev) => (prev.patient_id ? prev : { ...prev, patient_id: newPID }));
    }
  }, [patient, isNewPatientRecord]);

  // Prefilled (scanned) addresses never passed through the address picker, so
  // they carry no coordinates. Resolve them so the latitude, longitude and
  // distance_from_store are all built for a patient created from a label.
  //
  // OWNER REPORT (Dec 24 2026): "when a new patient is created via the label
  // scanner and the address is plugged into the address bar on the add new
  // patient form that's a latitude longitude and distance from store is
  // correctly entered because when I did it just now they were blank I had to
  // manually edit the address to get them to come up to the Google address
  // search." Three things were wrong:
  //   • the has-coordinates gate read `Number.isFinite(toFiniteNumber(...))`, and
  //     toFiniteNumber turned null into 0, so a blank form looked like it already
  //     had coordinates and this never ran (zero geocodeAddress rows in today's
  //     API log). Fixed in toFiniteNumber above, and the gate now compares null.
  //   • a one-shot boolean ref blocked every later attempt, so editing the address
  //     never retried; it now remembers the ADDRESS it resolved and retries when
  //     that changes, and clears itself on failure.
  //   • the query was the bare street line off the label ("5158 190A Street NW"),
  //     which geocodes ambiguously, so the asker's city is appended when the
  //     address carries no city of its own.
  // A result that lands absurdly far from the patient's store is refused rather
  // than saved: a blank coordinate the user can drop a pin on beats a wrong pin.
  const _geocodedAddressRef = useRef('');
  useEffect(() => {
    if (!isNewPatientRecord) return;
    const address = String(formData.address || '').trim();
    if (!address) return;
    const lat0 = toFiniteNumber(formData.latitude);
    const lng0 = toFiniteNumber(formData.longitude);
    if (lat0 !== null && lng0 !== null) return;
    if (_geocodedAddressRef.current === address) return;
    _geocodedAddressRef.current = address;

    // OWNER SPEC (Dec 24 2026): check the saved patients before spending a
    // Google call, exactly like typing the address does. A saved record at the
    // same place supplies the coordinates; the distance is reused only when it
    // was measured from THIS store, otherwise Google measures it from the
    // patient's own store below.
    const local = findLocalAddressMatch(allPatientsRef.current, address, {
      storeId: formData.store_id || null,
      excludeIds: [editingPatientId].filter(Boolean),
    });
    if (local) {
      const lat = parseFloat(local.latitude.toFixed(10));
      const lng = parseFloat(local.longitude.toFixed(10));
      const reuseDistance = local.sameStore && local.storedDistanceKm !== null;
      // Claim the distance key first: the store+coords effect must not re-measure
      // a distance we already know.
      if (reuseDistance) {
        lastStoreIdForDistanceRef.current = distanceKeyFor(formData.store_id, lat, lng);
      }
      setFormData((prev) => ({
        ...prev,
        latitude: lat,
        longitude: lng,
        ...(reuseDistance ? { distance_from_store: local.storedDistanceKm } : {}),
      }));
      console.log(
        `📍 [PatientForm] Scanned address matched a saved patient (${local.patientName || 'unnamed'}, ` +
        `${Math.round(local.streetSimilarity * 100)}% street match, ${local.sameStore ? 'same store' : 'different store'}): ` +
        `coordinates reused${reuseDistance ? `, distance reused (${local.storedDistanceKm} km)` : ', distance to be measured from this store'}`
      );
      return;
    }

    // A label address is a street line; add the city so the geocoder cannot
    // match the same street name in another town.
    const cityName = (() => {
      const cityId = currentUser?.city_id;
      const city = (cities || []).find((c) => c && c.id === cityId);
      return city?.name || city?.city_name || '';
    })();
    const query = address.includes(',') || !cityName ? address : `${address}, ${cityName}`;

    (async () => {
      try {
        const res = await base44.functions.invoke('geocodeAddress', { address: query });
        const lat = toFiniteNumber(res?.data?.latitude ?? res?.data?.lat ?? res?.latitude ?? res?.lat);
        const lng = toFiniteNumber(res?.data?.longitude ?? res?.data?.lng ?? res?.longitude ?? res?.lng);
        if (lat === null || lng === null) throw new Error('geocode returned no coordinates');
        const kmFromStore = cityCenter
          ? calculateDistanceKm(cityCenter, { latitude: lat, longitude: lng })
          : null;
        if (kmFromStore !== null && kmFromStore > 150) {
          throw new Error(`geocode landed ${kmFromStore.toFixed(0)} km from the store`);
        }
        setFormData((prev) => ({
          ...prev,
          latitude: parseFloat(lat.toFixed(10)),
          longitude: parseFloat(lng.toFixed(10)),
        }));
      } catch (err) {
        // Leave the coordinates blank for a manual pin, but let a later edit of
        // the address try again instead of being blocked for the whole session.
        _geocodedAddressRef.current = '';
        console.warn('[PatientForm] scanned address geocode failed:', err?.message);
      }
    })();
  }, [isNewPatientRecord, formData.address, formData.latitude, formData.longitude]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const isAdmin = currentUser && userHasRole(currentUser, 'admin');
    const isDriver = currentUser && userHasRole(currentUser, 'driver');
    const isDispatcher = currentUser && userHasRole(currentUser, 'dispatcher') && !isAdmin && !isDriver;

    if (!patient && currentUser && isDispatcher) {
      const dispatcherStoreIds = currentUser.store_ids || [];
      if (dispatcherStoreIds.length === 1) {
        setFormData((prev) => ({ ...prev, store_id: dispatcherStoreIds[0] }));
      }
    }
  }, [patient, currentUser]);

  useEffect(() => {
    if (patient) {
      const dayMap = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
      let initialWeeklyDays = [];
      dayMap.forEach((day) => {
        if (patient[`recurring_weekly_${day}`]) {
          initialWeeklyDays.push(day);
        }
      });

      let initialFrequency = '';
      if (patient.recurring_daily) {
        initialFrequency = 'daily';
      } else if (patient.recurring_biweekly) {
        initialFrequency = 'bi-weekly';
      } else if (patient.recurring_weekly_x4) {
        initialFrequency = 'weekly-x4';
        // CRITICAL: Load the weekly x4 day if it exists
        if (patient.recurring_weekly_x4_day) {
          initialWeeklyDays = [patient.recurring_weekly_x4_day];
        }
      } else if (patient.recurring_bimonthly) {
        initialFrequency = 'bi-monthly';
      } else if (patient.recurring_monthly) {
        initialFrequency = 'monthly';
      } else if (initialWeeklyDays.length > 0) {
        initialFrequency = 'weekly';
      }

      const hasRecurring = initialFrequency !== '';

      // Generate new patient ID for duplicate modes
      let newPID = patient.patient_id || "";
      // 'transfer' (cross-store transfer, Nov 24 2026) is a NEW record too, so it
      // gets its own pharmacy identifier like a duplicate does.
      if (duplicateMode === 'newAddress' || duplicateMode === 'duplicate' || duplicateMode === 'transfer') {
        newPID = generatePatientId(allPatientsRef.current.map((p) => p.patient_id));
      }

      const _isNewPatientRecord = duplicateMode === 'newAddress'
        || duplicateMode === 'duplicate'
        || duplicateMode === 'transfer'
        || patient?._isNew === true
        || !patient?.id;
      setFormData({
        patient_id: newPID,
        full_name: duplicateMode === 'duplicate' ? "" : patient.full_name || "",
        email: duplicateMode === 'duplicate' ? "" : patient.email || "",
        phone: duplicateMode === 'duplicate' ? "" : patient.phone || "",
        phone_secondary: duplicateMode === 'duplicate' ? "" : patient.phone_secondary || "",
        address: duplicateMode === 'newAddress' ? "" : abbreviateAddressDirections(patient.address || ""),
        unit_number: duplicateMode === 'newAddress' ? "" : patient.unit_number || "",
        notes: patient.notes || "",
        store_id: patient.store_id || (isNewPatientRecord ? autoStoreIdRef.current : "") || "",
        time_window_start: patient.time_window_start || "",
        time_window_end: patient.time_window_end || "",
        // OWNER RULE (Dec 1 2026): a patient being ADDED TO A ROUTE is always
        // active. newAddress / duplicate / transfer all create a NEW patient
        // file from an existing one, and this line used to carry the source
        // record's status across — so changing the address while adding a
        // delivery produced a brand-new record that was already inactive,
        // exactly like the file it came from. A new file is a live patient.
        status: _isNewPatientRecord ? "active" : (patient.status || "active"),
        latitude: duplicateMode === 'newAddress' ? null : patient.latitude || null,
        longitude: duplicateMode === 'newAddress' ? null : patient.longitude || null,
        distance_from_store: duplicateMode === 'newAddress' ? null : patient.distance_from_store || null,
        mailbox_ok: patient.mailbox_ok || false,
        call_upon_arrival: patient.call_upon_arrival || false,
        ring_bell: patient.ring_bell || false,
        dont_ring_bell: patient.dont_ring_bell || false,
        back_door: patient.back_door || false,
        care_pros: patient.care_pros || false,
        cp_name: patient.cp_name || "",
        cp_envelopes: patient.cp_envelopes || 0,
        last_delivery_date: duplicateMode === 'newAddress' || duplicateMode === 'duplicate' ?
        "" // Clear for duplicate/new-address so first-time delivery checkbox works
        : patient.last_delivery_date || Array.isArray(patient.delivery_history) && patient.delivery_history[0]?.delivery_date || "",
        delivery_history: duplicateMode === 'newAddress' || duplicateMode === 'duplicate' ?
        [] :
        Array.isArray(patient.delivery_history) ? patient.delivery_history : []
      });

      setIsRecurring(hasRecurring);
      setFrequency(initialFrequency);
      setWeeklyDays(initialWeeklyDays);
      setShowWeeklyDays(false);

      // CLAIM THE DISTANCE-REF (owner report Nov 1 2026: edited Patient
      // distances did not stick). The store-change effect below seeds its ref
      // from the FIRST render, where formData.store_id is still '' — so the
      // patient's real store id looked like a store CHANGE, and every edit
      // session silently cleared the saved distance and replaced it with a
      // fresh Google lookup that could land after the owner had retyped it.
      // Seeding the ref here (same commit, patient already known) makes that
      // effect only ever fire on a genuine store change.
      lastStoreIdForDistanceRef.current = distanceKeyFor(patient.store_id, patient.latitude, patient.longitude);

      setTimeout(() => {
        isInitialLoad.current = false;
      }, 0);
    }
  }, [patient, duplicateMode]);

  useEffect(() => {
    const handleEscKey = (event) => {
      if (event.key === 'Escape') {
        onCancel();
      }
    };

    document.addEventListener('keydown', handleEscKey);
    return () => {
      document.removeEventListener('keydown', handleEscKey);
    };
  }, [onCancel]);

  useEffect(() => {
    if (setIsFormOverlayOpen) {
      setIsFormOverlayOpen(true);
    }
    return () => {
      if (setIsFormOverlayOpen) {
        setIsFormOverlayOpen(false);
      }
    };
  }, [setIsFormOverlayOpen]);

  // ── DB-FIRST ADDRESS SEARCH (owner spec Oct 27 2026) ───────────────────────
  // Ladder: patients of the SELECTED store → all patients → Google (the
  // autocomplete component falls through to Google when this returns []).
  // Matches use the patient's STORED GPS coordinates; the stored distance is
  // carried so a same-store selection reuses it verbatim (a different store
  // recalculates via Google Distance Matrix in handleAddressSelect).
  const _addrOf = (pt) => String(pt?.street_address || pt?.address || pt?.full_address || '').trim();
  // SELF-EXCLUSION GUARD (owner report Nov 13 2026): while EDITING a patient,
  // the patient database ladder was returning the very record being edited, so
  // their own saved address appeared as a "saved address" suggestion in the
  // address field. The record under edit must never be offered back as a
  // suggestion — matched on record id, with the PID+store pair as a fallback
  // for callers that pass the patient without its id.
  const editingPatientId = patient?.id || patient?.patientId || null;
  const editingPatientPid = patient?.patient_id || null;
  const editingPatientStore = patient?.store_id || null;
  const _isSelfPatient = (pt) => {
    if (!pt) return false;
    if (!editingPatientId && !editingPatientPid) return false;
    if (editingPatientId && pt.id && String(pt.id) === String(editingPatientId)) return true;
    if (
      editingPatientPid &&
      String(pt.patient_id || '') === String(editingPatientPid) &&
      String(pt.store_id || '') === String(editingPatientStore || formData.store_id || '')
    ) return true;
    return false;
  };
  const searchLocalPatientAddresses = useCallback(async (searchText) => {
    const q = String(searchText || '').trim().toLowerCase();
    if (q.length < 3) return [];
    const _match = (pt) => {
      if (_isSelfPatient(pt)) return false;
      const a = _addrOf(pt).toLowerCase();
      return a && a.includes(q);
    };
    const norm = (pt) => ({
      __source: 'patient',
      patient_id: pt.id || null,
      patient_name: pt.full_name || pt.patient_name || pt.name || null,
      store_id: pt.store_id || null,
      same_store: !!(formData.store_id && pt.store_id === formData.store_id),
      description: _addrOf(pt),
      street_address: _addrOf(pt),
      full_address: String(pt.full_address || _addrOf(pt)).trim(),
      latitude: pt.latitude ?? pt.lat ?? null,
      longitude: pt.longitude ?? pt.lng ?? null,
      distance: Number.isFinite(Number(pt.distance_from_store)) ? Number(pt.distance_from_store) : null,
      unit: pt.unit_number || pt.unit || null
    });
    // OWNER SPEC (Oct 31 2026): group identical places into ONE row. Two
    // patients at the same street address, or the same GPS rounded to ~10 m,
    // are the same pickup point — the list showed a row per patient before.
    const _addrKey = (v) => String(v || '').
    toLowerCase().
    replace(/\b(street|st|avenue|ave|boulevard|blvd|drive|dr|road|rd|lane|ln|court|ct|place|pl|terrace|ter|northwest|nw|northeast|ne|southwest|sw|southeast|se)\b\.?/g, '').
    replace(/[^a-z0-9]+/g, ' ').
    trim();
    const _gpsKey = (pt) => {
      const la = Number(pt?.latitude ?? pt?.lat);
      const lo = Number(pt?.longitude ?? pt?.lng);
      return Number.isFinite(la) && Number.isFinite(lo) ? `${la.toFixed(4)}|${lo.toFixed(4)}` : '';
    };
    const groupRows = (rows) => {
      const byKey = new Map();
      (rows || []).forEach((pt) => {
        // Belt-and-braces: the record under edit can never become the label of
        // a saved address, even when another patient shares the same address.
        if (_isSelfPatient(pt)) return;
        const key = _addrKey(_addrOf(pt)) || _gpsKey(pt) || String(pt?.id || '');
        if (!key) return;
        const existing = byKey.get(key);
        const isSameStore = !!(formData.store_id && pt.store_id === formData.store_id);
        if (!existing) {
          byKey.set(key, { patient: pt, count: 1, sameStore: isSameStore });
          return;
        }
        existing.count += 1;
        // A same-store patient is the most useful label for the shared address.
        if (isSameStore && !existing.sameStore) {
          existing.patient = pt;
          existing.sameStore = true;
        }
      });
      return Array.from(byKey.values()).map(({ patient, count }) => ({
        ...norm(patient),
        same_address_count: count
      }));
    };
    const sameStore = (allPatients || []).filter((pt) => pt && pt.store_id && pt.store_id === formData.store_id && _match(pt));
    if (sameStore.length > 0) return groupRows(sameStore).slice(0, 6);
    const allStores = (allPatients || []).filter((pt) => pt && _match(pt));
    return groupRows(allStores).slice(0, 6);
  }, [allPatients, formData.store_id, editingPatientId, editingPatientPid, editingPatientStore]);

  const handleAddressSelect = async (addressData) => {
    setIsAddressLookupActive(false);
    const street = addressData.street_number && addressData.route ?
    `${addressData.street_number} ${addressData.route}` :
    addressData.street_address || addressData.full_address || '';
    const abbreviatedAddress = abbreviateAddress(street);
    // OWNER SPEC (Nov 5 2026): a saved-patient address row supplies the ADDRESS
    // only — never the matched patient's unit number, phone, or anything else.
    const prefilledUnit = addressData.addressOnly === true || addressData.__localPatient ?
    formData.unit_number :
    addressData.unit ? String(addressData.unit).replace(/^#\s*/, '') : formData.unit_number;

    let latitude = toFiniteNumber(addressData.latitude ?? addressData.lat);
    let longitude = toFiniteNumber(addressData.longitude ?? addressData.lng);

    const roundedLatitude = latitude !== null ? parseFloat(latitude.toFixed(10)) : null;
    const roundedLongitude = longitude !== null ? parseFloat(longitude.toFixed(10)) : null;

    // Set address immediately (no haversine placeholder — we wait for Google Distance Matrix)
    setFormData((prev) => ({
      ...prev,
      address: abbreviatedAddress,
      unit_number: prefilledUnit || prev.unit_number,
      latitude: roundedLatitude,
      longitude: roundedLongitude,
      distance_from_store: null
    }));

    // OWNER ADDITION (Oct 27 2026): same-store patient match → the stored
    // distance is authoritative; skip the Google Distance Matrix recalc.
    // A different store (or a Google result) recalculates as before.
    const _localMatch = addressData?.__localPatient || null;
    if (_localMatch?.sameStore && Number.isFinite(Number(_localMatch.storedDistanceKm))) {
      setFormData((prev) => ({ ...prev, distance_from_store: Number(_localMatch.storedDistanceKm) }));
      console.log(`📍 [PatientForm] Same-store patient match — reusing stored distance: ${_localMatch.storedDistanceKm} km (Google Distance Matrix skipped)`);
    }

    // Fetch actual driving distance via Google Distance Matrix (non-blocking)
    if (!_localMatch?.sameStore && roundedLatitude && roundedLongitude && cityCenter?.latitude && cityCenter?.longitude) {
      base44.functions.invoke('getGoogleDrivingDistance', {
        originLat: cityCenter.latitude,
        originLng: cityCenter.longitude,
        destLat: roundedLatitude,
        destLng: roundedLongitude
      }).then((res) => {
        const drivingKm = res?.data?.distance_km ?? res?.distance_km;
        if (Number.isFinite(drivingKm)) {
          setFormData((prev) => ({ ...prev, distance_from_store: drivingKm }));
          console.log(`📍 [PatientForm] Driving distance from store: ${drivingKm} km (Google Distance Matrix)`);
        }
      }).catch((err) => {
        console.warn('[PatientForm] Google driving distance fetch failed:', err?.message);
      });
    }

    if (shouldAutoFocusFields) {
      setTimeout(() => {
        unitNumberRef.current?.focus();
      }, 100);
    }
  };

  const handleWeeklyDayToggle = (day) => {
    setWeeklyDays((prev) => {
      if (prev.includes(day)) {
        return prev.filter((d) => d !== day);
      } else {
        return [...prev, day];
      }
    });
  };

  const handleRecurringChange = (checked) => {
    setIsRecurring(checked);
    if (!checked) {
      setFrequency('');
      setWeeklyDays([]);
      setShowWeeklyDays(false);
    }
  };

  const handleWeeklyClick = () => {
    setFrequency('weekly');
    setShowWeeklyDays(true);
  };

  const handleBiWeeklyClick = () => {
    setFrequency('bi-weekly');
    setShowWeeklyDays(true);
  };

  const handleWeeklyX4Click = () => {
    setFrequency('weekly-x4');
    setShowWeeklyDays(true);
  };

  const handleWeeklyDaysDone = () => {
    setShowWeeklyDays(false);
  };

  useEffect(() => {
    if (isInitialLoad.current) {
      return;
    }

    if (frequency !== 'weekly' && frequency !== 'bi-weekly' && frequency !== 'weekly-x4') {
      setShowWeeklyDays(false);
      setWeeklyDays([]);
    }
  }, [frequency]);

  const [isSavingPatient, setIsSavingPatient] = useState(false);

  const handleSubmit = async (e) => {
    e.preventDefault();
    // Re-entry guard: once the save starts, the button shows a spinner and is
    // disabled — but the form's Enter-key handler can still call submit, so
    // double-guard here too.
    if (isSavingPatient) return;

    let dataToSave = { ...formData };
    // Cross-store transfer (owner spec Nov 24 2026): the linkage to the source
    // record is only written when the form is actually saved with "+ Add".
    if (duplicateMode === 'transfer' && patient) {
      if (patient.source_patient_id) dataToSave.source_patient_id = patient.source_patient_id;
      if (patient.source_store_id) dataToSave.source_store_id = patient.source_store_id;
      dataToSave.transferred_at = patient.transferred_at || new Date().toISOString();
    }
    dataToSave.latitude = dataToSave.latitude !== null && dataToSave.latitude !== undefined && dataToSave.latitude !== '' ? Number(dataToSave.latitude) : null;
    dataToSave.longitude = dataToSave.longitude !== null && dataToSave.longitude !== undefined && dataToSave.longitude !== '' ? Number(dataToSave.longitude) : null;
    dataToSave.distance_from_store = dataToSave.distance_from_store !== null && dataToSave.distance_from_store !== undefined && dataToSave.distance_from_store !== '' ? Number(dataToSave.distance_from_store) : null;

    console.log('📝 [PatientForm] handleSubmit - dataToSave.patient_id:', dataToSave.patient_id);
    console.log('📝 [PatientForm] handleSubmit - patient:', patient);
    console.log('📝 [PatientForm] handleSubmit - duplicateMode:', duplicateMode);

    // CRITICAL: For new patients, ensure unique PID by city
    if (isNewPatientRecord && !dataToSave.patient_id) {
      console.log('🔄 [PatientForm] Generating new PID for new patient...');
      // Filter allPatients to only those in the user's current city
      const cityId = currentUser?.city_id;
      const patientsInCity = allPatients.filter((p) => {
        if (!cityId) return true; // If no city filter, include all
        const storeForPatient = stores?.find((s) => s?.id === p?.store_id);
        return storeForPatient?.city_id === cityId;
      });

      const existingPIDsInCity = patientsInCity.map((p) => p?.patient_id).filter(Boolean);
      dataToSave.patient_id = generatePatientId(existingPIDsInCity);
      console.log(`🆔 [PatientForm] Generated unique PID: ${dataToSave.patient_id} (city: ${cityId})`);
    } else if (dataToSave.patient_id) {
      console.log('🆔 [PatientForm] Using existing PID:', dataToSave.patient_id);
    } else {
      console.log('⚠️ [PatientForm] WARNING - No PID available!');
    }

    // If distance is still null at save time (e.g. address was typed manually without selecting),
    // fall back to haversine as a last resort so the field is never empty.
    if (!dataToSave.distance_from_store && dataToSave.store_id && dataToSave.latitude && dataToSave.longitude && stores) {
      const assignedStore = stores.find((s) => s && s.id === dataToSave.store_id);
      if (assignedStore?.latitude && assignedStore?.longitude) {
        dataToSave.distance_from_store = calculateDistanceKm(
          { latitude: assignedStore.latitude, longitude: assignedStore.longitude },
          { latitude: dataToSave.latitude, longitude: dataToSave.longitude }
        );
      }
    }

    dataToSave.recurring = isRecurring;
    dataToSave.recurring_daily = false;
    dataToSave.recurring_biweekly = false;
    dataToSave.recurring_weekly_x4 = false;
    dataToSave.recurring_bimonthly = false;
    dataToSave.recurring_monthly = false;
    const dayMap = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
    dayMap.forEach((day) => {
      dataToSave[`recurring_weekly_${day}`] = false;
    });

    if (isRecurring) {
      switch (frequency) {
        case 'daily':
          dataToSave.recurring_daily = true;
          break;
        case 'bi-weekly':
          dataToSave.recurring_biweekly = true;
          weeklyDays.forEach((day) => {
            dataToSave[`recurring_weekly_${day}`] = true;
          });
          break;
        case 'weekly-x4':
          dataToSave.recurring_weekly_x4 = true;
          // CRITICAL: Also save the selected day for weekly x4
          if (weeklyDays.length > 0) {
            const day = weeklyDays[0]; // Use the first selected day
            dataToSave.recurring_weekly_x4_day = day;
          }
          break;
        case 'bi-monthly':
          dataToSave.recurring_bimonthly = true;
          break;
        case 'monthly':
          dataToSave.recurring_monthly = true;
          break;
        case 'weekly':
          weeklyDays.forEach((day) => {
            dataToSave[`recurring_weekly_${day}`] = true;
          });
          break;
        default:
          break;
      }
    }

    if (dataToSave.patient_id) {
      dataToSave.patient_id = formatId(dataToSave.patient_id);
    }

    dataToSave.mailbox_ok = !!dataToSave.mailbox_ok;
    dataToSave.call_upon_arrival = !!dataToSave.call_upon_arrival;
    dataToSave.ring_bell = !!dataToSave.ring_bell;
    dataToSave.dont_ring_bell = !!dataToSave.dont_ring_bell;
    dataToSave.back_door = !!dataToSave.back_door;

    console.log('💾 [PatientForm] Saving patient...');

    try {
      setIsSavingPatient(true);
      let savedPatientId;
      let backendPatient;

      // Determine if we're updating or creating
      const isUpdating = patient && patient.id && !duplicateMode;

      // Detect significant location change (>100m) for existing patient updates
      const hasMoved100m = (() => {
        if (!isUpdating) return false;
        const oldLat = Number(patient.latitude);
        const oldLng = Number(patient.longitude);
        const newLat = Number(dataToSave.latitude);
        const newLng = Number(dataToSave.longitude);
        if (!Number.isFinite(oldLat) || !Number.isFinite(oldLng) || !Number.isFinite(newLat) || !Number.isFinite(newLng)) return false;
        // Consolidated into geoUtils — identical math, single source of truth.
        const distMetres = geoHaversineMeters(oldLat, oldLng, newLat, newLng);
        console.log(`📍 [PatientForm] Location change: ${distMetres.toFixed(1)}m`);
        return distMetres > 100;
      })();

      if (isUpdating) {
        // STEP 1: Update existing patient via offline mutations
        await updatePatientLocal(patient.id, dataToSave);
        savedPatientId = patient.id;
        console.log('  ✅ Updated patient locally');
        const selectedDate = globalFilters.getSelectedDate();
        const selectedDriverId = globalFilters.getSelectedDriverId();
        if (selectedDate && selectedDriverId && selectedDriverId !== 'all') {
          setTimeout(() => {
            base44.functions.invoke('syncRoutePatients', {
              patientId: savedPatientId,
              driverId: selectedDriverId,
              deliveryDate: selectedDate
            }).catch((syncError) => console.warn('⚠️ [PatientForm] Route sync skipped:', syncError?.message || syncError));
          }, 0);
        }

        // STEP 1b: If patient moved >100m, re-optimize the active route
        if (hasMoved100m) {
          console.log('🔄 [PatientForm] Patient moved >100m — triggering route re-optimization');
          const selectedDate = globalFilters.getSelectedDate();
          const selectedDriverId = globalFilters.getSelectedDriverId();
          if (selectedDate && selectedDriverId && selectedDriverId !== 'all') {
            setTimeout(async () => {
              try {
                // Find deliveries for this patient on the active route
                const affectedDeliveries = await base44.entities.Delivery.filter({
                  patient_id: savedPatientId,
                  driver_id: selectedDriverId,
                  delivery_date: selectedDate
                });
                // OWNER REPORT (Nov 19 2026): correcting a patient's address on
                // the stop the driver is ALREADY travelling to demoted that stop
                // (isNextDelivery false, origin null) and the re-optimization then
                // wiped its deviation points, so the driven path vanished and only
                // one stale point came back. A stop that is in_transit / en_route
                // (or is the current next stop) keeps its flag, its origin AND its
                // deviation points through an address correction; only the stops
                // that have not been started are reset.
                const _inHandIds = affectedDeliveries
                  .filter((d) => ['in_transit', 'en_route'].includes(String(d.status || '').toLowerCase()) || d.isNextDelivery === true)
                  .map((d) => String(d.id));
                const _resettable = affectedDeliveries.filter((d) => !_inHandIds.includes(String(d.id)));
                await Promise.all(_resettable.map((d) =>
                base44.entities.Delivery.update(d.id, {
                  isNextDelivery: false,
                  first_leg_origin_lat: null,
                  first_leg_origin_lng: null
                }).catch(() => {})
                ));
                console.log(`  🧹 Cleared isNextDelivery + origin on ${_resettable.length} delivery/deliveries (kept ${_inHandIds.length} in-hand stop(s) intact)`);

                // Run route optimizer from driver's current GPS location
                const driverAppUsers = await base44.entities.AppUser.filter({ user_id: selectedDriverId });
                const driverAppUser = driverAppUsers?.[0];
                const currentLocation = driverAppUser?.current_latitude && driverAppUser?.current_longitude ?
                { lat: Number(driverAppUser.current_latitude), lon: Number(driverAppUser.current_longitude) } :
                null;

                const { performRouteOptimization } = await import('@/components/utils/routeOptimizationCoordinator');
                const optimizeResult = await performRouteOptimization({
                  driverId: selectedDriverId,
                  deliveryDate: selectedDate,
                  currentLocation,
                  bypassDriverStatus: true,
                  source: 'patient_address_change',
                  // Keep the driven path on the stop(s) the driver is travelling
                  // to — an address correction must never cost those points.
                  preserveDeviationStopIds: _inHandIds
                });
                console.log('  ✅ Route re-optimized after patient location change:', optimizeResult?.optimizeData?.optimizedCount, 'stops');

                // Dispatch UI update event
                window.dispatchEvent(new CustomEvent('deliveriesUpdated', {
                  detail: { triggeredBy: 'patient_address_change', fullReplacement: false }
                }));

              } catch (reoptErr) {
                console.warn('⚠️ [PatientForm] Re-optimization after address change failed:', reoptErr?.message || reoptErr);
              }
            }, 500); // Small delay to allow patient save to propagate
          }
        }

        // Instant local broadcast so UI + offline DB cascade immediately
        try {realtimeSync.broadcast('Patient', 'update', savedPatientId, { id: savedPatientId, ...(patient || {}), ...dataToSave });} catch {}
      } else {
        // STEP 1: Create new patient through shared mutation flow
        console.log('  📝 Creating new patient with realtime sync...');

        backendPatient = await createPatientLocal(dataToSave);
        savedPatientId = backendPatient.id;
        console.log('  ✅ Patient created:', savedPatientId);

        await offlineDB.bulkSave(offlineDB.STORES.PATIENTS, [backendPatient]);
        console.log('  ✅ Patient synced to offline DB');

        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('patientsUpdated', {
            detail: {
              patients: [backendPatient],
              fromPatientFormCreate: true,
              fullReplacement: false,
              preserveLocalState: true
            }
          }));
        }

        if (returnPatientOnSave) {
          const completePatient = {
            ...backendPatient,
            ...dataToSave,
            id: backendPatient.id
          };
          console.log('  📤 Returning complete patient data with location:', {
            id: completePatient.id,
            full_name: completePatient.full_name,
            latitude: completePatient.latitude,
            longitude: completePatient.longitude,
            distance_from_store: completePatient.distance_from_store,
            store_id: completePatient.store_id
          });
          onSave?.(completePatient);
          onCancel?.();
          return;
        }
      }

      // STEP 2 (removed): the manual broadcastEntityChange call was deleted —
      // that backend function doesn't exist (returned 404 on every save) and
      // its awaited failure + retry backoff blocked the UI. The platform already
      // broadcasts Patient changes via the realtime WebSocket + EntityMutations
      // pipeline, so this was redundant dead code.

      // STEP 3 + STEP 4 moved off the critical path: the post-save re-fetch /
      // offline-DB refresh / cache invalidate are redundant with the mutation
      // pipeline (EntityMutations already saves the full record to the offline
      // DB and realtimeSync already broadcasts). Awaiting them before closing
      // the form caused a ~60s UI freeze. Fire them in the background instead.
      if (patient) {
        (async () => {
          try {
            const { base44 } = await import('@/api/base44Client');
            const freshPatient = await base44.entities.Patient.get(savedPatientId);
            const { offlineDB } = await import('../utils/offlineDatabase');
            await offlineDB.bulkSave(offlineDB.STORES.PATIENTS, [freshPatient]);
          } catch (_) {/* non-critical background refresh */}
          try {
            const { invalidate } = await import('../utils/dataManager');
            invalidate('Patient');
          } catch (_) {}
        })();
      }

      // STEP 5: Close form and pass patient data to parent (now immediate)
      if (returnPatientOnSave) {
        const completePatient = {
          ...dataToSave,
          ...backendPatient,
          id: savedPatientId
        };
        onSave?.(completePatient);
        onCancel?.();
      } else {
        if (onSave) {
          const completePatient = {
            ...dataToSave,
            ...backendPatient,
            id: savedPatientId
          };
          await onSave(completePatient);
        }
      }

      // STEP 6: Queue the per-patient history backfill AFTER the form has closed.
      // Serialized via a queue so back-to-back edits don't overlap; the edited
      // patient's card shows a spinner on its Edit button while its slot runs.
      if (patient) {
        enqueuePatientHistoryBackfill(savedPatientId);
      }
    } catch (error) {
      console.error('❌ [PatientForm] Save error:', error);
      alert(`Failed to save patient: ${error.message}`);
    } finally {
      // Only clear when the form is still open (returnPatientOnSave closes the
      // form on success — this finally is harmless there since the component
      // unmounts, but on error the user must be able to retry).
      setIsSavingPatient(false);
    }
  };

  const isFormValid = formData.full_name && formData.address && formData.store_id;
  const disableOtherFieldsDuringAddressLookup = isAddressLookupActive;
  const storeSelectRef = useRef(null);
  const addressInputRef = useRef(null);
  const unitNumberRef = useRef(null);

  // ── Buzzer dialog state ────────────────────────────────────────────────
  // Desktop owner controls: coordinates rest at 7 decimals and show the raw
  // number while the field is focused so typing is never fought.
  const [coordEditing, setCoordEditing] = useState({ lat: false, lng: false });
  const coordDisplay = useCallback((value, editing) => {
    if (!Number.isFinite(value)) return '';
    return editing ? value : Number(value).toFixed(7);
  }, []);

  const [showBuzzerInput, setShowBuzzerInput] = useState(false);
  const [buzzerValue, setBuzzerValue] = useState('');
  const [buzzerAnchorRect, setBuzzerAnchorRect] = useState(null);
  const buzzerInputRef = useRef(null);

  const handleBuzzerOpen = useCallback((e) => {
    const rect = e.currentTarget.getBoundingClientRect();
    setBuzzerAnchorRect(rect);
    const match = (formData.unit_number || '').match(/\bBuzz\s+(\S+)/i);
    setBuzzerValue(match ? match[1] : '');
    setShowBuzzerInput(true);
    setTimeout(() => buzzerInputRef.current?.focus(), 50);
  }, [formData.unit_number]);

  const handleBuzzerConfirm = useCallback(() => {
    if (!buzzerValue.trim()) {setShowBuzzerInput(false);return;}
    const base = (formData.unit_number || '').replace(/\s*Buzz\s*\S+/i, '').trim();
    const newUnit = base ? `${base} Buzz ${buzzerValue.trim()}` : `Buzz ${buzzerValue.trim()}`;
    setFormData((prev) => ({ ...prev, unit_number: newUnit }));
    setShowBuzzerInput(false);
  }, [buzzerValue, formData.unit_number]);
  const shouldAutoFocusFields = canAutoFocusFormFields();
  const { isMobile } = useDevice();

  // Auto-focus store dropdown if no store selected on new patient
  useEffect(() => {
    // A store that was resolved on the first render (autoStoreIdRef) counts as
    // decided, so the forced-open manual pick below must not fire at all.
    if (!patient && !formData.store_id && !autoStoreIdRef.current && storeSelectRef.current && shouldAutoFocusFields) {
      setTimeout(() => {
        storeSelectRef.current?.click();
      }, 200);
    }
  }, [patient, formData.store_id, shouldAutoFocusFields]);

  // Auto-focus address or name field based on duplicateMode for non-mobile devices
  useEffect(() => {
    if (!shouldAutoFocusFields || !duplicateMode) return;

    if (duplicateMode === 'newAddress' && addressInputRef.current) {
      setTimeout(() => {
        const inputElement = addressInputRef.current instanceof HTMLInputElement ?
        addressInputRef.current :
        addressInputRef.current?.querySelector('input');
        if (inputElement) {
          inputElement.focus();
          inputElement.select?.();
        }
      }, 100);
    } else if (duplicateMode === 'duplicate') {
      // Find the full_name input and focus it
      setTimeout(() => {
        const fullNameInput = document.querySelector('input[id="full_name"]');
        if (fullNameInput) {
          fullNameInput.focus();
          fullNameInput.select?.();
        }
      }, 100);
    }
  }, [duplicateMode, shouldAutoFocusFields]);

  // Auto-focus address field after store is selected. Radix Select returns
  // focus to its trigger when the dropdown closes — that lands AFTER a single
  // short-timeout focus, stomping it. Focus in TWO passes (short + long) so
  // the address field reliably ends up focused both when the store was already
  // assigned on open AND when the user just picked one from the forced-open
  // dropdown.
  useEffect(() => {
    if (shouldAutoFocusFields && formData.store_id) {
      const focusAddress = () => {
        if (addressInputRef.current) {
          const inputElement = addressInputRef.current instanceof HTMLInputElement ?
          addressInputRef.current :
          addressInputRef.current?.querySelector('input');

          if (inputElement) {
            inputElement.focus();
            inputElement.select?.();
          }
        }
      };
      const t1 = setTimeout(focusAddress, 100);
      const t2 = setTimeout(focusAddress, 350);
      return () => {clearTimeout(t1);clearTimeout(t2);};
    }
  }, [formData.store_id, shouldAutoFocusFields]);

  const handleKeyDown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      const target = e.target;
      if (target.tagName === 'TEXTAREA') {
        return;
      }
      // CRITICAL: Don't prevent Enter on buttons or comboboxes (Select components)
      if (target.tagName === 'BUTTON' || target.getAttribute('role') === 'combobox') {
        return;
      }

      e.preventDefault();
      if (isFormValid) {
        handleSubmit(e);
      }
    }
  };

  const sortedStores = sortStores(stores);

  const isAdmin = currentUser && userHasRole(currentUser, 'admin');
  const isDriver = currentUser && userHasRole(currentUser, 'driver') && !isAdmin;
  const isDispatcher = currentUser && userHasRole(currentUser, 'dispatcher') && !isAdmin && !isDriver;
  const dispatcherStoreIds = isDispatcher ? currentUser.store_ids || [] : [];
  // Lock address field for dispatchers and drivers when editing an existing patient
  const isAddressLocked = !!patient && !duplicateMode && (isDispatcher || isDriver) && !isAdmin;
  const isStoreDisabled = isDispatcher && dispatcherStoreIds.length === 1;

  const availableStores = useMemo(() => {
    if (!currentUser) return sortedStores;

    if (isAdmin || isDriver) {
      return sortedStores;
    }

    if (isDispatcher) {
      return sortedStores.filter((store) => dispatcherStoreIds.includes(store.id));
    }

    return sortedStores;
  }, [currentUser, sortedStores, isAdmin, isDriver, isDispatcher, dispatcherStoreIds]);

  // OWNER REPORT (Dec 11 2026): "the store filter on the Add New Patient form is
  // still not auto populating based on the same store filter rules as the Add to
  // Route form. I had to manually select the store even though I am at Hamptons".
  // Add to Route does pass the store it resolved, but that resolution can land AFTER
  // the driver has typed an address and tapped Add New Patient (the live tracker had
  // no fresh fix, so it fell back to a 6 s geolocation call), and this dialog had
  // already mounted with an empty store and never looked again. A brand-new patient
  // with no store now resolves it here from the same evidence and the same 150 m
  // rule: the last position the tracker uploaded onto the AppUser. It never overrides
  // a store that is already set, never runs for an existing patient, and opts nothing
  // in when there is no recent fix (a store is never guessed).
  // OWNER REPORT (Dec 23 2026): "we are losing the auto store name pick again when the
  // Add New Patient form opens from the Add To Route form." The store is resolved by Add
  // to Route, but the two slow sources (a one-shot geolocation, and the radius match it
  // feeds) land AFTER this dialog mounts, so the defaults object handed over at open time
  // was already built with a null store and the form sat blank. This adopts the store the
  // parent resolves late, and only while the store is still blank and nobody has picked
  // one by hand. A transfer deliberately clears the store, so it is excluded.
  useEffect(() => {
    if (!defaultStoreId) return;
    if (!isNewPatientRecord) return;
    if (duplicateMode === 'transfer') return;
    if (storeManuallyPickedRef.current) return;
    setFormData((prev) => (prev.store_id || storeManuallyPickedRef.current
      ? prev
      : { ...prev, store_id: defaultStoreId }));
  }, [defaultStoreId, isNewPatientRecord, duplicateMode]);

  useEffect(() => {
    if (!isNewPatientRecord || formData.store_id) return;
    const fix = readAppUserFix(currentUser);
    if (!fix) return;
    const pool = availableStores && availableStores.length ? availableStores : stores;
    const hit = matchStoreWithinRadius({ stores: pool, lat: fix.lat, lng: fix.lng });
    if (!hit) return;
    console.log(`[PatientForm] store defaulted to ${hit.label} (${hit.metres.toFixed(0)} m from ${fix.source})`);
    setFormData((prev) => (prev.store_id ? prev : { ...prev, store_id: hit.storeId }));
  }, [isNewPatientRecord, formData.store_id, currentUser, stores, availableStores]);

  // Store object for the two address action badges (needs latitude/longitude
  // to measure the driving distance and to pin the store on the map).
  const assignedStoreForBadges = useMemo(
    () => (availableStores || []).find((st) => st && st.id === formData.store_id) || null,
    [availableStores, formData.store_id]
  );

  const getWeeklyLabel = () => {
    if (frequency === 'weekly' && weeklyDays.length > 0) {
      const daysStr = weeklyDays.map((d) => dayAbbrevs[d] || d.charAt(0).toUpperCase() + d.slice(1)).join(', ');
      return `Weekly (${daysStr})`;
    }
    return 'Weekly';
  };

  const getBiWeeklyLabel = () => {
    if (frequency === 'bi-weekly' && weeklyDays.length > 0) {
      const daysStr = weeklyDays.map((d) => dayAbbrevs[d] || d.charAt(0).toUpperCase() + d.slice(1)).join(', ');
      return `Bi-Weekly (${daysStr})`;
    }
    return 'Bi-Weekly';
  };

  const getWeeklyX4Label = () => {
    if (frequency === 'weekly-x4' && weeklyDays.length > 0) {
      const daysStr = weeklyDays.map((d) => dayAbbrevs[d] || d.charAt(0).toUpperCase() + d.slice(1)).join(', ');
      return `Weekly x4 (${daysStr})`;
    }
    return 'Weekly x4';
  };

  const isPIDValid = formData.patient_id ? validateId(formData.patient_id, 5) : null;
  const pidBackgroundColor = isPIDValid === null ? '' : isPIDValid ? 'bg-emerald-50' : 'bg-red-50 dark:bg-red-950';
  // Live chrome heights (owner report Nov 7 2026: the app header covered the form
  // title and the footer buttons sat behind the bottom nav). Measured in a hook
  // after layout and re-measured on resize instead of read once during render.
  // header height is intentionally NOT used on phones any more: the form covers
  // the app header (owner spec Nov 7 2026). `area` drives the desktop fill.
  const { bottomNav: mobileBottomNavHeight, area: contentArea } = useMobileChromeHeights(true);

  // KEYBOARD-AWARE BOTTOM INSET (take 3): see DeliveryFormView.jsx for the full history —
  // take 1 (viewport diff) never fired, take 2 (focus tracking) got stuck missing after a
  // numeric field's keyboard "done" key closed the keyboard without firing a DOM blur. This
  // version tracks the actual window resize the WebView performs (adjustResize) against a
  // recorded no-keyboard baseline height — can't get stuck, since ANY keyboard dismissal
  // restores window.innerHeight and fires a real 'resize' event.
  const patientFormContainerRef = React.useRef(null);
  const [isKeyboardLikelyOpen, setIsKeyboardLikelyOpen] = React.useState(false);
  const fullViewportHeightRef = React.useRef(typeof window !== 'undefined' ? window.innerHeight : 0);
  React.useEffect(() => {
    if (!isMobile) return;
    if (typeof window === 'undefined') return;

    const KEYBOARD_DROP_RATIO = 0.15;

    const handleResize = () => {
      const currentHeight = window.innerHeight;
      const baseline = fullViewportHeightRef.current;
      if (currentHeight > baseline) {
        fullViewportHeightRef.current = currentHeight;
        setIsKeyboardLikelyOpen(false);
        return;
      }
      const dropRatio = (baseline - currentHeight) / baseline;
      setIsKeyboardLikelyOpen(dropRatio > KEYBOARD_DROP_RATIO);
    };

    handleResize();
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, [isMobile]);

  // See DeliveryFormView.jsx for the full explanation: `bottom` on a fixed
  // overlay is measured from the true viewport edge, so it needs the
  // safe-area inset added on top of the nav's own height to actually land
  // flush with the nav's real top edge (the nav itself already sits above
  // that inset via .app-container's own padding-bottom).
  // OWNER REVERSAL (Nov 8 2026): back to the centred card, same as the other forms.
  // OWNER REQUEST (Nov 18 2026): the card must centre between the sidebar and the
  // right edge of the page. It used a hardcoded lg:pl-64, but the sidebar is
  // user-resizable, so a wider (or narrower) sidebar pushed the card off centre.
  // The overlay now reserves the MEASURED sidebar width instead.
  const desktopFillStyle = (!isMobile && contentArea && contentArea.width > 0)
    ? { paddingLeft: `${contentArea.left}px`, paddingRight: 0 }
    : undefined;

  // OWNER SPEC (Nov 7 2026): on a phone the form fills from the STATUS BAR down to
  // the TOP OF THE BOTTOM NAV - it deliberately COVERS the app's mobile header.
  // So the top inset is the status-bar safe area only; the header height is NOT
  // added any more (that stopped the form below the header). The bottom keeps the
  // nav height + safe-area bottom so the footer buttons never sit under the nav.
  // OWNER SPEC (Nov 8 2026): the Edit Patient form is full screen on a phone, exactly
  // like Edit Delivery. Full bleed from the status bar down over the bottom nav, so only
  // the real safe-area inset is reserved (native shell gets a status-bar minimum).
  const isNativeShell = (() => {
    try {
      if (typeof window === 'undefined') return false;
      if (window.Capacitor?.isNativePlatform?.()) return true;
      return /; wv\)/.test(navigator.userAgent || '') && !!window.androidBridge;
    } catch { return false; }
  })();
  // OWNER REPORT (Dec 8 2026): the overlay forms lost the height of the phone's
  // navigation bar on top of the keyboard height when the keyboard opened. This overlay
  // is fixed inset-0 with a constant --app-inset-bottom reserve; under adjustResize the
  // window already shrinks by the keyboard, so that reserve is dead space beneath it.
  // Collapse it to 0 while the keyboard is up, restore it when the keyboard closes.
  const isKeyboardOpen = useKeyboardOpen(isMobile);
  const mobileFormInsetStyle = isMobile
    ? {
        paddingTop: 'var(--app-inset-top)',
        paddingBottom: isKeyboardOpen ? '0px' : 'var(--app-inset-bottom)'
      }
    : undefined;

  const overlay = (
    <div
    // role="dialog" opts this wrapper out of the native-APK generic
    // ".fixed.inset-0" safe-area catch-all rules (layoutStyles.jsx) — this
    // form already computes its own bottom inset above, so the catch-all
    // adding padding-bottom too would double-count the safe area.
    role="dialog"
    ref={patientFormContainerRef}
    className={`patient-form-overlay fixed inset-0 bg-black/60 flex z-[65000] items-center justify-center ${isMobile ? 'p-0' : 'p-4 pt-20 lg:pt-4'}`}
    style={mobileFormInsetStyle || desktopFillStyle}>
      <motion.div
        initial={{ opacity: 0, scale: 0.95 }}
        animate={{ opacity: 1, scale: 1 }}
        exit={{ opacity: 0, scale: 0.95 }}
        className={`flex flex-col min-w-0 w-full ${isMobile ? 'h-full max-h-none' : 'max-w-[30rem] lg:max-w-[840px] max-h-[92vh] rounded-lg'}`}>

        <Card className="shadow-xl flex flex-col overflow-hidden text-body bg-surface border-surface" style={{ height: '100%', maxHeight: '100%' }}>
          <CardHeader className="px-4 py-2 flex flex-col space-y-1.5 border-b flex-shrink-0 bg-surface border-surface">
            <div className="flex items-center justify-between">
              <CardTitle className="text-xl font-bold flex items-center gap-2 text-body">
                <UserPlus className="w-5 h-5 text-emerald-600" />
                {duplicateMode === 'duplicate' || duplicateMode === 'newAddress' || duplicateMode === 'transfer' ? 'Add New Patient' : patient ? 'Edit Patient' : 'Add New Patient'}
              </CardTitle>
              <Button variant="ghost" size="icon" onClick={onCancel}>
                <X className="w-4 h-4 text-body-2" />
              </Button>
            </div>
          </CardHeader>

          <CardContent className="px-2 py-2 overflow-y-auto flex-1 bg-surface">
            <form onSubmit={handleSubmit} onKeyDown={handleKeyDown} className="space-y-2">
              {isMobile ? (
              <>
              {/* AppOwner Only: GPS & Distance Section */}
              {(isAppOwner(currentUser) || forceAppOwnerView) &&
              <div className="px-2 rounded-[10px] py-2 border-2 space-y-1" style={{ borderColor: 'rgba(148, 163, 184, 0.85)', background: 'var(--bg-slate-200)' }}>
                  <div className="flex items-center gap-2 mb-1">
                    <Label className="text-xs font-semibold uppercase text-body-2">App Owner Controls</Label>
                  </div>
                  <div className="flex gap-2">
                    <div className="flex-none w-[75px] space-y-1">
                        <Label htmlFor="patient_id_appowner" className="text-sm font-medium text-body">PID</Label>
                      <Input
                      id="patient_id_appowner"
                      value={formData.patient_id}
                      disabled={disableOtherFieldsDuringAddressLookup}
                      onChange={(e) => setFormData((prev) => ({ ...prev, patient_id: e.target.value.trim() }))}
                      placeholder="5-chr"
                      className="h-10 md:h-9 text-sm text-body bg-surface" style={{ borderColor: 'rgba(148, 163, 184, 0.85)' }}
                      maxLength={5} />
                    </div>
                    <div className="flex-1 min-w-0 space-y-1" style={{ maxWidth: 'calc(50% - 60px)' }}>
                      <Label htmlFor="latitude" className="text-sm font-medium text-body">Latitude</Label>
                      <Input
                      id="latitude"
                      type="number"
                      disabled={disableOtherFieldsDuringAddressLookup}
                      step="any"
                      value={coordDisplay(formData.latitude, coordEditing.lat)}
                      onFocus={() => setCoordEditing((prev) => ({ ...prev, lat: true }))}
                      onBlur={() => setCoordEditing((prev) => ({ ...prev, lat: false }))}
                      onChange={(e) => setFormData((prev) => ({ ...prev, latitude: toFiniteNumber(e.target.value) }))}
                      placeholder="GPS Lat"
                      className="h-10 md:h-9 text-sm [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none text-body bg-surface" style={{ borderColor: 'rgba(148, 163, 184, 0.85)' }} />
                    </div>
                    <div className="flex-1 min-w-0 space-y-1" style={{ maxWidth: 'calc(50% - 60px)' }}>
                      <Label htmlFor="longitude" className="text-sm font-medium text-body">Longitude</Label>
                      <Input
                      id="longitude"
                      type="number"
                      disabled={disableOtherFieldsDuringAddressLookup}
                      step="any"
                      value={coordDisplay(formData.longitude, coordEditing.lng)}
                      onFocus={() => setCoordEditing((prev) => ({ ...prev, lng: true }))}
                      onBlur={() => setCoordEditing((prev) => ({ ...prev, lng: false }))}
                      onChange={(e) => setFormData((prev) => ({ ...prev, longitude: toFiniteNumber(e.target.value) }))}
                      placeholder="GPS Lon"
                      className="h-10 md:h-9 text-sm [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none text-body bg-surface" style={{ borderColor: 'rgba(148, 163, 184, 0.85)' }} />
                    </div>
                    <div className="flex-none w-[75px] space-y-1">
                      <Label htmlFor="distance" className="text-sm font-medium text-body">Dist</Label>
                      <Input
                      id="distance"
                      type="number"
                      disabled={disableOtherFieldsDuringAddressLookup}
                      step="0.01"
                      value={Number.isFinite(formData.distance_from_store) ? formData.distance_from_store : ''}
                      onChange={(e) => setFormData((prev) => ({ ...prev, distance_from_store: toFiniteNumber(e.target.value) }))}
                      placeholder="km"
                      className="h-10 md:h-9 text-sm [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none text-body bg-surface" style={{ borderColor: 'rgba(148, 163, 184, 0.85)' }} />
                    </div>
                  </div>
                  {/* System Record ID + Last Delivery Date - only shown when editing existing patient */}
                  {patient?.id &&
                <div className="grid grid-cols-2 gap-2">
                    <div className="space-y-1">
                      <Label className="text-xs font-medium text-soft">System Record ID</Label>
                      <div
                      className="flex items-center rounded-md text-xs font-mono select-all cursor-text overflow-x-auto h-11 px-2 text-soft bg-surface" style={{ borderColor: 'rgba(148, 163, 184, 0.85)', border: '1px solid var(--border-slate-300)' }}>
                        {patient.id}
                      </div>
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="last_delivery_date" className="text-xs font-medium text-soft">Last Delivery Date</Label>
                      <Input
                      id="last_delivery_date"
                      type="date"
                      value={formData.last_delivery_date || ""}
                      onChange={(e) => setFormData((prev) => ({ ...prev, last_delivery_date: e.target.value }))}
                      className="h-9 text-xs text-body bg-surface" style={{ borderColor: 'rgba(148, 163, 184, 0.85)' }} />
                    </div>
                  </div>
                }
                </div>
              }

              {/* Container 1: Store/Status/Time Windows */}
              <div className="px-2 py-2 rounded-[10px] space-y-2" style={{ background: 'var(--bg-slate-100)' }}>
                <div className="grid grid-cols-12 gap-2">
                  <div className="col-span-6 space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <Label htmlFor="store_id" className="text-sm font-medium text-body">Store *</Label>
                      <StoreDistanceBadges
                        distanceKm={formData.distance_from_store}
                        patient={patient || { ...formData, id: formData.id }}
                        store={assignedStoreForBadges}
                        currentUser={currentUser}
                        disabled={disableOtherFieldsDuringAddressLookup}
                        onDistanceUpdated={(km) => setFormData((prev) => ({ ...prev, distance_from_store: km }))} />
                    </div>
                    <Select
                      value={formData.store_id}
                      onValueChange={(value) => { storeManuallyPickedRef.current = true; setFormData((prev) => ({ ...prev, store_id: value })); }}
                      disabled={isStoreDisabled || disableOtherFieldsDuringAddressLookup}>
                      <SelectTrigger ref={storeSelectRef} className="h-10 md:h-9 text-sm text-body bg-surface" style={{ borderColor: 'rgba(148, 163, 184, 0.85)' }}>
                        <SelectValue placeholder="Select store..." />
                      </SelectTrigger>
                      <SelectContent className="max-h-[300px] overflow-y-auto z-[99999] text-body bg-surface border-surface">
                        {availableStores.map((store) =>
                        <SelectItem key={store.id} value={store.id}>
                            {store.name}
                          </SelectItem>
                        )}
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="col-span-6 space-y-1">
                    <Label htmlFor="status" className="text-sm font-medium text-body">Status</Label>
                    <Select
                      value={formData.status}
                      onValueChange={(value) => setFormData((prev) => ({ ...prev, status: value }))}
                      disabled={!formData.store_id || disableOtherFieldsDuringAddressLookup}>
                      <SelectTrigger className="h-10 md:h-9 text-sm text-body bg-surface" style={{ borderColor: 'rgba(148, 163, 184, 0.85)' }}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent className="max-h-[200px] overflow-y-auto z-[99999] text-body bg-surface border-surface">
                        <SelectItem value="active">Active</SelectItem>
                        <SelectItem value="inactive">Inactive</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                </div>

    

              {/* Container 3: Address/Unit, Name/Phone, and Time Windows */}
              <div className="rounded-[10px] space-y-2 pr-2 pb-2 pl-2 pt-2" style={{ background: 'var(--bg-slate-100)', opacity: !formData.store_id ? '0.5' : '1', pointerEvents: !formData.store_id ? 'none' : 'auto' }}>
                <div className="grid grid-cols-12 gap-x-2 gap-y-0">
                  {/* Label row — + New Address is absolute so it adds zero height */}
                  <div className="col-span-8 pb-3" style={{ height: '2rem' }}>
                    {/* Round refresh + map badges sit LEFT of the Change badge
                         (owner spec Nov 6 2026). The label and the chips share one
                         flex row so they always land on the same centre line —
                         absolute offsets drifted as soon as a chip changed height. */}
                    <div className="flex items-center justify-between gap-1" style={{ height: '1.5rem' }}>
                      <Label htmlFor="address" className="text-sm font-medium leading-none text-body">Address *</Label>
                      <div className="flex items-center gap-1 shrink-0">
                      <AddressActionBadges
                          patient={patient || { ...formData, id: formData.id }}
                          store={assignedStoreForBadges}
                          currentUser={currentUser} />
                        
                      {patient && !duplicateMode && onCreateDuplicate &&
                        <span
                          role="button"
                          tabIndex={0}
                          onClick={() => onCreateDuplicate(patient)}
                          onKeyDown={(e) => e.key === 'Enter' && onCreateDuplicate(patient)}
                          title="Open a new-patient form pre-filled from this patient so you can change the address"
                          className="cursor-pointer select-none" style={{ minHeight: 0, display: 'inline-flex' }}>
                        <span style={{ minHeight: 0 }} className="inline-flex items-center h-6 px-2 rounded-full text-xs font-medium bg-emerald-100 text-emerald-700 hover:bg-emerald-200 border border-emerald-300 transition-colors dark:bg-emerald-900/40 dark:text-emerald-300 dark:border-emerald-700 dark:hover:bg-emerald-900/70">
                          Change
                        </span>
                      </span>
                        }
                      </div>
                    </div>
                  </div>
                  <div className="col-span-4 pb-3" style={{ height: '2rem' }}>
                    <div className="flex items-center justify-between">
                      <Label htmlFor="unit_number" className="text-sm font-medium leading-none text-body">Unit #</Label>
                      <button
                        type="button"
                        disabled={!formData.unit_number || disableOtherFieldsDuringAddressLookup}
                        onClick={handleBuzzerOpen}
                        style={{ minHeight: 0 }}
                        className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium border transition-colors ${formData.unit_number && !disableOtherFieldsDuringAddressLookup ? 'bg-blue-100 text-blue-700 hover:bg-blue-200 border-blue-300 dark:bg-blue-900/40 dark:text-blue-300 dark:border-blue-700 dark:hover:bg-blue-900/60 cursor-pointer' : 'bg-slate-100 text-slate-400 border-slate-200 dark:bg-slate-800 dark:text-slate-500 dark:border-slate-700 cursor-not-allowed'}`}>
                        + Buzzer #
                      </button>
                    </div>
                  </div>
                  {/* Input row */}
                  <div className="col-span-8">
                    <GoogleAddressAutocomplete
                      ref={addressInputRef}
                      value={formData.address}
                      onChange={(value) => !isAddressLocked && setFormData((prev) => ({ ...prev, address: value }))}
                      onAddressSelect={handleAddressSelect}
                      onSearchStateChange={!isAddressLocked ? setIsAddressLookupActive : undefined}
                      cityCenter={cityCenter}
                      placeholder="Start typing address..."
                      className="h-10 md:h-9 text-sm"
                      disabled={isAddressLocked}
                      localSearch={searchLocalPatientAddresses} />
                  </div>
                  <div className="col-span-4">
                    <Input
                      ref={unitNumberRef}
                      id="unit_number"
                      disabled={disableOtherFieldsDuringAddressLookup}
                      value={formData.unit_number}
                      onChange={(e) => setFormData((prev) => ({ ...prev, unit_number: e.target.value }))}
                      className={`h-10 md:h-9 text-sm ${duplicateMode === 'duplicate' ? 'ring-2 ring-amber-400' : ''} text-body`} style={{ background: duplicateMode === 'duplicate' ? 'var(--bg-amber-50)' : 'var(--bg-white)', borderColor: 'rgba(148, 163, 184, 0.85)' }} />
                  </div>

                  {/* Buzzer portal dialog */}
                  {showBuzzerInput && buzzerAnchorRect && ReactDOM.createPortal(
                    <>
                      <div className="fixed inset-0 z-[10050]" onClick={() => setShowBuzzerInput(false)} />
                      <div
                        className="fixed z-[10051] bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl shadow-xl p-3 w-52"
                        style={{ top: buzzerAnchorRect.bottom + 6, left: Math.min(buzzerAnchorRect.left, window.innerWidth - 216) }}>
                        <p className="text-xs font-semibold text-slate-700 dark:text-slate-300 mb-2">Buzzer #</p>
                        <input
                          ref={buzzerInputRef}
                          type="text"
                          value={buzzerValue}
                          onChange={(e) => setBuzzerValue(e.target.value)}
                          onKeyDown={(e) => {if (e.key === 'Enter') handleBuzzerConfirm();if (e.key === 'Escape') setShowBuzzerInput(false);}}
                          placeholder="e.g. 223"
                          className="w-full border border-slate-300 dark:border-slate-600 rounded-md px-2 py-1.5 text-sm mb-2 outline-none focus:ring-2 focus:ring-blue-500" />
                        <div className="flex gap-2">
                          <button type="button" onClick={() => setShowBuzzerInput(false)} className="flex-1 text-xs py-1.5 rounded-md border border-slate-300 dark:border-slate-600 text-slate-600 dark:text-slate-400 hover:bg-slate-50 dark:bg-slate-800 dark:hover:bg-slate-800">Cancel</button>
                          <button type="button" onClick={handleBuzzerConfirm} className="flex-1 text-xs py-1.5 rounded-md bg-blue-600 text-white hover:bg-blue-700">OK</button>
                        </div>
                      </div>
                    </>,
                    document.body
                  )}
                </div>

                {/* Row 1: Full Name + Email (50/50) */}
                <div className="grid grid-cols-2 gap-2">
                  <div className="space-y-1">
                    <Label htmlFor="full_name" className="text-sm font-medium text-body">Name *</Label>
                    <Input
                      id="full_name"
                      value={formData.full_name}
                      disabled={disableOtherFieldsDuringAddressLookup}
                      onChange={(e) => setFormData((prev) => ({ ...prev, full_name: capitalizeName(e.target.value) }))}
                      required
                      className={`h-10 md:h-9 text-sm ${duplicateMode === 'duplicate' ? 'ring-2 ring-amber-400' : ''} text-body`} style={{ background: duplicateMode === 'duplicate' ? 'var(--bg-amber-50)' : 'var(--bg-white)', borderColor: 'rgba(148, 163, 184, 0.85)' }} />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="email" className="text-sm font-medium text-body">Email Address</Label>
                    <Input
                      id="email"
                      type="email"
                      value={formData.email || ''}
                      disabled={disableOtherFieldsDuringAddressLookup}
                      onChange={(e) => setFormData((prev) => ({ ...prev, email: e.target.value }))}
                      placeholder="Email address"
                      className="h-10 md:h-9 text-sm text-body bg-surface" style={{ borderColor: 'rgba(148, 163, 184, 0.85)' }} />
                  </div>
                </div>

                {/* Row 2: Phone + Alt. Phone (50/50) */}
                <div className="grid grid-cols-2 gap-2">
                  <div className={`space-y-1 ${duplicateMode === 'duplicate' ? 'ring-2 ring-amber-400 rounded p-1' : ''}`}>
                    <div className="flex items-center justify-between gap-1" style={{ height: '1.5rem' }}>
                      <Label htmlFor="phone" className="text-sm font-medium text-body">Pr Phone</Label>
                      <TextBadge patient={patient || { ...formData, id: formData.id }} which="primary" disabled={disableOtherFieldsDuringAddressLookup} />
                    </div>
                    <PhoneInput
                      id="phone"
                      value={formData.phone}
                      disabled={disableOtherFieldsDuringAddressLookup}
                      onChange={(value) => setFormData((prev) => ({ ...prev, phone: value }))}
                      placeholder="Phone number"
                      className="h-10 md:h-9 text-sm"
                      style={{ background: duplicateMode === 'duplicate' ? 'var(--bg-amber-50)' : 'var(--bg-white)' }} />
                  </div>
                  <div className={`space-y-1 ${duplicateMode === 'duplicate' ? 'ring-2 ring-amber-400 rounded p-1' : ''}`}>
                    <div className="flex items-center justify-between gap-1" style={{ height: '1.5rem' }}>
                      <Label htmlFor="phone_secondary" className="text-sm font-medium text-body">Alt Phone</Label>
                      <TextBadge patient={patient || { ...formData, id: formData.id }} which="secondary" disabled={disableOtherFieldsDuringAddressLookup} />
                    </div>
                    <PhoneInput
                      id="phone_secondary"
                      value={formData.phone_secondary}
                      disabled={disableOtherFieldsDuringAddressLookup}
                      onChange={(value) => setFormData((prev) => ({ ...prev, phone_secondary: value }))}
                      placeholder="Alt. phone"
                      className="h-10 md:h-9 text-sm"
                      style={{ background: duplicateMode === 'duplicate' ? 'var(--bg-amber-50)' : 'var(--bg-white)' }} />
                  </div>
                </div>

                <div className="grid grid-cols-12 gap-2">
                  <div className="col-span-6 space-y-1">
                    <Label htmlFor="time_window_start" className="text-sm font-medium text-body">Deliver After</Label>
                    <div className="relative">
                      <Input
                        id="time_window_start"
                        type="time"
                        value={formData.time_window_start}
                        onChange={(e) => setFormData((prev) => ({ ...prev, time_window_start: e.target.value }))}
                        onClick={(e) => { try { e.currentTarget.showPicker?.(); } catch (_) {} }}
                        disabled={!formData.store_id || disableOtherFieldsDuringAddressLookup}
                        className="!h-11 text-sm text-body bg-surface time-no-indicator" style={{ borderColor: 'rgba(148, 163, 184, 0.85)' }} />
                      {formData.time_window_start &&
                      <button
                        type="button"
                        title="Clear time"
                        aria-label="Clear Deliver After"
                        onClick={() => setFormData((prev) => ({ ...prev, time_window_start: '' }))}
                        className="absolute right-1 top-1/2 -translate-y-1/2 p-0.5 rounded hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-500 dark:text-slate-400">
                          <X className="w-3.5 h-3.5" />
                        </button>}
                    </div>
                  </div>

                  <div className="col-span-6 space-y-1">
                    <Label htmlFor="time_window_end" className="text-sm font-medium text-body">Deliver Before</Label>
                    <div className="relative">
                      <Input
                        id="time_window_end"
                        type="time"
                        value={formData.time_window_end}
                        onChange={(e) => setFormData((prev) => ({ ...prev, time_window_end: e.target.value }))}
                        onClick={(e) => { try { e.currentTarget.showPicker?.(); } catch (_) {} }}
                        disabled={!formData.store_id || disableOtherFieldsDuringAddressLookup}
                        className="!h-11 text-sm text-body bg-surface time-no-indicator" style={{ borderColor: 'rgba(148, 163, 184, 0.85)' }} />
                      {formData.time_window_end &&
                      <button
                        type="button"
                        title="Clear time"
                        aria-label="Clear Deliver Before"
                        onClick={() => setFormData((prev) => ({ ...prev, time_window_end: '' }))}
                        className="absolute right-1 top-1/2 -translate-y-1/2 p-0.5 rounded hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-500 dark:text-slate-400">
                          <X className="w-3.5 h-3.5" />
                        </button>}
                    </div>
                  </div>
                </div>
              </div>

              {/* Container 4: Patient Notes + Care Pro's */}
              <div className="px-1 py-1 rounded-[10px]" style={{ background: 'var(--bg-slate-100)', opacity: !formData.store_id || disableOtherFieldsDuringAddressLookup ? '0.5' : '1', pointerEvents: !formData.store_id || disableOtherFieldsDuringAddressLookup ? 'none' : 'auto' }}>
                <div className="px-2 py-2 space-y-1">
                  <div className="flex items-start justify-between">
                    <Label htmlFor="notes" className="text-sm font-medium pt-1 text-body">Patient Notes</Label>
                    {formData.care_pros ?
                    <div className="flex items-center justify-between gap-3 w-2/5 pl-2">
                        <Label htmlFor="cp_name" className="text-sm font-medium text-body">CP Name</Label>
                        <div className="flex items-center space-x-2">
                          <Checkbox
                          id="care_pros"
                          checked={formData.care_pros}
                          disabled={disableOtherFieldsDuringAddressLookup}
                          onCheckedChange={(checked) => setFormData((prev) => ({ ...prev, care_pros: checked }))} />
                          <Label htmlFor="care_pros" className="text-sm font-medium text-body">
                            Care Pro's
                          </Label>
                        </div>
                      </div> :

                    <div className="flex items-center space-x-2">
                        <Checkbox
                        id="care_pros"
                        checked={formData.care_pros}
                        disabled={disableOtherFieldsDuringAddressLookup}
                        onCheckedChange={(checked) => setFormData((prev) => ({ ...prev, care_pros: checked }))} />
                        <Label htmlFor="care_pros" className="text-sm font-medium text-body">
                          Care Pro's
                        </Label>
                      </div>
                    }
                  </div>
                  {/* OWNER SPEC (Nov 8 2026): the CP fields sit BESIDE the notes (the
                      narrower notes width is fine). What must not happen is dead space
                      under the notes: the row stretches and the textarea fills the full
                      row height, so it grows when the CP column appears. */}
                  <div className={formData.care_pros ? "grid grid-cols-5 gap-2 items-stretch" : "grid grid-cols-1"}>
                    <div className={formData.care_pros ? "col-span-3 flex" : "col-span-1 flex"}>
                      <Textarea
                        id="notes"
                        value={formData.notes}
                        disabled={disableOtherFieldsDuringAddressLookup}
                        onChange={(e) => setFormData((prev) => ({ ...prev, notes: e.target.value }))}
                        placeholder="Special delivery instructions, preferences, etc."
                        className="h-full min-h-[96px] md:min-h-[128px] text-sm resize-none text-body bg-surface" style={{ borderColor: 'rgba(148, 163, 184, 0.85)' }} />
                    </div>
                    {formData.care_pros &&
                    <div className="col-span-2 space-y-2">
                        <Input
                        id="cp_name"
                        value={formData.cp_name}
                        disabled={disableOtherFieldsDuringAddressLookup}
                        onChange={(e) => setFormData((prev) => ({ ...prev, cp_name: e.target.value }))}
                        placeholder="Care Pro name"
                        className="h-9 text-sm text-body bg-surface" style={{ borderColor: 'rgba(148, 163, 184, 0.85)' }} />
                        <div className="space-y-0.5">
                          <Label htmlFor="cp_envelopes" className="text-xs font-medium text-body">CP Envelopes</Label>
                          <Input
                          id="cp_envelopes"
                          type="number"
                          min="0"
                          value={formData.cp_envelopes}
                          disabled={disableOtherFieldsDuringAddressLookup}
                          onChange={(e) => setFormData((prev) => ({ ...prev, cp_envelopes: Number(e.target.value) }))}
                          placeholder="0"
                          className="h-9 text-sm text-body bg-surface" style={{ borderColor: 'rgba(148, 163, 184, 0.85)' }} />
                        </div>
                      </div>
                    }
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2" style={{ opacity: !formData.store_id || disableOtherFieldsDuringAddressLookup ? '0.5' : '1', pointerEvents: !formData.store_id || disableOtherFieldsDuringAddressLookup ? 'none' : 'auto' }}>
                    <div className="px-3 py-2 rounded-[10px]" style={{ background: 'var(--bg-slate-200)' }}>
                      <div className="border-b pb-2 mb-3" style={{ borderColor: 'rgba(148, 163, 184, 0.85)' }}>
                        <h3 className="text-sm font-semibold text-body">Delivery Preferences</h3>
                      </div>

                  <div className="flex-1 flex flex-col justify-evenly gap-2">
                    <CheckboxField
                      id="mailbox_ok"
                      label="Mailbox OK"
                      checked={formData.mailbox_ok}
                      disabled={disableOtherFieldsDuringAddressLookup}
                      onChange={(checked) => setFormData((prev) => ({ ...prev, mailbox_ok: checked }))} />

                  <CheckboxField
                      id="ring_bell"
                      label="Ring Bell"
                      checked={formData.ring_bell}
                      disabled={disableOtherFieldsDuringAddressLookup}
                      onChange={(checked) => setFormData((prev) => ({ ...prev, ring_bell: checked }))} />

                  <CheckboxField
                      id="back_door"
                      label="Back Door"
                      checked={formData.back_door}
                      disabled={disableOtherFieldsDuringAddressLookup}
                      onChange={(checked) => setFormData((prev) => ({ ...prev, back_door: checked }))} />

                  <CheckboxField
                      id="call_upon_arrival"
                      label="Call Upon Arrival"
                      checked={formData.call_upon_arrival}
                      disabled={disableOtherFieldsDuringAddressLookup}
                      onChange={(checked) => setFormData((prev) => ({ ...prev, call_upon_arrival: checked }))} />

                    <CheckboxField
                      id="dont_ring_bell"
                      label="DON'T Ring Bell"
                      checked={formData.dont_ring_bell}
                      disabled={disableOtherFieldsDuringAddressLookup}
                      onChange={(checked) => setFormData((prev) => ({ ...prev, dont_ring_bell: checked }))} />
                  </div>
                </div>

                <div className="px-3 py-2 rounded-[10px] relative" style={{ background: 'var(--bg-slate-200)' }}>
                  <div className="border-b pb-2" style={{ borderColor: 'rgba(148, 163, 184, 0.85)' }}>
                        <div className="flex items-center space-x-2">
                          <Checkbox
                        id="recurring"
                        checked={isRecurring}
                        disabled={disableOtherFieldsDuringAddressLookup}
                        onCheckedChange={handleRecurringChange} />
                          <Label htmlFor="recurring" className="text-sm font-medium text-body">
                            Recurring
                          </Label>
                        </div>
                      </div>

                      <RadioGroup
                    className="flex-1 flex flex-col justify-evenly gap-2"
                    value={frequency}
                    onValueChange={setFrequency}
                    disabled={!isRecurring || disableOtherFieldsDuringAddressLookup}>

                        <div className="flex items-center space-x-2">
                          <RadioGroupItem value="daily" id="daily" disabled={!isRecurring} />
                          <Label htmlFor="daily" className="text-sm" style={{ color: !isRecurring ? 'var(--text-slate-400)' : 'var(--text-slate-900)' }}>
                            Daily
                          </Label>
                        </div>
                        <div className="flex items-center space-x-2">
                          <RadioGroupItem
                        value="weekly"
                        id="weekly"
                        disabled={!isRecurring}
                        onClick={(e) => {
                          if (isRecurring) {
                            e.preventDefault();
                            handleWeeklyClick();
                          }
                        }} />
                          <Label
                        htmlFor="weekly"
                        className="text-sm cursor-pointer"
                        style={{ color: !isRecurring ? 'var(--text-slate-400)' : 'var(--text-slate-900)' }}
                        onClick={(e) => {
                          if (isRecurring) {
                            e.preventDefault();
                            handleWeeklyClick();
                          }
                        }}>
                            {getWeeklyLabel()}
                          </Label>
                        </div>
                        <div className="flex items-center space-x-2">
                          <RadioGroupItem
                        value="bi-weekly"
                        id="bi-weekly"
                        disabled={!isRecurring}
                        onClick={(e) => {
                          if (isRecurring) {
                            e.preventDefault();
                            handleBiWeeklyClick();
                          }
                        }} />
                          <Label
                        htmlFor="bi-weekly"
                        className="text-sm cursor-pointer"
                        style={{ color: !isRecurring ? 'var(--text-slate-400)' : 'var(--text-slate-900)' }}
                        onClick={(e) => {
                          if (isRecurring) {
                            e.preventDefault();
                            handleBiWeeklyClick();
                          }
                        }}>
                            {getBiWeeklyLabel()}
                          </Label>
                        </div>
                        <div className="flex items-center space-x-2">
                          <RadioGroupItem
                        value="weekly-x4"
                        id="weekly-x4"
                        disabled={!isRecurring}
                        onClick={(e) => {
                          if (isRecurring) {
                            e.preventDefault();
                            handleWeeklyX4Click();
                          }
                        }} />
                          <Label
                        htmlFor="weekly-x4"
                        className="text-sm cursor-pointer"
                        style={{ color: !isRecurring ? 'var(--text-slate-400)' : 'var(--text-slate-900)' }}
                        onClick={(e) => {
                          if (isRecurring) {
                            e.preventDefault();
                            handleWeeklyX4Click();
                          }
                        }}>
                            {getWeeklyX4Label()}
                          </Label>
                        </div>
                        <div className="flex items-center space-x-2">
                          <RadioGroupItem value="monthly" id="monthly" disabled={!isRecurring} />
                          <Label htmlFor="monthly" className="text-sm" style={{ color: !isRecurring ? 'var(--text-slate-400)' : 'var(--text-slate-900)' }}>
                            Monthly
                          </Label>
                        </div>
                        <div className="flex items-center space-x-2">
                          <RadioGroupItem value="bi-monthly" id="bi-monthly" disabled={!isRecurring} />
                          <Label htmlFor="bi-monthly" className="text-sm" style={{ color: !isRecurring ? 'var(--text-slate-400)' : 'var(--text-slate-900)' }}>
                            Bi-Monthly
                          </Label>
                        </div>
                      </RadioGroup>

                  {showWeeklyDays && isRecurring && (frequency === 'weekly' || frequency === 'bi-weekly' || frequency === 'weekly-x4') &&
                  <div className="absolute left-0 top-[-120px] w-full border-2 border-emerald-400 rounded-lg p-4 shadow-xl z-20 text-body bg-surface">
                      <p className="text-sm font-semibold mb-3 text-body">Select Days:</p>
                      <div className="space-y-2">
                        {['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((day) =>
                      <div key={day} className="flex items-center space-x-2">
                            <Checkbox
                          id={`day-${day}`}
                          checked={weeklyDays.includes(day)}
                          onCheckedChange={() => handleWeeklyDayToggle(day)} />

                            <Label htmlFor={`day-${day}`} className="text-sm capitalize cursor-pointer text-body">
                              {day.charAt(0).toUpperCase() + day.slice(1)}
                            </Label>
                          </div>
                      )}
                      </div>
                      <Button
                      type="button"
                      onClick={handleWeeklyDaysDone}
                      size="sm"
                      className="w-full mt-3 bg-emerald-600 hover:bg-emerald-700 text-white">

                        Done
                      </Button>
                    </div>
                  }
                </div>
              </div>

              </>
              ) : (
              <>
              {/* AppOwner Only: GPS & Distance Section */}
              {(isAppOwner(currentUser) || forceAppOwnerView) &&
              <div className="px-2 rounded-[10px] py-2 border-2 space-y-1" style={{ borderColor: 'rgba(148, 163, 184, 0.85)', background: 'var(--bg-slate-200)' }}>
                  <div className="flex items-center gap-2 mb-1">
                    <Label className="text-xs font-semibold uppercase text-body-2">App Owner Controls</Label>
                  </div>
                  <div className="flex flex-wrap gap-2 items-start">
                    <div className="shrink-0 w-[80px] space-y-1">
                        <Label htmlFor="patient_id_appowner" className="text-sm font-medium text-body">PID</Label>
                      <Input
                      id="patient_id_appowner"
                      value={formData.patient_id}
                      disabled={disableOtherFieldsDuringAddressLookup}
                      onChange={(e) => setFormData((prev) => ({ ...prev, patient_id: e.target.value.trim() }))}
                      placeholder="5-chr"
                      className="h-10 md:h-9 text-sm text-body bg-surface" style={{ borderColor: 'rgba(148, 163, 184, 0.85)' }}
                      maxLength={5} />
                    </div>
                    <div className="shrink-0 w-[132px] space-y-1">
                      <Label htmlFor="latitude" className="text-sm font-medium text-body">Latitude</Label>
                      <Input
                      id="latitude"
                      type="number"
                      disabled={disableOtherFieldsDuringAddressLookup}
                      step="any"
                      value={Number.isFinite(formData.latitude) ? formData.latitude : ''}
                      onChange={(e) => setFormData((prev) => ({ ...prev, latitude: toFiniteNumber(e.target.value) }))}
                      placeholder="GPS Lat"
                      className="h-10 md:h-9 text-sm [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none text-body bg-surface" style={{ borderColor: 'rgba(148, 163, 184, 0.85)' }} />
                    </div>
                    <div className="shrink-0 w-[124px] space-y-1">
                      <Label htmlFor="longitude" className="text-sm font-medium text-body">Longitude</Label>
                      <Input
                      id="longitude"
                      type="number"
                      disabled={disableOtherFieldsDuringAddressLookup}
                      step="any"
                      value={Number.isFinite(formData.longitude) ? formData.longitude : ''}
                      onChange={(e) => setFormData((prev) => ({ ...prev, longitude: toFiniteNumber(e.target.value) }))}
                      placeholder="GPS Lon"
                      className="h-10 md:h-9 text-sm [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none text-body bg-surface" style={{ borderColor: 'rgba(148, 163, 184, 0.85)' }} />
                    </div>
                    <div className="shrink-0 w-[68px] space-y-1">
                      <Label htmlFor="distance" className="text-sm font-medium text-body">Dist</Label>
                      <Input
                      id="distance"
                      type="number"
                      disabled={disableOtherFieldsDuringAddressLookup}
                      step="0.01"
                      value={Number.isFinite(formData.distance_from_store) ? formData.distance_from_store : ''}
                      onChange={(e) => setFormData((prev) => ({ ...prev, distance_from_store: toFiniteNumber(e.target.value) }))}
                      placeholder="km"
                      className="h-10 md:h-9 text-sm [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none text-body bg-surface" style={{ borderColor: 'rgba(148, 163, 184, 0.85)' }} />
                    </div>
                    {patient?.id &&
                    <div className="shrink-0 w-[220px] min-w-0 space-y-1">
                      <Label className="text-xs font-medium text-soft">System Record ID</Label>
                      <div
                      className="flex items-center rounded-md text-xs font-mono select-all cursor-text overflow-x-auto !h-11 px-2 text-soft bg-surface" style={{ borderColor: 'rgba(148, 163, 184, 0.85)', border: '1px solid var(--border-slate-300)' }}>
                        {patient.id}
                      </div>
                    </div>}
                    {patient?.id &&
                    <div className="shrink-0 w-[118px] space-y-1">
                      <Label htmlFor="last_delivery_date" className="text-xs font-medium text-soft">Last Delivery Date</Label>
                      <Input
                      id="last_delivery_date"
                      type="date"
                      value={formData.last_delivery_date || ""}
                      onChange={(e) => setFormData((prev) => ({ ...prev, last_delivery_date: e.target.value }))}
                      className="!h-11 text-xs text-body bg-surface date-icon-right" style={{ borderColor: 'rgba(148, 163, 184, 0.85)' }} />
                    </div>}
                </div>
              </div>
              }

              {/* Desktop rows (owner spec Nov 12 2026): three columns instead of
                  two stacked blocks — Store/Status | Deliver after/before | Patient
                  Notes on the first row, then Patient info | Delivery Preferences |
                  Recurring. Phones keep the single-column stack. */}
              <div className="grid grid-cols-1 lg:grid-cols-10 gap-2 items-stretch">
              {/* Container 1: Store/Status */}
              <div className="lg:col-span-2 px-2 py-2 rounded-[10px] space-y-2" style={{ background: 'var(--bg-slate-100)' }}>
                <div className="grid grid-cols-2 lg:grid-cols-1 gap-2">
                  <div className="col-span-1 space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <Label htmlFor="store_id" className="text-sm font-medium text-body">Store *</Label>
                      <StoreDistanceBadges
                        distanceKm={formData.distance_from_store}
                        patient={patient || { ...formData, id: formData.id }}
                        store={assignedStoreForBadges}
                        currentUser={currentUser}
                        disabled={disableOtherFieldsDuringAddressLookup}
                        onDistanceUpdated={(km) => setFormData((prev) => ({ ...prev, distance_from_store: km }))} />
                    </div>
                    <Select
                      value={formData.store_id}
                      onValueChange={(value) => { storeManuallyPickedRef.current = true; setFormData((prev) => ({ ...prev, store_id: value })); }}
                      disabled={isStoreDisabled || disableOtherFieldsDuringAddressLookup}>
                      <SelectTrigger ref={storeSelectRef} className="!h-11 text-sm text-body bg-surface" style={{ borderColor: 'rgba(148, 163, 184, 0.85)' }}>
                        <SelectValue placeholder="Select store..." />
                      </SelectTrigger>
                      <SelectContent className="max-h-[300px] overflow-y-auto z-[99999] text-body bg-surface border-surface">
                        {availableStores.map((store) =>
                        <SelectItem key={store.id} value={store.id}>
                            {store.name}
                          </SelectItem>
                        )}
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="col-span-1 space-y-1">
                    <Label htmlFor="status" className="text-sm font-medium text-body">Status</Label>
                    <Select
                      value={formData.status}
                      onValueChange={(value) => setFormData((prev) => ({ ...prev, status: value }))}
                      disabled={!formData.store_id || disableOtherFieldsDuringAddressLookup}>
                      <SelectTrigger className="!h-11 text-sm text-body bg-surface" style={{ borderColor: 'rgba(148, 163, 184, 0.85)' }}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent className="max-h-[200px] overflow-y-auto z-[99999] text-body bg-surface border-surface">
                        <SelectItem value="active">Active</SelectItem>
                        <SelectItem value="inactive">Inactive</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                </div>
              </div>

              {/* Container 2: Time windows (middle column of row A) */}
              <div className="lg:col-span-2 px-2 py-2 rounded-[10px] space-y-2" style={{ background: 'var(--bg-slate-100)', opacity: !formData.store_id || disableOtherFieldsDuringAddressLookup ? '0.5' : '1', pointerEvents: !formData.store_id || disableOtherFieldsDuringAddressLookup ? 'none' : 'auto' }}>
                <div className="grid grid-cols-2 lg:grid-cols-1 gap-2">
                  <div className="col-span-1 space-y-1">
                    <Label htmlFor="time_window_start" className="text-sm font-medium text-body">Deliver After</Label>
                    <div className="relative">
                      <Input
                        id="time_window_start"
                        type="time"
                        value={formData.time_window_start}
                        onChange={(e) => setFormData((prev) => ({ ...prev, time_window_start: e.target.value }))}
                        onClick={(e) => { try { e.currentTarget.showPicker?.(); } catch (_) {} }}
                        disabled={!formData.store_id || disableOtherFieldsDuringAddressLookup}
                        className="!h-11 text-sm text-body bg-surface time-no-indicator" style={{ borderColor: 'rgba(148, 163, 184, 0.85)' }} />
                      {formData.time_window_start &&
                      <button
                        type="button"
                        title="Clear time"
                        aria-label="Clear Deliver After"
                        onClick={() => setFormData((prev) => ({ ...prev, time_window_start: '' }))}
                        className="absolute right-1 top-1/2 -translate-y-1/2 p-0.5 rounded hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-500 dark:text-slate-400">
                          <X className="w-3.5 h-3.5" />
                        </button>}
                    </div>
                  </div>

                  <div className="col-span-1 space-y-1">
                    <Label htmlFor="time_window_end" className="text-sm font-medium text-body">Deliver Before</Label>
                    <div className="relative">
                      <Input
                        id="time_window_end"
                        type="time"
                        value={formData.time_window_end}
                        onChange={(e) => setFormData((prev) => ({ ...prev, time_window_end: e.target.value }))}
                        onClick={(e) => { try { e.currentTarget.showPicker?.(); } catch (_) {} }}
                        disabled={!formData.store_id || disableOtherFieldsDuringAddressLookup}
                        className="!h-11 text-sm text-body bg-surface time-no-indicator" style={{ borderColor: 'rgba(148, 163, 184, 0.85)' }} />
                      {formData.time_window_end &&
                      <button
                        type="button"
                        title="Clear time"
                        aria-label="Clear Deliver Before"
                        onClick={() => setFormData((prev) => ({ ...prev, time_window_end: '' }))}
                        className="absolute right-1 top-1/2 -translate-y-1/2 p-0.5 rounded hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-500 dark:text-slate-400">
                          <X className="w-3.5 h-3.5" />
                        </button>}
                    </div>
                  </div>
                </div>
              </div>

              {/* Container 4: Patient Notes (third column of row A) */}
              <div className="lg:col-span-6 px-1 py-1 rounded-[10px] flex flex-col" style={{ background: 'var(--bg-slate-100)', opacity: !formData.store_id || disableOtherFieldsDuringAddressLookup ? '0.5' : '1', pointerEvents: !formData.store_id || disableOtherFieldsDuringAddressLookup ? 'none' : 'auto' }}>
                <div className="px-2 py-2 space-y-1 flex-1 flex flex-col min-h-0">
                  <div className="flex items-start justify-between">
                    <Label htmlFor="notes" className="text-sm font-medium pt-1 text-body">Patient Notes</Label>
                    {formData.care_pros ?
                    <div className="flex items-center justify-between gap-3 w-2/5 pl-2">
                        <Label htmlFor="cp_name" className="text-sm font-medium text-body">CP Name</Label>
                        <div className="flex items-center space-x-2">
                          <Checkbox
                          id="care_pros"
                          checked={formData.care_pros}
                          disabled={disableOtherFieldsDuringAddressLookup}
                          onCheckedChange={(checked) => setFormData((prev) => ({ ...prev, care_pros: checked }))} />
                          <Label htmlFor="care_pros" className="text-sm font-medium text-body">
                            Care Pro's
                          </Label>
                        </div>
                      </div> :

                    <div className="flex items-center space-x-2">
                        <Checkbox
                        id="care_pros"
                        checked={formData.care_pros}
                        disabled={disableOtherFieldsDuringAddressLookup}
                        onCheckedChange={(checked) => setFormData((prev) => ({ ...prev, care_pros: checked }))} />
                        <Label htmlFor="care_pros" className="text-sm font-medium text-body">
                          Care Pro's
                        </Label>
                      </div>
                    }
                  </div>
                  {/* OWNER SPEC (Nov 8 2026): the CP fields sit BESIDE the notes (the
                      narrower notes width is fine). What must not happen is dead space
                      under the notes: the row stretches and the textarea fills the full
                      row height, so it grows when the CP column appears. */}
                  <div className={formData.care_pros ? "grid grid-cols-5 gap-2 items-stretch flex-1 min-h-0" : "grid grid-cols-1 flex-1 min-h-0"}>
                    <div className={formData.care_pros ? "col-span-3 flex" : "col-span-1 flex"}>
                      <Textarea
                        id="notes"
                        value={formData.notes}
                        disabled={disableOtherFieldsDuringAddressLookup}
                        onChange={(e) => setFormData((prev) => ({ ...prev, notes: e.target.value }))}
                        placeholder="Special delivery instructions, preferences, etc."
                        className="h-full min-h-[64px] text-sm resize-none text-body bg-surface" style={{ borderColor: 'rgba(148, 163, 184, 0.85)' }} />
                    </div>
                    {formData.care_pros &&
                    <div className="col-span-2 space-y-2">
                        <Input
                        id="cp_name"
                        value={formData.cp_name}
                        disabled={disableOtherFieldsDuringAddressLookup}
                        onChange={(e) => setFormData((prev) => ({ ...prev, cp_name: e.target.value }))}
                        placeholder="Care Pro name"
                        className="h-9 text-sm text-body bg-surface" style={{ borderColor: 'rgba(148, 163, 184, 0.85)' }} />
                        <div className="space-y-0.5">
                          <Label htmlFor="cp_envelopes" className="text-xs font-medium text-body">CP Envelopes</Label>
                          <Input
                          id="cp_envelopes"
                          type="number"
                          min="0"
                          value={formData.cp_envelopes}
                          disabled={disableOtherFieldsDuringAddressLookup}
                          onChange={(e) => setFormData((prev) => ({ ...prev, cp_envelopes: Number(e.target.value) }))}
                          placeholder="0"
                          className="h-9 text-sm text-body bg-surface" style={{ borderColor: 'rgba(148, 163, 184, 0.85)' }} />
                        </div>
                      </div>
                    }
                  </div>
                </div>
              </div>

              </div>

              {/* Row B: patient info on the left, preferences + recurring beside it */}
              <div className="grid grid-cols-1 lg:grid-cols-10 gap-2 items-stretch">
              {/* Container 3: patient info (address, unit, name, phones) */}
              <div className="lg:col-span-6 rounded-[10px] space-y-2 pr-2 pb-2 pl-2 pt-2" style={{ background: 'var(--bg-slate-100)', opacity: !formData.store_id ? '0.5' : '1', pointerEvents: !formData.store_id ? 'none' : 'auto' }}>
                <div className="grid grid-cols-12 gap-x-2 gap-y-0">
                  {/* Label row — + New Address is absolute so it adds zero height */}
                  <div className="col-span-8 pb-3" style={{ height: '2rem' }}>
                    {/* Round refresh + map badges sit LEFT of the Change badge
                         (owner spec Nov 6 2026). The label and the chips share one
                         flex row so they always land on the same centre line —
                         absolute offsets drifted as soon as a chip changed height. */}
                    <div className="flex items-center justify-between gap-1" style={{ height: '1.5rem' }}>
                      <Label htmlFor="address" className="text-sm font-medium leading-none text-body">Address *</Label>
                      <div className="flex items-center gap-1 shrink-0">
                      <AddressActionBadges
                          patient={patient || { ...formData, id: formData.id }}
                          store={assignedStoreForBadges}
                          currentUser={currentUser} />
                        
                      {patient && !duplicateMode && onCreateDuplicate &&
                        <span
                          role="button"
                          tabIndex={0}
                          onClick={() => onCreateDuplicate(patient)}
                          onKeyDown={(e) => e.key === 'Enter' && onCreateDuplicate(patient)}
                          title="Open a new-patient form pre-filled from this patient so you can change the address"
                          className="cursor-pointer select-none" style={{ minHeight: 0, display: 'inline-flex' }}>
                        <span style={{ minHeight: 0 }} className="inline-flex items-center h-6 px-2 rounded-full text-xs font-medium bg-emerald-100 text-emerald-700 hover:bg-emerald-200 border border-emerald-300 transition-colors dark:bg-emerald-900/40 dark:text-emerald-300 dark:border-emerald-700 dark:hover:bg-emerald-900/70">
                          Change
                        </span>
                      </span>
                        }
                      </div>
                    </div>
                  </div>
                  <div className="col-span-4 pb-3" style={{ height: '2rem' }}>
                    <div className="flex items-center justify-between">
                      <Label htmlFor="unit_number" className="text-sm font-medium leading-none text-body">Unit #</Label>
                      <button
                        type="button"
                        disabled={!formData.unit_number || disableOtherFieldsDuringAddressLookup}
                        onClick={handleBuzzerOpen}
                        title="Add a buzzer code to the address"
                        style={{ minHeight: 0, display: 'inline-flex' }}
                        className={`inline-flex items-center h-6 px-2 rounded-full text-xs font-medium border transition-colors ${formData.unit_number && !disableOtherFieldsDuringAddressLookup ? 'bg-blue-100 text-blue-700 hover:bg-blue-200 border-blue-300 dark:bg-blue-900/40 dark:text-blue-300 dark:border-blue-700 dark:hover:bg-blue-900/60 cursor-pointer' : 'bg-slate-100 text-slate-400 border-slate-200 dark:bg-slate-800 dark:text-slate-500 dark:border-slate-700 cursor-not-allowed'}`}>
                        + Buzzer #
                      </button>
                    </div>
                  </div>
                  {/* Input row */}
                  <div className="col-span-8">
                    <GoogleAddressAutocomplete
                      ref={addressInputRef}
                      value={formData.address}
                      onChange={(value) => !isAddressLocked && setFormData((prev) => ({ ...prev, address: value }))}
                      onAddressSelect={handleAddressSelect}
                      onSearchStateChange={!isAddressLocked ? setIsAddressLookupActive : undefined}
                      cityCenter={cityCenter}
                      placeholder="Start typing address..."
                      className="h-10 md:h-9 text-sm"
                      disabled={isAddressLocked}
                      localSearch={searchLocalPatientAddresses} />
                  </div>
                  <div className="col-span-4">
                    <Input
                      ref={unitNumberRef}
                      id="unit_number"
                      disabled={disableOtherFieldsDuringAddressLookup}
                      value={formData.unit_number}
                      onChange={(e) => setFormData((prev) => ({ ...prev, unit_number: e.target.value }))}
                      className={`h-10 md:h-9 text-sm ${duplicateMode === 'duplicate' ? 'ring-2 ring-amber-400' : ''} text-body`} style={{ background: duplicateMode === 'duplicate' ? 'var(--bg-amber-50)' : 'var(--bg-white)', borderColor: 'rgba(148, 163, 184, 0.85)' }} />
                  </div>

                  {/* Buzzer portal dialog */}
                  {showBuzzerInput && buzzerAnchorRect && ReactDOM.createPortal(
                    <>
                      <div className="fixed inset-0 z-[10050]" onClick={() => setShowBuzzerInput(false)} />
                      <div
                        className="fixed z-[10051] bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl shadow-xl p-3 w-52"
                        style={{ top: buzzerAnchorRect.bottom + 6, left: Math.min(buzzerAnchorRect.left, window.innerWidth - 216) }}>
                        <p className="text-xs font-semibold text-slate-700 dark:text-slate-300 mb-2">Buzzer #</p>
                        <input
                          ref={buzzerInputRef}
                          type="text"
                          value={buzzerValue}
                          onChange={(e) => setBuzzerValue(e.target.value)}
                          onKeyDown={(e) => {if (e.key === 'Enter') handleBuzzerConfirm();if (e.key === 'Escape') setShowBuzzerInput(false);}}
                          placeholder="e.g. 223"
                          className="w-full border border-slate-300 dark:border-slate-600 rounded-md px-2 py-1.5 text-sm mb-2 outline-none focus:ring-2 focus:ring-blue-500" />
                        <div className="flex gap-2">
                          <button type="button" onClick={() => setShowBuzzerInput(false)} className="flex-1 text-xs py-1.5 rounded-md border border-slate-300 dark:border-slate-600 text-slate-600 dark:text-slate-400 hover:bg-slate-50 dark:bg-slate-800 dark:hover:bg-slate-800">Cancel</button>
                          <button type="button" onClick={handleBuzzerConfirm} className="flex-1 text-xs py-1.5 rounded-md bg-blue-600 text-white hover:bg-blue-700">OK</button>
                        </div>
                      </div>
                    </>,
                    document.body
                  )}
                </div>

                {/* Row 1: Full Name + Email (50/50) */}
                <div className="grid grid-cols-2 gap-2">
                  <div className="space-y-1">
                    <Label htmlFor="full_name" className="text-sm font-medium text-body">Name *</Label>
                    <Input
                      id="full_name"
                      value={formData.full_name}
                      disabled={disableOtherFieldsDuringAddressLookup}
                      onChange={(e) => setFormData((prev) => ({ ...prev, full_name: capitalizeName(e.target.value) }))}
                      required
                      className={`h-10 md:h-9 text-sm ${duplicateMode === 'duplicate' ? 'ring-2 ring-amber-400' : ''} text-body`} style={{ background: duplicateMode === 'duplicate' ? 'var(--bg-amber-50)' : 'var(--bg-white)', borderColor: 'rgba(148, 163, 184, 0.85)' }} />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="email" className="text-sm font-medium text-body">Email Address</Label>
                    <Input
                      id="email"
                      type="email"
                      value={formData.email || ''}
                      disabled={disableOtherFieldsDuringAddressLookup}
                      onChange={(e) => setFormData((prev) => ({ ...prev, email: e.target.value }))}
                      placeholder="Email address"
                      className="h-10 md:h-9 text-sm text-body bg-surface" style={{ borderColor: 'rgba(148, 163, 184, 0.85)' }} />
                  </div>
                </div>

                {/* Row 2: Phone + Alt. Phone (50/50) */}
                <div className="grid grid-cols-2 gap-2">
                  <div className={`space-y-1 ${duplicateMode === 'duplicate' ? 'ring-2 ring-amber-400 rounded p-1' : ''}`}>
                    <div className="flex items-center justify-between gap-1" style={{ height: '1.5rem' }}>
                      <Label htmlFor="phone" className="text-sm font-medium text-body">Pr Phone</Label>
                      <TextBadge patient={patient || { ...formData, id: formData.id }} which="primary" disabled={disableOtherFieldsDuringAddressLookup} />
                    </div>
                    <PhoneInput
                      id="phone"
                      value={formData.phone}
                      disabled={disableOtherFieldsDuringAddressLookup}
                      onChange={(value) => setFormData((prev) => ({ ...prev, phone: value }))}
                      placeholder="Phone number"
                      className="h-10 md:h-9 text-sm"
                      style={{ background: duplicateMode === 'duplicate' ? 'var(--bg-amber-50)' : 'var(--bg-white)' }} />
                  </div>
                  <div className={`space-y-1 ${duplicateMode === 'duplicate' ? 'ring-2 ring-amber-400 rounded p-1' : ''}`}>
                    <div className="flex items-center justify-between gap-1" style={{ height: '1.5rem' }}>
                      <Label htmlFor="phone_secondary" className="text-sm font-medium text-body">Alt Phone</Label>
                      <TextBadge patient={patient || { ...formData, id: formData.id }} which="secondary" disabled={disableOtherFieldsDuringAddressLookup} />
                    </div>
                    <PhoneInput
                      id="phone_secondary"
                      value={formData.phone_secondary}
                      disabled={disableOtherFieldsDuringAddressLookup}
                      onChange={(value) => setFormData((prev) => ({ ...prev, phone_secondary: value }))}
                      placeholder="Alt. phone"
                      className="h-10 md:h-9 text-sm"
                      style={{ background: duplicateMode === 'duplicate' ? 'var(--bg-amber-50)' : 'var(--bg-white)' }} />
                  </div>
                </div>
              </div>

              {/* Delivery Preferences + Recurring are direct children of the row
                  so each takes 2 of the 10 columns (owner spec Nov 12 2026). */}
              <div className="lg:col-span-2 px-3 py-2 rounded-[10px] flex flex-col h-full" style={{ background: 'var(--bg-slate-200)', opacity: !formData.store_id || disableOtherFieldsDuringAddressLookup ? '0.5' : '1', pointerEvents: !formData.store_id || disableOtherFieldsDuringAddressLookup ? 'none' : 'auto' }}>
                      <div className="border-b pb-2 mb-3" style={{ borderColor: 'rgba(148, 163, 184, 0.85)' }}>
                        <h3 className="text-sm font-semibold text-body">Delivery Preferences</h3>
                      </div>

                  <div className="flex-1 flex flex-col justify-evenly gap-2">
                    <CheckboxField
                      id="mailbox_ok"
                      label="Mailbox OK"
                      checked={formData.mailbox_ok}
                      disabled={disableOtherFieldsDuringAddressLookup}
                      onChange={(checked) => setFormData((prev) => ({ ...prev, mailbox_ok: checked }))} />

                  <CheckboxField
                      id="ring_bell"
                      label="Ring Bell"
                      checked={formData.ring_bell}
                      disabled={disableOtherFieldsDuringAddressLookup}
                      onChange={(checked) => setFormData((prev) => ({ ...prev, ring_bell: checked }))} />

                  <CheckboxField
                      id="back_door"
                      label="Back Door"
                      checked={formData.back_door}
                      disabled={disableOtherFieldsDuringAddressLookup}
                      onChange={(checked) => setFormData((prev) => ({ ...prev, back_door: checked }))} />

                  <CheckboxField
                      id="call_upon_arrival"
                      label="Call Upon Arrival"
                      checked={formData.call_upon_arrival}
                      disabled={disableOtherFieldsDuringAddressLookup}
                      onChange={(checked) => setFormData((prev) => ({ ...prev, call_upon_arrival: checked }))} />

                    <CheckboxField
                      id="dont_ring_bell"
                      label="DON'T Ring Bell"
                      checked={formData.dont_ring_bell}
                      disabled={disableOtherFieldsDuringAddressLookup}
                      onChange={(checked) => setFormData((prev) => ({ ...prev, dont_ring_bell: checked }))} />
                  </div>
                </div>

                <div className="lg:col-span-2 px-3 py-2 rounded-[10px] relative flex flex-col h-full" style={{ background: 'var(--bg-slate-200)', opacity: !formData.store_id || disableOtherFieldsDuringAddressLookup ? '0.5' : '1', pointerEvents: !formData.store_id || disableOtherFieldsDuringAddressLookup ? 'none' : 'auto' }}>
                  <div className="border-b pb-2" style={{ borderColor: 'rgba(148, 163, 184, 0.85)' }}>
                        <div className="flex items-center space-x-2">
                          <Checkbox
                        id="recurring"
                        checked={isRecurring}
                        disabled={disableOtherFieldsDuringAddressLookup}
                        onCheckedChange={handleRecurringChange} />
                          <Label htmlFor="recurring" className="text-sm font-medium text-body">
                            Recurring
                          </Label>
                        </div>
                      </div>

                      <RadioGroup
                    value={frequency}
                    onValueChange={setFrequency}
                    className="flex-1 flex flex-col justify-evenly gap-2"
                    disabled={!isRecurring || disableOtherFieldsDuringAddressLookup}>

                        <div className="flex items-center space-x-2">
                          <RadioGroupItem value="daily" id="daily" disabled={!isRecurring} />
                          <Label htmlFor="daily" className="text-sm" style={{ color: !isRecurring ? 'var(--text-slate-400)' : 'var(--text-slate-900)' }}>
                            Daily
                          </Label>
                        </div>
                        <div className="flex items-center space-x-2">
                          <RadioGroupItem
                        value="weekly"
                        id="weekly"
                        disabled={!isRecurring}
                        onClick={(e) => {
                          if (isRecurring) {
                            e.preventDefault();
                            handleWeeklyClick();
                          }
                        }} />
                          <Label
                        htmlFor="weekly"
                        className="text-sm cursor-pointer"
                        style={{ color: !isRecurring ? 'var(--text-slate-400)' : 'var(--text-slate-900)' }}
                        onClick={(e) => {
                          if (isRecurring) {
                            e.preventDefault();
                            handleWeeklyClick();
                          }
                        }}>
                            {getWeeklyLabel()}
                          </Label>
                        </div>
                        <div className="flex items-center space-x-2">
                          <RadioGroupItem
                        value="bi-weekly"
                        id="bi-weekly"
                        disabled={!isRecurring}
                        onClick={(e) => {
                          if (isRecurring) {
                            e.preventDefault();
                            handleBiWeeklyClick();
                          }
                        }} />
                          <Label
                        htmlFor="bi-weekly"
                        className="text-sm cursor-pointer"
                        style={{ color: !isRecurring ? 'var(--text-slate-400)' : 'var(--text-slate-900)' }}
                        onClick={(e) => {
                          if (isRecurring) {
                            e.preventDefault();
                            handleBiWeeklyClick();
                          }
                        }}>
                            {getBiWeeklyLabel()}
                          </Label>
                        </div>
                        <div className="flex items-center space-x-2">
                          <RadioGroupItem
                        value="weekly-x4"
                        id="weekly-x4"
                        disabled={!isRecurring}
                        onClick={(e) => {
                          if (isRecurring) {
                            e.preventDefault();
                            handleWeeklyX4Click();
                          }
                        }} />
                          <Label
                        htmlFor="weekly-x4"
                        className="text-sm cursor-pointer"
                        style={{ color: !isRecurring ? 'var(--text-slate-400)' : 'var(--text-slate-900)' }}
                        onClick={(e) => {
                          if (isRecurring) {
                            e.preventDefault();
                            handleWeeklyX4Click();
                          }
                        }}>
                            {getWeeklyX4Label()}
                          </Label>
                        </div>
                        <div className="flex items-center space-x-2">
                          <RadioGroupItem value="monthly" id="monthly" disabled={!isRecurring} />
                          <Label htmlFor="monthly" className="text-sm" style={{ color: !isRecurring ? 'var(--text-slate-400)' : 'var(--text-slate-900)' }}>
                            Monthly
                          </Label>
                        </div>
                        <div className="flex items-center space-x-2">
                          <RadioGroupItem value="bi-monthly" id="bi-monthly" disabled={!isRecurring} />
                          <Label htmlFor="bi-monthly" className="text-sm" style={{ color: !isRecurring ? 'var(--text-slate-400)' : 'var(--text-slate-900)' }}>
                            Bi-Monthly
                          </Label>
                        </div>
                      </RadioGroup>

                  {showWeeklyDays && isRecurring && (frequency === 'weekly' || frequency === 'bi-weekly' || frequency === 'weekly-x4') &&
                  <div className="absolute left-0 top-[-120px] w-full border-2 border-emerald-400 rounded-lg p-4 shadow-xl z-20 text-body bg-surface">
                      <p className="text-sm font-semibold mb-3 text-body">Select Days:</p>
                      <div className="space-y-2">
                        {['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((day) =>
                      <div key={day} className="flex items-center space-x-2">
                            <Checkbox
                          id={`day-${day}`}
                          checked={weeklyDays.includes(day)}
                          onCheckedChange={() => handleWeeklyDayToggle(day)} />

                            <Label htmlFor={`day-${day}`} className="text-sm capitalize cursor-pointer text-body">
                              {day.charAt(0).toUpperCase() + day.slice(1)}
                            </Label>
                          </div>
                      )}
                      </div>
                      <Button
                      type="button"
                      onClick={handleWeeklyDaysDone}
                      size="sm"
                      className="w-full mt-3 bg-emerald-600 hover:bg-emerald-700 text-white">

                        Done
                      </Button>
                    </div>
                  }
                </div>
              </div>

              </>
              )}
            </form>
          </CardContent>

          <CardFooter className="px-4 py-2 border-t flex items-center justify-end flex-shrink-0 border-surface" style={{ background: 'var(--bg-slate-50)' }}>
            <div className="flex gap-3">
              <Button type="button" variant="outline" onClick={onCancel} style={{ borderColor: 'rgba(148, 163, 184, 0.85)' }} className="text-body bg-surface">
                Cancel
              </Button>
              <Button type="button" onClick={handleSubmit} disabled={!isFormValid || isSavingPatient || disableOtherFieldsDuringAddressLookup} className="bg-emerald-600 hover:bg-emerald-700 gap-2 text-white">
                {isSavingPatient ? <Loader2 className="w-3 h-3 animate-spin" /> : <Save className="w-3 h-3" />}
                {returnPatientOnSave ? 'Save & Return' : duplicateMode === 'transfer' ? '+ Add Patient' : patient ? 'Update Patient' : 'Create Patient'}
              </Button>
            </div>
          </CardFooter>
        </Card>
      </motion.div>
    </div>);

  // OWNER REPORT (Nov 24 2026): on iOS the Add New Patient form opened BEHIND the
  // Add To Route form. DeliveryFormView portals its overlay to document.body at
  // z-[60000]; this form rendered inline, so its z-[65000] was trapped inside the
  // dashboard's stacking context and lost to the portal no matter how high it was.
  // Portaling to body puts both overlays at the same level, where 65000 wins.
  if (typeof document === 'undefined') return overlay;
  return ReactDOM.createPortal(overlay, document.body);

}