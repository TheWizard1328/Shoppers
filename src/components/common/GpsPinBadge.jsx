import React, { useEffect, useState } from 'react';
import { Loader2, MapPin } from 'lucide-react';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { base44 } from '@/api/base44Client';
import { isCurrentDevicePrimary } from '@/components/utils/deviceManager';
import { isAppOwner } from '@/components/utils/userRoles';
import PatientStoreMapDialog from './PatientStoreMapDialog';
import InterStoreMapDialog from './InterStoreMapDialog';
import { useDevice } from '@/components/utils/DeviceContext';
import { edmontonTodayKey } from '@/components/utils/albertaTime';

// OWNER SPEC (Nov 12 2026): on an ACTIVE or FINISHED stop the App Owner's map
// badge opens the Stop Details "Polyline & Deviation Points" tool instead of the
// patient/store map. Lazy so leaflet + the route engine only load when opened.
const StopPolylineDeviationMap = React.lazy(() => import('@/components/admin/StopPolylineDeviationMap'));

// Stops that have a leg worth debugging: on the road, or already driven.
const POLYLINE_MAP_STATUSES = ['en_route', 'in_transit', 'completed', 'failed'];

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/**
 * The round green GPS pin badge (owner request Dec 1 2026).
 *
 * Pulled out of AddressActionBadges so it can sit on its OWN row: the owner
 * asked for every pin to move up beside the "Distance from store" badge on the
 * Store label row, instead of sitting next to the Change chip above the address
 * field. Behaviour is unchanged:
 *
 *  • App Owner + a stop on the road / already driven → Polyline & Deviation
 *    Points tool for that stop.
 *  • Everyone else (and pending stops) → patient + store map, plus the driver's
 *    live position when this device is the driver's primary.
 */
