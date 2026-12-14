import React, { useState, useRef, useEffect } from 'react';
import { openNavigationTo } from '../utils/mapHelpers';
import { Pencil, Trash2, CheckCircle2, RotateCcw, Clock, Loader2, Navigation, Locate } from 'lucide-react';
import { toast } from 'sonner';
import { motion, AnimatePresence } from 'framer-motion';
import { Badge } from '@/components/ui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import { getCyclingLocationsCached, invalidateCyclingLocationCache } from '@/components/utils/cyclingLocationCache';
import { matchCyclingLocation, normalizeCyclingName } from '@/components/utils/cyclingMarkerCoordSync';
import { resolveGpsUpdateCoords } from '@/components/utils/patientGPSUpdater';
import { isMobileDevice } from '@/components/utils/deviceUtils';
import { base44 } from '@/api/base44Client';
import { stopNumber } from '@/components/utils/stopNumber';

const getCyclingType = (delivery) => {
  const notes = (delivery?.delivery_notes || '').trim().toLowerCase();
  if (notes.includes('end')) return 'end';
  return 'start';
};

const START_COLOR = '#16a34a';
const END_COLOR = '#dc2626';

// Module-level cache for CyclingLocation.list() — previously every legacy cycling
// card (missing cycling_location_name) fired its own unfiltered list() call, which
// fetched the ENTIRE entity collection per card. With several cards mounted that
// was a major contributor to the post-load 429 storm. Cached for 5 minutes and
// shared across all card instances.
// The cache itself now lives in cyclingLocationCache, shared with
// RouteActionButtons, so ONE read serves the whole session (owner report
// Nov 15 2026: each refresh re-listed the entity from two modules).
const _getCyclingLocations = () => getCyclingLocationsCached();

