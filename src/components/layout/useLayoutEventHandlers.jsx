import { TEMP_MONITORING_DISABLED } from '@/components/utils/tempFeatureFlag';
import { useEffect } from 'react';
import { format, invalidate, getData } from '../utils/dataManager';
import { globalFilters } from '../utils/globalFilters';
import { smartRefreshManager } from '../utils/smartRefreshManager';
import { subscribeMutations } from '../utils/entityMutations';
import { realtimeSync } from '../utils/realtimeSync';
import { offlineDB } from '../utils/offlineDatabase';
import { isUiLocked } from '../utils/filterChangeSync';
import { mergePatients } from './layoutDataHelpers';
import { performBackgroundSync, processPendingMutations } from '../utils/offlineSync';
import { clearUserCache, patchEffectiveUserCacheFields } from '../utils/auth';
import { clearSettingsCache } from '../utils/userSettingsManager';
import { base44 } from '@/api/base44Client';
import { applyTerminalStatusGuard, applyRealtimeMergeWithLockout } from '../utils/completionLockout';
import { isUIHidden, deferOrRunUI } from '../utils/uiGate';

/**
 * useLayoutEventHandlers
 *
 * Owns ALL window.addEventListener subscriptions that were previously
 * embedded in the 426-line useEffect inside Layout.jsx.
 * Deps: [currentUser, currentPageName] — same as the original.
 */
