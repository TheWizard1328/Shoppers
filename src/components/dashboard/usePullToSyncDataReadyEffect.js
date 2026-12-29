import { useEffect } from 'react';
import { format } from 'date-fns';
import { driverLocationPoller } from '@/components/utils/driverLocationPoller';

/**
 * Apply a pull-to-sync data result to dashboard state (deliveries + appUsers)
 * and tell downstream systems to recompute stats. Extracted from Dashboard.jsx.
 *
 * @param {{ selectedDate: Date, updateDeliveriesLocally: Function, updateAppUsersLocally: Function, deliveries: any[], drivers: any[], stores: any[], showAllDriverMarkers: boolean, selectedDriverId: string, currentUser: object, currentUserId: string, appUsers: any[], setCurrentToNextPolyline?: Function, setDriverRoutes?: Function }} deps
 */
export function usePullToSyncDataReadyEffect({
  selectedDate, updateDeliveriesLocally, updateAppUsersLocally,
  deliveries, drivers, stores, showAllDriverMarkers, selectedDriverId,
  currentUser, setCurrentToNextPolyline, setDriverRoutes,
}) {
  useEffect(() => {
    const handlePullToSyncDataReady = async (event) => {
      const {
        deliveries: freshDeliveries,
        appUsers: freshAppUsers,
        deliveryDate: eventDeliveryDate,
        // OWNER REPORT (Dec 21 2026): only a completed sync's server set may heal
        // the cache. The priority payload that arrives mid-sync is a partial read,
        // and healing from it rewrote whole days down to the handful of rows that
        // read returned (83 stored vs 1 from the server, 82 "extra", twice on
        // Robert's phone and twice on Sharuk's tablet). The next refresh then had
        // to re-read the day to refill what the heal had just deleted, which is
        // part of why the app kept hammering the online DB.
        serverDeliveries: eventServerDeliveries,
        fullDateSet: eventFullDateSet,
      } = event.detail || {};
      const hasDeliveryPayload = Array.isArray(freshDeliveries);
      try {
        // WIPE FIX (Sep 6 2026): graphics state (current polyline, driver routes) must
        // only be cleared when this event actually carries a delivery refresh. A
        // patients-only event (no `deliveries` field) used to null the polyline and
        // clear driver routes while delivering zero data.
        if (hasDeliveryPayload) {
          if (setCurrentToNextPolyline) setCurrentToNextPolyline(null);
          if (setDriverRoutes) setDriverRoutes([]);
        }
        // WIPE FIX (Sep 4 2026): an empty/missing freshDeliveries payload must NEVER
        // full-replace state — it wipes the entire selected-date slice (only cycling
        // markers would survive). Match the Layout/AppDataContext handlers, which all
        // guard with length > 0.
        if (updateDeliveriesLocally && Array.isArray(freshDeliveries) && freshDeliveries.length > 0) {
          // WIPE FIX (Sep 6 2026): degraded IDB wrappers (undecryptable — missing ALL
          // PHI and most render fields, marked __decryptFailed) must never replace
          // good in-memory records. Block the full replacement entirely if any arrive;
          // a later clean sync will apply the slice.
          const _degraded = freshDeliveries.filter((d) => d?.__decryptFailed === true).length;
          if (_degraded > 0) {
            console.warn(`[Dashboard] pullToSyncDataReady carried ${_degraded} undecryptable delivery wrappers — full replacement blocked`);
          } else {
            // WIPE FIX (Sep 6 2026): derive the target date from the event's explicit
            // deliveryDate (PullToSync always passes it) instead of freshDeliveries[0].
            // If record 0 is a cycling marker or a wrapper with a missing/odd date,
            // the old derivation purged the WRONG slice from state.
            const _sd = eventDeliveryDate || freshDeliveries[0]?.delivery_date;
            const _si = new Set(freshDeliveries.map((d) => d?.id).filter(Boolean));
            if (_sd) {
              // OWNER REPORT (Dec 29 2026): a date switch painted the route and then
              // wiped it a second later. This replacement was built from the
              // `deliveries` COPY captured when this listener was registered, so any
              // stop that arrived after that copy — exactly the stops of the date the
              // owner had just switched TO — was not in the base and was dropped, and
              // only a later WS upsert or a refresh put it back. Two changes:
              //   1. the base is the CURRENT state, never the captured copy;
              //   2. rows of the payload's date are only DELETED when the sender marks
              //      the payload as the complete server set for that date. A partial
              //      payload can only ever look like "the server no longer has these".
              const _base = (typeof window !== 'undefined' && Array.isArray(window.__appDeliveries) && window.__appDeliveries.length > 0)
                ? window.__appDeliveries
                : (deliveries || []);
              const _completeSet = eventFullDateSet === true;
              const _byId = new Map((_base || []).filter((d) => d?.id).map((d) => [d.id, d]));
              if (_completeSet) {
                for (const [id, d] of Array.from(_byId.entries())) {
                  if (d?.delivery_date === _sd && !_si.has(id)) _byId.delete(id);
                }
              }
              for (const d of freshDeliveries) {
                if (!d?.id) continue;
                _byId.set(d.id, { ...(_byId.get(d.id) || {}), ...d });
              }
              updateDeliveriesLocally(Array.from(_byId.values()), true);
            }
          }
        } else if (Array.isArray(freshDeliveries) && freshDeliveries.length === 0) {
          console.warn('[Dashboard] pullToSyncDataReady arrived with 0 deliveries — full replacement blocked');
        }
        if (updateAppUsersLocally && Array.isArray(freshAppUsers) && freshAppUsers.length > 0) { updateAppUsersLocally(freshAppUsers, true); }

        const validAppUsers = (freshAppUsers || []).filter((u) => u?.user_id && u.user_id !== 'undefined' && u?.user_name && u.user_name !== 'undefined');
        const appUsersForPoller = validAppUsers.length > 0 ? validAppUsers : [];

        if (appUsersForPoller && appUsersForPoller.length > 0) {
          driverLocationPoller.processLocationData(currentUser, freshDeliveries || [], drivers, stores, appUsersForPoller, selectedDate, true, 'Dashboard', showAllDriverMarkers || selectedDriverId === 'all');
        }

        // OWNER REPORT (Dec 9 2026, every device): "it is like the IDB only has a
        // partial data set and never updates with the Refresh spinner or offline DB
        // sync button or the background syncs." This event is where the COMPLETE
        // server set for a date actually arrives, so it is also the only place that
        // can make the local store match it. Without this the store kept whatever
        // handful of rows its last delta wrote, every load repainted that short slice
        // first, and no refresh could ever fix it.
        // The heal runs only on a payload the sender has marked as the COMPLETE
        // server set for that date (PullToSync's final dispatch). A partial set can
        // only ever look like "the server no longer has these rows", and rewriting
        // the cache to it destroys good offline data.
        const healSet = (eventFullDateSet === true && Array.isArray(eventServerDeliveries))
          ? eventServerDeliveries
          : null;
        if (healSet && healSet.length > 0) {
          const _healDate = eventDeliveryDate || healSet[0]?.delivery_date;
          if (_healDate) {
            try {
              const { offlineDB } = await import('@/components/utils/offlineDatabase');
              const _localRows = await offlineDB.getByDate(offlineDB.STORES.DELIVERIES, _healDate).catch(() => []);
              const _localCount = Array.isArray(_localRows) ? _localRows.length : 0;
              // OWNER REQUEST (Dec 9 2026): the server-vs-cache stop list for a date.
              // This is the one place both sides are in hand, so the difference is
              // printed as ids: missingFromIdb is data the cache never held,
              // onlyInIdb is data the server no longer has.
              try {
                const _srvIds = healSet.map((d) => d?.id).filter(Boolean);
                const _idbIds = (Array.isArray(_localRows) ? _localRows : []).map((d) => d?.id).filter(Boolean);
                const _idbSet = new Set(_idbIds);
                const _srvSet = new Set(_srvIds);
                const _missing = _srvIds.filter((id) => !_idbSet.has(id));
                const _extra = _idbIds.filter((id) => !_srvSet.has(id));
                console.warn(`[IDB-DUMP] ${_healDate} compare server=${_srvIds.length} idb=${_idbIds.length} missingFromIdb=${_missing.length} onlyInIdb=${_extra.length}`);
                if (_missing.length > 0) console.warn(`[IDB-DUMP] ${_healDate} MISSING ${_missing.join(',')}`);
                if (_extra.length > 0) console.warn(`[IDB-DUMP] ${_healDate} EXTRA ${_extra.join(',')}`);
              } catch (_) { /* diagnostics must never break the sync */ }
              // OWNER REPORT (Dec 19 2026): this heal used to fire only when the
              // server held MORE rows than the cache. A cache holding one stale row
              // plus one missing real row is the same size, so it never healed and
              // the calendar dots for that date stayed wrong. Heal whenever the SETS
              // differ, using the id comparison already computed above.
              const _srvIdList = healSet.map((d) => d?.id).filter(Boolean);
              const _idbIdList = (Array.isArray(_localRows) ? _localRows : []).map((d) => d?.id).filter(Boolean);
              const _srvIdSet = new Set(_srvIdList);
              const _idbIdSet = new Set(_idbIdList);
              const _setDiffers = _srvIdList.some((id) => !_idbIdSet.has(id)) || _idbIdList.some((id) => !_srvIdSet.has(id));
              if (_setDiffers) {
                const heal = await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, healSet);
                console.warn(`[OfflineDB] ${_healDate} store out of step — ${_localCount} stored vs ${healSet.length} from the server (${_srvIdList.filter((id) => !_idbIdSet.has(id)).length} missing, ${_idbIdList.filter((id) => !_srvIdSet.has(id)).length} extra); rewrite ${heal?.success ? 'OK ' + (heal.count || 0) : 'FAILED ' + (heal?.error || 'unknown')}`);
              }
            } catch (healError) {
              console.warn('[OfflineDB] server-set store rewrite failed:', healError?.message || healError);
            }
          }
        }
        if (hasDeliveryPayload) {
          window.dispatchEvent(new CustomEvent('deliveriesUpdated', { detail: { deliveryDate: format(selectedDate, 'yyyy-MM-dd'), triggeredBy: 'pullToSyncDataReady', forceFullUpdate: true } }));
        }
        window.dispatchEvent(new CustomEvent('refreshDeliveryStats'));
      } catch (error) { console.error('❌ [Dashboard] Pull to sync update failed:', error); }
    };
    window.addEventListener('pullToSyncDataReady', handlePullToSyncDataReady);
    return () => window.removeEventListener('pullToSyncDataReady', handlePullToSyncDataReady);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [updateDeliveriesLocally, updateAppUsersLocally, selectedDate, drivers, stores, showAllDriverMarkers, selectedDriverId, currentUser, setCurrentToNextPolyline, setDriverRoutes]);
}