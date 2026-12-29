import React, { useState, useMemo } from "react";
import { Rewind, FastForward, Play, Pause, RotateCcw, History } from 'lucide-react';
import { useRouteReplayState } from '@/components/simulator/useRouteReplayState';
import {
  syncReplayContext,
  armReplay,
  disarmReplay,
  playReplay,
  stepReplay,
  pauseReplay,
  toggleReplayPlayback,
  restartReplay
} from '@/components/simulator/replayStore';
import ReplayTimelineBar from '@/components/dashboard/ReplayTimelineBar';
import { useOptimizationEngineMode } from '@/components/utils/serverOptimizationMode';
import { useEffect, useRef } from "react";
import { motion } from "framer-motion";
import { Button } from "@/components/ui/button";
import { Navigation } from "lucide-react";
import { toast } from 'sonner';
import { format } from "date-fns";
import { base44 } from "@/api/base44Client";
import { isAppOwner, isStoreAccountViewer } from "@/components/utils/userRoles";
import { pauseOfflineMutations, resumeOfflineMutations } from "@/components/utils/offlineMutations";
import { pauseOfflineSync, resumeOfflineSync } from "@/components/utils/offlineSync";
import RouteOptimizationCompareDialog from "@/components/dashboard/RouteOptimizationCompareDialog";
import { isInterStoreDelivery, getInterStoreLocationSync, resolveInterStoreFromName } from "@/components/utils/interStoreDisplayName";
import { offlineDB } from "@/components/utils/offlineDatabase";
import { invalidate } from "@/components/utils/dataManager";
import { cancelAllDeferredOptimizations } from '@/components/utils/optimizationDebouncer';
import { performRouteOptimization } from '@/components/utils/routeOptimizationCoordinator';
import { getCyclingLocationsCached } from '@/components/utils/cyclingLocationCache';
import { usePanelBottomPx } from '@/components/dashboard/usePanelBottomPx';

const FINISHED = new Set(['completed', 'failed', 'cancelled']);


/**
 * Run the FAB optimization — single-pass, cycling-aware.
 * Cycling markers are handled as fixed anchors inside the client-side engine.
 */
async function runClientSideOptimize({
  driverId,
  deliveryDate,
  deliveries,
  patients,
  stores,
  appUsers,
  currentLocation,
  source,
}) {
  return performRouteOptimization({
    driverId,
    deliveryDate,
    deliveries,
    patients,
    stores,
    appUsers,
    currentLocation,
    source,
    bypassDriverStatus: true,
    preserveExistingOrder: false,
    // Read-your-write for the manual run (owner report Oct 31 2026): the sync
    // managers resume right after this call, so the silent server commit must
    // have landed or the pull reverts the fresh polylines to the old ones.
    awaitServerWrite: true,
    // OWNER RULE (Oct 29 2026, corrected): the MANUAL optimize FAB redraws the
    // polylines ONLY when the optimization actually changed the route (at least
    // one stop_order moved). No change -> no redraw, the existing legs stand.
    // The Quick Route Adjustments panel's re-optimize button is the one that
    // ALWAYS regenerates every active leg (forceRegenerate:true, unchanged).
    forceRegenerate: false,
    // Future-date routes: pending stops also get planned polylines so the FAB
    // shows the full path for tomorrow's route (not just in_transit stops).
    includePendingPolylines: true,
  });
}

/**
 * OWNER SPEC (Dec 25 2026): the replay controls "appear to the left of the Replay
 * FAB". They are ordinary 40px buttons inside the same flex row as the Replay FAB
 * (right-anchored at 64px), so the row simply grows leftwards and nothing has to
 * re-measure the stop-card panel.
 */
const ReplayMiniFab = ({ icon: Icon, title, onClick, active = false }) => (
  <button
    type="button"
    onClick={onClick}
    title={title}
    aria-label={title}
    className={`inline-flex h-10 w-10 items-center justify-center rounded-lg shadow-2xl p-0 transition-all duration-200 ${
      active ? 'bg-sky-600 hover:bg-sky-700 text-white' : 'bg-slate-800/90 hover:bg-slate-700 text-white'
    }`}
    style={{ pointerEvents: 'auto', touchAction: 'manipulation', WebkitTapHighlightColor: 'transparent' }}
  >
    <Icon className="w-5 h-5" />
  </button>
);

