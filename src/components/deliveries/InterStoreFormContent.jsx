/**
 * InterStoreFormContent.jsx
 * UI panel rendered inside DeliveryFormView when isInterStoreMode is true.
 * Displays From (left) and To (right) location selectors, plus transfer notes.
 */
import React, { useState, useEffect, useMemo, useRef } from 'react';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Badge } from '@/components/ui/badge';
import { Search, ArrowRight, MapPin, Phone, Route, X } from 'lucide-react';
import { Checkbox } from '@/components/ui/checkbox';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';

// Converts "HH:MM" (24h) → "hh:MM AM/PM"
function to12h(val) {
  if (!val) return '';
  const [hStr, mStr] = val.split(':');
  let h = parseInt(hStr, 10);
  const m = mStr || '00';
  const ampm = h >= 12 ? 'PM' : 'AM';
  h = h % 12 || 12;
  return `${String(h).padStart(2, '0')}:${m} ${ampm}`;
}

function TimePickerField({ label, value, onChange, disabled, required }) {
  return (
    <div className="flex flex-col gap-1 flex-1 min-w-0">
      <style>{`input[type="time"]::-webkit-calendar-picker-indicator { display: none !important; }`}</style>
      <Label className="text-xs font-semibold text-slate-600 dark:text-slate-400">
        {label}{required && <span className="text-red-500 ml-0.5">*</span>}
      </Label>
      <div className="relative flex items-center">
        <input
          type="time"
          value={value || ''}
          onChange={(e) => onChange(e.target.value)}
          disabled={disabled}
          className="w-full h-9 pl-3 pr-8 rounded-md border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-400 disabled:opacity-50"
          style={{ colorScheme: 'auto' }} />
        
        {value && !disabled &&
        <button
          type="button"
          onClick={() => onChange('')}
          className="absolute right-2 text-slate-400 hover:text-slate-600 dark:text-slate-400 dark:hover:text-slate-300">
          
            <X className="w-3.5 h-3.5" />
          </button>
        }
      </div>
    </div>);

}
import { base44 } from '@/api/base44Client';
import { getGoogleDrivingDistance } from '@/functions/getGoogleDrivingDistance';
import { formatPhoneNumber } from '@/components/utils/phoneFormatter';
import { backfillInterStoreCoords } from '@/components/utils/interStoreGeocode';

// OWNER SPEC (Dec 22 2026): with the phone keyboard open the From / To search fields were
// scrolling partly under the pinned Transfer Date / Driver row. OWNER FOLLOW-UP (screen
// recording, same day) asked for the whole From / To container just below that row.
// OWNER FINAL WORD (Dec 22 2026): "lets scroll the InterStore form a bit more so that the
// Search fields are just bellow the upper section the To: and From: fields can be hidden
// behind the upper section." So the anchor is now the SEARCH FIELD itself: focusing it
// scrolls until the input sits a few pixels under the pinned row's live-measured bottom,
// and the "From:" / "To:" title row is allowed to scroll away behind that row. It never
// pushes the field under the keyboard on a short screen.
const PANEL_GAP = 8;
function revealSearchField(el) {
  if (!el || typeof window === 'undefined') return;
  const scroller = el.closest('[data-form-scroller]');
  if (!scroller) return;
  const field = el.querySelector('[data-search-field]') || el;
  const scRect = scroller.getBoundingClientRect();
  const pinned = scroller.querySelector('[data-sticky-header]');
  const pinnedBottom = pinned ? Math.max(0, pinned.getBoundingClientRect().bottom - scRect.top) : 0;
  const vv = window.visualViewport;
  const visibleBottom = vv ? Math.min(scRect.bottom, vv.offsetTop + vv.height) : scRect.bottom;
  const wantTop = scRect.top + pinnedBottom + PANEL_GAP;
  const fRect = field.getBoundingClientRect();
  let delta = fRect.top - wantTop;
  if (fRect.bottom - delta > visibleBottom - PANEL_GAP) {
    delta = fRect.bottom - (visibleBottom - PANEL_GAP);
  }
  if (Math.abs(delta) >= 1) scroller.scrollTop += delta;
}

