import { useEffect, useMemo, useRef, useState } from 'react';
import { format } from 'date-fns';
import { CalendarIcon, Loader2, X } from 'lucide-react';
import { base44 } from '@/api/base44Client';
import DateListPanel from '@/components/deliveries/DateListPanel';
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
  // OWNER DIRECTIVE (Dec 15 2026): "the Route dates side bar and routes page
  // should be gated for the Store owners Stores only." A store_owner viewer loads
  // per store exactly like a dispatcher, never the whole company (it used to fall
  // through to the admin branch and fetch every store's deliveries for 120 days).
  // An admin/app-owner account that also carries store_owner keeps the admin view.
  const isStoreOwnerViewer = userHasRole(currentUser, 'store_owner') && !userHasRole(currentUser, 'admin');
  const isDispatcherOnly = userHasRole(currentUser, 'dispatcher') && !userHasRole(currentUser, 'admin');
  // OWNER REVISION (Dec 7 2026): drivers can open this drawer too, but a driver
  // must only ever see HIS OWN days. Without this branch a driver-only account
  // (whose dashboard filter is always 'all') would have fetched every driver's
  // deliveries for 120 days.
  const isDriverOnly = !userHasRole(currentUser, 'admin') && !userHasRole(currentUser, 'dispatcher') && userHasRole(currentUser, 'driver');
  const storeIds = useMemo(() => (currentUser?.store_ids || []).filter(Boolean), [currentUser?.store_ids]);
  const driverScopeId = selectedDriverId && selectedDriverId !== 'all' ? selectedDriverId : currentUser?.id;
  // Anything that changes the scope re-fetches once; reopening with the same
  // scope reuses what is already loaded.
  const loadKey = isStoreOwnerViewer
    ? `storeowner|${storeIds.join(',')}`
    : isDispatcherOnly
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
        if (isStoreOwnerViewer || isDispatcherOnly) {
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
  }, [open, loadKey, isStoreOwnerViewer, isDispatcherOnly, isDriverOnly, driverScopeId, storeIds, selectedDriverId]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e) => { if (e.key === 'Escape') onClose?.(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const selectedDateStr = selectedDate ? format(new Date(selectedDate), 'yyyy-MM-dd') : null;

  // OWNER REPORT (Dec 7 2026): "if we select a card on that new sidebar it's not
  // actually closing the sidebar switching to that date like it does for
  // dispatchers". The highlight-only step made the tap look dead to admins and
  // drivers, so a card now switches the dashboard to that day and closes the
  // drawer for EVERY role, which is what the dispatcher path already did.
  const handleSelect = (value) => {
    const d = value instanceof Date ? value : new Date(`${String(value).slice(0, 10)}T00:00:00`);
    onDateSelect?.(d);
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
        className="fixed top-0 left-0 h-full w-80 max-w-[85vw] flex flex-col bg-surface transition-transform duration-200 ease-out"
        style={{
          zIndex: 10120,
          borderRight: '1px solid var(--border-slate-200)',
          transform: open ? 'translateX(0)' : 'translateX(-100%)',
          boxShadow: open ? '8px 0 24px rgba(15,23,42,0.18)' : 'none',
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

        {loadError && <div className="px-3 py-2 text-xs text-red-600">{loadError}</div>}

        <div className="flex-1 overflow-y-auto p-2">
          {/* OWNER REQUEST (Dec 7 2026): the first open fetches 120 days, so show a
              centred spinner with the word Loading... instead of a thin text line. */}
          {loading ? (
            <div className="h-full flex flex-col items-center justify-center gap-3 text-body-2" role="status" aria-live="polite">
              <Loader2 className="w-7 h-7 animate-spin" />
              <p className="text-sm font-medium">Loading...</p>
            </div>
          ) : (
          <DateListPanel
            deliveries={rows}
            selectedDate={selectedDateStr}
            onDateSelect={handleSelect}
            patients={patients}
            selectedDriverId={selectedDriverId}
            currentUser={currentUser}
          />
          )}
        </div>

      </aside>
    </>
  );
}
