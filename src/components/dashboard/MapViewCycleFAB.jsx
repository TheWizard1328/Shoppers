import { useAppData } from '../utils/AppDataContext';
import { useGlobalFilters } from '@/components/utils/globalFilters';
import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { usePanelBottomPx } from '@/components/dashboard/usePanelBottomPx';
import { motion } from 'framer-motion';
import { Button } from '@/components/ui/button';
import { Target, Maximize2, Minimize2 } from 'lucide-react';

import { fabControlEvents } from '@/components/utils/fabControlEvents';
import { usePortalWatchCount, useAllPortalWatchers, usePortalWatcherScope, isDeliveryInStoreScope, isPinnedAppOwnerViewer } from '@/components/utils/portalWatchers';

export default function MapViewCycleFAB({
  currentUser = null, filteredDeliveries = [], onClick, currentPhase, hasVisibleCards = false, isAIVisible = false, isLocked = false, isEnabled = true, stopCardsHeight = 75, isMotionDimmed = false, immersiveHidden = false, bottomNavHeight = 0, hideForExpandedCard = false }) {
  const [isFlashing, setIsFlashing] = useState(false);
  const [isTemporarilyDeactivated, setIsTemporarilyDeactivated] = useState(false);
  const flashTimeoutRef = useRef(null);
  const deactivateTimeoutRef = useRef(null);
  const lastFlashAtRef = useRef(0);
  const lastFlashKeyRef = useRef('');
  const lastClickAtRef = useRef(0);

  // ── Patient-portal watcher indicator (owner spec Oct 23 2026) ──────────────
  // When any patient whose delivery is in the currently visible list is watching
  // the portal right now, the FAB wears a soft blue halo hugging its edges and
  // carries the watching count in its corner (same badge style as the phase
  // number). The FAB is the one element present in every map phase, including
  // immersive mode where stop cards and the stats panel are hidden.
  // STORE SCOPE (owner report Nov 2 2026): the FAB ring + count only reflect
  // patients whose delivery belongs to the viewer's own store (dispatchers),
  // their own route (drivers), or everything (admins/owners).
  const { currentUser: _fabViewer, appUsers: _fabAppUsers, stores: _fabStores } = useAppData();

  // ── NO OVERLAY HIDE (owner rule Dec 3 2026) ────────────────────────────────
  // "Do not hide it when an overlay, dialogue or form opens. It is supposed to
  // stay visible but be at the same z level as the manual route optimization Fab
  // and the flashlight Fab."
  //
  // This retires the w14-w17 form-overlay lock (useFormOverlayBlocked + the 1.5s
  // DOM poll + the click guard) and the 10015 stacking that went with it. The
  // button now behaves exactly like the torch and manual-optimize FABs: always
  // painted, at their shared z (120), and tappable over a form dimmer or dialog. Only
  // the long-standing expanded-stop-card rule still stands down: a card that
  // grows over the FAB drops it to z 100 with pointer events off, so the card is
  // never covered by the button.
  const hiddenForOverlay = hideForExpandedCard;
  const _fabViewerAppUser = React.useMemo(
    () => (_fabAppUsers || []).find((u) => u?.user_id === _fabViewer?.id) || null,
    [_fabAppUsers, _fabViewer?.id]
  );
  const watchingCount = usePortalWatchCount(filteredDeliveries, _fabViewerAppUser);
  // ── APP-OWNER AWARENESS (owner request Nov 3 2026) ────────────────────────
  // The owner must be able to tell that a patient is watching a driver even when
  // that route is not the one selected: the halo shows for ANY watcher he can
  // see, while the counter badge stays tied to the selected route, so switching
  // to that driver's route reveals the number.
  const allWatchers = useAllPortalWatchers();
  const _fabRoles = Array.isArray(_fabViewerAppUser?.app_roles) ? _fabViewerAppUser.app_roles : [];
  const _fabIsAdmin = _fabViewerAppUser?.is_app_owner === true
    || _fabRoles.includes('app_owner')
    || _fabRoles.includes('admin');
  // A store account that also carries admin/owner roles must NOT see every
  // store's watchers (owner report Nov 25 2026).
  // The pinned App Owner is never store-bound, even while he carries the
  // store_owner role for every store during testing (owner directive Dec 14 2026).
  const _fabStoreBound = !isPinnedAppOwnerViewer(_fabViewerAppUser)
    && (_fabRoles.includes('dispatcher') || _fabRoles.includes('store_owner'))
    && (Array.isArray(_fabViewerAppUser?.store_ids) && _fabViewerAppUser.store_ids.length > 0);
  const [showWatchersBalloon, setShowWatchersBalloon] = useState(false);
  // Hover balloon list: every watcher for the owner, otherwise only the watchers
  // already inside this viewer's scope (the same set the badge counts).
  // OWNER REQUEST (Nov 25 2026): a dispatcher's halo/balloon now comes from the
  // watchers whose presence row belongs to one of THEIR stores (or a driver's
  // own route), not only from the route currently drawn on the map.
  const scopedWatchers = React.useMemo(() => {
    if (!_fabViewerAppUser) return [];
    // Store accounts are scoped strictly by their own stores (see
    // isDeliveryInStoreScope) — the old "any patient on a delivery this viewer can
    // see" union let a dispatcher pulse other stores' patients.
    return allWatchers.filter((w) => isDeliveryInStoreScope({ store_id: w?.store_id, driver_id: w?.driver_id }, _fabViewerAppUser));
  }, [allWatchers, _fabViewerAppUser]);
  // ── ADMIN-LEVEL SCOPE (owner request Dec 12 2026) ─────────────────────────
  // An administrator counts EVERY patient watching in the city he has selected,
  // and the app owner counts every patient watching anywhere — no delivery for the
  // selected date or the selected driver required. usePortalWatcherScope returns
  // null for drivers and store-bound accounts, which keep the delivery-based
  // scoping below. Badge and balloon read the SAME list so they always agree.
  const _fabSelectedCityId = useGlobalFilters().selectedCityId;
  const adminWatcherList = usePortalWatcherScope(_fabViewerAppUser, _fabSelectedCityId);
  const balloonWatchers = adminWatcherList || scopedWatchers;
  const scopedWatchCount = adminWatcherList
    ? adminWatcherList.length
    : Math.max(watchingCount, scopedWatchers.length);
  const hasAnyWatcher = adminWatcherList ? adminWatcherList.length > 0 : scopedWatchCount > 0;
  // ── NEW-VIEWER ANNOUNCEMENT (owner spec Nov 26 2026, 10s Dec 17 2026) ─────
  // The balloon is no longer a hover tooltip that can stick open on a touch
  // screen. It announces a patient who has JUST signed into the portal and
  // clears itself after 10 seconds (owner request Dec 17 2026: "if a patient
  // signs into the portal the app owner and the driver for which that patient
  // has a delivery and the store get the little pop-up balloon above the map
  // cycle Fab for 10 seconds being visible to show that a new patient just
  // started viewing"). A patient who was already watching never raises it, and a
  // patient who leaves and comes back announces again. The audience is already
  // role-scoped above: the app owner sees every watcher, a driver sees the
  // patients on their own deliveries, a store account sees its own store's.
  const watcherBalloonTimerRef = useRef(null);
  const seenWatcherIdsRef = useRef(new Set());
  const watcherBalloonPrimedRef = useRef(false);
  // Who actually triggered this announcement, so the balloon can flag them as NEW
  // even while other patients are already watching.
  const [announcedWatcherIds, setAnnouncedWatcherIds] = useState([]);
  useEffect(() => {
    const ids = (balloonWatchers || []).map((w) => String(w?.patient_id || '')).filter(Boolean);
    // OWNER SPEC (Nov 26 2026): a restart or app refresh also announces anyone
    // already watching, for the same 5 seconds. Only a FAB tap never does.
    const firstSnapshot = !watcherBalloonPrimedRef.current;
    watcherBalloonPrimedRef.current = true;
    const live = new Set(ids);
    // Forget anyone who stopped watching so a later login announces again.
    Array.from(seenWatcherIdsRef.current).forEach((id) => { if (!live.has(id)) seenWatcherIdsRef.current.delete(id); });
    const fresh = firstSnapshot ? ids : ids.filter((id) => !seenWatcherIdsRef.current.has(id));
    if (fresh.length === 0) return;
    fresh.forEach((id) => seenWatcherIdsRef.current.add(id));
    setAnnouncedWatcherIds(fresh);
    setShowWatchersBalloon(true);
    if (watcherBalloonTimerRef.current) clearTimeout(watcherBalloonTimerRef.current);
    // OWNER REQUEST (Dec 17 2026): the new-patient balloon stays up for 10 seconds.
    watcherBalloonTimerRef.current = setTimeout(() => {
      watcherBalloonTimerRef.current = null;
      setShowWatchersBalloon(false);
      setAnnouncedWatcherIds([]);
    }, 10000);
  }, [balloonWatchers]);
  useEffect(() => () => {
    if (watcherBalloonTimerRef.current) clearTimeout(watcherBalloonTimerRef.current);
  }, []);
  const storeAbbrevFor = React.useCallback((storeId) => {
    const store = (_fabStores || []).find((st) => String(st?.id) === String(storeId));
    const raw = store?.abbreviation || store?.store_abbreviation || '';
    return String(raw || '').trim().toUpperCase().slice(0, 4);
  }, [_fabStores]);


  const flashUpdate = useCallback((reason = 'generic', details = {}) => {
    if (currentPhase !== 1) return;
    if (reason === 'data_ready') return;

    const now = Date.now();
    const throttleWindow = reason === 'route_change' || reason === 'completed_stop' ? 350 : 2500;

    if (currentPhase === 1 && reason !== 'route_change') return;
    const flashKey = `${reason}:${details?.driverId || 'all'}:${details?.deliveryDate || 'all'}:${details?.deliveryId || 'all'}`;

    if (lastFlashKeyRef.current === flashKey && now - lastFlashAtRef.current < throttleWindow) return;
    if (now - lastFlashAtRef.current < throttleWindow) return;

    lastFlashAtRef.current = now;
    lastFlashKeyRef.current = flashKey;
    setIsFlashing(true);

    if (flashTimeoutRef.current) clearTimeout(flashTimeoutRef.current);
    flashTimeoutRef.current = setTimeout(() => setIsFlashing(false), 500);
  }, [currentPhase]);

  // Make flash method available globally
  // CRITICAL: Clear deactivated state whenever we enter phase 2 or 3
  useEffect(() => {
    if (currentPhase === 2 || currentPhase === 3) {
      setIsTemporarilyDeactivated(false);
      if (deactivateTimeoutRef.current) {
        clearTimeout(deactivateTimeoutRef.current);
        deactivateTimeoutRef.current = null;
      }
    }
  }, [currentPhase]);

  // SELF-HEALING SAFETY NET: several code paths intentionally publish
  // FAB_MAP_UNLOCKED_BY_USER_INTERACTION as a "visual flash only" signal without
  // actually unlocking the map (e.g. double-tap zoom in MapSection.jsx, or the
  // Navigate button's temp-unlock/re-lock cycle in useFabControlEventHandler.jsx).
  // Those paths never publish a matching "clear the gray-out" event once the map
  // re-locks — REACTIVATE_FAB/DATA_READY/IMMERSIVE_MODE_TOGGLED are the only
  // events this component listens for to un-gray, and none of those fire from
  // e.g. REACTIVATE_PHASE_TWO_IF_AVAILABLE. Result: the FAB gets stuck gray
  // ("looks unlocked") forever even though isMapViewLocked (the real state) is
  // true again — exactly the "phase 2 but FAB doesn't look locked" bug.
  // Fix: tie the visual state back to the authoritative `isLocked` prop — the
  // instant the map is confirmed locked again, clear any stale gray override.
  useEffect(() => {
    if (isLocked && isTemporarilyDeactivated) {
      setIsTemporarilyDeactivated(false);
      if (deactivateTimeoutRef.current) {
        clearTimeout(deactivateTimeoutRef.current);
        deactivateTimeoutRef.current = null;
      }
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLocked]);

  useEffect(() => {
    window.__fabFlashUpdate = flashUpdate;
    window.__currentMapViewPhase = currentPhase;
    window.__currentMapViewFABLocked = isLocked;
    window.__currentUserForFAB = currentUser || null;
    window.__fabContextDeliveries = filteredDeliveries || [];
    return () => {
      if (flashTimeoutRef.current) clearTimeout(flashTimeoutRef.current);
      delete window.__fabFlashUpdate;
      delete window.__currentMapViewPhase;
      delete window.__currentMapViewFABLocked;
      delete window.__currentUserForFAB;
      delete window.__fabContextDeliveries;
    };
  }, [currentPhase, flashUpdate, isLocked, currentUser, filteredDeliveries]);

  useEffect(() => {
    const unsubscribe = fabControlEvents.subscribe((event) => {
      if (event?.type === 'DEACTIVATE_FAB') {
        // In phase 2 or 3 the FAB should always stay colored/active — never gray it out
        if (currentPhase === 2 || currentPhase === 3) {
          setIsTemporarilyDeactivated(false);
          if (deactivateTimeoutRef.current) { clearTimeout(deactivateTimeoutRef.current); deactivateTimeoutRef.current = null; }
          return;
        }
        setIsTemporarilyDeactivated(false);
        if (deactivateTimeoutRef.current) clearTimeout(deactivateTimeoutRef.current);
        deactivateTimeoutRef.current = setTimeout(() => {
          setIsTemporarilyDeactivated(true);
        }, 3000);
        return;
      }

      if (event?.type === 'DONE_RESET_TO_PHASE_ONE') {
        setIsTemporarilyDeactivated(false);
        if (deactivateTimeoutRef.current) clearTimeout(deactivateTimeoutRef.current);
        deactivateTimeoutRef.current = setTimeout(() => {
          setIsTemporarilyDeactivated(true);
        }, event?.duration || 500);
        flashUpdate('route_change');
        return;
      }

      // User manually panned/zoomed/double-tapped the map → immediately show the FAB as
      // unlocked. This is a REAL unlock — mapUserUnlockedRef is set true by
      // notifyUserMapInteraction(), so the map stays in free-pan mode until the driver
      // explicitly taps the FAB to re-lock. Stay gray until re-locked via REACTIVATE_FAB,
      // REACTIVATE_PHASE_TWO_IF_AVAILABLE, or the self-healing isLocked effect below.
      if (event?.type === 'FAB_MAP_UNLOCKED_BY_USER_INTERACTION') {
        setIsTemporarilyDeactivated(true);
        if (deactivateTimeoutRef.current) clearTimeout(deactivateTimeoutRef.current);
        return;
      }
      if (event?.type !== 'REACTIVATE_FAB' && event?.type !== 'IMMERSIVE_MODE_TOGGLED' && event?.type !== 'DATA_READY') return;
      // When immersive mode exits in phases 2/3, re-activate the FAB visual (clear gray state)
      if (event?.type === 'IMMERSIVE_MODE_TOGGLED' && (currentPhase === 2 || currentPhase === 3)) {
        setIsTemporarilyDeactivated(false);
        if (deactivateTimeoutRef.current) { clearTimeout(deactivateTimeoutRef.current); deactivateTimeoutRef.current = null; }
        return;
      }
      if ((event?.type === 'REACTIVATE_FAB' || event?.type === 'DATA_READY') && (window.__suppressCardAutoCenterUntil || 0) > Date.now()) return;
      setIsTemporarilyDeactivated(false);
      if (deactivateTimeoutRef.current) clearTimeout(deactivateTimeoutRef.current);
      if (event?.suppressIfPhase1 && currentPhase === 1) return;
      // Only schedule deactivation (gray-out) for phase 1 — phases 2/3 always stay colored
      if (currentPhase === 1) {
        deactivateTimeoutRef.current = setTimeout(() => {
          setIsTemporarilyDeactivated(true);
        }, 500);
      } else {
        setIsTemporarilyDeactivated(false);
      }
      flashUpdate(event?.reason || 'route_change');
    });

    return () => {
      unsubscribe();
      if (deactivateTimeoutRef.current) clearTimeout(deactivateTimeoutRef.current);
    };
  }, [currentPhase, flashUpdate]);

  // CRITICAL: Fixed position - uses base collapsed height, doesn't move with expansion
  // Must also account for bottomNavHeight since stop cards sit above it
  const fallbackBottomPixels = ((hasVisibleCards && !immersiveHidden) ? stopCardsHeight + bottomNavHeight : bottomNavHeight) + 10;
  // OWNER REQUEST (Nov 26 2026): sit ~5px above the horizontal stop card panel,
  // measured from the panel's real top edge (the remembered height had drifted,
  // lifting this FAB and its row-mates too high). Immersive mode keeps nav + 10
  // because the panel is off screen then.
  const measuredBottomPixels = usePanelBottomPx(fallbackBottomPixels, 5, stopCardsHeight);
  const bottomPixels = (hasVisibleCards && !immersiveHidden) ? measuredBottomPixels : fallbackBottomPixels;
  const fabPosition = 'absolute';
  const rightPixels = immersiveHidden ? 12 : 16;

  // No longer needed — GuideAssistant uses getBoundingClientRect directly.

  const fabOpacity = useMemo(() => {
    if (!isEnabled) return 0.65;
    return isMotionDimmed ? 0.45 : 1;
  }, [isEnabled, isMotionDimmed]);

  // Get icon based on current phase (always white icon)
  const getIcon = () => {
    switch (currentPhase) {
      case 1:
        return <Maximize2 className="w-5 h-5 text-white" />;
      case 2:
        return <Minimize2 className="w-5 h-5 text-white" />;
      case 3:
        return <Target className="w-5 h-5 text-white" />;
      default:
        return <Target className="w-5 h-5 text-white" />;
    }
  };

  // Get tooltip text based on phase and lock state
  const getTooltip = () => {
    if (!isEnabled && currentPhase !== 1) {
      return 'Requires at least 1 active stop';
    }
    if (isLocked) {
      return 'Map View Active (click to cycle)';
    }
    if (isTemporarilyDeactivated) {
      return 'Map View Temporarily Unlocked';
    }
    switch (currentPhase) {
      case 1:
        return 'Show All Stops';
      case 2:
        return 'Active Drivers & Next Stops';
      case 3:
        return 'Show Incomplete & Pending';
      default:
        return 'Cycle Map View';
    }
  };

  return (
    <motion.div
      initial={{ scale: 0 }}
      animate={{ scale: hiddenForOverlay ? 0.9 : 1 }}
      exit={{ scale: 0, opacity: 0 }}
      transition={{ type: "spring", stiffness: 260, damping: 20 }}
      className="z-[120]"
      data-map-cycle-fab="true"
      /* STACKING ORDER — owner rule Dec 3 2026 (supersedes the earlier
         "below the dimmer, below the stop cards" rule):
         "Do not hide it when an overlay, dialogue or form opens. It is supposed
          to stay visible but be at the same z level as the manual route
          optimization Fab and the flashlight Fab."
         Visible z is 120 — the north compass level — shared with the torch FAB
         (TorchFAB) and the manual route optimization FAB (RouteActionButtons).
         Nothing hides the button for a form or dialog; it is painted at 120
         always. Note the form dimmers (10020 desktop, 60000 and 65000 on a phone)
         are above 120, so a form now dims and covers the FABs along with the map;
         that is the price of sitting under the z-[700] stop card wrapper.
         STOP CARD LADDER (owner rule Dec 3 2026, third pass): 10080 and 10090
         were BOTH useless, because the stop cards' z lives inside DashboardView's
         `absolute inset-x-0 bottom-0 z-[700]` wrapper, so the number inside that
         wrapper (10070, then 10090) never competes with a sibling FAB at all and
         the FABs kept painting on top of an expanded card on narrow screens.
         The FAB now sits at z-[120] — the exact level of the north compass, which
         is the one map control that provably stays BEHIND the cards (below the
         700 wrapper, the map header 230 and the sidebar 250, above the map and
         the z-[100] badges). All three FABs share it. */
      aria-hidden={hiddenForOverlay ? 'true' : undefined}
      style={{ position: fabPosition, bottom: `${bottomPixels}px`, right: `${rightPixels}px`, zIndex: hiddenForOverlay ? 100 : 120, pointerEvents: hiddenForOverlay ? 'none' : 'auto', opacity: hiddenForOverlay ? 0 : 1 }}>
      
      <motion.div
        animate={isFlashing ? { scale: [1, 1.2, 1], opacity: [1, 0.6, 1] } : { scale: 1, opacity: 1 }}
        transition={{ duration: 0.5 }}>
        <Button
          /* While a form owns the screen the button is not just invisible, it is
             also out of the tab order, so keyboard focus can never land on a
             control hidden behind a modal. */
          tabIndex={hiddenForOverlay ? -1 : undefined}
          onClick={(event) => {
            if (!isEnabled) {
              event.preventDefault();
              event.stopPropagation();
              return;
            }
            // Debounce: ignore clicks within 600ms of the last one to prevent
            // mobile double-tap or touch+click ghost events from double-cycling the phase
            const now = Date.now();
            if (now - lastClickAtRef.current < 600) {
              event.preventDefault();
              event.stopPropagation();
              return;
            }
            lastClickAtRef.current = now;
            // CRITICAL: Always clear deactivated state on user click so color feedback is immediate
            setIsTemporarilyDeactivated(false);
            if (deactivateTimeoutRef.current) {
              clearTimeout(deactivateTimeoutRef.current);
              deactivateTimeoutRef.current = null;
            }
            onClick?.(event);
          }}
          title={getTooltip()}
          aria-label={getTooltip()}
          onPointerEnter={(e) => { if (e?.pointerType === 'mouse' && balloonWatchers.length > 0) setShowWatchersBalloon(true); }}
          onPointerLeave={() => setShowWatchersBalloon(false)}
          onBlur={() => setShowWatchersBalloon(false)}
          data-fab-temporarily-deactivated={isTemporarilyDeactivated ? 'true' : 'false'}
          className={`inline-flex items-center justify-center whitespace-nowrap text-sm font-medium focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring [&_svg]:pointer-events-none [&_svg]:shrink-0 text-primary-foreground h-10 w-10 rounded-lg shadow-2xl p-0 relative transition-all duration-200 ${
            !isEnabled
              ? 'bg-gray-400 hover:bg-gray-500'
              : isTemporarilyDeactivated
                ? 'bg-gray-400 hover:bg-gray-500'
                : currentPhase === 2
                  ? 'bg-green-600 hover:bg-green-700'
                  : currentPhase === 3
                    ? 'bg-blue-600 hover:bg-blue-700'
                    : (isLocked ? 'bg-blue-600 hover:bg-blue-700' : 'bg-gray-400 hover:bg-gray-500')
          }`} style={{ pointerEvents: 'auto', touchAction: 'manipulation', opacity: fabOpacity, cursor: isEnabled ? 'pointer' : 'not-allowed' }}>
          {/* Patient-portal watching halo (hugs the FAB edges; only when someone is watching) */}
          {hasAnyWatcher && (
            <span className="pointer-events-none absolute -inset-[3px] rounded-xl ring-2 ring-blue-400 bg-blue-500/20 animate-pulse" aria-hidden="true" />
          )}
          {/* Mode number in top-left corner */}
          <span className="absolute top-1 left-1 text-white font-bold text-[10px]">
            {currentPhase}
          </span>
          {/* Watching-patient count in the top-right corner (blue, mirrors the phase badge) */}
          {scopedWatchCount > 0 && (
            <span
              className="absolute -top-1.5 -right-1.5 min-w-[16px] h-4 px-1 rounded-full bg-blue-500 border-2 border-white text-white text-[10px] font-bold flex items-center justify-center"
              title={`${scopedWatchCount} patient${scopedWatchCount === 1 ? ' is' : 's are'} watching the portal right now`}
            >
              {scopedWatchCount}
            </span>
          )}
          {getIcon()}
        </Button>

        {/* WATCHERS BALLOON (owner request Nov 3 2026): hovering the FAB names
            every patient viewing right now, each with its store abbreviation
            badge, so a halo with no counter still tells him WHO is watching and
            which store they belong to. */}
        {showWatchersBalloon && balloonWatchers.length > 0 && (
          <div className="absolute bottom-full right-0 mb-2 w-56 max-w-[70vw] rounded-lg bg-popover text-popover-foreground shadow-xl border border-border px-2.5 py-2 z-[110]">
            <p className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground mb-1">
              {balloonWatchers.length} patient{balloonWatchers.length === 1 ? '' : 's'} viewing now
            </p>
            <div className="space-y-1 max-h-40 overflow-y-auto">
              {balloonWatchers.map((w) => (
                <div key={w.patient_id} className="flex items-center justify-between gap-2">
                  <span className="text-[11px] truncate">{w.patient_name || 'Patient'}</span>
                  {announcedWatcherIds.includes(String(w.patient_id)) && (
                    <span className="shrink-0 px-1 py-0.5 rounded bg-emerald-500 text-white text-[9px] font-bold leading-tight">
                      NEW
                    </span>
                  )}
                  {storeAbbrevFor(w.store_id) && (
                    <span className="shrink-0 px-1 py-0.5 rounded bg-blue-500 text-white text-[9px] font-bold leading-tight">
                      {storeAbbrevFor(w.store_id)}
                    </span>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </motion.div>
    </motion.div>
  );
}