function LocationPanel({ title, color, locations, loading, selectedId, onSelect, isSaving, dispatcherLocation, onDispatcherShortcut, originLat, originLng, originLabel, clearTick = 0, wide = false }) {
  const [searchQuery, setSearchQuery] = useState('');
  // Clear on the form footer empties this panel's store search too.
  useEffect(() => { setSearchQuery(''); }, [clearTick]);
  const listRef = useRef(null);
  const searchBlockRef = useRef(null);
  const revealTimers = useRef([]);
  // The keyboard opens after focus, so re-check a few times as the visual viewport settles.
  const handleSearchFocus = () => {
    const el = searchBlockRef.current;
    if (!el) return;
    revealSearchField(el);
    revealTimers.current.forEach(clearTimeout);
    revealTimers.current = [80, 200, 400, 700].map((ms) => setTimeout(() => revealSearchField(el), ms));
  };
  useEffect(() => () => revealTimers.current.forEach(clearTimeout), []);

  const matchedId = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return null;
    const match = locations.find((loc) =>
    (loc.store_name || '').toLowerCase().includes(q) ||
    (loc.store_number || '').toLowerCase().includes(q) ||
    (loc.store_address || '').toLowerCase().includes(q) ||
    (loc.city || '').toLowerCase().includes(q)
    );
    return match ? match.id : null;
  }, [locations, searchQuery]);

  // Auto-select the matched location when search yields a single best match
  useEffect(() => {
    if (matchedId && matchedId !== selectedId) {
      const matched = locations.find((l) => l.id === matchedId);
      if (matched) onSelect(matched);
    }
  }, [matchedId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Scroll matched item into view
  useEffect(() => {
    if (!matchedId || !listRef.current) return;
    const el = listRef.current.querySelector(`[data-loc-id="${matchedId}"]`);
    if (el) el.scrollIntoView({ block: 'nearest' });
  }, [matchedId]);

  // OWNER REQUEST (Dec 22 2026): "the two selected stores on the interstore ... when they edit form
  // opens or the add interstore opens as well these two items should automatically scroll to the
  // center of each of their lists visual Center." The old code only nudged the row into sight when it
  // was out of view (and did nothing at all when it was already visible but sitting at the top), so an
  // opened form left each pick wherever the list happened to be. Each column now centres its picked
  // store in its OWN list box — never the dialog, which scrollIntoView would also move — once per
  // selection, retrying while the panel animates in and the list fills.
  // A scroll the USER starts turns this off, so late layout passes can re-centre but a
  // manual drag is never yanked back. Reset whenever the pick changes.
  const userScrolledRef = useRef(false);
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const markUserScroll = () => {userScrolledRef.current = true;};
    const events = ['pointerdown', 'wheel', 'touchstart', 'keydown'];
    events.forEach((e) => list.addEventListener(e, markUserScroll, { passive: true }));
    return () => events.forEach((e) => list.removeEventListener(e, markUserScroll));
  }, []);
  useEffect(() => {userScrolledRef.current = false;}, [selectedId]);
  useEffect(() => {
    if (!selectedId || loading) return;
    if (userScrolledRef.current) return;
    const centerSelected = () => {
      const list = listRef.current;
      if (!list) return;
      const el = list.querySelector(`[data-loc-id="${selectedId}"]`);
      if (!el) return;
      const listRect = list.getBoundingClientRect();
      const elRect = el.getBoundingClientRect();
      // A list shorter than its box cannot centre anything: scrollTop clamps to 0.
      const delta = elRect.top - listRect.top - (listRect.height - elRect.height) / 2;
      if (Math.abs(delta) < 2) return;
      list.scrollTop += delta;
    };
    centerSelected();
    const raf = requestAnimationFrame(centerSelected);
    const t1 = setTimeout(centerSelected, 60);
    const t2 = setTimeout(centerSelected, 250);
    // The form's own open-reset fires at 120ms and 400ms and the distance sort can
    // re-render the list after that, so keep re-centring past both.
    const t3 = setTimeout(centerSelected, 500);
    const t4 = setTimeout(centerSelected, 900);
    const t5 = setTimeout(centerSelected, 1400);
    return () => {cancelAnimationFrame(raf);clearTimeout(t1);clearTimeout(t2);clearTimeout(t3);clearTimeout(t4);clearTimeout(t5);};
  }, [selectedId, loading, locations]);

  const isFrom = color === 'emerald';
  // OWNER SPEC (Dec 22 2026): the green (From) and blue (To) selected stores read a shade
  // bolder than before, with a matching ring so the picked card stands out at a glance.
  const selectedStyle = isFrom ?
  { bg: 'bg-emerald-100 dark:bg-emerald-900 ring-1 ring-inset ring-emerald-400 dark:ring-emerald-600', header: 'text-emerald-800 dark:text-emerald-200', highlight: 'bg-yellow-50 dark:bg-yellow-950 ring-1 ring-yellow-300' } :
  { bg: 'bg-blue-100 dark:bg-blue-900 ring-1 ring-inset ring-blue-400 dark:ring-blue-600', header: 'text-blue-800 dark:text-blue-200', highlight: 'bg-yellow-50 dark:bg-yellow-950 ring-1 ring-yellow-300' };

  return (
    <div className={`flex flex-col gap-2 flex-1 min-w-0 ${wide ? 'min-h-0' : ''}`}>
      <div data-search-block ref={searchBlockRef} className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <div className={`text-sm font-bold ${selectedStyle.header}`}>{title}</div>
        {dispatcherLocation && onDispatcherShortcut &&
        <button
          type="button"
          disabled={isSaving}
          onClick={() => onDispatcherShortcut(dispatcherLocation)}
          className={`text-[10px] font-semibold px-2 py-0.5 rounded border transition-colors truncate max-w-[120px] ${
          selectedId === dispatcherLocation.id ?
          isFrom ? 'bg-emerald-600 text-white border-emerald-600' : 'bg-blue-600 text-white border-blue-600' :
          isFrom ? 'bg-white dark:bg-slate-900 dark:bg-slate-800 text-emerald-700 border-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-900/30' : 'bg-white dark:bg-slate-900 dark:bg-slate-800 text-blue-700 border-blue-300 hover:bg-blue-50 dark:bg-blue-950 dark:hover:bg-blue-950 dark:hover:bg-blue-900/30'}`
          }
          title={dispatcherLocation.store_name}>
          
            {dispatcherLocation.store_name}
          </button>
        }
      </div>

      {/* Search */}
      <div data-search-field className="relative">
        <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-slate-400 dark:text-slate-400 pointer-events-none" />
        <Input
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          onFocus={handleSearchFocus}
          placeholder="Search to select..."
          className="pl-8 h-8 text-xs"
          disabled={isSaving} />
        
      </div>
      </div>

      {/* List — always shows all locations, matched one is highlighted.
           OWNER SPEC (Dec 22 2026): on a wide InterStore form the list fills the
           remaining height of its column instead of stopping at 220px. */}
      <div className={`rounded-lg border overflow-hidden border-surface ${wide ? 'flex-1 min-h-0 flex flex-col' : ''}`}>
        {/* data-preserve-scroll: DeliveryFormView's open-time reset zeroes every
            .overflow-y-auto inside the form, and this list is one of them. It was
            wiping the centring a fraction of a second after it landed (120ms/400ms
            passes). The list owns its own scroll position. */}
        <div ref={listRef} data-preserve-scroll="true" className={`${wide ? 'flex-1 min-h-0' : 'max-h-[220px]'} overflow-y-auto divide-y`} style={{ borderColor: 'var(--border-slate-100)' }}>
          {loading &&
          <div className="px-3 py-4 text-center text-xs text-slate-400 dark:text-slate-400">Loading...</div>
          }
          {!loading && locations.length === 0 &&
          <div className="px-3 py-4 text-center text-xs text-slate-400 dark:text-slate-400">No locations found.</div>
          }
          {!loading && locations.map((loc) => {
            const isSelected = loc.id === selectedId;
            const isMatch = matchedId && loc.id === matchedId;
            return (
              <button
                key={loc.id}
                data-loc-id={loc.id}
                type="button"
                disabled={isSaving}
                onClick={() => onSelect(loc)}
                className={`w-full text-left px-2.5 py-2 transition-colors ${
                isSelected ? selectedStyle.bg : isMatch ? selectedStyle.highlight : 'hover:bg-slate-50 dark:bg-slate-800 dark:hover:bg-slate-800 dark:hover:bg-slate-700'}`
                }>
                
                {/* OWNER SPEC (Dec 22 2026): when the store name, number and distance do not fit
                    on one row, the number and distance drop together onto the row under the name
                    instead of splitting apart, so they stay grouped as one pair. */}
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="font-semibold text-sm text-body min-w-0">{loc.store_name}</span>
                  {(loc.store_number || (originLat != null && originLng != null && loc.store_latitude != null && loc.store_longitude != null)) &&
                  <span className="flex items-center gap-1.5 shrink-0">
                      {loc.store_number && <span className="text-slate-400 dark:text-slate-400 text-xs">#{loc.store_number}</span>}
                      {originLat != null && originLng != null && loc.store_latitude != null && loc.store_longitude != null &&
                    <span className="text-[12px] text-slate-400 dark:text-slate-400 font-mono" title={`Crow flies from ${originLabel || 'your device'}`}>
                          {crowFliesKm(originLat, originLng, loc.store_latitude, loc.store_longitude).toFixed(1)} km
                        </span>
                      }
                    </span>
                  }
                </div>
                <div className="flex items-center gap-1 mt-0.5">
                  <MapPin className="w-2.5 h-2.5 text-slate-400 dark:text-slate-400 shrink-0" />
                  <span className="text-slate-500 dark:text-slate-400 truncate text-xs">{loc.store_address}{loc.city ? `, ${loc.city}` : ''}</span>
                </div>
                {loc.store_phone &&
                <div className="flex items-center gap-1">
                    <Phone className="w-2.5 h-2.5 text-slate-400 dark:text-slate-400 shrink-0" />
                    <span className="text-[10px] text-slate-500 dark:text-slate-400">{formatPhoneNumber(loc.store_phone)}</span>
                  </div>
                }
              </button>);

          })}
        </div>
      </div>
    </div>);

}

