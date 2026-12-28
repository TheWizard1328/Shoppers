import { AnimatePresence } from "framer-motion";
import { getDriverDailyTotals, buildTotalsFromDeliveries } from '@/components/utils/driverDailyTotals';
import { base44 } from "@/api/base44Client";
import { isInterStoreDelivery } from '@/components/utils/interStoreDisplayName';
import { Button } from "@/components/ui/button";
import { format } from 'date-fns';
import PatientHistoryPanel from '@/components/dashboard/PatientHistoryPanel';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import DeliveryForm from "@/components/deliveries/DeliveryForm";
import PatientForm from "@/components/patients/PatientForm";
import RouteOptimizationSettings from "@/components/dashboard/RouteOptimizationSettings";
import { userHasRole } from "@/components/utils/userRoles";
import RouteNotification from "@/components/dashboard/RouteNotification";
import ProactiveAlertSystem from "@/components/dashboard/ProactiveAlertSystem";
import DispatcherPickupNotification from '@/components/dashboard/DispatcherPickupNotification';
import ReconcileToast from '@/components/dashboard/ReconcileToast';
import QuickRouteAdjustments from '@/components/dashboard/QuickRouteAdjustments';
import ModeSelectionDialog from '@/components/dashboard/ModeSelectionDialog';
import useModeRouteDialog from '@/components/dashboard/useModeRouteDialog';

import EndOfDayStatsDialog from '@/components/dashboard/EndOfDayStatsDialog';

import { useEffect, useMemo, useState } from 'react';