export default function GpsPinBadge({
  patient = null,
  store = null,
  delivery = null,
  currentUser = null,
  disabled = false,
  polylineDelivery = null, // full Delivery record from the Edit Delivery form (owner map routing)
  fromStore = null, // InterStore: green From marker
  toStore = null, // InterStore: blue To marker
  driverPin = null, // InterStore: driver marker when the driver is on duty
  className = '',
}) {
  const [mapOpen, setMapOpen] = useState(false);
  const [driverLocation, setDriverLocation] = useState(null);
  const [polylineTarget, setPolylineTarget] = useState(null); // stop shown in the polyline tool
  const [resolving, setResolving] = useState(false);
  // Desktop / tablet landscape: the map panel is centred in the map area (right
  // of the dashboard sidebar) and 50% wider — same rule the Edit forms follow.
  const { isMobile: isPhoneLayout } = useDevice();

  // Keep the open polyline panel in step with edits made on OTHER devices
  // (owner request Nov 13 2026): the dialog holds a snapshot, so a deviation
  // point added or deleted elsewhere never reached it. Re-read the record
  // whenever the live deliveries land, and only swap when something changed.
  useEffect(() => {
    if (!polylineTarget?.id) return undefined;
    const refresh = async () => {
      const id = polylineTarget.id;
      const same = (a, b) =>
        String(a?.updated_date || '') === String(b?.updated_date || '') &&
        String(a?.encoded_polyline || '') === String(b?.encoded_polyline || '') &&
        JSON.stringify(a?.deviation_waypoints || []) === JSON.stringify(b?.deviation_waypoints || []);
      let fresh = (Array.isArray(window.__appDeliveries) ? window.__appDeliveries : [])
        .find((d) => String(d?.id) === String(id)) || null;
      if (!fresh) {
        try {
          const { offlineDB } = await import('@/components/utils/offlineDatabase');
          fresh = await offlineDB.getById(offlineDB.STORES.DELIVERIES, id);
        } catch (_) { fresh = null; }
      }
      if (!fresh) return;
      setPolylineTarget((prev) => (prev && String(prev.id) === String(fresh.id) && same(prev, fresh) ? prev : fresh));
    };
    window.addEventListener('deliveriesUpdated', refresh);
    return () => window.removeEventListener('deliveriesUpdated', refresh);
  }, [polylineTarget?.id]);

  // The stop the owner wants to debug. Edit Delivery hands over the record; Edit
  // Patient has no stop context, so the patient's own stop is resolved — today's
  // first, else the newest one that is on the road or already driven.
  const resolvePolylineStop = async () => {
    const mirror = Array.isArray(window.__appDeliveries) ? window.__appDeliveries : [];
    if (polylineDelivery?.id) {
      const fresh = mirror.find((d) => String(d?.id) === String(polylineDelivery.id));
      return fresh || polylineDelivery;
    }
    const pid = patient?.id || patient?.patient_id || null;
    if (!pid) return null;
    let rows = mirror.filter((d) => String(d?.patient_id) === String(pid));
    if (rows.length === 0) {
      try {
        rows = (await base44.entities.Delivery.filter({ patient_id: String(pid) })) || [];
      } catch { rows = []; }
    }
    const relevant = rows.filter((d) => POLYLINE_MAP_STATUSES.includes(String(d?.status || '').toLowerCase()));
    if (relevant.length === 0) return null;
    const today = edmontonTodayKey();
    const todays = relevant.filter((d) => String(d?.delivery_date || '').slice(0, 10) === today);
    const pool = todays.length ? todays : relevant;
    return pool.slice().sort((a, b) =>
      String(b?.delivery_date || '').localeCompare(String(a?.delivery_date || '')) ||
      (Number(b?.stop_order) || 0) - (Number(a?.stop_order) || 0)
    )[0];
  };

  const openMap = async () => {
    // InterStore tab (owner spec Dec 22 2026): the green badge maps the chosen
    // From and To stores in their own green and blue, plus the driver when on
    // duty — no patient or single-store fallback on this path.
    if (fromStore || toStore) {
      setMapOpen(true);
      return;
    }
    // App Owner + active/finished stop → Polyline & Deviation Points tool.
    // Pending (and staged/cancelled) stops keep the patient/store map.
    if (isAppOwner(currentUser)) {
      setResolving(true);
      try {
        const stop = await resolvePolylineStop();
        if (stop && POLYLINE_MAP_STATUSES.includes(String(stop?.status || '').toLowerCase())) {
          setPolylineTarget(stop);
          return;
        }
      } catch (err) {
        console.warn('[GpsPinBadge] stop resolution failed:', err?.message);
      } finally {
        setResolving(false);
      }
    }
    setMapOpen(true);
    if (driverLocation || !currentUser?.id) return;
    const lat = num(currentUser?.current_latitude);
    const lng = num(currentUser?.current_longitude);
    if (lat === null || lng === null) return;
    try {
      const primary = await isCurrentDevicePrimary(currentUser.id);
      if (primary) {
        setDriverLocation({
          latitude: lat,
          longitude: lng,
          name: currentUser.full_name || currentUser.user_name || 'You',
        });
      }
    } catch { /* driver pin is a bonus, never a blocker */ }
  };

  const roundBase =
    'inline-flex items-center justify-center h-6 w-6 shrink-0 rounded-full border transition-colors select-none';
  // index.css gives EVERY button a 44px min-height (touch targets). This is
  // meant to be a 24px round chip, so the rule is neutralised inline — an inline
  // style is the only thing that beats it without !important games elsewhere.
  const roundStyle = { minHeight: 0, minWidth: 0, padding: 0, height: 24, width: 24, flex: '0 0 auto' };
  const enabledCls =
    'bg-emerald-100 text-emerald-700 border-emerald-300 hover:bg-emerald-200 dark:bg-emerald-900/40 dark:text-emerald-300 dark:border-emerald-700 dark:hover:bg-emerald-900/70';
  const disabledCls =
    'bg-slate-100 text-slate-400 border-slate-200 dark:bg-slate-800 dark:text-slate-500 dark:border-slate-700 cursor-not-allowed opacity-60';

  return (
    <>
      <button
        type="button"
        onClick={openMap}
        disabled={disabled || resolving}
        title={isAppOwner(currentUser)
          ? 'App Owner: a pending stop shows the patient/store map; a stop on the road or already driven opens Polyline & Deviation Points'
          : 'Show the patient, the store and this driver on a map'}
        aria-label="Show map"
        style={roundStyle}
        className={`${roundBase} ${disabled ? disabledCls : enabledCls} ${className}`}>
        {resolving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <MapPin className="w-3.5 h-3.5" />}
      </button>

      {(fromStore || toStore) ?
      <InterStoreMapDialog
        open={mapOpen}
        onClose={() => setMapOpen(false)}
        fromStore={fromStore}
        toStore={toStore}
        driverPin={driverPin} /> :

      <PatientStoreMapDialog
        open={mapOpen}
        onClose={() => setMapOpen(false)}
        patient={patient}
        store={store}
        driverLocation={driverLocation} />

      }

      {/* Polyline & Deviation Points (App Owner, active/finished stops only) —
          the same tool the Stop Details side panel renders. */}
      <Dialog open={!!polylineTarget} onOpenChange={(o) => { if (!o) setPolylineTarget(null); }}>
        <DialogContent
          /* The Edit Delivery / Edit Patient forms are full-screen layers at
             z-[10020] desktop and z-[60000] on a phone, and the messaging panel
             is 60000 too, so a stock dialog (overlay 10000 / content 10001)
             opened from inside them rendered BEHIND the form (owner report
             Nov 12 2026). OWNER REPORT Nov 17 2026: "raise the z level of the
             deviation point editor ... the map editor is behind these forms" —
             the old 10060/10070 still lost to the 60000 forms, so both layers now
             sit above every form, panel, header (51000) and nav in the app. */
          overlayClassName={`z-[70500] ${isPhoneLayout ? '' : 'map-dialog-overlay-wide'}`}
          className={`z-[70600] max-h-[92vh] overflow-y-auto p-3 sm:p-4 ${isPhoneLayout ? 'max-w-2xl w-[96vw]' : 'map-dialog-wide'}`}>
          <DialogHeader>
            <DialogTitle className="text-sm">
              Polyline &amp; Deviation Points
              {polylineTarget?.status ? <span className="ml-1.5 text-[11px] font-normal text-slate-500 dark:text-slate-400">· {String(polylineTarget.status).replace(/_/g, ' ')}</span> : null}
            </DialogTitle>
          </DialogHeader>
          {polylineTarget &&
          <React.Suspense fallback={<div className="flex items-center justify-center py-10 text-xs text-slate-500 dark:text-slate-400"><Loader2 className="w-4 h-4 mr-2 animate-spin" /> Loading map…</div>}>
              <StopPolylineDeviationMap delivery={polylineTarget} mapHeight={isPhoneLayout ? 240 : 630} />
            </React.Suspense>
          }
        </DialogContent>
      </Dialog>
    </>
  );
}