export function useLayoutEventHandlers({
  // read-only state
  currentUser,
  currentPageName,
  initialGlobalFiltersSet,
  dataLoaded,
  isFormOverlayOpen,
  deliveries,
  patients,
  appUsers,
  stores,
  cities,
  drivers,
  users,
  // state setters
  setDeliveries,
  setPatients,
  setAppUsers,
  setStores,
  setCities,
  setUsers,
  setCatalogItems,
  setCurrentUser,
  setShowMessaging,
  setInitialConversation,
  setUnreadMessageCount,
  // callbacks from Layout
  triggerFullDataLoad,
  updateDeliveriesLocally,
  updateAppUsersLocally,
  updateAppDataState,
}) {
  useEffect(() => {
    if (!currentUser) return;

    // CRITICAL: Background sync - run ONCE after init, skip if already running
    let bgSyncHasRun = false;
    const bgSyncTimer = setTimeout(async () => {
      if (currentPageName !== 'Dashboard' || !initialGlobalFiltersSet || !currentUser || !dataLoaded || isFormOverlayOpen || bgSyncHasRun) return;
      bgSyncHasRun = true;

      const selectedDateStr = globalFilters.getSelectedDate() || format(new Date(), 'yyyy-MM-dd');
      const cityStoreIds = stores.map((s) => s?.id).filter(Boolean);

      console.log('🔄 [Layout] Starting ONE-TIME background sync for current month...');
      const { performBackgroundSync } = await import('../utils/offlineSync');
      performBackgroundSync(selectedDateStr, cityStoreIds).catch(() => {});
    }, 60000);

    // Set up periodic mutation processing (every 60 seconds to avoid rate limits)
    const mutationSyncInterval = setInterval(() => {
      processPendingMutations().catch(() => {});
    }, 60000);

    // Subscribe to ALL entity mutations and refresh UI IMMEDIATELY
    const unsubscribeMutations = subscribeMutations(async (mutation) => {
      console.log('🔔 [Layout] Mutation received:', mutation.entity, mutation.type, mutation.id);

      // CRITICAL: Handle 'replace' mutations to swap temp IDs with real backend IDs.
      // Use a Map-based merge (not prev.map) to prevent a race condition where the
      // WebSocket subscription from cityFilteredRealtimeSync receives the backend's
      // 'create' event (with realId) before the local replace fires (with tempId).
      // In that race, the state already has an entry with realId, and prev.map would
      // transform the tempId entry to also use realId — resulting in TWO entries with
      // the same realId = duplicate markers on the map. Map.set deduplicates by id.
      if (mutation.type === 'replace') {
        if (mutation.entity === 'Patient') {
          setPatients((prev) => {
            const map = new Map(prev.filter(Boolean).map((p) => [p.id, p]));
            map.delete(mutation.oldId);
            map.set(mutation.newId, mutation.data);
            return Array.from(map.values());
          });
        } else if (mutation.entity === 'Delivery') {
          setDeliveries((prev) => {
            const map = new Map(prev.filter(Boolean).map((d) => [d.id, d]));
            map.delete(mutation.oldId);
            map.set(mutation.newId, mutation.data);
            return Array.from(map.values());
          });
        }
        return;
      }

      // CRITICAL: Handle 'delete' mutations - update UI only after offline DB deletion completes
      if (mutation.type === 'delete') {
        if (mutation.entity === 'Patient') {
          await offlineDB.deleteRecord(offlineDB.STORES.PATIENTS, mutation.id).catch(() => {});
          setPatients((prev) => prev.filter((p) => p?.id !== mutation.id));
        } else if (mutation.entity === 'Delivery') {
          await offlineDB.deleteRecord(offlineDB.STORES.DELIVERIES, mutation.id).catch(() => {});
          setDeliveries((prev) => prev.filter((d) => d?.id !== mutation.id));
        } else if (mutation.entity === 'Store') {
          await offlineDB.deleteRecord(offlineDB.STORES.STORES, mutation.id).catch(() => {});
          setStores((prev) => prev.filter((s) => s?.id !== mutation.id));
        } else if (mutation.entity === 'City') {
          await offlineDB.deleteRecord(offlineDB.STORES.CITIES, mutation.id).catch(() => {});
          setCities((prev) => prev.filter((c) => c?.id !== mutation.id));
        } else if (mutation.entity === 'AppUser') {
          await offlineDB.deleteRecord(offlineDB.STORES.APP_USERS, mutation.id).catch(() => {});
          setAppUsers((prev) => { const _next = prev.filter((a) => a?.id !== mutation.id); if (typeof window !== 'undefined') window.__appUsers = _next; return _next; });
          setUsers((prev) => prev.filter((u) => u?.id !== mutation.id));
        }
        return;
      }

      // CRITICAL: Handle 'batch_delete' mutations - update UI only after offline DB deletions complete
      if (mutation.type === 'batch_delete') {
        const idsToDelete = new Set(mutation.ids || []);
        if (mutation.entity === 'Delivery') {
          await Promise.all((mutation.ids || []).map((id) =>
          offlineDB.deleteRecord(offlineDB.STORES.DELIVERIES, id).catch(() => {})
          ));
          setDeliveries((prev) => prev.filter((d) => !idsToDelete.has(d?.id)));
        }
        return;
      }

      // CRITICAL: Handle 'create' and 'update' mutations
      if (mutation.type === 'create') {
        if (mutation.entity === 'Patient') {
          setPatients((prev) => {
            const exists = prev.some((p) => p?.id === mutation.id);
            return exists ? prev : [...prev, mutation.data];
          });
        } else if (mutation.entity === 'Delivery') {
          setDeliveries((prev) => {
            const exists = prev.some((d) => d?.id === mutation.id);
            return exists ? prev : [...prev, mutation.data];
          });
        } else if (mutation.entity === 'Store') {
          setStores((prev) => {
            const exists = prev.some((s) => s?.id === mutation.id);
            if (!exists) offlineDB.save(offlineDB.STORES.STORES, mutation.data).catch(() => {});
            return exists ? prev : [...prev, mutation.data];
          });
        } else if (mutation.entity === 'City') {
          setCities((prev) => {
            const exists = prev.some((c) => c?.id === mutation.id);
            return exists ? prev : [...prev, mutation.data];
          });
        } else if (mutation.entity === 'AppUser') {
          setAppUsers((prev) => {
            const exists = prev.some((a) => a?.id === mutation.id);
            const _next = exists ? prev : [...prev, mutation.data];
            if (typeof window !== 'undefined') window.__appUsers = _next;
            return _next;
          });

          // Dispatch with appUsers array so DriverLocationMarkers can merge it properly.
          // Never use appUsers:null + singleUpdate — DriverLocationMarkers bails on null appUsers.
          if (mutation.data?.current_latitude && mutation.data?.current_longitude) {
            window.dispatchEvent(new CustomEvent('driverLocationsUpdated', {
              detail: { appUsers: [mutation.data], mergeMode: 'merge' }
            }));
          }
        }
      } else if (mutation.type === 'update') {
        if (mutation.entity === 'Patient') {
          setPatients((prev) => prev.map((p) => p?.id === mutation.id ? { ...p, ...mutation.data } : p));
        } else if (mutation.entity === 'Delivery') {
          setDeliveries((prev) => prev.map((d) => d?.id === mutation.id ? { ...d, ...mutation.data } : d));
        } else if (mutation.entity === 'Store') {
          // CRITICAL: Update in-memory state AND offline DB so all pages see fresh driver assignments
          setStores((prev) => {
            const updated = prev.map((s) => s?.id === mutation.id ? { ...s, ...mutation.data } : s);
            // Persist updated store to offlineDB so useFreshStores and other consumers stay in sync
            const updatedRecord = updated.find((s) => s?.id === mutation.id) || mutation.data;
            offlineDB.save(offlineDB.STORES.STORES, updatedRecord).catch(() => {});
            return updated;
          });
        } else if (mutation.entity === 'City') {
          setCities((prev) => prev.map((c) => c?.id === mutation.id ? { ...c, ...mutation.data } : c));
        } else if (mutation.entity === 'AppUser') {
          setAppUsers((prev) => { const _next = prev.map((a) => a?.id === mutation.id ? { ...a, ...mutation.data } : a); if (typeof window !== 'undefined') window.__appUsers = _next; return _next; });

          // CRITICAL: Dispatch the MERGED record (from window.__appUsers), not the raw
          // mutation.data — partial payloads lack driver_status/location_tracking_enabled
          // which DriverLocationMarkers.shouldShowMarker() needs to decide visibility.
          const mergedForDispatch = (typeof window !== 'undefined' && Array.isArray(window.__appUsers))
            ? window.__appUsers.find((a) => a?.id === mutation.id) || mutation.data
            : mutation.data;
          if (mergedForDispatch?.current_latitude && mergedForDispatch?.current_longitude) {
            window.dispatchEvent(new CustomEvent('driverLocationsUpdated', {
              detail: { appUsers: [mergedForDispatch], mergeMode: 'merge' }
            }));
          }
        }
      }
    });

    // Listen for offline sync completion to refresh UI
    const handleSyncComplete = () => {
      // CRITICAL: Just invalidate caches, DON'T trigger full reload
      // performBackgroundSync already loaded fresh data into offline DB
      invalidate('Patient');
      invalidate('Delivery');
      // Skip triggerFullDataLoad to prevent duplicate API calls
    };
    window.addEventListener('offlineSyncComplete', handleSyncComplete);

    // Listen for patient realtime updates (create/update/delete broadcast from other devices)
    const handlePatientsUpdated = (event) => {
      const { patients: freshPatients, deletedId, deletedIds, fullReplacement } = event.detail || {};
      // Handle deletes first
      const idsToRemove = new Set([...(deletedIds || []), ...(deletedId ? [deletedId] : [])]);
      if (idsToRemove.size > 0) {
        setPatients((prev) => {
          const _next = prev.filter((p) => p?.id && !idsToRemove.has(p.id));
          if (typeof window !== 'undefined') window.__appPatients = _next;
          return _next;
        });
      }
      // Handle upserts / full replacement
      if (freshPatients && freshPatients.length > 0) {
        if (fullReplacement) {
          // CRITICAL (wipe fix, Sep 4 2026): a full replacement is a destructive state
          // swap. Drop undecryptable IDB wrappers (`__decryptFailed` — missing ALL PHI:
          // name/address/coords) so they can never overwrite good in-memory records.
          const _validPatients = freshPatients.filter((p) => p && p.__decryptFailed !== true);
          if (_validPatients.length === 0) {
            console.warn('[Layout] Blocked patientsUpdated full replacement — all incoming records are degraded (undecryptable). Keeping existing state.');
            return;
          }
          const _prevCount = (typeof window !== 'undefined' && Array.isArray(window.__appPatients)) ? window.__appPatients.length : -1;
          if (_prevCount > 5 && _validPatients.length === 0) {
            console.error('[WIPE-DETECT] patientsUpdated full replacement would drop state from ' + _prevCount + ' to 0 — blocked', event.detail);
          }
          if (_prevCount > 0 && _validPatients.length < _prevCount / 2) {
            // OWNER REPORT (Dec 9 2026): a patient mirror that is supposed to keep
            // every store's patients resident must never halve itself from one read.
            // A partial IndexedDB answer used to replace state outright (the warning
            // below was the only trace), which is how stops lost their patient data
            // after load until a refresh restored it. A shrinking replacement is now
            // treated as a partial read and merged instead of applied.
            console.warn('[WIPE-DETECT] patientsUpdated full replacement would shrink ' + _prevCount + ' → ' + _validPatients.length + ' — merging instead (fromRealtime=' + !!event.detail?.fromRealtime + ')');
            setPatients((prev) => {
              const merged = mergePatients((prev || []).filter((p) => p?.id && !idsToRemove.has(p.id)), _validPatients);
              if (typeof window !== 'undefined') window.__appPatients = merged;
              return merged;
            });
            return;
          }
          const _nextPatients = _validPatients;
          if (typeof window !== 'undefined') window.__appPatients = _nextPatients;
          setPatients(_nextPatients);
        } else {
          setPatients((prev) => {
            const merged = mergePatients(prev.filter((p) => p?.id && !idsToRemove.has(p.id)), freshPatients);
            if (typeof window !== 'undefined') window.__appPatients = merged;
            return merged;
          });
        }
      }
    };
    window.addEventListener('patientsUpdated', handlePatientsUpdated);

    // Initialize unread count on app load (fired from useLayoutInit after a short delay)
    const handleUnreadCountLoaded = (event) => {
      const { count } = event.detail || {};
      if (typeof count === 'number') setUnreadMessageCount(count);
    };
    window.addEventListener('unreadMessageCountLoaded', handleUnreadCountLoaded);

    // Increment unread count in real-time when a new message arrives via WebSocket
    const handleRealtimeNewMessage = (payload) => {
      const event = payload?.detail || payload;
      if (event?.type !== 'create') return;
      const msg = event.data;
      if (!msg || msg.receiver_id !== currentUser?.id || msg.read) return;
      setUnreadMessageCount((prev) => (prev || 0) + 1);
    };
    const unsubscribeMessages = base44.entities.Message.subscribe(handleRealtimeNewMessage);

    // Listen for messaging requests from map markers
    const handleOpenMessaging = (event) => {
      const { otherUserId, otherUserName } = event.detail || {};
      setUnreadMessageCount(0);
      // ROUTE OPEN (Nov 23 2026): the overlay left Dashboard green alongside
      // Messages, so every messaging entry point now navigates to /Messages.
      window.dispatchEvent(new CustomEvent('navigateToMessages', {
        detail: { initialConversation: otherUserId && otherUserName ? { otherUserId, otherUserName } : null },
      }));
    };
    const handleOpenMessagingPanel = () => {
      setInitialConversation(null);setUnreadMessageCount(0);
      window.dispatchEvent(new CustomEvent('navigateToMessages', { detail: { initialConversation: null } }));
    };
    // App Issues conversation (push deep link /?app_issue_message=<id> from the
    // appIssueMonitor watchdog — dispatched by AppIssueSupport after validating
    // the message belongs to the current user).
    const handleOpenAppIssueConversation = () => {
      if (!currentUser?.id) return;
      setInitialConversation({ conversationId: ['app_issues', currentUser.id].sort().join('_'), otherUserId: 'app_issues', otherUserName: 'App Issues' });
      setUnreadMessageCount(0);
      window.dispatchEvent(new CustomEvent('navigateToMessages', { detail: { initialConversation: { conversationId: ['app_issues', currentUser.id].sort().join('_'), otherUserId: 'app_issues', otherUserName: 'App Issues' } } }));
    };
    window.addEventListener('openMessaging', handleOpenMessaging);window.addEventListener('openMessagingPanel', handleOpenMessagingPanel);
    window.addEventListener('openAppIssueConversation', handleOpenAppIssueConversation);

    // Listen for user role changes and update UI immediately
    const handleUserRolesChanged = async (event) => {
      const { appUsers: changedAppUsers } = event.detail || {};
      if (!changedAppUsers || changedAppUsers.length === 0) return;

      console.log(`🔐 [Layout] User roles changed - updating UI and navigation`);

      // Update appUsers state with new roles
      setAppUsers((prev) => {
        const map = new Map(prev.map((u) => [u.id, u]));
        changedAppUsers.forEach((updated) => {
          const existing = map.get(updated.id);
          if (existing) {
            map.set(updated.id, { ...existing, ...updated });
          }
        });
        const _next = Array.from(map.values());
        if (typeof window !== 'undefined') window.__appUsers = _next;
        return _next;
      });

      // Update merged users with new roles for navigation
      setUsers((prev) => {
        const map = new Map(prev.map((u) => [u.id, u]));
        changedAppUsers.forEach((updated) => {
          const existing = map.get(updated.user_id || updated.id);
          if (existing) {
            map.set(existing.id, { ...existing, app_roles: updated.app_roles });
          }
        });
        return Array.from(map.values());
      });

      // Update current user's roles if they changed
      if (currentUser && changedAppUsers.some((u) => u.user_id === currentUser.id)) {
        const updatedCurrentUser = changedAppUsers.find((u) => u.user_id === currentUser.id);
        if (updatedCurrentUser) {
          setCurrentUser({
            ...currentUser,
            app_roles: updatedCurrentUser.app_roles
          });
        }
      }

      // Force UI refresh for sidebar navigation
      window.dispatchEvent(new CustomEvent('navigationUpdate'));
    };
    window.addEventListener('userRolesChanged', handleUserRolesChanged);

    // Patch the cached effective user's driver_status in-memory when a status
    // toggle lands. getEffectiveUser() is backed by a 30-minute TTL cache, so
    // currentUser.driver_status goes stale the moment a driver toggles
    // on_duty/off_duty/on_break (a full re-fetch is deliberately avoided — it
    // triggers a data reload). Consumers that read currentUser.driver_status
    // (ETATracker pause/resume, MobileHeader BackgroundLocationNudge, EOD
    // guards) need the LIVE status without waiting out the cache TTL. This is a
    // state-level patch only — the IDB/server record was already written by the
    // toggle itself, and the auth cache is intentionally left untouched so no
    // stale status is ever persisted back.
    const handleDriverStatusChanged = (event) => {
      const { userId, newStatus } = event.detail || {};
      if (!userId || !newStatus || !currentUser) return;
      if (currentUser.id !== userId && currentUser.user_id !== userId) return;
      if (currentUser.driver_status === newStatus) return;
      setCurrentUser({ ...currentUser, driver_status: newStatus });
      // CRITICAL: Also patch the in-memory + persisted effective-user caches.
      // Without this, the NEXT getEffectiveUser() call (30-min TTL cache) returns
      // the stale driver_status, and any component that setCurrentUser()s with it
      // (DriverStatusToggle's prop-sync effect, AppSidebar, SettingsMenu) reverts
      // the toggle UI back to the old status — the Start-button "toggles on duty
      // then flips back off" bug.
      patchEffectiveUserCacheFields({ driver_status: newStatus });
    };
    window.addEventListener('driverStatusChanged', handleDriverStatusChanged);

    // Listen for conflict events and show resolution UI
    const handleConflict = async (event) => {
      const { conflicts } = event.detail || {};
      if (!conflicts || conflicts.length === 0) return;

      // Import conflict resolver dynamically
      const { getPendingConflicts, resolveConflictManually } = await import('../utils/offlineConflictResolver');
      const { default: ConflictResolutionDialog } = await import('../offline/ConflictResolutionDialog');

      // Show conflict resolution dialog
      // This will be handled by a global conflict manager
      console.log(`⚠️ [Layout] ${conflicts.length} conflicts detected`);
    };
    window.addEventListener('dataConflictsDetected', handleConflict);

    // Listen for store updates from Stores page — surgical merge, no full reload
    const handleStoreUpdated = (event) => {
      const { storeId, updatedStore } = event.detail || {};
      if (!storeId) return;
      if (updatedStore) {
        setStores((prev) => {
          const map = new Map((prev || []).filter(Boolean).map((s) => [s.id, s]));
          map.set(storeId, { ...(map.get(storeId) || {}), ...updatedStore });
          return Array.from(map.values()).sort((a, b) => (a.sort_order ?? Infinity) - (b.sort_order ?? Infinity));
        });
      }
    };
    window.addEventListener('storeUpdated', handleStoreUpdated);

    // Listen for offline deletions and update UI immediately
    const handleOfflineDeliveriesDeleted = (event) => {
      const { deletedIds } = event.detail || {};
      if (deletedIds && deletedIds.length > 0) {
        console.log(`🗑️ [Layout] Removing ${deletedIds.length} deleted deliveries from UI`);
        setDeliveries((prevDeliveries) => prevDeliveries.filter((d) => !deletedIds.includes(d?.id)));
      }
    };
    window.addEventListener('offlineDeliveriesDeleted', handleOfflineDeliveriesDeleted);

    // Listen for import completion to update UI immediately
    const handleDeliveriesImported = async (event) => {
      const { deliveries, source } = event.detail || {};
      // CRITICAL: Only process if deliveries array is provided and non-empty
      // Skip if source is 'layout' to prevent infinite loops
      if (deliveries && deliveries.length > 0 && source !== 'layout') {
        console.log(`📥 [Layout] Received ${deliveries.length} imported deliveries - syncing patients FIRST`);

        // CRITICAL: Sync patient data FIRST before updating deliveries
        // This ensures all patient references are available when markers render
        try {
          invalidate('Patient');
          const freshPatients = await getData('Patient', null, null, true);
          // Wipe guard: a failed/empty fetch must never replace existing patient state.
          if (!Array.isArray(freshPatients) || freshPatients.length === 0) {
            console.warn('[Layout] deliveriesImported patient sync returned empty — keeping existing patient state');
            return;
          }
          if (typeof window !== 'undefined') window.__appPatients = freshPatients;
          setPatients(freshPatients);
          console.log(`✅ [Layout] Patient data synced: ${freshPatients.length} patients`);
        } catch (error) {
          console.error('❌ [Layout] Failed to sync patients after import:', error);
        }

        // Now update deliveries
        setDeliveries((prevDeliveries) => {
          const map = new Map(prevDeliveries.map((d) => [d.id, d]));
          deliveries.forEach((d) => map.set(d.id, d));
          return Array.from(map.values());
        });

        // CRITICAL: Force dispatch driverLocationsUpdated to update map markers immediately
        // This ensures "Show All" checkbox shows updated markers for other drivers
        setTimeout(() => {
          window.dispatchEvent(new CustomEvent('driverLocationsUpdated', {
            detail: { appUsers }
          }));
        }, 500);
      }
    };
    window.addEventListener('deliveriesImported', handleDeliveriesImported);

    // Helper: get the full set of locally-deleted delivery IDs (smartRefreshManager + sessionStorage)
    const getDeletedDeliveryIds = () => {
      try {
        const stored = JSON.parse(sessionStorage.getItem('__deletedDeliveryIds') || '[]');
        const live = [...(smartRefreshManager.deletedDeliveryIds || [])];
        return new Set([...stored, ...live]);
      } catch {
        return new Set(smartRefreshManager.deletedDeliveryIds || []);
      }
    };

    // Listen for delivery updates from DeliveryForm and trigger refresh
    const handleDeliveriesUpdated = async (event) => {
      // CRITICAL: Ignore intermediate events while filter-change sync is running
      if (isUiLocked()) {
        console.log('🔒 [Layout] deliveriesUpdated ignored — UI locked during filter-change sync');
        return;
      }
      // UI GATE: while backgrounded/screen-off, defer the state application —
      // last event per key wins (WS payloads are full-date IDB snapshots).
      // Replayed on resume; the handler then applies the freshest snapshot.
      if (isUIHidden()) {
        deferOrRunUI('layoutDeliveries', () => handleDeliveriesUpdated(event));
        return;
      }
      const { deliveryId, driverId, deliveryDate, triggeredBy, freshDeliveries, preserveLocalState, deletedIds, deletedId, fullReplacement, trustIsNextDelivery } = event.detail || {};
      const { forcePolylineUpdate } = event.detail || {};

      // CRITICAL: Build the full set of IDs that must never be re-inserted into state.
      // Combines explicit deletedIds in the event + all locally-deleted IDs tracked
      // by smartRefreshManager + sessionStorage so a sync cycle can't resurrect them.
      const knownDeletedIds = getDeletedDeliveryIds();
      const idsToRemove = new Set([
        ...knownDeletedIds,
        ...(deletedIds || []),
        ...(deletedId ? [deletedId] : []),
      ]);

      const skipReloadTriggers = ['batchSaveImmediate', 'driver_location_update', 'driverLocationUpdate', 'pullToSyncDataReady', 'pullToSyncComplete', 'initialDataReady', 'eta_recalculation'];
      // CRITICAL: If this is a polyline update from a remote device, do NOT short-circuit —
      // fall through to the full merge below so the new encoded_polyline reaches the map.
      if ((preserveLocalState || skipReloadTriggers.includes(triggeredBy)) && !forcePolylineUpdate) {
        // CRITICAL: Always remove deleted IDs even when preserving local state (cross-device realtime deletes)
        if (idsToRemove.size > 0) setDeliveries((prev) => prev.filter((d) => !idsToRemove.has(d?.id)));
        if (freshDeliveries?.length > 0) setDeliveries((prev) => {
          const map = new Map(prev.filter((d) => !idsToRemove.has(d?.id)).map((d) => [d?.id, d]).filter(([id]) => !!id));
          freshDeliveries.forEach((d) => {
            if (d?.id && !idsToRemove.has(d.id)) {
              const existing = map.get(d.id);
              // Full-record IDB merge model, EXCEPT: never let a stale interleaved
              // WS payload resurrect a just-terminal stop as in_transit + NEXT
              // (the completion bounce on receiving devices).
              // ALSO apply the per-delivery lockout: while a user-initiated action
              // (Accept All / Start / Complete) has an armed lock with expected
              // values, a stale event (e.g. pending echo racing the in_transit
              // write) must not revert the optimistic status in React state.
              const merged = applyRealtimeMergeWithLockout(d.id, existing ? { ...existing, ...d } : d, existing);
              map.set(d.id, merged);
            }
          });
          return Array.from(map.values());
        });
        return;
      }
      console.log(`🔄 [Layout] Delivery updated event: ${deliveryId} (${triggeredBy}) - fullReplacement: ${fullReplacement}`);
      if (freshDeliveries?.length > 0) {
        // CRITICAL: Always merge — never blindly replace the entire array.
        // fullReplacement updates stop_order/ETAs but must not drop deliveries
        // that are present in prev but absent from freshDeliveries (e.g. stops from
        // other dates or stops that haven't been re-fetched yet). Dropping them
        // causes the momentary "incomplete stops vanish" flicker on the map.
        setDeliveries((prev) => {
          const map = new Map((prev || []).filter(Boolean).map((d) => [d?.id, d]).filter(([id]) => !!id));
          // Remove any locally-deleted IDs that might be present in prev
          idsToRemove.forEach(id => map.delete(id));
          freshDeliveries.forEach((d) => {
            if (!d?.id || idsToRemove.has(d.id)) return; // NEVER re-insert deleted stops
            const existing = map.get(d.id);
            let merged;
            if (fullReplacement) {
              merged = d;
            } else {
              merged = existing ? { ...existing, ...d } : d;
            }
            // Full-record IDB merge model, EXCEPT: never let a stale interleaved
            // WS payload resurrect a just-terminal stop as in_transit + NEXT
            // (the completion bounce on receiving devices).
            // ALSO apply the per-delivery lockout so an armed Accept All / Start
            // lock blocks stale pending/status reverts in React state (the
            // "instant accept then reverts until refresh" glitch).
            merged = applyRealtimeMergeWithLockout(d.id, merged, existing);
            map.set(d.id, merged);
          });
          return Array.from(map.values());
        });
      }
    };
    window.addEventListener('deliveriesUpdated', handleDeliveriesUpdated);

    // Listen for AppUser status/location updates and merge into Layout appUsers state immediately.
    // This drives onlineCounts (sidebar Drivers badge) and AppDataContext (DriverLegendBar).
    const handleAppUserUpdated = (event) => {
      const { appUser, fromLocationTracker } = event.detail || {};
      if (!appUser?.id) return;
      // Scoped WS updates (owner Oct 11): a location-only GPS ping carries no
      // state the legend/status UI needs (driver_status and friends arrive as
      // their own events). Shared markers move via driverLocationsUpdated, so
      // skip the setAppUsers merge — that merge was re-rendering the whole
      // dashboard every ~15s per active driver on every dispatcher device.
      if (event.detail?.locationOnly === true) return;
      // UI GATE: defer while backgrounded — heartbeat/GPS echoes arrive every
      // 15s per driver; one replay per user on resume covers them all.
      if (isUIHidden()) {
        deferOrRunUI(`layoutAppUser:${appUser.id}`, () => handleAppUserUpdated(event));
        return;
      }
      setAppUsers((prev) => {
        const m = new Map(prev.map((u) => [u.id, u]));
        const existing = m.get(appUser.id);

        // FRESHNESS GATE: Prevent stale driver_status from overwriting a fresh on_duty/on_break
        // status.  Location-only WebSocket echoes (from GPS uploads every 15s) carry the
        // server's full entity, but the server's driver_status can lag behind a very recent
        // status toggle that hasn't fully propagated yet.  If the incoming record has an older
        // location_updated_at than what we already have, skip the merge entirely — the
        // existing record is fresher.  When timestamps are equal/unknown, preserve the
        // existing driver_status to prevent flicker between green (on_duty) and red (off_duty).
        if (existing) {
          const incomingTs = appUser.location_updated_at || appUser.updated_date;
          const existingTs = existing.location_updated_at || existing.updated_date;
          if (incomingTs && existingTs) {
            const incomingTime = new Date(incomingTs).getTime();
            const existingTime = new Date(existingTs).getTime();
            // If incoming is OLDER, reject entirely — stale data
            if (incomingTime < existingTime) {
              return prev;
            }
          }
          // Merge, but never let a location-only echo regress driver_status to off_duty
          // unless the incoming record explicitly carries it AND the timestamp is newer.
          const merged = { ...existing, ...appUser };
          // If incoming doesn't have driver_status, preserve existing
          if (appUser.driver_status === undefined || appUser.driver_status === null) {
            merged.driver_status = existing.driver_status;
          }
          m.set(appUser.id, merged);
        } else {
          m.set(appUser.id, appUser);
        }
        const next = Array.from(m.values());
        // Sync window.__appUsers SYNCHRONOUSLY so flushRealtimeBatch sees latest
        // state immediately — before the useEffect in AppDataContext fires after paint.
        if (typeof window !== 'undefined') window.__appUsers = next;
        return next;
      });
    };
    window.addEventListener('appUserUpdated', handleAppUserUpdated);

    // CRITICAL: Update patients/stores/appUsers in UI immediately when pullToSync completes
    const handlePullToSyncDataReady = (event) => {
      if (isUiLocked()) {
        console.log('🔒 [Layout] pullToSyncDataReady ignored — UI locked during filter-change sync');
        return;
      }
      if (isUIHidden()) {
        deferOrRunUI('layoutPullToSync', () => handlePullToSyncDataReady(event));
        return;
      }
      const { patients: freshPatients, stores: freshStores, appUsers: freshAppUsers, deliveries: freshDeliveries } = event.detail || {};
      // CRITICAL: Filter deleted IDs out of any incoming deliveries so a sync cycle
      // cannot resurrect a stop that was just deleted on this device.
      if (freshDeliveries?.length > 0) {
        const deletedIds = getDeletedDeliveryIds();
        if (deletedIds.size > 0) {
          setDeliveries((prev) => prev.filter((d) => !deletedIds.has(d?.id)));
        }
      }
      if (freshPatients && freshPatients.length > 0) {
        setPatients((prev) => {
          const merged = mergePatients(prev, freshPatients);
          if (typeof window !== 'undefined') window.__appPatients = merged;
          return merged;
        });
      }
      if (freshStores && freshStores.length > 0) {
        // CRITICAL: Merge — never replace. Incoming freshStores may be a city-filtered
        // subset (e.g., from PullToSync or a targeted sync). A full replacement would
        // wipe stores from other cities from the Layout's state on ALL connected devices.
        setStores((prev) => {
          const map = new Map((prev || []).filter(Boolean).map((s) => [s.id, s]));
          freshStores.forEach((store) => { if (store?.id) map.set(store.id, store); });
          return Array.from(map.values()).sort((a, b) => (a.sort_order ?? Infinity) - (b.sort_order ?? Infinity));
        });
      }
      if (freshAppUsers && freshAppUsers.length > 0) {
        setAppUsers((prev) => {const m = new Map(prev.map((u) => [u.id, u]));freshAppUsers.forEach((u) => {if (u?.id) m.set(u.id, u);});const _next = Array.from(m.values());if (typeof window !== 'undefined') window.__appUsers = _next;return _next;});
      }
    };
    window.addEventListener('pullToSyncDataReady', handlePullToSyncDataReady);

    // Update patients state when patientDbPrioritySync finishes syncing fresh data
    const handleOfflinePatientsRefreshed = async () => {
      try {
        // OWNER SPEC (Nov 30 2026): the selected date's patients only.
        const freshPatients = await offlineDB.getPatientsForDate(
          globalFilters.getSelectedDate() || format(new Date(), 'yyyy-MM-dd')
        ).catch(() => []);
        if (freshPatients && freshPatients.length > 0) {
          setPatients((prev) => {
            const merged = mergePatients(prev, freshPatients);
            if (typeof window !== 'undefined') window.__appPatients = merged;
            return merged;
          });
          console.log(`✅ [Layout] Patient DB priority sync applied — ${freshPatients.length} patients in state`);
        }
      } catch (_) {}
    };
    window.addEventListener('offlinePatientsRefreshed', handleOfflinePatientsRefreshed);

    // DRIVER RESUME: When the driver returns after being away, resync the offline DB
    // so deliveries are fresh before the breadcrumb timer fires its next point.
    const handleDriverResumedAfterAbsence = async (event) => {
      const { awayDurationMs = 0 } = event.detail || {};
      console.log(`🔄 [Layout] Driver resumed after ${Math.round(awayDurationMs / 1000)}s away — resyncing deliveries + temp logs`);

      // ── 1. Resync deliveries from offline DB ───────────────────────────────
      try {
        const selectedDateStr = globalFilters.getSelectedDate() || format(new Date(), 'yyyy-MM-dd');
        const { loadAndCacheDeliveriesForDate } = await import('../utils/offlineSync');
        const freshDeliveries = await loadAndCacheDeliveriesForDate(selectedDateStr);
        if (freshDeliveries && freshDeliveries.length > 0) {
          setDeliveries((prev) => {
            const map = new Map((prev || []).filter(Boolean).map((d) => [d.id, d]));
            freshDeliveries.forEach((d) => { if (d?.id) map.set(d.id, map.has(d.id) ? { ...map.get(d.id), ...d } : d); });
            return Array.from(map.values());
          });
          console.log(`✅ [Layout] Resume resync applied — ${freshDeliveries.length} deliveries refreshed`);
        }
      } catch (e) {
        console.warn('⚠️ [Layout] Resume delivery resync failed:', e?.message);
      }

      // ── 2. Resync RxTempLogs: server → offlineDB → UI ─────────────────────
      // Android Chrome can suspend WebSocket/polling while backgrounded, so the
      // temp badge may be stale. Pull fresh records now and broadcast so LiveTempBadge
      // updates without waiting for its next DB poll tick.
        if (TEMP_MONITORING_DISABLED) { return; } // Oct 19 2026 kill switch — no temp log reads on resume
      try {
        const selectedDateStr = globalFilters.getSelectedDate() || format(new Date(), 'yyyy-MM-dd');
        // FIX (Oct 19 2026): '@/api/entities' only exports Query and User —
        // destructuring RxTempLogs from it always threw "Cannot read properties
        // of undefined (reading 'filter')" so the resume temp-log resync NEVER
        // ran (stale RxTemp badge after resume + an error log every time).
        // Call the SDK entity directly.
        const { base44 } = await import('@/api/base44Client');
        const { offlineDB } = await import('../utils/offlineDatabase');
        const serverTempLogs = await base44.entities.RxTempLogs.filter({ delivery_date: selectedDateStr });
        if (serverTempLogs && serverTempLogs.length > 0) {
          await offlineDB.bulkSave(offlineDB.STORES.RX_TEMP_LOGS, serverTempLogs);
          // Broadcast each record so LiveTempBadge's rxTempLogsUpdated listener fires
          serverTempLogs.forEach((log) => {
            window.dispatchEvent(new CustomEvent('rxTempLogsUpdated', {
              detail: { data: log }
            }));
          });
          console.log(`🌡️ [Layout] Resume temp resync — ${serverTempLogs.length} log(s) refreshed for ${selectedDateStr}`);
        }
      } catch (e) {
        console.warn('⚠️ [Layout] Resume temp resync failed:', e?.message);
      }
    };
    window.addEventListener('driverResumedAfterAbsence', handleDriverResumedAfterAbsence);

    // POLYLINE INVALIDATION: When a breadcrumb edit saves a new encoded_polyline,
    // fetch the fresh delivery directly and merge it into state — bypassing the
    // WebSocket dedup layer which can suppress or delay the update.
    const handleForceInvalidateDelivery = async (event) => {
      const { deliveryId } = event.detail || {};
      if (!deliveryId) return;
      try {
        const freshDelivery = await base44.entities.Delivery.get(deliveryId);
        if (!freshDelivery) return;
        setDeliveries((prev) => prev.map((d) => d?.id === deliveryId ? { ...d, ...freshDelivery } : d));
        offlineDB.save(offlineDB.STORES.DELIVERIES, freshDelivery).catch(() => {});
        console.log(`✅ [Layout] Force-invalidated delivery ${deliveryId} — encoded_polyline updated`);
      } catch (e) {
        console.warn('⚠️ [Layout] forceInvalidateDelivery failed:', e?.message);
      }
    };
    window.addEventListener('forceInvalidateDelivery', handleForceInvalidateDelivery);

    // AUTO-RECOVERY: Listen for force refresh after connection recovery
    const handleForceDataRefresh = async () => {
      console.log('🔄 [Layout] Force data refresh after connection recovery - COMPREHENSIVE MODE');

      // CRITICAL: Invalidate ALL data caches to ensure fresh fetch
      invalidate('Delivery');
      invalidate('Patient');
      invalidate('AppUser');
      invalidate('Store');
      invalidate('User');
      invalidate('City');

      // CRITICAL: Clear the user cache to force fresh user data fetch
      clearUserCache();
      clearSettingsCache();

      // CRITICAL: Force immediate data reload with validation
      const triggerFn = typeof triggerFullDataLoad === 'function' ? triggerFullDataLoad : triggerFullDataLoad?.current;
      if (triggerFn) {
        console.log('📥 [Recovery] Starting full data reload...');
        await triggerFn(true);
        console.log('✅ [Recovery] Full data reload complete');
      }

      // Wait for data to settle
      await new Promise((resolve) => setTimeout(resolve, 1000));

      // CRITICAL: Validate we have complete data BEFORE updating UI
      const hasValidData =
      (users?.length ?? 0) > 0 &&
      (drivers?.length ?? 0) > 0 &&
      (stores?.length ?? 0) > 0 &&
      (cities?.length ?? 0) > 0 &&
      (appUsers?.length ?? 0) > 0;

      if (!hasValidData) {
        console.warn('⚠️ [Recovery] Data incomplete after reload - retrying...');
        // Retry once
        await new Promise((resolve) => setTimeout(resolve, 2000));
        if (triggerFn) await triggerFn(true);
      }

      // Refresh stats after data is loaded
      window.dispatchEvent(new CustomEvent('refreshDeliveryStats'));

      // CRITICAL: Force refresh ALL UI elements including COD data
      console.log('🎨 [Recovery] Refreshing all UI elements...');

      // Refresh COD data — read only from entity, do NOT call squareSyncCatalogItems here.
      // Calling syncCatalogItems on every connection recovery recreates historical catalog items in Square.
      base44.entities.SquareCatalogItems.list('-updated_date', 500).then((items) => {
        setCatalogItems(items || []);
      }).catch(() => {});

      // Force dispatch driverLocationsUpdated to update map markers
      setTimeout(async () => {
        // Refresh driver locations to ensure colors are correct
        const locationUpdates = await smartRefreshManager.refreshDriverLocations(appUsers, true);
        if (locationUpdates?.hasChanges) {
          // CRITICAL: Merge — never replace. refreshDriverLocations may return a subset
          // of all drivers, so a full replacement would wipe the others from state.
          setAppUsers((prev) => {
            const m = new Map((prev || []).map((u) => [u.id, u]));
            (locationUpdates.appUsers || []).forEach((u) => { if (u?.id) m.set(u.id, u); });
            const _next = Array.from(m.values());
            if (typeof window !== 'undefined') window.__appUsers = _next;
            return _next;
          });
        }

        window.dispatchEvent(new CustomEvent('driverLocationsUpdated', {
          detail: { appUsers: locationUpdates?.appUsers || appUsers }
        }));

        console.log('✅ [Recovery] UI refresh complete');
      }, 1500);
    };
    // ── Queued-create temp→real swap (offlineSyncMutationProcessor) ─────────
    // When a Delivery create was queued offline (server create failed mid-flow)
    // and later replayed by the mutation processor, the processor swaps the
    // temp_ record for the real server record in IDB but only dispatches
    // 'offlineMutationRecordReplaced' — which ONLY Cities/Stores pages listened
    // to. Deliveries state kept rendering the temp_ phantom next to the real
    // record (the duplicate return card that vanished on the next refresh).
    const handleOfflineDeliveryReplaced = (event) => {
      const { entity, oldId, record } = event.detail || {};
      if (entity === 'Patient' && oldId && record?.id) {
        // Queued patient create synced: swap the temp-id record in patients
        // state for the real one (Oct 6 2026 — quick-created patients were
        // rendering "Unknown" after their delivery linked the temp id).
        setPatients((prev) => {
          const map = new Map((prev || []).filter(Boolean).map((p) => [p.id, p]));
          map.delete(oldId);
          map.set(record.id, record);
          const merged = Array.from(map.values());
          if (typeof window !== 'undefined') window.__appPatients = merged;
          return merged;
        });
        return;
      }
      if (entity !== 'Delivery' || !oldId || !record?.id) return;
      setDeliveries((prev) => {
        const map = new Map(prev.filter(Boolean).map((d) => [d.id, d]));
        map.delete(oldId);
        map.set(record.id, record);
        return Array.from(map.values());
      });
      // Register self-echo suppression for the new server ID — the platform's
      // WS create echo for this record is a replay of OUR queued write, not a
      // remote create (marker-mode: suppressed 15s, same as broadcastMutation).
      if (typeof window !== 'undefined') {
        if (!window.__localDeliveryWrites) window.__localDeliveryWrites = new Map();
        const _ts = window.__localDeliveryWrites.get(record.id);
        const _isExtended = _ts != null && _ts > Date.now() + 1000;
        if (!_isExtended) window.__localDeliveryWrites.set(record.id, Date.now());
      }
    };
    window.addEventListener('offlineMutationRecordReplaced', handleOfflineDeliveryReplaced);

    window.addEventListener('forceDataRefresh', handleForceDataRefresh);

    // COMPANY SCOPE RESTORED AT BOOT (owner report Dec 18 2026): when the boot had
    // to restore the app owner's company pick (a fresh origin, cleared storage, or
    // the saved pick arriving after the first load), the rows already in memory
    // belong to the previous scope. Run the normal company-aware sync once so the
    // loaded slice matches the pick — lighter than forceDataRefresh, which also
    // clears the user and settings caches mid-boot.
    const handleCompanyScopeRestored = () => {
      const triggerFn = typeof triggerFullDataLoad === 'function' ? triggerFullDataLoad : triggerFullDataLoad?.current;
      if (typeof triggerFn !== 'function') return;
      globalFilters.invalidateRefreshCooldown();
      Promise.resolve(triggerFn(false)).catch(() => {});
    };
    window.addEventListener('companyScopeRestored', handleCompanyScopeRestored);

    return () => {
      clearTimeout(bgSyncTimer);
      clearInterval(mutationSyncInterval);
      unsubscribeMutations();
      window.removeEventListener('offlineSyncComplete', handleSyncComplete);
      window.removeEventListener('patientsUpdated', handlePatientsUpdated);
      window.removeEventListener('userRolesChanged', handleUserRolesChanged);
    window.removeEventListener('driverStatusChanged', handleDriverStatusChanged);
      window.removeEventListener('deliveriesImported', handleDeliveriesImported);
      window.removeEventListener('storeUpdated', handleStoreUpdated);
      window.removeEventListener('offlineDeliveriesDeleted', handleOfflineDeliveriesDeleted);
      window.removeEventListener('deliveriesUpdated', handleDeliveriesUpdated);
      // window.removeEventListener('driverLocationsUpdated', handleDriverLocationUpdated);
      window.removeEventListener('dataConflictsDetected', handleConflict);
      window.removeEventListener('forceDataRefresh', handleForceDataRefresh);
    window.removeEventListener('companyScopeRestored', handleCompanyScopeRestored);
      window.removeEventListener('offlineMutationRecordReplaced', handleOfflineDeliveryReplaced);
      window.removeEventListener('pullToSyncDataReady', handlePullToSyncDataReady);
      window.removeEventListener('appUserUpdated', handleAppUserUpdated);
      window.removeEventListener('openMessaging', handleOpenMessaging);window.removeEventListener('openMessagingPanel', handleOpenMessagingPanel);
      window.removeEventListener('unreadMessageCountLoaded', handleUnreadCountLoaded);
      unsubscribeMessages();
      window.removeEventListener('offlinePatientsRefreshed', handleOfflinePatientsRefreshed);
      window.removeEventListener('driverResumedAfterAbsence', handleDriverResumedAfterAbsence);
      window.removeEventListener('forceInvalidateDelivery', handleForceInvalidateDelivery);
    };
  }, [currentUser, currentPageName]);

  // CRITICAL: RealtimeSync connect/disconnect in its OWN stable effect keyed only on
  // currentUser?.id. This prevents the WebSocket from being torn down and rebuilt every
  // time currentUser state updates (e.g. after a location ping or a manual refresh cycle).
  useEffect(() => {
    if (!currentUser?.id) return;
    realtimeSync.connect();
    return () => {
      realtimeSync.disconnect();
    };
  }, [currentUser?.id]);
}