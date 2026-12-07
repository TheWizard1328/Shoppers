import { useEffect, useMemo, useRef, useState } from 'react';
import { format } from 'date-fns';
import { CalendarIcon, X } from 'lucide-react';
import { base44 } from '@/api/base44Client';
import DateListPanel from '@/components/deliveries/DateListPanel';
import ExportRouteButton from '@/components/deliveries/ExportRouteButton';
import { userHasRole } from '@/components/utils/userRoles';

// OWNER REQUEST (Dec 7 2026): the Route Dates panel that lives beside the Route
// Management table now also slides out from the right of the dashboard. Admins
// get the selected driver's panel, dispatchers get the store-only panel, and the
// sidebar button that used to open the date/barcode print dialog opens this
// instead. Printing stays on each card (barcodes only), so that dialog is gone.
//
// Data: the dashboard only holds the selected day, so past dates are fetched on
// first open (never at boot) for the last 120 days, scoped to the viewer - store
// ids for a dispatcher, the selected driver for an admin, everyone for All.
const LOOKBACK_DAYS = 120;
const FETCH_LIMIT = 2000;

export default function RouteDatesDrawer({
  open,
  onClose,
  currentUser,
  selectedDriverId,
  selectedDate,
  stores = [],
  patients = [],
  onDateSelect,
}) {
  const isDispatcherOnly = userHasRole(currentUser, 'dispatcher') && !userHasRole(currentUser, 'admin');
  // OWNER REVISION (Dec 7 2026): drivers can open this drawer too, but a driver
  // must only ever see HIS OWN days. Without this branch a driver-only account
  // (whose dashboard filter is always 'all') would have fetched every driver's
  // deliveries for 120 days.
  const isDriverOnly = !userHasRole(currentUser, 'admin') && !userHasRole(currentUser, 'dispatcher') && userHasRole(currentUser, 'driver');
  const canExportManifests = userHasRole(currentUser, 'admin') || userHasRole(currentUser, 'dispatcher');
  const storeIds = useMemo(() => (currentUser?.store_ids || []).filter(Boolean), [currentUser?.store_ids]);
  const driverScopeId = selectedDriverId && selectedDriverId !== 'all' ? selectedDriverId : currentUser?.id;
  // Anything that changes the scope re-fetches once; reopening with the same
  // scope reuses what is already loaded.
  const loadKey = isDispatcherOnly
    ? `dispatcher|${storeIds.join(',')}`
    : isDriverOnly
      ? `driver|${driverScopeId || ''}`
      : `admin|${selectedDriverId || 'all'}`;
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const loadedKeyRef = useRef('');

  useEffect(() => {
    if (!open) return;
    if (loadedKeyRef.current === loadKey) return;
    let cancelled = false;
    (async () => {
      setLoading(true);
      setLoadError('');
      try {
        const start = new Date();
        start.setDate(start.getDate() - LOOKBACK_DAYS);
        const startStr = format(start, 'yyyy-MM-dd');
        let out = [];
        if (isDispatcherOnly) {
          for (const sid of storeIds) {
            const part = await base44.entities.Delivery.filter(
              { store_id: sid, delivery_date: { $gte: startStr } }, '-delivery_date', FETCH_LIMIT);
            if (Array.isArray(part)) out.push(...part);
          }
        } else if (isDriverOnly) {
          out = driverScopeId
            ? await base44.entities.Delivery.filter(
              { driver_id: driverScopeId, delivery_date: { $gte: startStr } }, '-delivery_date', FETCH_LIMIT)
            : [];
        } else if (selectedDriverId && selectedDriverId !== 'all') {
          out = await base44.entities.Delivery.filter(
            { driver_id: selectedDriverId, delivery_date: { $gte: startStr } }, '-delivery_date', FETCH_LIMIT);
        } else {
          out = await base44.entities.Delivery.filter(
            { delivery_date: { $gte: startStr } }, '-delivery_date', FETCH_LIMIT);
        }
        if (cancelled) return;
        const byId = new Map();
        (Array.isArray(out) ? out : []).forEach((d) => { if (d?.id) byId.set(d.id, d); });
        setRows([...byId.values()]);
        loadedKeyRef.current = loadKey;
      } catch (e) {
        if (!cancelled) setLoadError(e?.message || 'Could not load route dates.');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [open, loadKey, isDispatcherOnly, isDriverOnly, driverScopeId, storeIds, selectedDriverId]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e) => { if (e.key === 'Escape') onClose?.(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const selectedDateStr = selectedDate ? format(new Date(selectedDate), 'yyyy-MM-dd') : null;

  // OWNER REQUEST (Dec 7 2026): "give it an easier way to look at days without
  // actually switching to them if you actually need to". Tapping a day now only
  // highlights it inside the drawer - nothing on the dashboard changes and the
  // drawer stays open - and switching is a deliberate button press below. This
  // matters most for drivers, whose dashboard reloads its whole route on a date
  // change just to read a count.
  const [viewDate, setViewDate] = useState(null);
  useEffect(() => { if (open) setViewDate(selectedDateStr); }, [open, selectedDateStr]);

  const handleSelect = (value) => {
    setViewDate(String(value).slice(0, 10));
  };

  const handleOpenDay = () => {
    if (!viewDate) return;
    onDateSelect?.(new Date(`${viewDate}T00:00:00`));
    onClose?.();
  };

  return (
    <>
      <div
        aria-hidden="true"
        onClick={() => onClose?.()}
        className="fixed inset-0 transition-opacity duration-200"
        style={{
          zIndex: 10110,
          background: 'rgba(15,23,42,0.35)',
          opacity: open ? 1 : 0,
          pointerEvents: open ? 'auto' : 'none',
        }}
      />
      <aside
        role="dialog"
        aria-label="Route Dates"
        aria-hidden={!open}
        className="fixed top-0 right-0 h-full w-80 max-w-[85vw] flex flex-col bg-surface transition-transform duration-200 ease-out"
        style={{
          zIndex: 10120,
          borderLeft: '1px solid var(--border-slate-200)',
          transform: open ? 'translateX(0)' : 'translateX(100%)',
          boxShadow: open ? '-8px 0 24px rgba(15,23,42,0.18)' : 'none',
        }}
      >
        <div className="flex items-center gap-2 p-3" style={{ borderBottom: '1px solid var(--border-slate-100)' }}>
          <CalendarIcon className="w-5 h-5 text-body-2" />
          <h2 className="text-lg font-semibold" style={{ color: 'var(--text-slate-800)' }}>Route Dates</h2>
          <button
            type="button"
            onClick={() => onClose?.()}
            className="ml-auto h-8 w-8 flex items-center justify-center rounded-lg hover:bg-slate-100"
            aria-label="Close route dates"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {loading && <div className="px-3 py-2 text-xs text-body-2">Loading route dates…</div>}
        {loadError && <div className="px-3 py-2 text-xs text-red-600">{loadError}</div>}

        <div className="flex-1 overflow-y-auto p-2">
          <DateListPanel
            deliveries={rows}
            selectedDate={viewDate || selectedDateStr}
            onDateSelect={handleSelect}
            patients={patients}
            selectedDriverId={selectedDriverId}
            currentUser={currentUser}
          />
        </div>

        <div className="p-3 space-y-2" style={{ borderTop: '1px solid var(--border-slate-100)' }}>
          {viewDate && viewDate !== selectedDateStr && (
            <button
              type="button"
              onClick={handleOpenDay}
              className="w-full h-10 rounded-lg text-sm font-semibold text-white transition-colors"
              style={{ background: '#059669' }}
            >
              Open {format(new Date(`${viewDate}T00:00:00`), 'MMM d')} on the dashboard
            </button>
          )}
          {canExportManifests && (
            <ExportRouteButton
              currentUser={currentUser}
              driverFilter={selectedDriverId}
              selectedDate={selectedDate}
              driverFilteredDeliveries={rows}
              stores={stores}
            />
          )}
        </div>
      </aside>
    </>
  );
}