export default function RouteActionButtons({
  currentUser,
  selectedDriverId,
  selectedDate,
  deliveriesWithStopOrder,
  filteredDeliveries,
  patients,
  stores,
  cardsReadyForFAB,
  stopCardsBaseHeight,
  isDateFinished,
  isReoptimizing,
  setIsReoptimizing,
  setOptimizationMessage,
  setIsEntityUpdating,
  refreshData,
  setIsMapViewLocked,
  setMapViewTrigger,
  appUsers,
  immersiveHidden,
  updateDeliveriesLocally,
  hideForExpandedCard = false,
  topOverlayHeight = 84,
}) {
  const optimizationEngineMode = useOptimizationEngineMode(currentUser);
  const replay = useRouteReplayState();
  const selectedDateKey = selectedDate instanceof Date ? format(selectedDate, 'yyyy-MM-dd') : String(selectedDate || '');

  // Tell the replay store what the Dashboard is showing. It only reacts when the
  // driver or the date actually changed, and a past day with one driver selected
  // is the only state where the Replay FAB replaces the optimize FAB.
  // The driver's saved home coordinates ride along: the map's own home markers are
  // switched off for a past date, so a replay would otherwise never frame home in
  // phase 1 (owner report Dec 26 2026).
  const replayHome = useMemo(() => {
    const wanted = String(selectedDriverId || '');
    if (!wanted || wanted === 'all') return null;
    const user = (Array.isArray(appUsers) ? appUsers : []).find((u) => u && (
      String(u.id) === wanted || String(u.user_id) === wanted || String(u.appUserId) === wanted
    ));
    const lat = Number(user?.home_latitude);
    const lng = Number(user?.home_longitude);
    return Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
  }, [appUsers, selectedDriverId]);

  useEffect(() => {
    syncReplayContext({ driverId: selectedDriverId, dateKey: selectedDateKey, home: replayHome });
  }, [selectedDriverId, selectedDateKey, replayHome]);
  const canReplay = replay.canReplay;

  // OWNER REPORT (Nov 26 2026): "fix the manual route optimization FAB so it
  // aligns with the rest of them." This button still used the remembered
  // stopCardsBaseHeight + 10 while the checkbox, API counter, Navigate button and
  // map-cycle FAB moved to the live panel measurement, so it sat a step above the
  // row. It now rides the same usePanelBottomPx anchor (same 5px gap, same
  // visible-card drop) and keeps nav-only + 10 when no cards are on screen.
  const cardsOnScreen = deliveriesWithStopOrder.length > 0 && cardsReadyForFAB && !immersiveHidden;
  const fallbackOptimizeFabBottom = (cardsOnScreen ? stopCardsBaseHeight : 0) + 10;
  const measuredOptimizeFabBottom = usePanelBottomPx(fallbackOptimizeFabBottom, 5, stopCardsBaseHeight);
  const optimizeFabBottom = cardsOnScreen ? measuredOptimizeFabBottom : fallbackOptimizeFabBottom;

  // ── PRESS-AND-HOLD 2s = FLIP ENGINE (owner request Nov 16 2026) ────────────
  // Hold the manual re-optimize FAB for 2 seconds to toggle between the server
  // engine (rxServerRouteOptimizer) and the client engine; a normal tap still
  // optimizes, so the click that follows a completed hold is swallowed.
  // OWNER FEEDBACK (Nov 16 2026, second pass): the finger covers the whole
  // button, so the balloon above it now states what is happening ("Hold 2s…",
  // "Switching…", "Server engine on") with a fill bar, instead of relying on a
  // vibration after the fact.
  const HOLD_MS = 2000;
  const pressHoldTimerRef = useRef(null);
  const holdBalloonTimerRef = useRef(null);
  const pressHoldFiredRef = useRef(false);
  const [engineFlipping, setEngineFlipping] = useState(false);
  const [holdBalloon, setHoldBalloon] = useState(null); // { text, tone: 'hold'|'work'|'done' }
  const [holdBarOn, setHoldBarOn] = useState(false);
  const showHoldBalloon = (text, tone, autoHideMs, engine = null) => {
    clearTimeout(holdBalloonTimerRef.current);
    setHoldBalloon({ text, tone, engine });
    if (autoHideMs) {
      holdBalloonTimerRef.current = setTimeout(() => setHoldBalloon(null), autoHideMs);
    }
  };
  const beginEngineHold = () => {
    if (!isAppOwner(currentUser)) return;
    pressHoldFiredRef.current = false;
    clearTimeout(pressHoldTimerRef.current);
    showHoldBalloon(`Hold ${HOLD_MS / 1000}s: client > server > AI`, 'hold');
    setHoldBarOn(false);
    requestAnimationFrame(() => setHoldBarOn(true));
    pressHoldTimerRef.current = setTimeout(async () => {
      pressHoldFiredRef.current = true;
      setEngineFlipping(true);
      setHoldBarOn(false);
      showHoldBalloon('Switching engine…', 'work');
      try { navigator.vibrate?.(70); } catch (_) {}
      // Loaded on demand (Nov 16 2026): the static named import of this function
      // crashed the whole Dashboard with "does not provide an export named
      // toggleActiveOptimizationEngine" whenever a device still held a cached
      // pre-toggle copy of serverOptimizationMode.js (bundle/PWA staleness).
      // A dynamic import always reads the current module and simply reports
      // "unavailable" when the export is missing.
      // OWNER REQUEST (Dec 22 2026): "give me the option to have a third phase of
      // the tap and hold ... to switch between client side server side and AI
      // model." The hold now walks client -> server -> AI -> client.
      // OWNER DIRECTIVE (Dec 23 2026): the AI engine is no longer owner-only once
      // armed — everyone follows the stored value. The HOLD stays owner-gated
      // (cycleActiveOptimizationEngine returns null for anyone else), so the owner
      // is still the only one who can move the engine.
      let mode = null;
      try {
        const mod = await import('@/components/utils/serverOptimizationMode');
        if (typeof mod.cycleActiveOptimizationEngine === 'function') {
          mode = await mod.cycleActiveOptimizationEngine(currentUser);
        } else if (typeof mod.toggleActiveOptimizationEngine === 'function') {
          mode = await mod.toggleActiveOptimizationEngine(currentUser);
        }
      } catch (err) {
        console.warn('[RouteActionButtons] Engine toggle unavailable:', err?.message || err);
      }
      setEngineFlipping(false);
      if (mode) {
        // The bubble names the engine the cycle WROTE, and carries it so its colour
        // is judged from the same value as its words (it used to take the colour
        // from the hook, which could still be on the previous engine).
        const holdLabel = mode === 'ai' ? 'AI model ON' : mode === 'server' ? 'Server engine ON' : 'Client engine ON';
        showHoldBalloon(holdLabel, 'done', 2600, mode);
        toast.success(
          mode === 'ai'
            ? 'AI optimizer ON (violet, A)'
            : mode === 'server'
              ? 'Server optimizer ON (blue, S)'
              : 'Client optimizer ON (green, C)',
          {
            description: mode === 'ai'
              ? 'Route ordering now runs on the AI model for every user, not just you. Polylines, distances and ETAs still come from the provider.'
              : mode === 'server'
                ? 'Route optimization + polylines now run in rxServerRouteOptimizer.'
                : 'Route optimization + polylines now run on this device.',
            duration: 3400,
          }
        );
      } else {
        showHoldBalloon('Switch failed', 'done', 2600);
        toast.error('Could not switch optimizer engine');
      }
    }, HOLD_MS);
  };
  const endEngineHold = () => {
    clearTimeout(pressHoldTimerRef.current);
    // Released before the hold completed: drop the balloon, no engine change.
    if (!pressHoldFiredRef.current) {
      setHoldBarOn(false);
      clearTimeout(holdBalloonTimerRef.current);
      setHoldBalloon(null);
    }
  };
  useEffect(() => () => {
    clearTimeout(pressHoldTimerRef.current);
    clearTimeout(holdBalloonTimerRef.current);
  }, []);
  const [compareDialogOpen, setCompareDialogOpen] = useState(false);
  const [compareRows, setCompareRows] = useState([]);
  const [cyclingLocations, setCyclingLocations] = useState([]);
  const reoptimizeBtnRef = useRef(null);
  // ── Server-engine fallback balloon (owner request Oct 20 2026) ──────────────
  // When the armed server-side optimizer fails and the coordinator falls back
  // to the client engine, a small balloon pops ABOVE this manual optimization
  // FAB so the owner sees WHY the route was still optimized (and that the
  // result came from the client engine). Auto-hides after 8s; tap to dismiss.
  const [fallbackBalloon, setFallbackBalloon] = useState(null);
  const fallbackBalloonTimerRef = useRef(null);
  useEffect(() => {
    const onFallback = (e) => {
      const d = e?.detail || {};
      const rawReason = String(d.reason || 'unknown');
      // INTENTIONAL SKIP (owner report Oct 24 2026): future-date routes are
      // CLIENT-OWNED BY DESIGN — the server engine deliberately doesn't
      // implement the future fast path (chronological window sort + planned
      // home polylines; Oct 20 parity gate). This handoff is not a failure,
      // so no "unavailable" balloon for it. Real failures (invoke_error,
      // server_invoke_timeout, server_engine_backoff, bad response…) still show.
      if (rawReason === 'future_route_client_fastpath') return;
      let shortReason = rawReason;
      if (rawReason === 'server_engine_backoff') shortReason = 'paused after repeated failures';
      else if (rawReason === 'here_api_key_missing') shortReason = 'missing HERE key';
      else if (rawReason.startsWith('invoke_error:')) shortReason = 'unreachable';
      else if (rawReason === 'server_bad_response') shortReason = 'bad response';
      else if (rawReason === 'not_authorized_for_server_optimization') shortReason = 'not authorized';
      else if (rawReason.startsWith('server_error:')) shortReason = rawReason.replace('server_error: ', '').slice(0, 60);
      setFallbackBalloon({ reason: shortReason, source: d.source || 'route', at: d.at || Date.now() });
      if (fallbackBalloonTimerRef.current) clearTimeout(fallbackBalloonTimerRef.current);
      fallbackBalloonTimerRef.current = setTimeout(() => setFallbackBalloon(null), 8000);
    };
    window.addEventListener('optimizationEngineFallback', onFallback);
    return () => {
      window.removeEventListener('optimizationEngineFallback', onFallback);
      if (fallbackBalloonTimerRef.current) clearTimeout(fallbackBalloonTimerRef.current);
    };
  }, []);

  // Pre-fetch CyclingLocations once so getStopName can show real marker names.
  // Served from the shared TTL cache — this used to re-list the whole entity on
  // every dashboard mount (the `CyclingLocation · GET` rate-limit entries).
  useEffect(() => {
    getCyclingLocationsCached()
      .then((locs) => setCyclingLocations(locs || []))
      .catch(() => {});
  }, []);

  // Build a display name for a delivery
  const getStopName = (delivery) => {
    if (!delivery) return 'Unknown';
    if (delivery.is_cycling_marker) {
      const notes = (delivery.delivery_notes || '').trim().toLowerCase();
      const isEnd = notes.includes('end');
      const label = isEnd ? 'Cycling End' : 'Cycling Start';
      // Try to resolve the real location name from CyclingLocation records
      const lat = delivery.cycling_latitude;
      const lng = delivery.cycling_longitude;
      let locName = null;
      if (lat != null && lng != null && cyclingLocations.length > 0) {
        const THRESH = 0.0005;
        const match = cyclingLocations.find((loc) =>
          Math.abs(loc.latitude - lat) < THRESH && Math.abs(loc.longitude - lng) < THRESH
        );
        locName = match?.name || null;
      }
      return locName ? `${label}: ${locName}` : label;
    }
    if (isInterStoreDelivery(delivery.delivery_id)) {
      const loc = getInterStoreLocationSync(delivery.delivery_id);
      const storeName = loc?.store_name || null;
      const dIdUpper = String(delivery.delivery_id).toUpperCase();
      const tag = dIdUpper.startsWith('ISD-') ? 'ISD' : 'ISP';
      return storeName ? `${storeName}(${tag})` : delivery.delivery_id;
    }
    if (delivery.patient_id) {
      const patient = (patients || []).find((p) => p?.id === delivery.patient_id);
      // Care Pro delivery: show "CP <cp_name>" (matches StopCard + map balloon formatting)
      if (patient && (patient.care_pros || delivery.care_pros) && (patient.cp_name || delivery.cp_name)) {
        return `CP ${patient.cp_name || delivery.cp_name}`;
      }
      if (patient?.full_name) return patient.full_name;
    }
    if (delivery.store_id) {
      const store = (stores || []).find((s) => s?.id === delivery.store_id);
      if (store?.name) return `📦 ${store.name}`;
    }
    return delivery.patient_name || delivery.delivery_id || 'Unknown';
  };

  // Returns { abbrev, color } for a delivery's store, or null if not a patient delivery
  const getStoreInfo = (delivery) => {
    if (!delivery?.store_id || delivery?.is_cycling_marker) return null;
    const store = (stores || []).find((s) => s?.id === delivery.store_id);
    if (!store?.abbreviation) return null;
    return { abbrev: store.abbreviation, color: store.color || '#64748b' };
  };

  // ── Silent reoptimize triggered programmatically (e.g. after new delivery added) ──
  useEffect(() => {
    const handler = async (e) => {
      const { driverId, deliveryDate } = e.detail || {};
      if (driverId !== selectedDriverId) return;
      await new Promise((resolve) => setTimeout(resolve, 800));
      if (isReoptimizing) return;
      const date = deliveryDate || format(selectedDate, 'yyyy-MM-dd');
      try {
        setIsReoptimizing(true);
        setIsEntityUpdating(true);
        pauseOfflineMutations();
        pauseOfflineSync();
        const driverAppUser = appUsers?.find(
          (au) => au.id === selectedDriverId || au.user_id === selectedDriverId
        );
        const currentLocation =
          driverAppUser?.current_latitude != null
            ? { lat: Number(driverAppUser.current_latitude), lon: Number(driverAppUser.current_longitude) }
            : null;

        const result = await runClientSideOptimize({
          driverId: selectedDriverId,
          deliveryDate: date,
          deliveries: filteredDeliveries || [],
          patients,
          stores,
          appUsers,
          currentLocation,
          source: 'silent_reoptimize',
        });

        if (result?.success) {
          const fresh = result.freshDeliveries || [];
          if (fresh.length > 0) {
            await Promise.all(fresh.map(d => offlineDB.save(offlineDB.STORES.DELIVERIES, d).catch(() => {})));
            updateDeliveriesLocally?.(fresh, false);
            window.dispatchEvent(
              new CustomEvent('deliveriesUpdated', {
                detail: {
                  driverId: selectedDriverId,
                  deliveryDate: date,
                  triggeredBy: 'reoptimizeRoute',
                  alreadyOptimized: true,
                  fullReplacement: true,
                  freshDeliveries: fresh,
                },
              })
            );
          } else {
            window.dispatchEvent(
              new CustomEvent('deliveriesUpdated', {
                detail: {
                  driverId: selectedDriverId,
                  deliveryDate: date,
                  triggeredBy: 'reoptimizeRoute',
                  alreadyOptimized: true,
                  preserveLocalState: true,
                },
              })
            );
          }
          window.dispatchEvent(
            new CustomEvent('routeReordered', {
              detail: { driverId: selectedDriverId, deliveryDate: date, source: 'reoptimizeRoute' },
            })
          );
          // Hey Doc voice command listens for this to speak the result back.
          window.dispatchEvent(new CustomEvent('triggerReoptimizeRouteDone', {
            detail: { driverId: selectedDriverId, deliveryDate: date, success: true },
          }));
        }
      } catch (err) {
          window.dispatchEvent(new CustomEvent('triggerReoptimizeRouteDone', {
            detail: { driverId: selectedDriverId, deliveryDate: date, success: false, error: 'Optimization failed' },
          }));
        console.warn('[RouteActionButtons] Silent reoptimize failed:', err?.message || err);
      } finally {
        resumeOfflineMutations();
        resumeOfflineSync();
        setIsEntityUpdating(false);
        setIsReoptimizing(false);
      }
    };
    window.addEventListener('triggerReoptimizeRoute', handler);
    return () => window.removeEventListener('triggerReoptimizeRoute', handler);
  }, [selectedDriverId, appUsers, selectedDate]); // eslint-disable-line react-hooks/exhaustive-deps

  // OWNER DIRECTIVE (Dec 20 2026): "Also the Store owners should not have access
  // to the Manual Route Optimization FAB too." A store account must never
  // re-order a driver's route, so this button is not rendered for one at all -
  // hidden, not disabled. The pinned App Owner is exempt (see
  // isStoreAccountViewer); the owner-test Store Owner login is not.
  if (!isAppOwner(currentUser) || isStoreAccountViewer(currentUser) || selectedDriverId === 'all') return null;

  const fabPosition = 'absolute';

  return (
    <>
      <RouteOptimizationCompareDialog
        open={compareDialogOpen}
        onClose={() => setCompareDialogOpen(false)}
        rows={compareRows}
        // OWNER RULE (Nov 24 2026): the simulated stop order in this panel starts at
        // ONE GREATER than the total number of finished stops, because finished stops
        // keep the numbers below that.
        orderBase={(filteredDeliveries || []).filter((d) => d && FINISHED.has(d.status)).length + 1}
      />
      {fallbackBalloon && (
        <motion.div
          initial={{ opacity: 0, y: 8, scale: 0.95 }}
          animate={{ opacity: hideForExpandedCard ? 0 : 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: 4, scale: 0.95 }}
          transition={{ type: 'spring', stiffness: 300, damping: 24 }}
          onClick={() => setFallbackBalloon(null)}
          className="z-[105] max-w-[240px] cursor-pointer rounded-lg border border-blue-300 bg-blue-50 px-3 py-2 shadow-lg"
          style={{
            position: 'absolute',
            bottom: `${
              (deliveriesWithStopOrder.length > 0 && cardsReadyForFAB && !immersiveHidden
                ? stopCardsBaseHeight
                : 0) + 64
            }px`,
            right: '60px',
            display: immersiveHidden ? 'none' : undefined,
            pointerEvents: hideForExpandedCard ? 'none' : 'auto',
          }}
        >
          <div className="text-[11px] font-semibold text-blue-800">Server optimizer unavailable</div>
          <div className="text-[11px] text-blue-700">Fell back to client engine ({fallbackBalloon.reason})</div>
        </motion.div>
      )}
      <motion.div
        initial={{ scale: 0, opacity: 0 }}
        animate={{ scale: 1, opacity: hideForExpandedCard ? 0 : 1 }}
        exit={{ scale: 0, opacity: 0 }}
        transition={{ type: 'spring', stiffness: 260, damping: 20 }}
        /* OWNER RULE Dec 3 2026: the manual route optimization FAB, the torch
           FAB and the map-cycle FAB all sit at the same level (120, the north
           compass level) so an expanded stop card — whose z lives inside
           DashboardView's z-[700] wrapper — paints over them and takes their
           taps. Was z-[100], then z-[10080]. */
        className="z-[120] flex items-center gap-2"
        data-immersive-keep="true"
        style={{
          position: fabPosition,
          bottom: `${optimizeFabBottom}px`,
          right: '64px',
          display: immersiveHidden ? 'none' : undefined,
          pointerEvents: hideForExpandedCard ? 'none' : 'auto',
        }}
      >
        {/* OWNER SPEC (Dec 25 2026): "Maybe have the Manual Route Optimization FAB
            change into a Route Replay FAB and the Flashlight FAB hides too. When
            Clicked Extra FABs will appear to the left of the Replay FAB for
            Reverse, Play/Pause, forward & Stop/Restart." On a PAST day with ONE
            driver selected this slot is the Replay FAB; the optimization button
            below is not rendered at all, so the two can never be tapped together
            (a replay must not be able to trigger a re-optimization of history). */}
        {canReplay && (
          <>
            {replay.active && (
              <>
                <ReplayMiniFab
                  icon={Rewind}
                  title="Step back"
                  onClick={() => stepReplay(-1)}
                />
                <ReplayMiniFab
                  icon={replay.playing ? Pause : Play}
                  title={replay.playing ? 'Pause replay' : 'Play replay'}
                  onClick={toggleReplayPlayback}
                  active={replay.playing}
                />
                <ReplayMiniFab
                  icon={FastForward}
                  title="Step forward"
                  onClick={() => stepReplay(1)}
                />
                <ReplayMiniFab
                  icon={RotateCcw}
                  title={replay.playing ? 'Stop replay' : 'Restart replay'}
                  onClick={() => (replay.playing ? pauseReplay() : restartReplay())}
                />
              </>
            )}
            <Button
              onClick={() => {
                if (replay.loading) return;
                if (replay.active) disarmReplay();
                else armReplay();
              }}
              title={replay.active ? 'Exit route replay' : 'Replay this day\'s route'}
              className={`relative inline-flex items-center justify-center h-10 w-10 rounded-lg shadow-2xl p-0 transition-all duration-200 ${
                replay.active ? 'bg-sky-600 hover:bg-sky-700' : 'bg-slate-800 hover:bg-slate-700'
              } ${replay.loading ? 'opacity-70' : ''}`}
              style={{ pointerEvents: 'auto', touchAction: 'manipulation' }}
            >
              {replay.loading ? (
                <div className="animate-spin w-5 h-5 border-2 border-white border-t-transparent rounded-full" />
              ) : (
                <History className="w-5 h-5 text-white" />
              )}
              <span className="absolute top-1 left-1 font-bold text-[10px] text-white pointer-events-none">R</span>
            </Button>
          </>
        )}
        {!canReplay && (<Button
          ref={reoptimizeBtnRef}
          onPointerDown={beginEngineHold}
          onPointerUp={endEngineHold}
          onPointerLeave={endEngineHold}
          onPointerCancel={endEngineHold}
          onContextMenu={(e) => { if (isAppOwner(currentUser)) e.preventDefault(); }}
          onClick={async () => {
            // A completed 3s hold just flipped the engine - do not also optimize.
            if (pressHoldFiredRef.current) { pressHoldFiredRef.current = false; return; }
            if (isReoptimizing) return;
            cancelAllDeferredOptimizations();
            setIsReoptimizing(true);
            setOptimizationMessage('Re-Optimization in Progress...');
            setIsEntityUpdating(true);
            pauseOfflineMutations();
            pauseOfflineSync();
            await new Promise((resolve) => setTimeout(resolve, 100));

            try {
              const deliveryDate = format(selectedDate, 'yyyy-MM-dd');

              const driverAppUser = appUsers?.find(
                (au) => au.id === selectedDriverId || au.user_id === selectedDriverId
              );
              const currentLocation =
                driverAppUser?.current_latitude != null
                  ? { lat: Number(driverAppUser.current_latitude), lon: Number(driverAppUser.current_longitude) }
                  : null;

              // ── Build BEFORE state for compare dialog ──────────────────────
              const ACTIVE_PENDING = ['in_transit', 'en_route', 'pending'];
              const beforeDeliveries = (filteredDeliveries || []).filter(
                (d) => d && (ACTIVE_PENDING.includes(d.status) || (d.is_cycling_marker && !FINISHED.has(d.status)))
              );
              const beforeMap = new Map(
                beforeDeliveries.map((d) => [d.id, { stopOrder: d.stop_order, eta: d.delivery_time_eta }])
              );

              // Pre-warm ISD/ISP name cache
              await Promise.all(
                beforeDeliveries
                  .filter((d) => d?.delivery_id && isInterStoreDelivery(d.delivery_id))
                  .map((d) => resolveInterStoreFromName(d.delivery_id))
              );

              // Show dialog immediately with loading state
              const beforeRows = beforeDeliveries
                .sort((a, b) => (a.stop_order || 0) - (b.stop_order || 0))
                .map((d) => {
                  const _notes = (d.delivery_notes || '').trim().toLowerCase();
                  return {
                    deliveryId: d.id,
                    name: getStopName(d),
                    isCyclingStart: !!d.is_cycling_marker && !_notes.includes('end'),
                    isCyclingEnd:   !!d.is_cycling_marker &&  _notes.includes('end'),
                    oldStopOrder: d.stop_order ?? null,
                    oldEta: d.delivery_time_eta ?? null,
                    // Recorded (or in-memory floored) start — the temporary sort
                    // place for a stop that has no ETA yet.
                    startTime: d.delivery_time_start || d.time_window_start || null,
                    newStopOrder: null,
                    newEta: null,
                    orderChanged: false,
                    storeAbbrev: getStoreInfo(d)?.abbrev ?? null,
                    storeColor: getStoreInfo(d)?.color ?? null,
                  };
                });
              setCompareRows(beforeRows);
              setCompareDialogOpen(true);

              // ── Run client-side optimization (cycling-aware) ───────────────
              const result = await runClientSideOptimize({
                driverId: selectedDriverId,
                deliveryDate,
                deliveries: filteredDeliveries || [],
                patients,
                stores,
                appUsers,
                currentLocation,
                source: 'manual_fab',
              });

              if (result?.success) {
                const fresh = result.freshDeliveries || [];

                // ── Update compare dialog with AFTER state ─────────────────
                if (fresh.length > 0) {
                  const activeAfter = fresh.filter(
                    (d) => d && (ACTIVE_PENDING.includes(d.status) || (d.is_cycling_marker && !FINISHED.has(d.status)))
                  );
                  const afterRows = activeAfter
                    .sort((a, b) => (a.stop_order || 0) - (b.stop_order || 0))
                    .map((d) => {
                      const before = beforeMap.get(d.id) || {};
                      const _notes = (d.delivery_notes || '').trim().toLowerCase();
                      return {
                        deliveryId: d.id,
                        name: getStopName(d),
                        isCyclingStart: !!d.is_cycling_marker && !_notes.includes('end'),
                        isCyclingEnd:   !!d.is_cycling_marker &&  _notes.includes('end'),
                        oldStopOrder: before.stopOrder ?? null,
                        oldEta: before.eta ?? null,
                        startTime: d.delivery_time_start || d.time_window_start || null,
                        newStopOrder: d.stop_order ?? null,
                        newEta: d.delivery_time_eta ?? null,
                        orderChanged: (before.stopOrder ?? null) !== (d.stop_order ?? null),
                        storeAbbrev: getStoreInfo(d)?.abbrev ?? null,
                        storeColor: getStoreInfo(d)?.color ?? null,
                      };
                    });
                  setCompareRows(afterRows);
                }

                // ── Push fresh deliveries to offline DB + local UI ─────────
                if (fresh.length > 0) {
                  await Promise.all(fresh.map(d => offlineDB.save(offlineDB.STORES.DELIVERIES, d).catch(() => {})));
                  updateDeliveriesLocally?.(fresh, false);
                }

                base44.analytics.track({
                  eventName: 'route_optimization_run',
                  properties: {
                    source: 'manual_fab',
                    success: true,
                    route_changed: Boolean(result.optimizeData?.routeChanged),
                    optimized_stop_count: Number(
                      result.optimizeData?.optimizedCount ||
                        result.optimizeData?.writeBatch?.length ||
                        fresh.length ||
                        0
                    ),
                  },
                });

                window.dispatchEvent(
                  new CustomEvent('deliveriesUpdated', {
                    detail: {
                      driverId: selectedDriverId,
                      deliveryDate,
                      triggeredBy: 'reoptimizeRoute',
                      alreadyOptimized: true,
                      fullReplacement: true,
                      freshDeliveries: fresh,
                    },
                  })
                );
                window.dispatchEvent(
                  new CustomEvent('routeReordered', {
                    detail: { driverId: selectedDriverId, deliveryDate, source: 'reoptimizeRoute' },
                  })
                );
                window.dispatchEvent(
                  new CustomEvent('polylineUpdated', {
                    detail: { driverId: selectedDriverId, deliveryDate },
                  })
                );
                setIsMapViewLocked(true);
                setMapViewTrigger((prev) => prev + 1);
                setTimeout(() => {
                  setOptimizationMessage(null);
                  setIsMapViewLocked(false);
                }, 3000);
              } else {
                setOptimizationMessage(result?.error || 'Optimization failed');
                setTimeout(() => setOptimizationMessage(null), 5000);
                base44.analytics.track({
                  eventName: 'route_optimization_run',
                  properties: { source: 'manual_fab', success: false },
                });
              }
            } catch (error) {
              base44.analytics.track({
                eventName: 'route_optimization_run',
                properties: { source: 'manual_fab', success: false },
              });
              console.error('❌ [handleReoptimizeRoute] Error:', error);
              setOptimizationMessage(`Error: ${error.message}`);
              setTimeout(() => setOptimizationMessage(null), 5000);
            } finally {
              resumeOfflineMutations();
              resumeOfflineSync();
              setIsEntityUpdating(false);
              await new Promise((resolve) => setTimeout(resolve, 100));
              setIsReoptimizing(false);
            }
          }}
          disabled={
            isReoptimizing ||
            isDateFinished ||
            !(filteredDeliveries || []).some(
              (d) => d && (d.status === 'in_transit' || d.status === 'en_route')
            )
          }
          title={isAppOwner(currentUser) ? "Re-optimize entire route (hold 2s: client > server > AI)" : "Re-optimize entire route"}
          className={`relative inline-flex items-center justify-center h-10 w-10 rounded-lg shadow-2xl p-0 transition-all duration-200 ${
            isReoptimizing
              ? 'bg-amber-500 hover:bg-amber-600'
              : optimizationEngineMode === 'ai'
                ? 'bg-violet-600 hover:bg-violet-700'
                : optimizationEngineMode === 'server'
                  ? 'bg-blue-600 hover:bg-blue-700'
                  : 'bg-emerald-600 hover:bg-emerald-700'
          } ${engineFlipping ? 'ring-2 ring-white ring-offset-2 ring-offset-slate-900 animate-pulse' : ''}`}
          style={{ pointerEvents: 'auto', touchAction: 'manipulation', WebkitTouchCallout: 'none', WebkitUserSelect: 'none', userSelect: 'none' }}
        >
          {isReoptimizing ? (
            <div className="animate-spin w-5 h-5 border-2 border-white border-t-transparent rounded-full" />
          ) : (
            <Navigation className="w-5 h-5 text-white" />
          )}
          {/* C/S/A engine badge — same corner as the map cycle FAB's 1/2/3 */}
          <span className="absolute top-1 left-1 font-bold text-[10px] text-white pointer-events-none">
            {optimizationEngineMode === 'ai' ? 'A' : optimizationEngineMode === 'server' ? 'S' : 'C'}
          </span>
          {/* Hold balloon — sits ABOVE the button so the finger cannot hide it */}
          {holdBalloon && (
            <span
              className={`pointer-events-none absolute bottom-[calc(100%+10px)] right-0 z-[120] w-max max-w-[220px] rounded-lg border px-2.5 py-1.5 text-left text-[11px] font-semibold shadow-xl ${
                holdBalloon.tone === 'done'
                  ? ((holdBalloon.engine || optimizationEngineMode) === 'ai'
                    ? 'border-violet-300 bg-violet-50 text-violet-800'
                    : (holdBalloon.engine || optimizationEngineMode) === 'server'
                      ? 'border-blue-300 bg-blue-50 text-blue-800'
                      : 'border-emerald-300 bg-emerald-50 text-emerald-800')
                  : holdBalloon.tone === 'work'
                    ? 'border-amber-300 bg-amber-50 text-amber-800'
                    : 'border-slate-300 bg-white text-slate-800'
              }`}
            >
              <span className="block whitespace-nowrap">{holdBalloon.text}</span>
              {holdBalloon.tone === 'hold' && (
                <span className="mt-1 block h-[3px] w-full overflow-hidden rounded-full bg-slate-200">
                  <span
                    className="block h-full rounded-full bg-slate-700"
                    style={{ width: holdBarOn ? '100%' : '0%', transition: `width ${HOLD_MS}ms linear` }}
                  />
                </span>
              )}
            </span>
          )}
        </Button>)}
      </motion.div>

      {/* OWNER SPEC (Dec 25 2026): "a timeline bar spanning the right side of the
          screen just like the Temperature bar does on the left." It sits above the
          FAB row and below the stats card, and only while a replay is loaded. */}
      {canReplay && replay.active && (
        <ReplayTimelineBar
          topInset={Math.max(76, Number(topOverlayHeight) || 0)}
          bottomInset={optimizeFabBottom + 56}
        />
      )}
    </>
  );
}