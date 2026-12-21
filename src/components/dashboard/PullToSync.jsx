import { useState, useRef, useEffect } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { RefreshCw } from 'lucide-react';
import { offlineDB } from '@/components/utils/offlineDatabase';
import { base44 } from '@/api/base44Client';
import { manualSyncSelected, invalidatePrioritySyncCache } from '@/components/utils/offlineSync';
import calculateRealTimeETA from '@/functions/calculateRealTimeETA';

import { format } from 'date-fns';
import { toast } from 'sonner';
import { globalFilters } from '@/components/utils/globalFilters';

export default function PullToSync({ 
  selectedDate, 
  selectedCityId, 
  selectedDriverId, 
  showAllDriverMarkers,
  onSyncComplete,
  statsCardRef
}) {
  const [isPulling, setIsPulling] = useState(false);
  const [pullDistance, setPullDistance] = useState(0);
  const [isSyncing, setIsSyncing] = useState(false);
  const [showOverlay, setShowOverlay] = useState(false);
  const touchStartY = useRef(0);
  const syncThreshold = 80; // Pull threshold to trigger sync
  const activeSyncRunIdRef = useRef(null);
  const lastSyncStartedAtRef = useRef(0);

  useEffect(() => {
    const statsCard = statsCardRef?.current;
    if (!statsCard) return;

    const handleTouchStart = (e) => {
      // Only trigger if swipe starts on the stats card
      touchStartY.current = e.touches[0].clientY;
      setIsPulling(true);
    };

    const handleTouchMove = (e) => {
      if (!isPulling || isSyncing) return;

      const currentY = e.touches[0].clientY;
      const distance = Math.max(0, currentY - touchStartY.current);
      
      // Cap at 120px
      setPullDistance(Math.min(distance, 120));
    };

    const handleTouchEnd = async () => {
      if (!isPulling || isSyncing) return;

      if (pullDistance >= syncThreshold) {
        await performSync();
      }

      setIsPulling(false);
      setPullDistance(0);
    };

    statsCard.addEventListener('touchstart', handleTouchStart, { passive: true });
    statsCard.addEventListener('touchmove', handleTouchMove, { passive: true });
    statsCard.addEventListener('touchend', handleTouchEnd);

    return () => {
      statsCard.removeEventListener('touchstart', handleTouchStart);
      statsCard.removeEventListener('touchmove', handleTouchMove);
      statsCard.removeEventListener('touchend', handleTouchEnd);
    };
  }, [isPulling, pullDistance, isSyncing, statsCardRef]);

  // Listen for programmatic trigger events (e.g., from route import completion)
  useEffect(() => {
    const handleTriggerSync = async (event) => {
      const silent = event.detail?.silent || false;
      const priorityOnly = event.detail?.priorityOnly || false;
      if (isSyncing || (window.__dashboardSyncing && window.__activePullToSyncRunId)) return;
      console.log(`🔄 [PullToSync] Sync triggered programmatically (silent: ${silent}, priorityOnly: ${priorityOnly})`);
      await performSync(silent, priorityOnly);
    };

    window.addEventListener('triggerPullToSync', handleTriggerSync);
    return () => window.removeEventListener('triggerPullToSync', handleTriggerSync);
  }, []);

  const performSync = async (silent = false, priorityOnly = false) => {
    const now = Date.now();
    if (isSyncing || (window.__dashboardSyncing && window.__activePullToSyncRunId)) return;
    if (now - lastSyncStartedAtRef.current < 3000) return;  // 3s cooldown — was 10s (too long, blocked rapid taps)

    lastSyncStartedAtRef.current = now;
    const syncRunId = `${Date.now()}`;
    activeSyncRunIdRef.current = syncRunId;
    window.__activePullToSyncRunId = syncRunId;
    setIsSyncing(true);
    setShowOverlay(!silent);
    try { window.__dashboardSyncing = true; window.dispatchEvent(new CustomEvent('pullToSyncStarted')); } catch (e) {}

    try {
      const selectedDateStr = globalFilters.getSelectedDate() || format(selectedDate, 'yyyy-MM-dd');
      const currentDriverId = globalFilters.getSelectedDriverId() || selectedDriverId;
      const currentCityId = globalFilters.getSelectedCityId() || selectedCityId;
      try {
        window.__selectedDashboardDate = selectedDateStr;
        window.__selectedDashboardDriverId = currentDriverId;
        window.__selectedDashboardCityId = currentCityId;
      } catch (e) {}

      await new Promise((resolve) => setTimeout(resolve, silent ? 0 : 400));
      if (window.__dashboardSyncing && window.__activePullToSyncRunId && !silent && window.__activePullToSyncRunId !== syncRunId) {
        return;
      }

      // Invalidate the 5-min freshness cache so loadPriorityData runs again next boot after this manual sync
      invalidatePrioritySyncCache();
      window.dispatchEvent(new CustomEvent('pullToSyncStarted', { detail: { suppressIncrementalUi: true } }));

      // Listen for the priority data ready event from manualSyncSelected (deliveries + patients first)
      // and push it to the UI immediately — before the full sync completes
      const handlePriorityDataReady = (event) => {
        const { deliveries: priDeliveries, patients: priPatients, stores: priStores } = event.detail || {};
        if (!priDeliveries) return;
        const safeDeliveries = (priDeliveries || []).filter(Boolean);
        const safePatients = (priPatients || []).filter(Boolean);
        window.dispatchEvent(new CustomEvent('pullToSyncDataReady', {
          detail: {
            deliveryDate: selectedDateStr,
            deliveries: safeDeliveries,
            patients: safePatients,
            stores: priStores || [],
            appUsers: [],
            cities: [],
            triggeredBy: 'pullToSyncPriorityReady',
            batchedUiUpdate: true,
            preserveLocalState: false,
            syncRunId,
            priority: true
          }
        }));
      };
      window.addEventListener('manualSyncPriorityDataReady', handlePriorityDataReady, { once: true });

      // RATE-LIMIT SELF-HEAL (owner report Nov 3 2026: "Pull to Sync — Sync
      // failed: Rate limit exceeded: entity_list allows 140 requests per 60s …
      // Retry after 10s"). A 429 here is transient pool saturation from other
      // app traffic, not a broken sync: read the advertised wait, cool down,
      // and run the sync ONCE more before surfacing any error.
      const attemptSync = async () => {
        const r = await manualSyncSelected(selectedDateStr, currentCityId, priorityOnly);
        if (r?.error) throw new Error(r.error);
        return r;
      };
      const rateLimitWaitMs = (msg) => {
        const m = String(msg || '').match(/retry after\s*(\d+)\s*s/i);
        if (m) return Math.min(30, Math.max(1, Number(m[1]))) * 1000;
        return /rate limit|429|too many requests/i.test(String(msg || '')) ? 10000 : 0;
      };
      let syncResult;
      try {
        syncResult = await attemptSync();
      } catch (e) {
        const waitMs = rateLimitWaitMs(e?.message);
        if (!waitMs) throw e;
        console.log(`⏳ [PullToSync] rate limited — retrying in ${Math.round(waitMs / 1000)}s`);
        try { invalidatePrioritySyncCache?.(); } catch (_) { /* cache clear is best effort */ }
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        syncResult = await attemptSync();
      }
      // Remove priority listener in case it didn't fire (e.g. error path)
      window.removeEventListener('manualSyncPriorityDataReady', handlePriorityDataReady);
      // WIPE FIX (Sep 4 2026): a skipped sync (already in progress / paused — e.g. the
      // auto pull-to-sync fired 1s after Complete while the completion sync was still
      // running) returns NO deliveries and NO stores. Proceeding would filter the IDB
      // date-slice against an empty store list, leaving only cycling markers, and the
      // Dashboard effect would full-replace state with that — wiping all stop cards,
      // patient/pickup cards and markers until the next successful sync. Bail instead;
      // the in-progress sync will dispatch its own pullToSyncDataReady when done.
      if (syncResult?.skipped) {
        console.log('⏭️ [PullToSync] Sync skipped (in progress/paused) — keeping current state, no UI replacement');
        return;
      }

      const freshDeliveries = Array.isArray(syncResult?.deliveries) ? syncResult.deliveries : [];
      const freshPatients = Array.isArray(syncResult?.patients) ? syncResult.patients : [];
      const freshAppUsers = Array.isArray(syncResult?.appUsers) ? syncResult.appUsers : [];
      const freshCities = Array.isArray(syncResult?.cities) ? syncResult.cities : [];
      const freshStores = Array.isArray(syncResult?.stores) ? syncResult.stores : [];

      const offlineDeliveriesRaw = await offlineDB.getByDate(offlineDB.STORES.DELIVERIES, selectedDateStr);
      const offlineDeliveries = Array.isArray(offlineDeliveriesRaw)
        ? offlineDeliveriesRaw.filter((delivery) => {
            if (!delivery) return false;
            // Cycling markers have no store_id — always include them regardless of city filter
            if (delivery.is_cycling_marker) return true;
            // WIPE FIX: if the store list came back empty, the city filter cannot
          // match anything — keep the raw IDB date-slice rather than dropping
          // every non-cycling delivery.
          if (!freshStores || freshStores.length === 0) return true;
          return !currentCityId || freshStores.some((store) => store?.id === delivery?.store_id && store?.city_id === currentCityId);
          })
        : [];

      const safeAppUsers = Array.isArray(freshAppUsers)
        ? freshAppUsers.filter((u) => u?.user_id && u.user_id !== 'undefined' && u?.user_name && u.user_name !== 'undefined')
        : [];

      // Final full UI update with complete synced dataset (includes appUsers, cities from phase 2)
      window.dispatchEvent(new CustomEvent('pullToSyncDataReady', {
        detail: { 
          deliveryDate: selectedDateStr,
          deliveries: offlineDeliveries,
          appUsers: safeAppUsers,
          cities: freshCities,
          stores: freshStores,
          patients: freshPatients,
          triggeredBy: 'pullToSyncDataReady',
          batchedUiUpdate: true,
          preserveLocalState: false,
          syncRunId,
          // OWNER REPORT (Dec 21 2026): a completed sync is the only moment a
          // COMPLETE server set for the date is in hand, so it is the only moment
          // the offline cache may be healed against it. The mid-sync priority
          // dispatch above deliberately carries neither field: its payload is a
          // partial read, and healing from it rewrote whole days down to one row.
          serverDeliveries: freshDeliveries,
          fullDateSet: true
        }
      }));

      if (onSyncComplete) {
        await onSyncComplete(offlineDeliveries, freshPatients, safeAppUsers);
      }

      console.log('🔄 [PullToSync] Final synced delivery set', {
        selectedDateStr,
        currentCityId,
        currentDriverId,
        serverCount: freshDeliveries?.length || 0,
        offlineCount: offlineDeliveries?.length || 0,
        drivers: Array.from(new Set((offlineDeliveries || []).map((delivery) => delivery?.driver_id).filter(Boolean)))
      });

      // Mark UI sync complete + release overlay
      try { window.__dashboardSyncing = false; } catch (e) {}
      window.dispatchEvent(new CustomEvent('pullToSyncComplete', { detail: { batchedUiUpdate: true, syncRunId, preserveLocalState: true, completedAt: Date.now() } }));

      if (!silent) {
        toast.success('Data synced', {
          description: `${freshDeliveries?.length || 0} deliveries updated after purge + resync`
        });
      }

      // ─── STEP 4 (background): Polylines + ETAs for active stops only ────────
      // Runs entirely in background — does NOT block UI
      const targetDriverId = currentDriverId && currentDriverId !== 'all' ? currentDriverId : null;
      if (targetDriverId) {
        Promise.resolve().then(async () => {
          const incompleteDeliveries = (offlineDeliveries || []).filter(d => 
            d && ['in_transit', 'en_route'].includes(d.status)
          );

          if (incompleteDeliveries.length === 0) return;

          const now = new Date();
          const currentLocalTime = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

          window.dispatchEvent(new CustomEvent('polylineUpdated', {
            detail: { driverId: targetDriverId, deliveryDate: selectedDateStr, source: 'pullToSync' }
          }));

          // ETA recalculation for active stops only
          calculateRealTimeETA({
            driverId: targetDriverId,
            deliveryDate: selectedDateStr,
            currentLocalTime,
            deviceTime: currentLocalTime
          }).then(etaRes => {
            const etaUpdates = etaRes?.data?.durationUpdates || etaRes?.data?.etas || etaRes?.etas || [];
            if (Array.isArray(etaUpdates) && etaUpdates.length > 0) {
              window.dispatchEvent(new CustomEvent('etaUpdated', {
                detail: { updates: etaUpdates.map(u => ({ deliveryId: u.deliveryId || u.delivery_id, newEta: u.eta || u.newETA })) }
              }));
            }
          }).catch(e => console.warn('⚠️ [Pull to Sync] Background ETA update failed:', e?.message));
        }).catch(e => console.warn('⚠️ [Pull to Sync] Background tasks failed:', e?.message));
      }

    } catch (error) {
      const _msg = String(error?.message || '');
      if (/rate limit|429|too many requests/i.test(_msg)) {
        // Retried once already (see the self-heal block) — say what happened
        // in plain words instead of dumping the raw API error at the owner.
        console.warn('⏳ [Pull to Sync] still rate limited:', _msg);
      } else {
        console.error('❌ [Pull to Sync] Sync failed:', error?.message || error?.response?.status || error);
      }
      try {
        window.__dashboardSyncing = false;
        window.dispatchEvent(new CustomEvent('pullToSyncComplete', { detail: { syncRunId, failed: true, completedAt: Date.now() } }));
      } catch (e) {}
      if (!silent) {
        const friendly = /rate limit|429|too many requests/i.test(_msg)
          ? 'Server is busy — try again in a few seconds.'
          : (error?.message || 'Unknown error');
        toast.error('Sync failed', { description: friendly });
      }
    } finally {
      setTimeout(() => {
        setIsSyncing(false);
        setShowOverlay(false);
        setPullDistance(0);
        setIsPulling(false);
        try {
          window.__dashboardSyncing = false;
          if (window.__activePullToSyncRunId === syncRunId) {
            window.__activePullToSyncRunId = null;
          }
        } catch (e) {}
      }, 500);
    }
  };

  // Listen for silent sync trigger (e.g., after AppUser updates)
  useEffect(() => {
    const handleSilentSync = async () => {
      if (isSyncing || (window.__dashboardSyncing && window.__activePullToSyncRunId)) return;
      console.log('🔇 [PullToSync] Silent sync triggered after AppUser update');
      await performSync(true);
    };

    window.addEventListener('triggerSilentSync', handleSilentSync);
    return () => window.removeEventListener('triggerSilentSync', handleSilentSync);
  }, [isSyncing]);

  const pullProgress = Math.min(pullDistance / syncThreshold, 1);
  const rotation = pullProgress * 360;

  return (
    <>

      {/* Pull indicator - inside stats card container with higher z-index */}
      <AnimatePresence>
        {isPulling && !isSyncing && (
          <motion.div
            initial={{ opacity: 0, y: -20 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -20 }}
            className="absolute top-2 left-0 right-0 z-50 pointer-events-none flex justify-center -translate-x-[30px]"
          >
            <div 
              className="flex items-center gap-2 px-4 py-2 rounded-full shadow-lg border backdrop-blur-sm bg-surface border-surface" style={{ opacity: 1 }}
            >
              <RefreshCw 
                className="w-4 h-4"
                style={{ 
                  color: 'var(--text-emerald-600)',
                  transform: `rotate(${rotation}deg)`
                }}
              />
              <span 
                className="text-sm font-medium text-body-2"
              >
                {pullProgress >= 1 ? 'Release to sync' : 'Pull to sync'}
              </span>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Full-screen loading overlay during sync */}
      <AnimatePresence>
        {showOverlay && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-[1000] flex items-center justify-center bg-black/60 backdrop-blur-md pointer-events-none"
          >
            <div 
              className="rounded-2xl shadow-2xl p-6 flex flex-col items-center gap-4 bg-surface" style={{ opacity: 1 }}
            >
              <div 
                className="w-16 h-16 border-4 border-t-transparent rounded-full animate-spin"
                style={{ borderColor: 'var(--border-emerald-500)', borderTopColor: 'transparent' }}
              />
              <div className="text-center">
                <p 
                  className="text-lg font-semibold text-body"
                >
                  Syncing Data
                </p>
                <p 
                  className="text-sm mt-1 text-label"
                >
                  Updating deliveries, patients & drivers
                </p>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
}