// Consolidated into geoUtils — identical math, single source of truth.
import { haversineKm } from '@/components/utils/geoUtils';
import AddressActionBadges from '../common/AddressActionBadges';
import { useDevice } from '@/components/utils/DeviceContext';
function crowFliesKm(lat1, lng1, lat2, lng2) {
  return haversineKm(lat1, lng1, lat2, lng2);
}

// Company order, then store number, then crow-flies from the driver picked on this tab.
// OWNER SPEC (Dec 22 2026): the distance origin is the selected driver, so this runs again
// whenever the driver changes instead of only once at load.
function sortLocations(list, sortMap, originLat, originLng) {
  const map = sortMap || {};
  const hasOrigin = originLat != null && originLng != null;
  return (list || []).slice().sort((a, b) => {
    const aCompany = map[(a.store_name || '').toLowerCase()] ?? 9999;
    const bCompany = map[(b.store_name || '').toLowerCase()] ?? 9999;
    if (aCompany !== bCompany) return aCompany - bCompany;
    const aNum = parseInt(a.store_number || '9999999', 10);
    const bNum = parseInt(b.store_number || '9999999', 10);
    if (aNum !== bNum) return aNum - bNum;
    if (hasOrigin && a.store_latitude != null && b.store_latitude != null) {
      return crowFliesKm(originLat, originLng, a.store_latitude, a.store_longitude) -
        crowFliesKm(originLat, originLng, b.store_latitude, b.store_longitude);
    }
    return 0;
  });
}