export default function CyclingMarkerStopCard({ delivery, stopOrder, onEdit, onDelete, onComplete, onRestart, allDeliveries = [], isSelected = false, onStartDelivery, currentUser, bulkSelectionEnabled = false, isBulkSelected = false, onBulkSelectionChange }) {
  const isDispatcher = Array.isArray(currentUser?.app_roles)
    ? currentUser.app_roles.includes('dispatcher') && !currentUser.app_roles.includes('admin')
    : false;
  const [menuOpen, setMenuOpen] = useState(false);
  const [updatingGps, setUpdatingGps] = useState(false);

  // OWNER FEATURE (Nov 27 2026): "Update GPS" on the cycling marker menu, so a
  // start/end marker can be repositioned to where the driver actually parks the
  // bike without deleting and recreating it. cycling_latitude/longitude is what
  // the map, the arrival detector and the polyline chain read first, so both
  // those and the plain lat/lng mirror are written, and every marker sharing the
  // same saved spot moves with it.
  const handleUpdateGps = async () => {
    setMenuOpen(false);
    if (updatingGps) return;
    setUpdatingGps(true);
    try {
      // OWNER RULE (Nov 27 2026): cycling markers use the SAME Update GPS rules as
      // every other stop type — completed stops (and desktop devices) take the map
      // CROSSHAIR, not the device position, so a finished cycling marker is never
      // dragged to wherever the driver happens to be standing. The source rule
      // lives in patientGPSUpdater.resolveGpsUpdateCoords, shared by patient,
      // store, InterStore and cycling markers.
      const preferCrosshair = delivery?.status === 'completed' || !isMobileDevice();
      const { nextLatitude, nextLongitude, updateSource } = await resolveGpsUpdateCoords({
        mapCrosshairCoords: (typeof window !== 'undefined' ? window.__mapCrosshairCoords : null) || null,
        preferCrosshair,
        currentCoords: {
          latitude: Number(delivery.cycling_latitude ?? delivery.latitude),
          longitude: Number(delivery.cycling_longitude ?? delivery.longitude),
        },
      });
      const lat = Number(nextLatitude);
      const lng = Number(nextLongitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        throw new Error('No valid coordinates available for GPS update');
      }
      const { updateDeliveryLocal } = await import('@/components/utils/offlineMutations');

      // OWNER RULE (Nov 27 2026): a cycling marker move must land in BOTH places,
      // and the START and END markers of a route are a pair — moving one moves the
      // other, always. So a move writes:
      //   1. this marker's saved CyclingLocation spot (so picking it again lands there)
      //   2. the paired marker's own saved spot, when it is a different one, so the
      //      load-time reconciliation cannot pull the pair back apart
      //   3. every cycling marker on this route (the pair) plus any other marker
      //      sharing the same saved spot
      const targetName = normalizeCyclingName(delivery.cycling_location_name);
      let markersMoved = 0;
      const movedSpots = [];

      let locations = [];
      try { locations = await getCyclingLocationsCached(); } catch (_) { locations = []; }
      const matched = matchCyclingLocation(delivery, locations);

      // The opposite marker: same driver + same delivery date (a cycling route has
      // exactly one start and one end marker).
      const sameRoute = (d) => (
        d?.is_cycling_marker && d.id && d.id !== delivery.id &&
        (!delivery.delivery_date || !d.delivery_date || d.delivery_date === delivery.delivery_date) &&
        (!delivery.driver_id || !d.driver_id || d.driver_id === delivery.driver_id)
      );
      const sameSpot = (d) => (
        d?.is_cycling_marker && d.id && d.id !== delivery.id &&
        targetName && normalizeCyclingName(d.cycling_location_name) === targetName
      );
      const partners = [];
      for (const d of (allDeliveries || [])) {
        if ((sameRoute(d) || sameSpot(d)) && !partners.some((p) => p.id === d.id)) partners.push(d);
      }

      // Move this marker's spot, then the partner's own spot if it differs.
      const spotUpdates = [];
      if (matched?.id) spotUpdates.push({ id: matched.id, name: matched.name });
      for (const partner of partners) {
        const partnerSpot = matchCyclingLocation(partner, locations);
        if (partnerSpot?.id && !spotUpdates.some((sp) => sp.id === partnerSpot.id)) {
          spotUpdates.push({ id: partnerSpot.id, name: partnerSpot.name });
        }
      }
      for (const spot of spotUpdates) {
        try {
          await base44.entities.CyclingLocation.update(spot.id, { latitude: lat, longitude: lng });
          movedSpots.push(spot.name);
        } catch (err) {
          console.warn('[CyclingMarkerStopCard] saved CyclingLocation not moved:', spot?.name, err?.message);
        }
      }
      if (movedSpots.length) invalidateCyclingLocationCache();

      for (const marker of [delivery, ...partners]) {
        try {
          await updateDeliveryLocal(marker.id, {
            cycling_latitude: lat,
            cycling_longitude: lng,
            latitude: lat,
            longitude: lng,
          }, { skipSmartRefresh: false });
          markersMoved += 1;
        } catch (err) {
          console.warn('[CyclingMarkerStopCard] marker not moved:', marker?.id, err?.message);
        }
      }

      if (!markersMoved) throw new Error('Could not save the new marker position');

      const parts = [`${markersMoved} marker${markersMoved === 1 ? '' : 's'} moved${updateSource === 'crosshair' ? ' to crosshair' : ''}`];
      if (movedSpots.length) parts.push(`saved spot${movedSpots.length === 1 ? '' : 's'} ${movedSpots.map((n) => `"${n}"`).join(', ')} updated`);
      else if (targetName) parts.push('saved spot not found in library');
      toast.success('Cycling markers moved', { description: parts.join(' · ') });
    } catch (err) {
      toast.error('Update GPS failed', { description: err?.message || 'Could not read your location' });
    } finally {
      setUpdatingGps(false);
    }
  };
  const [isHovered, setIsHovered] = useState(false);
  const [isStarting, setIsStarting] = useState(false);
  const [isCompleting, setIsCompleting] = useState(false);
  const cardRef = useRef(null);
  // ── ACTION-TAP LOCK (Nov 13 2026, owner report) ──────────────────────────
  // Tapping Start/Complete used to open the card's dropdown menu: the action
  // fires on pointerdown and sets isCompleting/isStarting, which disables the
  // button in the same frame. The browser then has no enabled button to send
  // the synthetic click to, so the click retargets to the card container and
  // its onClick toggles menuOpen — the menu popped open just as the card went
  // away. Every action now raises a short lock that the card toggle honours,
  // and a click that started on an action button never toggles the menu.
  const actionLockUntilRef = useRef(0);
  const lockCardToggle = () => { actionLockUntilRef.current = Date.now() + 700; };
  const wrapperRef = useRef(null);
  const btnRef = useRef(null);
  const [matchedHeight, setMatchedHeight] = useState(null);

  const [locationName, setLocationName] = useState(null);

  // Use persisted cycling_location_name from the delivery record (set at creation time).
  // Fall back to async CyclingLocation GPS lookup only if the field is missing (legacy records).
  useEffect(() => {
    // Fast path: location name was persisted on the delivery record
    if (delivery?.cycling_location_name) { setLocationName(delivery.cycling_location_name); return; }
    const lat = delivery?.cycling_latitude;
    const lng = delivery?.cycling_longitude;
    if (lat == null || lng == null) {setLocationName(null);return;}
    // Legacy fallback: look up by GPS coords (shared module cache)
    _getCyclingLocations().then((results) => {
      const THRESH = 0.0005; // ~50m in degrees
      const match = (results || []).find((loc) =>
      Math.abs(loc.latitude - lat) < THRESH && Math.abs(loc.longitude - lng) < THRESH
      );
      setLocationName(match?.name || null);
    });
  }, [delivery?.cycling_latitude, delivery?.cycling_longitude, delivery?.cycling_location_name]);

  const FINISHED_STATUSES = ['completed', 'failed', 'cancelled'];
  const isFinishedDelivery = FINISHED_STATUSES.includes(delivery?.status);
  const routeHasIncompleteStops = (allDeliveries || []).some(
    (d) => d && d.driver_id === delivery?.driver_id && d.delivery_date === delivery?.delivery_date &&
    !FINISHED_STATUSES.includes(d.status) && d.status !== 'pending'
  );
  const routeCompleted = (allDeliveries || []).filter(
    (d) => d && d.driver_id === delivery?.driver_id && d.delivery_date === delivery?.delivery_date
  ).every((d) => FINISHED_STATUSES.includes(d.status));
  const shouldFade = isFinishedDelivery && routeHasIncompleteStops && !isSelected && !isHovered;

  const type = getCyclingType(delivery);
  const isCompleted = delivery?.status === 'completed';
  const isInTransit = delivery?.status === 'in_transit' || delivery?.status === 'en_route';
  const isNextDelivery = delivery?.isNextDelivery || false;
  // A cycling marker shows Complete only when it IS the active/next stop.
  // If isNextDelivery is false, always show the Start button regardless of status —
  // the driver needs to explicitly activate it (jump-queue), same as regular stop cards.
  const isActionable = isNextDelivery;
  const accentColor = type === 'end' ? END_COLOR : START_COLOR;
  // OWNER REPORT (Dec 9 2026): the Cycling Route End card read #18 while the
  // regular card right after it also read #18. Every other card shows the
  // gap-free display number; this one alone printed the raw stop_order. It now
  // uses the same display number, with the raw order only as a fallback.
  const stopNum = stopNumber(delivery) ?? stopOrder ?? '?';
  const cyclingLabel = type === 'end' ? 'Cycling End' : 'Cycling Start';
  const markerName = locationName || cyclingLabel;

  // Status label
  const statusLabel = isCompleted ? 'Done' : isInTransit ? 'In Transit' : 'Pending';
  const statusBg = isCompleted ? '#16a34a' : isInTransit ? '#2563eb' : accentColor + '22';
  const statusColor = isCompleted || isInTransit ? 'white' : accentColor;

  // Action button: once isNextDelivery (active), show Complete regardless of notes type.
  const actionLabel = 'Complete';
  const ActionIcon = CheckCircle2;

  const handleAction = (e) => {
    e?.preventDefault?.();
    e?.stopPropagation?.();
    lockCardToggle();
    if (!delivery?.id || isCompleting || isStarting) return;
    setIsCompleting(true);
    const now = new Date(), pad = (n) => String(n).padStart(2, '0');
    const localNow = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    try {
      // Preserve an existing arrival_time (e.g. set by the arrival detector when the
      // driver reached the marker) — Complete must only stamp the completion time.
      // Fall back to now only when no arrival_time was ever recorded.
      onComplete?.(delivery.id, 'completed', { actual_delivery_time: localNow, arrival_time: delivery.arrival_time || localNow });
      // Center the next isNextDelivery card after a brief delay for state to settle
      setTimeout(() => {
        const nextCard = (allDeliveries || []).find(
          (d) => d && d.id !== delivery.id && d.isNextDelivery === true &&
                 d.driver_id === delivery?.driver_id && d.delivery_date === delivery?.delivery_date
        );
        if (nextCard?.id) {
          window.dispatchEvent(new CustomEvent('centerStopCard', { detail: { deliveryId: nextCard.id } }));
        }
      }, 800);
    } finally {
      setTimeout(() => setIsCompleting(false), 8000);
    }
  };

  // Jump-queue Start: routes through handleStartDelivery (same as regular stop cards)
  // so the full isNextDelivery promotion/demotion flow runs correctly.
  const handleStart = (e) => {
    e?.preventDefault?.();
    e?.stopPropagation?.();
    lockCardToggle();
    if (!delivery?.id || isStarting || isCompleting) return;
    setIsStarting(true);
    try {
      if (onStartDelivery) {
        onStartDelivery(delivery.id);
      } else {
        onComplete?.(delivery.id, 'in_transit', {});
      }
    } finally {
      // Reset after a delay — the parent re-renders which updates the card state
      setTimeout(() => setIsStarting(false), 8000);
    }
  };

  const handleRestart = (e) => {
    e.stopPropagation();
    lockCardToggle();
    if (!delivery?.id) return;
    onComplete?.(delivery.id, 'pending', {});
  };

  // Match height to adjacent sibling card
  useEffect(() => {
    const el = wrapperRef.current;
    if (!el) return;

    const getSiblingHeight = () => {
      const parent = el.parentElement;
      if (!parent) return null;
      const siblings = Array.from(parent.children).filter((c) => c !== el);
      // Prefer left sibling, fall back to right
      const elIdx = Array.from(parent.children).indexOf(el);
      const leftSibling = siblings.filter((_, i) => Array.from(parent.children).indexOf(siblings[i]) < elIdx).pop();
      const rightSibling = siblings.find((_, i) => Array.from(parent.children).indexOf(siblings[i]) > elIdx);
      const target = leftSibling || rightSibling;
      return target ? target.offsetHeight : null;
    };

    const update = () => {
      const h = getSiblingHeight();
      if (h && h > 0) setMatchedHeight(h);
    };

    update();
    const observer = new ResizeObserver(update);
    const parent = el.parentElement;
    if (parent) {
      Array.from(parent.children).forEach((child) => {
        if (child !== el) observer.observe(child);
      });
    }
    return () => observer.disconnect();
  }, []);

  // Close menu on outside click
  useEffect(() => {
    if (!menuOpen) return;
    const handler = (e) => {
      if (!cardRef.current?.contains(e.target)) setMenuOpen(false);
    };
    document.addEventListener('mousedown', handler);
    document.addEventListener('touchstart', handler);
    return () => {
      document.removeEventListener('mousedown', handler);
      document.removeEventListener('touchstart', handler);
    };
  }, [menuOpen]);

  return (
    <div
      ref={wrapperRef}
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
      style={{
        width: '250px',
        flexShrink: 0,
        position: 'relative',
        display: 'flex',
        flexDirection: 'column',
        height: matchedHeight ? `${matchedHeight}px` : undefined,
        alignSelf: matchedHeight ? undefined : 'stretch',
        opacity: shouldFade ? 0.4 : 1,
        transition: 'opacity 0.2s ease-in-out'
      }}>
      
      {/* Card */}
      <div
        ref={cardRef}
        className="rounded-xl cursor-pointer select-none"
        style={{
          background: isCompleted ? '#f0fdf4' : 'var(--bg-white, white)',
          border: `2.5px solid ${accentColor}`,
          boxShadow: '0 2px 10px rgba(0,0,0,0.13)',
          padding: '8px 10px 8px',
          display: 'flex',
          flexDirection: 'column',
          height: '100%',
          position: 'relative',
          overflow: 'visible'
        }}
        onClick={(e) => {
          if (bulkSelectionEnabled) { onBulkSelectionChange?.(delivery.id, !isBulkSelected); return; }
          // A click retargeted from a just-disabled action button (or any click
          // that started on one) must never toggle the menu.
          if (Date.now() < actionLockUntilRef.current) return;
          if (e?.target?.closest?.('[data-stopcard-action]')) return;
          if (!isDispatcher) setMenuOpen((v) => !v);
          window.dispatchEvent(new CustomEvent('centerStopCard', { detail: { deliveryId: delivery?.id } }));
        }}>
        
        {/* Row 1: Stop # (top-left) | Cycling Start/End (center) | Status (top-right) */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '4px', marginBottom: '6px' }}>
          {/* Stop number badge - matches regular stop card style */}
          <Badge
            variant="secondary"
            className={`px-2 py-0.5 text-sm font-bold rounded-full inline-flex items-center border transition-colors justify-center shrink-0 ${bulkSelectionEnabled ? 'gap-1 min-w-[58px]' : 'w-[40px]'}`}
            style={{ backgroundColor: accentColor, color: 'white' }}>
            {bulkSelectionEnabled && (
              <div
                data-stopcard-checkbox="true"
                className="-m-1 flex h-7 w-7 items-center justify-center rounded-full"
                onClick={(e) => e.stopPropagation()}
                onPointerDown={(e) => e.stopPropagation()}
                onMouseDown={(e) => e.stopPropagation()}
                onTouchStart={(e) => e.stopPropagation()}
              >
                <Checkbox
                  checked={isBulkSelected}
                  onClick={(e) => e.stopPropagation()}
                  onPointerDown={(e) => e.stopPropagation()}
                  onMouseDown={(e) => e.stopPropagation()}
                  onTouchStart={(e) => e.stopPropagation()}
                  onCheckedChange={(checked) => onBulkSelectionChange?.(delivery.id, !!checked)}
                  aria-label="Select cycling marker"
                  className="h-5 w-5 border-white bg-white/90 data-[state=checked]:bg-white dark:bg-slate-900 data-[state=checked]:text-slate-900 dark:text-slate-100"
                />
              </div>
            )}
            <span className="pointer-events-none">#{stopNum}</span>
          </Badge>

          {/* Cycling label - center — matches patient name: text-xl font-semibold */}
          <div style={{ display: 'flex', alignItems: 'center', gap: '3px', flex: 1, justifyContent: 'center' }}>
            <span className="text-xl font-semibold truncate" style={{ color: accentColor }}>
              {cyclingLabel}
            </span>
          </div>

          {/* Status badge - top right */}
          <Badge
            className="text-xs font-bold px-1.5 py-0.5 rounded-full shrink-0"
            style={{
              backgroundColor: statusBg,
              color: statusColor,
              border: `1px solid ${accentColor}55`,
              fontSize: '10px'
            }}>
            
            {statusLabel}
          </Badge>
        </div>

        {/* Row 2: Marker name — matches address style: text-xs font-bold */}
        <div className="flex-1 flex items-center justify-center text-center font-bold text-xl text-soft" style={{ lineHeight: 1.3, padding: '2px 0' }}>
          {markerName}
        </div>

        {/* Row 3: Time info — matches regular stop card timing layout */}
        {(() => {
          const fmt = (dt) => {
            if (!dt) return null;
            const s = String(dt);
            if (s.includes('T')) return s.substring(11, 16);
            return s.substring(0, 5);
          };
          if (isCompleted) {
            const arrival = fmt(delivery?.arrival_time);
            const completion = fmt(delivery?.actual_delivery_time);
            if (!arrival && !completion) return null;
            return (
              <div className="flex items-center justify-center text-sm font-bold mb-1 text-label">
                {arrival && completion ? `${arrival} → ${completion}` : arrival || completion}
              </div>);

          }
          if (isInTransit) {
            const start = fmt(delivery?.delivery_time_start);
            const end = fmt(delivery?.delivery_time_end);
            if (!start && !end) return null;
            return (
              <div className="flex items-center justify-center text-xs font-bold mb-1 text-soft">
                {start && end ? `${start} → ${end}` : start ? `${start} →` : `← ${end}`}
              </div>);

          }
          return null;
        })()}

        {/* Bottom row: Navigate button (left) + action buttons (right) */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', marginTop: '6px' }}>
          {/* Navigate button — hidden once completed (all users) and hidden for dispatchers */}
          {(() => {
            if (isCompleted || isDispatcher) return null;
            const lat = delivery?.cycling_latitude;
            const lng = delivery?.cycling_longitude;
            if (lat == null || lng == null) return null;
            const navUrl = `https://www.google.com/maps/dir/?api=1&destination=${Number(lat)},${Number(lng)}`;
            // iOS PWA: go through the shared helper so Apple Maps is the
            // fallback instead of the Google web page (store nag).
            const openNav = () => openNavigationTo({ lat, lon: lng });
            return (
              <button
                onPointerDown={(e) => { e.preventDefault(); e.stopPropagation(); }}
                onClick={(e) => { e.preventDefault(); e.stopPropagation(); openNav(); }}
                className="flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs font-semibold"
                style={{ backgroundColor: accentColor + '22', color: accentColor, border: `1px solid ${accentColor}55`, cursor: 'pointer', whiteSpace: 'nowrap' }}>
                <Navigation size={12} />
                Navigate
              </button>
            );
          })()}
          <div style={{ display: 'flex', gap: '6px' }}>
          {!isDispatcher && !isCompleted && delivery?.status !== 'cancelled' && (
            isActionable ? (
              <button
                ref={btnRef}
                data-stopcard-action="complete"
                disabled={isCompleting || isStarting}
                onPointerDownCapture={handleAction}
                onPointerDown={(e) => { e.preventDefault(); e.stopPropagation(); }}
                onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); }}
                onTouchStart={(e) => { e.preventDefault(); e.stopPropagation(); }}
                onClick={(e) => { e.preventDefault(); e.stopPropagation(); }}
                className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-semibold disabled:opacity-60 disabled:cursor-not-allowed"
                style={{ backgroundColor: '#16a34a', color: 'white', border: 'none', cursor: 'pointer', whiteSpace: 'nowrap' }}>
                {isCompleting ? <Loader2 size={12} className="animate-spin" /> : <ActionIcon size={12} />}
                {isCompleting ? 'Working...' : actionLabel}
              </button>
            ) : (
              <button
                ref={btnRef}
                data-stopcard-action="start"
                disabled={isStarting || isCompleting}
                onPointerDownCapture={handleStart}
                onPointerDown={(e) => { e.preventDefault(); e.stopPropagation(); }}
                onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); }}
                onTouchStart={(e) => { e.preventDefault(); e.stopPropagation(); }}
                onClick={(e) => { e.preventDefault(); e.stopPropagation(); }}
                className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-semibold disabled:opacity-60 disabled:cursor-not-allowed"
                style={{ backgroundColor: '#2563eb', color: 'white', border: 'none', cursor: 'pointer', whiteSpace: 'nowrap' }}>
                {isStarting ? <Loader2 size={12} className="animate-spin" /> : <Clock size={12} />}
                {isStarting ? 'Working...' : 'Start'}
              </button>
            )
          )}
          {!isDispatcher && ['completed', 'cancelled'].includes(delivery?.status) && onRestart && !routeCompleted && (
            <button
              ref={btnRef}
              onClick={handleRestart}
              className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-semibold"
              style={{ backgroundColor: '#ff0000', color: 'white', border: 'none', cursor: 'pointer', whiteSpace: 'nowrap' }}>
              <RotateCcw size={12} />
              Restart
            </button>
          )}
          </div>
        </div>
      </div>

      {/* Dropdown menu — hidden for dispatchers */}
      <AnimatePresence>
        {menuOpen && !isDispatcher &&
        <motion.div
          initial={{ opacity: 0, y: 4, scale: 0.96 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: 4, scale: 0.96 }}
          transition={{ duration: 0.13 }}
          style={{
            position: 'absolute',
            bottom: '44px', // just above the action button area
            right: '8px',
            zIndex: 99999,
            background: 'white',
            borderRadius: '10px',
            boxShadow: '0 8px 30px rgba(0,0,0,0.22)',
            border: '1px solid #e2e8f0',
            padding: '4px',
            minWidth: '160px',
            whiteSpace: 'nowrap'
          }}
          onClick={(e) => e.stopPropagation()}>
          
            {/* Caret pointing down toward button */}
            <div style={{
            position: 'absolute', bottom: '-6px', right: '18px',
            width: 0, height: 0,
            borderLeft: '6px solid transparent', borderRight: '6px solid transparent',
            borderTop: '6px solid white',
            filter: 'drop-shadow(0 2px 2px rgba(0,0,0,0.08))'
          }} />

            <button
            onClick={handleUpdateGps}
            disabled={updatingGps}
            className="flex items-center gap-2 w-full px-3 py-2 rounded-lg text-left text-sm font-medium hover:bg-slate-50 dark:bg-slate-800 dark:hover:bg-slate-800"
            style={{ color: '#1e293b', background: 'none', border: 'none', cursor: updatingGps ? 'default' : 'pointer', opacity: updatingGps ? 0.6 : 1 }}>
            
              {updatingGps ? <Loader2 size={13} color="#64748b" className="animate-spin" /> : <Locate size={13} color="#64748b" />}
              Update GPS
            </button>

            <button
            onClick={() => {setMenuOpen(false);onEdit?.(delivery);}}
            className="flex items-center gap-2 w-full px-3 py-2 rounded-lg text-left text-sm font-medium hover:bg-slate-50 dark:bg-slate-800 dark:hover:bg-slate-800"
            style={{ color: '#1e293b', background: 'none', border: 'none', cursor: 'pointer' }}>
            
              <Pencil size={13} color="#64748b" />
              Edit Marker
            </button>

            <button
            onClick={() => {setMenuOpen(false);onDelete?.(delivery.id);}}
            className="flex items-center gap-2 w-full px-3 py-2 rounded-lg text-left text-sm font-medium hover:bg-red-50 dark:bg-red-950 dark:hover:bg-red-950"
            style={{ color: '#dc2626', background: 'none', border: 'none', cursor: 'pointer' }}>
            
              <Trash2 size={13} />
              Delete Marker
            </button>
          </motion.div>
        }
      </AnimatePresence>
    </div>);

}