export default function DashboardDialogs({
  currentUser, isDriver, isDispatcher,
  deliveries, patients, stores, drivers, appUsers, cities,
  filteredDeliveries, deliveriesWithStopOrder,
  selectedDate, selectedDateStr, selectedDriverId,
  driverLocation,
  // Forms
  showDeliveryForm, setShowDeliveryForm, editingDelivery, setEditingDelivery, interstorePrefill,
  showPatientForm, setShowPatientForm, editingPatient, setEditingPatient,
  patientFormCallback, setPatientFormCallback, patientFormMode, setPatientFormMode,
  showOptimizationSettings, setShowOptimizationSettings,
  showQuickAdjustments, setShowQuickAdjustments,
  // Handlers
  handleSaveDelivery, handleSavePatient, handleCreatePatientFromDelivery,
  newPatientDefaultStoreId, handleDeliveryDefaultStoreChange,
  handleQuickReorder, handleAddDelay, handleStartDelivery,
  // Modals
  showRouteSummary, setShowRouteSummary, summaryDriver, setSummaryDriver,
  showEndOfDayStats, setShowEndOfDayStats, endOfDayDriver, setEndOfDayDriver,
  isEntityUpdating,
  routeNotification, setRouteNotification,
  // Stats from dashboard card
  performanceStats, localStats,
  // AI
  isAIEnabled,
  // Misc
  refreshUser,
  // Mode dialog (cycling)
  setPreferredTravelMode,
}) {
  // ── ROUTE OPTIMIZATION PANEL BOX (owner report Nov 16 2026, take 2) ────────
  // Height measurements alone were not enough: subtracting the nav's HEIGHT from
  // the viewport leaves a strip, because the nav element sits above the phone's
  // safe-area padding and its own wrapper adds a band. So the panel box is
  // measured as two EDGES instead - the bottom edge of the in-app header and the
  // TOP edge of the bottom nav - and the panel is given that exact pixel height,
  // like the edit forms do with window.visualViewport.height. Measured only while
  // the panel is open, re-measured on resize / orientation / visualViewport and by
  // a slow poll so late chrome layout cannot leave a gap.
  // OWNER DIRECTIVE (Dec 14 2026): dispatchers and store owners have no route
  // optimization settings. Admins (including the app owner) keep them.
  const _roleIsAdmin = !!currentUser && userHasRole(currentUser, 'admin');
  const optimizationSettingsBlocked = !!currentUser && !_roleIsAdmin &&
    (!!isDispatcher || userHasRole(currentUser, 'store_owner'));
  const [_panelBox, setPanelBox] = useState(null);
  const [_panelHasNav, setPanelHasNav] = useState(false);
  const [_panelFill, setPanelFill] = useState(false);
  useEffect(() => {
    if (!showOptimizationSettings || typeof window === 'undefined') { setPanelBox(null); return undefined; }
    const read = () => {
      const vv = Math.round(window.visualViewport?.height || window.innerHeight || 0);
      if (!vv) return;
      const hd = document.querySelector('[data-mobile-header]')?.getBoundingClientRect();
      const nv = document.querySelector('[data-mobile-bottom-nav]')?.getBoundingClientRect();
      const hasNav = !!nv && nv.top > vv * 0.35;
      const top = hd && hd.bottom > 0 && hd.bottom < vv * 0.45 ? Math.round(hd.bottom) : 0;
      // OWNER REPORT (Dec 1 2026): a strip of empty space sat between the panel's
      // footer and the bottom nav. The pixel box was only applied when a bottom nav
      // was found; without one the panel fell back to a centred, content-sized
      // 90vh card, so the leftover height showed as that gap. On a phone/tablet the
      // panel now ALWAYS fills header-bottom -> nav-top (or the viewport bottom when
      // there is no nav), so nothing is left over. Desktop keeps the centred card.
      const mobileLike = typeof window !== 'undefined'
        && (window.innerWidth <= 1024 || (window.matchMedia?.('(pointer: coarse)').matches ?? false));
      const bottomEdge = hasNav ? Math.round(nv.top) : vv;
      const height = Math.max(240, bottomEdge - top);
      // Distance from the viewport bottom up to the nav's top edge. The panel is
      // anchored with top + bottom instead of top + height so its bottom edge is
      // pinned to the nav (or the viewport) and cannot land short, which is what
      // left the empty strip under the footer (owner report Dec 1 2026).
      const bottomOffset = Math.max(0, vv - bottomEdge);
      setPanelHasNav(hasNav);
      setPanelFill(mobileLike && height > 0);
      setPanelBox((prev) => (prev && prev.top === top && prev.height === height && prev.bottomOffset === bottomOffset
        ? prev
        : { top, height, bottomOffset }));
    };
    read();
    window.addEventListener('resize', read);
    window.addEventListener('orientationchange', read);
    window.visualViewport?.addEventListener?.('resize', read);
    const poll = setInterval(read, 800);
    return () => {
      window.removeEventListener('resize', read);
      window.removeEventListener('orientationchange', read);
      window.visualViewport?.removeEventListener?.('resize', read);
      clearInterval(poll);
    };
  }, [showOptimizationSettings]);

  const [historyPatient, setHistoryPatient] = useState(null);
  // ── End-of-Day "Best Day" history (owner report Oct 28 2026) ──────────────
  // The panel used to receive only TODAY's deliveries, so today always won. Load
  // the selected driver's real per-date stop totals for the year when the panel
  // opens. Declared at the top of the component (before any return) so the hook
  // order is stable.
  const [eodDailyTotals, setEodDailyTotals] = useState(null);
  const [eodBestDayScope, setEodBestDayScope] = useState('driver');
  const eodDriverId = useMemo(() => {
    if (!selectedDriverId || selectedDriverId === 'all') return null;
    const d = endOfDayDriver
      || appUsers?.find(au => au?.user_id === selectedDriverId)
      || drivers?.find(x => x?.id === selectedDriverId);
    return d?.user_id || d?.id || selectedDriverId || null;
  }, [selectedDriverId, endOfDayDriver, appUsers, drivers]);
  const eodYear = useMemo(() => {
    const y = Number(format(selectedDate || new Date(), 'yyyy'));
    return Number.isFinite(y) ? y : new Date().getFullYear();
  }, [selectedDate]);
  useEffect(() => {
    if (!showEndOfDayStats) return undefined;
    let alive = true;
    setEodDailyTotals(null);
    // Scope is known from the selection alone, so set it before the await: the
    // today-override guard in the dialog must not run against fleet history.
    setEodBestDayScope(eodDriverId ? 'driver' : 'all');
    // OWNER REQUEST (Nov 20 2026): with "All drivers" / "Show all" selected the
    // panel compares against the FLEET's best day of the year. eodDriverId is
    // null there, which the helper now turns into the fleet-wide aggregate.
    getDriverDailyTotals({ driverId: eodDriverId, year: eodYear, localDeliveries: deliveries || [] })
      .then((res) => {
        if (!alive) return;
        const days = Array.isArray(res?.days) ? res.days : buildTotalsFromDeliveries(deliveries || [], eodYear, eodDriverId);
        setEodDailyTotals(days);
        setEodBestDayScope(res?.scope || (eodDriverId ? 'driver' : 'all'));
      })
      .catch(() => {
        if (!alive) return;
        setEodDailyTotals(buildTotalsFromDeliveries(deliveries || [], eodYear, eodDriverId));
        setEodBestDayScope(eodDriverId ? 'driver' : 'all');
      });
    return () => { alive = false; };
  }, [showEndOfDayStats, eodDriverId, eodYear]);

  useEffect(() => {
    const handler = (e) => {
      const { patient, patientId } = e.detail || {};
      if (patient) {
        setHistoryPatient(patient);
      } else if (patientId) {
        const found = patients?.find((p) => p?.id === patientId);
        setHistoryPatient(found || null);
      }
    };
    window.addEventListener('openPatientHistoryPanel', handler);
    return () => window.removeEventListener('openPatientHistoryPanel', handler);
  }, [patients]);

  const {
    modeDialogOpen, setModeDialogOpen,
    nearbyModeStops, selectedModeStopIds, toggleModeStop,
    returnToCurrentLocation, toggleReturnToCurrentLocation,
    handleModeOptimize, isOptimizingModeRoute,
  } = useModeRouteDialog({
    currentUser,
    appUsers,
    driverLocation,
    deliveriesWithStopOrder,
    patients,
    stores,
    setPreferredTravelMode: setPreferredTravelMode || (() => {}),
    selectedDate,
  });

  // NOTE: openCyclingModeDialog is handled by useModeRouteDialog (pre-seeds cycling stops).
  // No duplicate listener here.

  return (
    <>
      <AnimatePresence>
        {showDeliveryForm && <DeliveryForm delivery={editingDelivery} patients={patients} stores={stores} drivers={drivers} cities={cities} onSave={handleSaveDelivery} onCancel={() => { setShowDeliveryForm(false); setEditingDelivery(null); }} suggestedDate={format(selectedDate, 'yyyy-MM-dd')} currentUser={currentUser} allDeliveries={deliveries} onCreatePatient={handleCreatePatientFromDelivery} onDefaultStoreChange={handleDeliveryDefaultStoreChange} initialDriverId={selectedDriverId && selectedDriverId !== 'all' ? selectedDriverId : null} defaultToPickupMode={!!editingDelivery && !editingDelivery.patient_id} openMode={interstorePrefill ? 'interstore_add' : (editingDelivery && !editingDelivery.patient_id && isInterStoreDelivery(editingDelivery.delivery_id) ? 'interstore_edit' : 'add_to_route')} interStorePrefill={interstorePrefill} />}
      </AnimatePresence>

      <AnimatePresence>
        {showPatientForm && <PatientForm patient={editingPatient} stores={stores} cities={[]} currentUser={currentUser} allPatients={patients} duplicateMode={patientFormMode} defaultStoreId={newPatientDefaultStoreId} onSave={handleSavePatient} onCancel={() => { setShowPatientForm(false); setEditingPatient(null); setPatientFormCallback(null); setPatientFormMode(null); }} returnPatientOnSave={!!patientFormCallback} onCreateDuplicate={(p) => { setPatientFormMode('newAddress'); setEditingPatient(p); }} />}
      </AnimatePresence>

      {/* OWNER DIRECTIVE (Dec 14 2026): dispatchers and store owners must not have
          access to the route optimization settings. The gear that opens this is
          gone for them, and this second gate means a stale open flag (or any
          future entry point) cannot show it either. Admins keep it. */}
      <Dialog open={showOptimizationSettings && !optimizationSettingsBlocked} onOpenChange={setShowOptimizationSettings}>
        <DialogContent
          // OWNER REQUEST (Dec 1 2026): the X is gone from this panel - the
          // static footer's Cancel button is the way out. [&>button.absolute]
          // targets only DialogContent's own built-in close button.
          className="max-w-2xl p-0 z-[62000] flex flex-col overflow-hidden [&>button.absolute]:hidden"
          style={{
            display: 'flex', flexDirection: 'column', minHeight: 0,
            ...(_panelFill && _panelBox
              // PHONE / TABLET WITH A BOTTOM NAV: full-bleed, exact pixel height
              // between the header's bottom edge and the nav's top edge.
              ? { top: `${_panelBox.top}px`, left: 0, right: 0,
                  bottom: `${_panelBox.bottomOffset || 0}px`, width: '100%',
                  maxWidth: 'none', height: 'auto', maxHeight: 'none',
                  transform: 'none', borderRadius: 0 }
              // TABLET LANDSCAPE / PC: centred card sized to content, capped at 90vh.
              : { maxHeight: '90vh' }),
          }}>

          <RouteOptimizationSettings onClose={() => setShowOptimizationSettings(false)} currentUser={currentUser} fullBleed={_panelFill && !!_panelBox} />
        </DialogContent>
      </Dialog>

      <AnimatePresence>
        {showEndOfDayStats && (() => {
          const isAllDrivers = !selectedDriverId || selectedDriverId === 'all';
          const selectedDriver = endOfDayDriver ||
            (!isAllDrivers
              ? (appUsers.find(au => au?.user_id === selectedDriverId) || drivers.find(d => d?.id === selectedDriverId))
              : null) ||
            (isAllDrivers ? { user_name: 'All Drivers' } : currentUser);
          return (
            <EndOfDayStatsDialog
              isOpen={showEndOfDayStats}
              onClose={() => { setShowEndOfDayStats(false); setEndOfDayDriver(null); }}
              deliveries={filteredDeliveries}
              allYearDeliveries={deliveries || []}
              dailyTotals={eodDailyTotals}
              bestDayScope={eodBestDayScope}
              driver={selectedDriver}
              deliveryDate={format(selectedDate, 'yyyy-MM-dd')}
              isProcessing={isEntityUpdating}
              performanceStats={performanceStats}
              localStats={localStats}
              isRouteComplete={!!endOfDayDriver}
            />
          );
        })()}
      </AnimatePresence>

      <RouteNotification notification={routeNotification} onDismiss={() => setRouteNotification(null)} onNavigate={() => {
        const finishedStatuses = ['completed', 'failed', 'cancelled'];
        const next = deliveriesWithStopOrder.find(d => d && d.isNextDelivery && !finishedStatuses.includes(d.status));
        if (next) { const el = document.getElementById(`stop-card-${next.id}`); if (el) el.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' }); }
      }} />

      {isDriver && isAIEnabled && <ProactiveAlertSystem currentUser={currentUser} deliveries={filteredDeliveries} patients={patients} stores={stores} driverLocation={driverLocation} isEnabled={isAIEnabled} onAlert={() => {}} />}

      <ReconcileToast />

      <ModeSelectionDialog
        open={modeDialogOpen}
        onOpenChange={setModeDialogOpen}
        modeLabel="Cycling"
        nearbyStops={nearbyModeStops}
        selectedStopIds={selectedModeStopIds}
        onToggleStop={toggleModeStop}
        returnToCurrentLocation={returnToCurrentLocation}
        onToggleReturn={toggleReturnToCurrentLocation}
        onOptimize={handleModeOptimize}
        isSubmitting={isOptimizingModeRoute}
      />

      <DispatcherPickupNotification deliveries={deliveries} stores={stores} appUsers={appUsers} currentUser={currentUser} isDispatcher={isDispatcher} />

      <PatientHistoryPanel
        patient={historyPatient}
        currentUser={currentUser}
        onClose={() => {
          setHistoryPatient(null);
          window.dispatchEvent(new CustomEvent('patientHistoryPanelClosed'));
        }}
        onEditDelivery={(delivery) => {
          setHistoryPatient(null);
          setEditingDelivery(delivery);
          setShowDeliveryForm(true);
        }}
      />

      <Dialog open={isDriver ? showQuickAdjustments : false} onOpenChange={(open) => {
        if (!open) {
          setShowQuickAdjustments(false);
          window.dispatchEvent(new CustomEvent('resumeBackgroundSync'));
        } else {
          window.dispatchEvent(new CustomEvent('pauseBackgroundSync'));
          // OWNER REQUEST (Dec 28 2026): collapse the stats card when the Adjust
          // panel opens, so the route list is not fighting the stats panel for space.
          window.dispatchEvent(new CustomEvent('collapseStatsCard'));
          setShowQuickAdjustments(true);
        }
      }}>
        <DialogContent className="max-w-[300px] max-h-[80vh] overflow-hidden flex flex-col z-[10001] text-body bg-surface border-surface">
          <DialogHeader><DialogTitle className="text-body">Quick Route Adjustments</DialogTitle></DialogHeader>
          <QuickRouteAdjustments
            deliveries={deliveriesWithStopOrder}
            patients={patients}
            stores={stores}
            onCancel={() => setShowQuickAdjustments(false)}
            onReoptimize={async (reorderPayload) => {
              try {
                const orderedDeliveryIds = reorderPayload.map(u => u.id);
                const deliveryDate = format(selectedDate, 'yyyy-MM-dd');
                const targetDriverId = selectedDriverId && selectedDriverId !== 'all' ? selectedDriverId : currentUser.id;

                const allRouteDeliveries = (deliveriesWithStopOrder || [])
                  .filter(d => d && d.driver_id === targetDriverId && d.delivery_date === deliveryDate)
                  .sort((a, b) => (a.stop_order || 0) - (b.stop_order || 0));

                const activeIds = new Set(orderedDeliveryIds);
                const finishedStatuses = new Set(['completed', 'failed', 'cancelled']);
                const nonActiveDeliveries = allRouteDeliveries.filter(d => !activeIds.has(d.id));

                const finishedDeliveries = nonActiveDeliveries
                  .filter(d => finishedStatuses.has(d.status))
                  .sort((a, b) => (a.stop_order || 0) - (b.stop_order || 0));
                const pendingDeliveries = nonActiveDeliveries.filter(d => !finishedStatuses.has(d.status));

                const fullOrderedIds = [
                  ...finishedDeliveries.map(d => d.id),
                  ...orderedDeliveryIds,
                  ...pendingDeliveries.map(d => d.id)
                ];

                // ── isNextDelivery reassignment (owner report Dec 3 2026) ────
                // "I had the is next delivery stop set to Diana twice and it kept
                // resetting to the stop closest to him instead of the first stop in
                // the manual adjust list."
                // The panel's first row IS the admin's chosen next stop, so the flag
                // is now ASSERTED on it on every Reoptimize instead of only when it
                // happens to differ from the current holder. The old gate skipped the
                // write when the flag already matched, which left a drifted flag (put
                // back by the guard or by an optimizer pass) untouched and made the
                // manual choice lose.
                const newFirstActiveId = orderedDeliveryIds[0];

                // ── Stop-order pre-write: no-op gate + silent bulk (Oct 22 2026) ──
                // Owner report: "polylines not regenerating after the reoptimize
                // button, even without reordering." Root cause: this block fired
                // ONE user-scoped Delivery.update per stop — with no reorder every
                // write was an identical-value no-op, and a single 429 rejected
                // the Promise.all, which the catch turned into a SILENT abort
                // BEFORE the coordinator ran. Polylines never regenerated, and a
                // manual reorder hit the same abort (Sharuk's stale blue leg).
                // Fix: (1) skip stops whose values don't change, (2) commit the
                // rest in ONE silent bulk (built-in chunked retry), (3) a write
                // failure is non-fatal — the coordinator's writeBatch re-writes
                // stop_order atomically with the regenerated polylines anyway.
                const byIdForWrite = new Map(allRouteDeliveries.map(d => [d.id, d]));
                const stopOrderUpdates = [];
                fullOrderedIds.forEach((id, index) => {
                  const d = byIdForWrite.get(id);
                  const data = {};
                  if (!d || Number(d.stop_order) !== index + 1) data.stop_order = index + 1;
                  // Only ACTIVE stops may hold the flag (a finished stop never can,
                  // and a pending stop is not in this panel at all).
                  const _isActiveRow = orderedDeliveryIds.includes(id);
                  const _wantNext = _isActiveRow && id === newFirstActiveId;
                  if (_isActiveRow && !!d?.isNextDelivery !== _wantNext) {
                    data.isNextDelivery = _wantNext;
                  }
                  if (Object.keys(data).length > 0) stopOrderUpdates.push({ id, data });
                });
                if (stopOrderUpdates.length > 0) {
                  try {
                    const { commitDeliveryUpdatesSilently } = await import('@/components/utils/routeCommitMarker');
                    await commitDeliveryUpdatesSilently(stopOrderUpdates);
                  } catch (wErr) {
                    console.warn('[QuickReorder] stop-order pre-commit failed (non-fatal, coordinator will re-write):', wErr?.message || wErr);
                  }
                } else {
                  console.log('[QuickReorder] no stop-order/flag changes — pre-write skipped (was ' + fullOrderedIds.length + ' no-op per-stop updates)');
                }

                // ── LOCAL-FIRST ORDER + FLAG (owner report Dec 3 2026) ───────────
                // The coordinator's engine reads the route from IndexedDB, and the
                // silent commit above only reached the SERVER. Without this the
                // engine still saw the pre-drag order and the OLD flagged stop, pinned
                // that stop as next and re-stamped the flag on it — the manual adjust
                // "resetting to the stop closest to him". Write the same values to
                // IDB first so the engine honours the panel's list.
                if (stopOrderUpdates.length > 0) {
                  try {
                    const { offlineDB } = await import('@/components/utils/offlineDatabase');
                    const idbRecords = stopOrderUpdates
                      .map(u => {
                        const base = byIdForWrite.get(u.id);
                        return base ? { ...base, ...u.data } : null;
                      })
                      .filter(Boolean);
                    if (idbRecords.length > 0) {
                      await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, idbRecords).catch(() => {});
                    }
                  } catch (idbErr) {
                    console.warn('[QuickReorder] IDB order/flag pre-write skipped:', idbErr?.message || idbErr);
                  }
                }

                const optimisticDeliveries = allRouteDeliveries.map(d => {
                  const newOrder = fullOrderedIds.indexOf(d.id);
                  const updated = newOrder >= 0 ? { ...d, stop_order: newOrder + 1 } : d;
                  if (orderedDeliveryIds.includes(d.id)) {
                    updated.isNextDelivery = (d.id === newFirstActiveId);
                  }
                  return updated;
                });
                window.dispatchEvent(new CustomEvent('deliveriesUpdated', {
                  detail: { triggeredBy: 'quickReorder', freshDeliveries: optimisticDeliveries, fullReplacement: false }
                }));

                const now = new Date();
                const completionTime = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
                // A deferred FULL optimization (source 'edit_form_deferred', no
                // preserveExistingOrder) queued earlier in the session would re-sequence
                // the stops right after this dialog closes and re-point the flag at
                // whatever the sequencer put first. Same guard handleQuickReorder uses.
                let cancelDeferredOptimization = () => {};
                try {
                  ({ cancelDeferredOptimization } = await import('@/components/utils/optimizationDebouncer'));
                  cancelDeferredOptimization(targetDriverId, deliveryDate);
                } catch (_) { cancelDeferredOptimization = () => {}; }
                const { performRouteOptimization } = await import('@/components/utils/routeOptimizationCoordinator');
                // OWNER REQUEST (Oct 15 2026): the Regenerate/Reoptimize button must
                // regenerate polylines for ALL remaining stops even when NO stop
                // changed order — forceRegenerate bypasses every order-unchanged /
                // leg-reuse skip in the engine and generator.
                const coordResult = await performRouteOptimization({
                  driverId: targetDriverId,
                  deliveryDate,
                  preserveExistingOrder: true,
                  // OWNER REPORT (Dec 28 2026): "as soon as I hit re-optimize it suddenly
                  // optimizes them in a different order than the ones I set — it's like it's
                  // running the optimizer and then the polyline generator instead of just the
                  // polyline generator". The panel already wrote the order; the engine must
                  // regenerate legs only and never re-sequence it.
                  skipOrderingPasses: true,
                  // OWNER DIRECTIVE (Dec 28 2026): a manual apply uses ONLY the polyline
                  // generator. No client, server or AI optimizer runs.
                  polylineOnly: true,
                  forceRegenerate: true,
                  bypassDriverStatus: true,
                  // OWNER RULE (Oct 13 2026): use the optimistic post-drag
                  // local list — a backend fetch can race the stop_order writes
                  // above and "preserve" the stale pre-drag order.
                  deliveries: optimisticDeliveries,
                  source: 'admin_reset_polylines',
                  // Owner report Oct 31 2026: this path resumed syncs / read the
                  // route back before the silent commit landed, so the fresh
                  // polylines flashed and reverted. Await the server write.
                  awaitServerWrite: true,
                }).catch(() => null);

                // OWNER FIX (Oct 15 2026): use the coordinator's freshDeliveries
                // (IDB-written, carrying the regenerated polylines) for the UI —
                // the old 1.5s sleep + blind server fetch raced the silent bulk
                // commit and, on a rate-limited pool, re-painted STALE server
                // polylines over the just-regenerated legs.
                let freshDeliveries = (coordResult && Array.isArray(coordResult.freshDeliveries) && coordResult.freshDeliveries.length > 0)
                  ? coordResult.freshDeliveries
                  : null;
                if (!freshDeliveries) {
                  await new Promise(resolve => setTimeout(resolve, 1500));
                  freshDeliveries = await base44.entities.Delivery.filter({ driver_id: targetDriverId, delivery_date: deliveryDate });
                }
                // ── FINAL FLAG ASSERTION (owner report Dec 3 2026) ───────────────
                // The optimizer's writeBatch re-decides the next stop. If it moved the
                // flag off the panel's first row, the admin's manual choice loses and
                // the next flag lands back on whatever the sequencer put first (the
                // stop nearest the driver). Re-assert the panel's first row once,
                // against the fresh route: IDB + server + UI.
                if (Array.isArray(freshDeliveries) && freshDeliveries.length > 0 && newFirstActiveId) {
                  const targetStop = freshDeliveries.find(d => d && d.id === newFirstActiveId);
                  const targetStillActive = targetStop && !finishedStatuses.has(String(targetStop.status || '').toLowerCase());
                  const offenders = freshDeliveries.filter(d => d && d.id !== newFirstActiveId && d.isNextDelivery === true);
                  if (targetStillActive && (targetStop.isNextDelivery !== true || offenders.length > 0)) {
                    try {
                      const { updateDeliveryLocal } = await import('@/components/utils/offlineMutations');
                      await updateDeliveryLocal(newFirstActiveId, { isNextDelivery: true }, { skipSmartRefresh: true });
                      for (const offender of offenders) {
                        await updateDeliveryLocal(offender.id, { isNextDelivery: false }, { skipSmartRefresh: true }).catch(() => {});
                      }
                      freshDeliveries = freshDeliveries.map(d => (d ? { ...d, isNextDelivery: d.id === newFirstActiveId } : d));
                      console.warn('[QuickReorder] optimizer moved the next flag — re-asserted it on the panel first row');
                    } catch (flagErr) {
                      console.warn('[QuickReorder] final flag assertion failed:', flagErr?.message || flagErr);
                    }
                  }
                }
                try { cancelDeferredOptimization(targetDriverId, deliveryDate); } catch (_) { /* non-fatal */ }

                window.dispatchEvent(new CustomEvent('deliveriesUpdated', { detail: { triggeredBy: 'quickReorder', freshDeliveries, fullReplacement: true } }));
              } catch (err) {
                console.warn('[QuickReorder] Reorder failed:', err?.message);
              } finally {
                setShowQuickAdjustments(false);
                window.dispatchEvent(new CustomEvent('resumeBackgroundSync'));
              }
            }}
          />
        </DialogContent>
      </Dialog>


    </>
  );
}