export default function InterStoreFormContent({ formData, setFormData, isSaving, currentUser, stores, onReady, delivery, isAddToRouteMode, selectedDriver = null, searchClearTick = 0, wide = false, allDeliveries = null, appUsers = [], onCancelled = null }) {
  // OWNER REQUEST (Dec 22 2026): the InterStore edit form needs its own cancel
  // option, not just the stop card's pop-up menu. Same dialog, same behaviour, so
  // the two surfaces cannot drift. Only for an existing, still-open inter-store
  // stop — a brand new transfer is abandoned by closing the form.
  // OWNER REPORT (Dec 22 2026): "There is still no Canceled option here in the
  // status filter when I edit an interstore pickup" — his screenshot was a
  // COMPLETED transfer (Robert, Cromdale -> Beverly). The old gate only counted
  // OPEN transfers, so the Cancelled item vanished exactly when a dispatcher
  // needed to correct a finished one. Being an existing transfer is now the
  // whole test; only an already-cancelled record has nothing left to cancel.
  const isInterStoreTransferRecord = !!(delivery
    && (String(delivery.delivery_id || '').toUpperCase().startsWith('ISP-')
      || String(delivery.delivery_id || '').toUpperCase().startsWith('ISD-')
      || delivery._interstore_source_id
      || delivery._interstore_dest_id
      // The transfer flow can rewrite delivery_id to a plain DID- value, so the
      // loaded form's own transfer fields count too.
      || formData?._interstore_source_id
      || formData?._interstore_dest_id));
  const isOpenInterStoreEdit = isInterStoreTransferRecord
    && String(delivery.status || '') !== 'cancelled';
  // OWNER SPEC Nov 17 2026: no-mobile rows for the time fields, and the GPS
  // badge needs the interstore endpoint (To wins, else From) to draw its map.
  const { isMobile: interStoreIsMobile } = useDevice();

  // OWNER SPEC (Dec 22 2026): the km on every store card is crow-flies from the DRIVER picked
  // on this tab, not from whoever is signed in, so changing the driver re-measures every card.
  // A driver with no live fix falls back to their home base; with no driver picked at all the
  // signed-in user's own position is used, which is what the cards showed before.
  const driverHasLiveFix = selectedDriver?.current_latitude != null && selectedDriver?.current_longitude != null;
  const originLat = selectedDriver
    ? (driverHasLiveFix ? selectedDriver.current_latitude : selectedDriver.home_latitude ?? null)
    : (currentUser?.current_latitude ?? null);
  const originLng = selectedDriver
    ? (driverHasLiveFix ? selectedDriver.current_longitude : selectedDriver.home_longitude ?? null)
    : (currentUser?.current_longitude ?? null);
  const originLabel = selectedDriver
    ? `${selectedDriver.user_name || 'the driver'}${driverHasLiveFix ? ' (live GPS)' : ' (home base)'}`
    : 'your device';
  // Read by the one-time load effect, which runs before any later driver change.
  const originRef = useRef({ lat: originLat, lng: originLng });
  originRef.current = { lat: originLat, lng: originLng };
  const storeSortMapRef = useRef({});
  const [locations, setLocations] = useState([]);
  const [loading, setLoading] = useState(true);
  const [drivingDistance, setDrivingDistance] = useState(null);
  const [distanceLoading, setDistanceLoading] = useState(false);

  // Pre-populate arrival_time and actual_delivery_time from the delivery record on edit load
  useEffect(() => {
    if (!delivery?.id) return;
    setFormData((prev) => ({
      ...prev,
      ...(delivery.arrival_time && !prev.arrival_time ? { arrival_time: delivery.arrival_time } : {}),
      ...(delivery.actual_delivery_time && !prev.actual_delivery_time ? { actual_delivery_time: delivery.actual_delivery_time } : {})
    }));
  }, [delivery?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const [data, storeData] = await Promise.all([
        base44.entities.InterStoreLocation.list(),
        base44.entities.Store.list()]
        );
        if (!cancelled) {
          const storeList = storeData || [];
          // Build a map from store name (lowercase) → sort_order for quick lookup
          const storeSortMap = {};
          storeList.forEach((s) => {
            if (s.name) storeSortMap[s.name.toLowerCase()] = s.sort_order ?? 9999;
          });

          storeSortMapRef.current = storeSortMap;
          // Tertiary key: crow-flies from the driver picked on the tab (the signed-in user
          // when no driver is picked yet).
          setLocations(sortLocations(data, storeSortMap, originRef.current.lat, originRef.current.lng));
        }
      } catch {
        if (!cancelled) setLocations([]);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    load();
    // Backfill any InterStoreLocations missing coords (fire-and-forget)
    backfillInterStoreCoords().catch(() => null);
    return () => {cancelled = true;};
  }, []);

  // A different driver means a different distance origin, so the cards re-sort by that
  // driver's distances without refetching the list.
  useEffect(() => {
    if (originLat == null || originLng == null) return;
    setLocations((prev) => (prev.length ? sortLocations(prev, storeSortMapRef.current, originLat, originLng) : prev));
  }, [originLat, originLng]);

  const sourceId = formData._interstore_source_id || '';
  const destId = formData._interstore_dest_id || '';
  const sourceLocation = locations.find((l) => l.id === sourceId);
  const destLocation = locations.find((l) => l.id === destId);
  const bothSelected = !!(sourceId && destId);
  // The GPS badge maps the interstore endpoint: To store when picked, else From.
  const interStoreBadgeStore = destLocation || sourceLocation ?
  {
    id: (destLocation || sourceLocation).id,
    store_name: (destLocation || sourceLocation).store_name,
    latitude: Number((destLocation || sourceLocation).store_latitude),
    longitude: Number((destLocation || sourceLocation).store_longitude)
  } :
  null;

  // OWNER SPEC (Dec 22 2026): the green map badge opens a map of the two chosen
  // stores in their own colours (From green, To blue), plus the selected driver
  // when they are actually out on duty. Live GPS first, home base as fallback.
  const mapStore = (loc) => loc ?
  {
    id: loc.id,
    store_name: loc.store_name,
    address: loc.store_address || null,
    latitude: Number(loc.store_latitude),
    longitude: Number(loc.store_longitude)
  } :
  null;
  const ACTIVE_DUTY_STATES = ['on_duty', 'on_break', 'online'];
  const driverDutyState = String(selectedDriver?.driver_status || '').toLowerCase();
  const driverOnDuty = ACTIVE_DUTY_STATES.includes(driverDutyState);
  const driverPin = driverOnDuty && selectedDriver ?
  {
    name: selectedDriver.user_name || selectedDriver.full_name || 'Driver',
    latitude: driverHasLiveFix ? Number(selectedDriver.current_latitude) : selectedDriver.home_latitude != null ? Number(selectedDriver.home_latitude) : null,
    longitude: driverHasLiveFix ? Number(selectedDriver.current_longitude) : selectedDriver.home_longitude != null ? Number(selectedDriver.home_longitude) : null,
    statusLabel: `${driverDutyState.replace(/_/g, ' ')} · ${driverHasLiveFix ? 'live GPS' : 'home base'}`
  } :
  null;

  // Notify parent when both stores are selected
  useEffect(() => {
    if (onReady) onReady(bothSelected);
  }, [bothSelected, onReady]);

  // Track which pair we last fetched distance for — skip API if we already have a saved distance
  const lastFetchedPairRef = useRef('');

  // Build distance payload directly from InterStoreLocation address fields
  const getDistancePayload = (srcLoc, dstLoc) => {
    const srcAddr = `${srcLoc.store_address}${srcLoc.city ? ', ' + srcLoc.city : ''}`;
    const dstAddr = `${dstLoc.store_address}${dstLoc.city ? ', ' + dstLoc.city : ''}`;
    if (!srcAddr.trim() || !dstAddr.trim()) return null;
    return { origin: srcAddr, destination: dstAddr };
  };

  // OWNER REPORT (Dec 22 2026): "look into the est dist being calculated between the selected
  // stores, it is calculating once but then always showing 3.35 km for all other combinations of
  // 2 stores." The old code treated ANY _interstore_distance_km on the form as belonging to the
  // current pair, so once one distance had been computed it was re-displayed for every later pair
  // and no further lookup ever ran (and that stale number was what got saved as
  // estimated_distance_km). A distance now belongs to an explicit pair key and is cached per pair.
  const distanceCacheRef = useRef(new Map()); // "srcId__destId" -> { km, duration }

  // Show a saved distance immediately when it's already in formData (edit mode). The pair it
  // belongs to is the one the form opened with, because the stores were loaded from the delivery.
  useEffect(() => {
    const savedKm = formData._interstore_distance_km;
    if (savedKm == null || !sourceId || !destId) return;
    distanceCacheRef.current.set(`${sourceId}__${destId}`, { km: savedKm, duration: null });
    setDrivingDistance({ text: `${savedKm} km`, duration: null });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Fetch the driving distance for the currently selected pair of stores
  useEffect(() => {
    if (!bothSelected || !sourceLocation || !destLocation) {
      // Only clear distance display if user has deselected a store
      if (!bothSelected) setDrivingDistance(null);
      return;
    }

    const pairKey = `${sourceId}__${destId}`;
    const known = distanceCacheRef.current.get(pairKey);
    if (known) {
      setDrivingDistance({ text: `${known.km} km`, duration: known.duration || null });
      // Coming back to a pair we already know: the form must carry THAT pair's km again, otherwise
      // the transfer would save the number belonging to the pair the user just left.
      setFormData((prev) => Number(prev._interstore_distance_km) === Number(known.km) ? prev : { ...prev, _interstore_distance_km: known.km });
      return;
    }

    // A pair we have no distance for yet: drop the previous pair's number from the display and
    // from the form, so the transfer never saves a km that belongs to other stores.
    setDrivingDistance(null);
    setFormData((prev) => (prev._interstore_distance_km != null ? { ...prev, _interstore_distance_km: null } : prev));

    // Already attempted for this pair (a failure must not turn into a retry loop)
    if (lastFetchedPairRef.current === pairKey) return;

    const payload = getDistancePayload(sourceLocation, destLocation);
    if (!payload) return;

    let cancelled = false;
    lastFetchedPairRef.current = pairKey;
    const fetchDist = async () => {
      setDistanceLoading(true);
      try {
        const res = await getGoogleDrivingDistance(payload);
        if (!cancelled && res?.data?.distance_km != null) {
          const distKm = res.data.distance_km;
          const duration = res.data.duration_text || null;
          distanceCacheRef.current.set(pairKey, { km: distKm, duration });
          setDrivingDistance({ text: `${distKm} km`, duration });
          setFormData((prev) => ({ ...prev, _interstore_distance_km: distKm }));
        }
      } catch {



        // silent fail — distance is informational only
      } finally {if (!cancelled) setDistanceLoading(false);}};
    fetchDist();
    return () => {cancelled = true;};
  }, [sourceId, destId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Find the dispatcher's store name from their assigned store_ids
  const isAdmin = Array.isArray(currentUser?.app_roles) && currentUser.app_roles.includes('admin');
  // In "Add to Route" mode, non-admins are locked to in_transit
  const statusLockedToInTransit = isAddToRouteMode && !isAdmin;

  // Auto-set status to in_transit for non-admins in Add to Route mode
  useEffect(() => {
    if (statusLockedToInTransit && formData.status !== 'in_transit') {
      setFormData((prev) => ({ ...prev, status: 'in_transit' }));
    }
  }, [statusLockedToInTransit]); // eslint-disable-line react-hooks/exhaustive-deps

  const isDispatcher = Array.isArray(currentUser?.app_roles) && currentUser.app_roles.includes('dispatcher') && !isAdmin;
  const dispatcherStoreId = isDispatcher ? currentUser?.store_ids?.[0] || currentUser?.store_id : null;
  const dispatcherStore = dispatcherStoreId && stores ? stores.find((s) => s.id === dispatcherStoreId) : null;
  // Match dispatcher's store to an InterStoreLocation by store name
  const dispatcherLocation = dispatcherStore ?
  locations.find((l) => l.store_name && dispatcherStore.name && l.store_name.toLowerCase().includes(dispatcherStore.name.toLowerCase())) :
  null;

  // OWNER SPEC (Dec 22 2026): "for dispatchers i want it so that if they select the
  // Inter Store tab it will automatically select their store as the To Store when the
  // Pickup option is selected and their store for the From Store if the Drop Off option
  // is selected. Clearing the opposite To or From selection."
  // A pickup brings stock TO the dispatcher's store, so their store fills To and From is
  // cleared; a drop off sends stock FROM their store, so their store fills From and To is
  // cleared. It runs when the tab opens and again on a direction change (the key is the
  // direction plus store), so a store the dispatcher picks by hand is never overwritten,
  // and an existing transfer being edited keeps the stores it was saved with.
  const autoStoreKeyRef = useRef('');
  useEffect(() => {
    if (!isAddToRouteMode || delivery) return;
    if (!isDispatcher || !dispatcherLocation) return;
    const stopType = formData._interstore_stop_type || 'pickup';
    const key = `${stopType}|${dispatcherLocation.id}`;
    if (autoStoreKeyRef.current === key) return;
    autoStoreKeyRef.current = key;
    setFormData((prev) => {
      const same = (a, b) => String(a || '') === String(b || '');
      if (stopType === 'pickup') {
        if (same(prev._interstore_dest_id, dispatcherLocation.id) && !prev._interstore_source_id) return prev;
        return {
          ...prev,
          _interstore_source_id: '', _interstore_source_name: '', _interstore_source_number: '',
          _interstore_dest_id: dispatcherLocation.id,
          _interstore_dest_name: dispatcherLocation.store_name,
          _interstore_dest_number: dispatcherLocation.store_number || dispatcherLocation.store_name
        };
      }
      if (same(prev._interstore_source_id, dispatcherLocation.id) && !prev._interstore_dest_id) return prev;
      return {
        ...prev,
        _interstore_dest_id: '', _interstore_dest_name: '', _interstore_dest_number: '',
        _interstore_source_id: dispatcherLocation.id,
        _interstore_source_name: dispatcherLocation.store_name,
        _interstore_source_number: dispatcherLocation.store_number || dispatcherLocation.store_name
      };
    });
  }, [isAddToRouteMode, delivery, isDispatcher, dispatcherLocation, formData._interstore_stop_type]);

  const selectSource = (loc) =>
  setFormData((prev) => prev._interstore_source_id === loc.id ?
  { ...prev, _interstore_source_id: '', _interstore_source_name: '', _interstore_source_number: '' } :
  { ...prev, _interstore_source_id: loc.id, _interstore_source_name: loc.store_name, _interstore_source_number: loc.store_number || loc.store_name });
  const selectDest = (loc) =>
  setFormData((prev) => prev._interstore_dest_id === loc.id ?
  { ...prev, _interstore_dest_id: '', _interstore_dest_name: '', _interstore_dest_number: '' } :
  { ...prev, _interstore_dest_id: loc.id, _interstore_dest_name: loc.store_name, _interstore_dest_number: loc.store_number || loc.store_name });

  // Dispatcher shortcut: toggle From; if selecting, also clear To if it was the same store
  const handleFromShortcut = (loc) => {
    setFormData((prev) => {
      if (prev._interstore_source_id === loc.id) {
        return { ...prev, _interstore_source_id: '', _interstore_source_name: '', _interstore_source_number: '' };
      }
      return {
        ...prev,
        _interstore_source_id: loc.id,
        _interstore_source_name: loc.store_name,
        _interstore_source_number: loc.store_number || loc.store_name,
        ...(prev._interstore_dest_id === loc.id ? { _interstore_dest_id: '', _interstore_dest_name: '', _interstore_dest_number: '' } : {})
      };
    });
  };

  // Dispatcher shortcut: toggle To; if selecting, also clear From if it was the same store
  const handleToShortcut = (loc) => {
    setFormData((prev) => {
      if (prev._interstore_dest_id === loc.id) {
        return { ...prev, _interstore_dest_id: '', _interstore_dest_name: '', _interstore_dest_number: '' };
      }
      return {
        ...prev,
        _interstore_dest_id: loc.id,
        _interstore_dest_name: loc.store_name,
        _interstore_dest_number: loc.store_number || loc.store_name,
        ...(prev._interstore_source_id === loc.id ? { _interstore_source_id: '', _interstore_source_name: '', _interstore_source_number: '' } : {})
      };
    });
  };

  return (
    <div className={`flex flex-col gap-3 ${wide ? 'flex-1 min-h-0' : ''}`}>

      {/* OWNER SPEC (Dec 22 2026): the pickup -> destination summary sits on the SAME
           row as the Pickup / Drop Off selector on wide screens. On a narrow phone it goes
           back to two rows, both centered: the selector on top, the summary bar under it. */}
      <div className={wide ? 'flex items-center gap-3 flex-wrap' : 'flex flex-col items-center gap-2'}>
          <div className="flex rounded-lg border overflow-hidden shrink-0" style={{ borderColor: 'var(--border-slate-300)' }}>
            {['pickup', 'dropoff'].map((type) => {
            const isActive = (formData._interstore_stop_type || 'pickup') === type;
            return (
              <button
                key={type}
                type="button"
                disabled={isSaving || !isAddToRouteMode}
                onClick={() => setFormData((prev) => ({ ...prev, _interstore_stop_type: type }))}
                className={`px-5 py-1.5 text-sm font-semibold transition-colors capitalize ${
                isActive ?
                type === 'pickup' ?
                'bg-emerald-600 text-white' :
                'bg-blue-600 text-white' :
                'bg-white dark:bg-slate-900 dark:bg-slate-800 text-slate-500 dark:text-slate-400 hover:bg-slate-50 dark:hover:bg-slate-800 dark:hover:bg-slate-700'}`
                }>
                
                  {type === 'pickup' ? 'Pickup' : 'Drop Off'}
                </button>);

          })}
          </div>

        {/* Route summary — pickup -> destination, right of the selector.
            OWNER REPORT (Dec 22 2026): the est distance chip and the Route Set badge made this
            bar 44px tall while it was 38px without them, so the whole row jumped when the
            second store was picked. The bar now always reserves the taller height. */}
        <div className={`${wide ? 'flex-1 min-w-[240px]' : 'w-full justify-center'} min-h-[44px] flex items-center gap-2 px-3 py-2 rounded-lg border text-sm border-surface`} style={{ background: 'var(--bg-slate-50)' }}>
          <span className={`font-semibold truncate max-w-[30%] ${sourceId ? 'text-emerald-700' : 'text-slate-400 dark:text-slate-400 italic'}`}>
            {sourceLocation ? sourceLocation.store_name : 'Select Pickup'}
          </span>
          <ArrowRight className="w-4 h-4 flex-shrink-0 text-slate-400 dark:text-slate-400" />
          <span className={`font-semibold truncate max-w-[30%] ${destId ? 'text-blue-700' : 'text-slate-400 dark:text-slate-400 italic'}`}>
            {destLocation ? destLocation.store_name : 'Select Destination'}
          </span>
          <div className={`${wide ? 'ml-auto' : ''} flex items-center gap-1.5 shrink-0`}>
            {bothSelected && (
            distanceLoading ?
            <span className="text-[10px] text-slate-400 dark:text-slate-400 animate-pulse">Calculating...</span> :
            drivingDistance ?
            <span className="flex items-center gap-1 text-[10px] font-medium text-slate-600 dark:text-slate-400 bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded px-1.5 py-0.5">
                     <Route className="w-3 h-3" />
                     {drivingDistance.text}{drivingDistance.duration ? ` · ${drivingDistance.duration}` : ''}
                   </span> :
            null)
            }
            {bothSelected && <Badge variant="outline" className="text-[10px] shrink-0">Route Set</Badge>}
          </div>
        </div>
      </div>

      {/* OWNER SPEC (Dec 22 2026): on non-mobile, wider screens the form widens and
           Status, Delivery Options and Transfer Notes move to the RIGHT of the From and
           To panels. Phones keep one stacked column. */}
      <div className={wide ? 'flex gap-3 flex-1 min-h-0' : 'flex flex-col gap-3'}>
      <div className={`flex flex-col gap-3 flex-1 min-w-0 ${wide ? 'min-h-0' : ''}`}>
      {/* OWNER SPEC (Dec 22 2026): the From and To section sits in a single container panel,
          matching the Status and Delivery Options cards. */}
      <div data-interstore-panel="" className={`flex flex-col gap-2 px-3 py-3 rounded-lg border border-surface ${wide ? 'flex-1 min-h-0' : ''}`} style={{ background: 'var(--bg-slate-50)' }}>
      {/* From / To columns */}
      <div className={`flex gap-3 ${wide ? 'flex-1 min-h-0' : ''}`}>
        <LocationPanel
              title="From:"
              color="emerald"
              locations={locations}
              loading={loading}
              selectedId={sourceId}
              onSelect={selectSource}
              isSaving={isSaving}
              dispatcherLocation={dispatcherLocation}
              onDispatcherShortcut={handleFromShortcut}
              originLat={originLat}
              originLng={originLng}
              originLabel={originLabel}
              clearTick={searchClearTick}
              wide={wide} />
        
        <div className="w-px bg-slate-200 dark:bg-slate-700 self-stretch" />
        <LocationPanel
              title="To:"
              color="blue"
              locations={locations}
              loading={loading}
              selectedId={destId}
              onSelect={selectDest}
              isSaving={isSaving}
              dispatcherLocation={dispatcherLocation}
              onDispatcherShortcut={handleToShortcut}
              originLat={originLat}
              originLng={originLng}
              originLabel={originLabel}
              clearTick={searchClearTick}
              wide={wide} />
        
      </div>
      </div>
      </div>

      <div className={wide ? 'flex flex-col gap-3 w-[320px] shrink-0 min-h-0' : 'flex flex-col gap-3 flex-1 min-w-0'}>
      {/* Status & Timing + Delivery Options. Stacked in the right column when wide,
               two up under the From / To panels on a phone. */}
      <div className={wide ? 'flex flex-col gap-3' : 'grid grid-cols-2 gap-3'}>
        {/* Left: Status + Time fields */}
        <div className="flex flex-col gap-2 px-3 py-3 rounded-lg border border-surface" style={{ background: 'var(--bg-slate-50)' }}>
          <div className="flex flex-col gap-1 min-w-0">
            {/* OWNER SPEC Nov 17 2026: the GPS badge (breadcrumb / polyline map)
                     sits INLINE with the Status label, on that same row. */}
            <div className="flex items-center justify-between gap-2">
              <Label className="text-xs font-semibold text-slate-600 dark:text-slate-400">Status</Label>
              <AddressActionBadges
                    patient={null}
                    store={interStoreBadgeStore}
                    fromStore={mapStore(sourceLocation)}
                    toStore={mapStore(destLocation)}
                    driverPin={driverPin}
                    polylineDelivery={delivery || null}
                    delivery={delivery ? { id: delivery.id, delivery_date: formData?.delivery_date || delivery.delivery_date, paid_km_override: formData?.paid_km_override } : null}
                    currentUser={currentUser}
                    disabled={isSaving}
                    mapOnly />
            </div>
            <Select
              value={formData.status || ''}
              onValueChange={(s) => {
                // OWNER DIRECTIVE (Dec 22 2026): "when I manually edit an interstore
                // pickup and change the status to canceled ... keep the status as
                // canceled and just allow us to hit the update interstore button to
                // save the canceled state." Picking Cancelled used to open the cancel
                // dialog and leave the value alone, which read as the status snapping
                // back to Completed. The value now sticks; Update InterStore saves it
                // and runs the real cancel side effects on the way through.
                setFormData((prev) => ({ ...prev, status: s }));
              }}
              disabled={isSaving || statusLockedToInTransit}>
              <SelectTrigger className="h-9 text-sm w-full bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-600">
                <SelectValue placeholder="Select..." />
              </SelectTrigger>
              <SelectContent className="z-[999999]">
                <SelectItem value="in_transit">In Transit</SelectItem>
                <SelectItem value="completed">Completed</SelectItem>
                {/* Only an existing transfer can be cancelled; a brand new one is
                    abandoned by closing the form. */}
                {(isOpenInterStoreEdit || String(formData.status || '') === 'cancelled') &&
                <SelectItem value="cancelled" className="text-red-600 dark:text-red-400 font-medium">Cancelled</SelectItem>
                }
              </SelectContent>
            </Select>
          </div>

          {/* Time Window (In Transit) */}
          {formData.status === 'in_transit' &&
              <div className="flex gap-2">
              <TimePickerField
                  label="Start"
                  value={formData.delivery_time_start || ''}
                  onChange={(v) => setFormData((prev) => ({ ...prev, delivery_time_start: v }))}
                  disabled={isSaving} />
            
              <TimePickerField
                  label="End"
                  value={formData.delivery_time_end || ''}
                  onChange={(v) => setFormData((prev) => ({ ...prev, delivery_time_end: v }))}
                  disabled={isSaving} />
            
            </div>
              }

          {/* Arrival & Completed times (Completed, and a CANCELLED transfer too) */}
          {/* OWNER REQUEST (Dec 22 2026): "for a canceled interstore pickup the arrival
              time and actual delivery time should still be present on the form and
              filled in correctly like it was completed." Cancelling stamps them, and
              they must be visible rather than hidden behind a completed-only gate. */}
          {(formData.status === 'completed' || formData.status === 'cancelled') &&
              <div className={interStoreIsMobile ? 'flex flex-col gap-2' : 'flex gap-2'}>
              <TimePickerField
                  label="Arrival Time"
                  value={(() => {
                    const v = formData.arrival_time || '';
                    if (v.includes('T')) return v.slice(11, 16);
                    return v.slice(0, 5);
                  })()}
                  onChange={(v) => setFormData((prev) => ({ ...prev, arrival_time: v ? `${prev.delivery_date}T${v}:00` : '' }))}
                  disabled={isSaving} />
            
              <TimePickerField
                  label="Completed At"
                  required={formData.status === 'completed'}
                  value={(() => {
                    const v = formData.actual_delivery_time || '';
                    if (v.includes('T')) return v.slice(11, 16);
                    return v.slice(0, 5);
                  })()}
                  onChange={(v) => setFormData((prev) => ({ ...prev, actual_delivery_time: v ? `${prev.delivery_date}T${v}:00` : '' }))}
                  disabled={isSaving} />
            
            </div>
              }
        </div>

        {/* Right: Delivery Options */}
        <div className="flex flex-col gap-2 px-3 py-3 rounded-lg border border-surface" style={{ background: 'var(--bg-slate-50)' }}>
          <Label className="text-xs font-semibold text-slate-600 dark:text-slate-400">Delivery Options</Label>
          <div className="flex flex-col gap-3">
            {[
                { id: 'fridge_item', label: 'Fridge Item', field: 'fridge_item' },
                { id: 'oversized', label: 'Oversized', field: 'oversized' },
                { id: 'signature_needed', label: 'Signature Needed', field: 'signature_needed' },
                { id: 'no_charge', label: 'No Charge', field: 'no_charge' }].
                map(({ id, label, field }) =>
                <div key={id} className="flex items-center gap-2">
                <Checkbox
                    id={`interstore_${id}`}
                    checked={!!formData[field]}
                    onCheckedChange={(c) => setFormData((prev) => ({ ...prev, [field]: c }))}
                    disabled={isSaving} />
              
                <Label htmlFor={`interstore_${id}`} className="text-sm font-medium leading-none">{label}</Label>
              </div>
                )}
          </div>
        </div>
      </div>

      {/* Transfer Notes. On the wide form it takes the height left under the cards so
               the column ends level with the From / To lists. */}
      <div className={`flex flex-col gap-1 px-3 py-2 rounded-lg border border-surface ${wide ? 'flex-1 min-h-0' : ''}`} style={{ background: 'var(--bg-slate-50)' }}>
        <Label className="text-sm font-semibold text-body">Transfer Notes</Label>
        <Textarea
              value={formData._interstore_notes || ''}
              onChange={(e) => setFormData((prev) => ({ ...prev, _interstore_notes: e.target.value }))}
              placeholder="Notes for this inter-store transfer..."
              className={`resize-none text-sm ${wide ? 'flex-1 min-h-[60px]' : 'min-h-[60px]'}`}
              disabled={isSaving} />
        
      </div>

      </div>
      </div>
    </div>);

}