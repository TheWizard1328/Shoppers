import React, { useEffect, useRef } from 'react';
import { useDevice } from '@/components/utils/DeviceContext';
import { base44 } from '@/api/base44Client';
import calculateRealTimeETA from '@/functions/calculateRealTimeETA';

import { userHasRole } from '../utils/userRoles';
import { getCurrentEtaForDelivery } from '../utils/etaTrendBus';
import { calculateDistanceKm } from '@/components/utils/geoUtils';

/**
 * Background ETA tracking service
 * ONLY runs on driver's mobile device - not on dispatchers or desktop
 * Updates ETAs when:
 * 1. Driver is in motion (location changed by >500m)
 * 2. Driver is On Duty or On Break (paused only when Off Duty); a break also
 *    re-runs the pass every 5 minutes because a break fires no events
 */
export default function ETATracker({ 
  selectedDriverId, 
  selectedDate, 
  currentUser,
  isActive = true,
  onETAUpdate 
}) {
  const { isMobile } = useDevice();
  const intervalRef = useRef(null);
  const lastLocationRef = useRef(null);
  const lastUpdateTimeRef = useRef(0);
  const inFlightRef = useRef(false);
  const lastInvokeRef = useRef(0);
  const COOLDOWN_MS = 7000;

  useEffect(() => {
    // CRITICAL: Only run on driver's mobile device
    const isDriver = currentUser && userHasRole(currentUser, 'driver');
    const isCurrentDriver = currentUser && currentUser.id === selectedDriverId;
    const isPrimary = typeof window !== 'undefined' ? window.__isPrimaryDevice === true : false;

    if (!isMobile || !isDriver || !isCurrentDriver || !isPrimary) {
      // Only log once when first skipping, not on every render
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
      return;
    }

    // CRITICAL: run while the driver is on duty OR on break (owner report Dec 12
    // 2026). A break is an active duty state: the route still exists and patients
    // are still waiting, so their ETAs must keep being corrected. Only off duty
    // pauses the tracker now.
    if (currentUser.driver_status !== 'on_duty' && currentUser.driver_status !== 'on_break') {
      console.log('⏸️ [ETATracker] Paused - driver not on duty (status:', currentUser.driver_status, ')');
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
      return;
    }

    if (!isActive || !selectedDriverId || selectedDriverId === 'all' || !selectedDate) {
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
      return;
    }

    console.log('🕐 [ETATracker] Starting ETA tracking for driver:', selectedDriverId);

    // Helper: Check if there are any in-transit deliveries
    const hasInTransitDeliveries = async () => {
      try {
        const deliveries = await base44.entities.Delivery.filter({
          driver_id: selectedDriverId,
          delivery_date: selectedDate,
          status: 'in_transit'
        });
        return deliveries && deliveries.length > 0;
      } catch (error) {
        console.error('Error checking in-transit deliveries:', error);
        return false;
      }
    };

    // Helper: Calculate distance between two coordinates (Haversine formula)
    // Consolidated into geoUtils (Sep 6 2026) — km (previous semantics).
    // Consolidated (scan #3, Oct 21 2026) — shared canonical km wrapper.
    const calculateDistance = calculateDistanceKm;

    const updateETAs = async (maxStops = 5) => {
      const now = Date.now();
      if (inFlightRef.current || (now - lastInvokeRef.current) < COOLDOWN_MS) return;
      inFlightRef.current = true;
      lastInvokeRef.current = now;
      try {
        // CRITICAL: Skip ETA updates if no in-transit deliveries
        // This preserves pickup order based on delivery_time_start until route actually starts
        const hasActiveDeliveries = await hasInTransitDeliveries();
        if (!hasActiveDeliveries) {
          console.log('⏸️ [ETATracker] No in-transit deliveries - skipping ETA update to preserve pickup order');
          return;
        }

        console.log('🔄 [ETATracker] Updating ETAs...');

        // Get travel durations from backend - CRITICAL: Pass local time as HH:mm string
        const currentTime = new Date();
        const localTimeString = `${String(currentTime.getHours()).padStart(2, '0')}:${String(currentTime.getMinutes()).padStart(2, '0')}`;

        const response = await calculateRealTimeETA({
          driverId: selectedDriverId,
          deliveryDate: selectedDate,
          currentLocalTime: localTimeString, // Send as HH:mm to avoid UTC conversion
          maxStops
        });

        const data = response?.data || response;

        if (data?.success && data?.durationUpdates?.length > 0) {
          // CRITICAL: Backend now returns actual clock time ETAs - use them directly
          // Filter out finished AND pending deliveries from updates
          const ETA_EXCLUDED_STATUSES = ['pending', 'completed', 'failed', 'cancelled'];
          const activeUpdates = data.durationUpdates.filter(update => 
            !ETA_EXCLUDED_STATUSES.includes(update.status)
          );
          
          const etaUpdates = [];
          
          for (const update of activeUpdates) {
            // Backend returns eta as HH:mm clock time, not cumulative minutes
            const etaString = update.eta;

            etaUpdates.push({
              deliveryId: update.deliveryId,
              delivery_id: update.delivery_id,
              newEta: etaString,
              travelMinutes: update.travelMinutes,
              serviceMinutes: update.serviceMinutes
            });

            // Update database with backend-calculated ETA
            await base44.entities.Delivery.update(update.deliveryId, {
              delivery_time_eta: etaString
            });
          }

          console.log(`✅ [ETATracker] Updated ${etaUpdates.length} active ETAs (filtered ${data.durationUpdates.length - activeUpdates.length} non-active)`);

          const nextActiveUpdate = [...activeUpdates]
            .sort((a, b) => (a.stopOrder || Infinity) - (b.stopOrder || Infinity))[0];
          if (nextActiveUpdate?.deliveryId && nextActiveUpdate?.eta) {
            const previousEta = getCurrentEtaForDelivery(nextActiveUpdate.deliveryId);
            if (previousEta && previousEta !== nextActiveUpdate.eta) {
              const [prevHours, prevMinutes] = previousEta.split(':').map(Number);
              const [nextHours, nextMinutes] = nextActiveUpdate.eta.split(':').map(Number);
              const diffMinutes = ((nextHours * 60) + nextMinutes) - ((prevHours * 60) + prevMinutes);
              if (diffMinutes >= 10) {
                window.dispatchEvent(new CustomEvent('significantDelayDetected', {
                  detail: {
                    driverId: selectedDriverId,
                    deliveryDate: selectedDate,
                    deliveryId: nextActiveUpdate.deliveryId,
                    previousEta,
                    newEta: nextActiveUpdate.eta,
                    diffMinutes
                  }
                }));
              }
            }
          }
          
          if (onETAUpdate) {
            onETAUpdate(etaUpdates);
          }

          window.dispatchEvent(new CustomEvent('etaUpdated', {
            detail: {
              driverId: selectedDriverId,
              updates: etaUpdates
            }
          }));

          // Also notify the app-wide data layer to refresh stop cards
          window.dispatchEvent(new CustomEvent('deliveriesUpdated', {
            detail: {
              triggeredBy: 'etaUpdated',
              driverId: selectedDriverId,
              deliveryDate: selectedDate,
              suppressFabIfPhase1: true
            }
          }));
        }
      } catch (error) {
        console.error('❌ [ETATracker] Error updating ETAs:', error);
        try {
          const status = error?.response?.status || error?.status;
          const msg = error?.message || '';
          if (status === 429 || /429|rate limit/i.test(msg)) {
            window._setRateLimitError?.(true);
          }
        } catch {}
      } finally {
        inFlightRef.current = false;
      }
    };

    // ── ON-BREAK ETA HEARTBEAT (owner request Dec 12 2026) ──────────────────
    // ETAs are event-driven: a status change, an optimization, a pickup. A break
    // produces none of those, so every waiting patient's ETA froze at its
    // pre-break value and drifted further behind with each passing minute. While
    // the driver is on break, re-run the same pass on an interval so the times
    // stay honest (5 minutes is well inside the app's Google/HERE budget, and it
    // only runs during a break).
    const BREAK_ETA_REFRESH_MS = 5 * 60 * 1000;
    if (currentUser.driver_status === 'on_break') {
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
      intervalRef.current = setInterval(() => { updateETAs(5); }, BREAK_ETA_REFRESH_MS);
    }

    // Listen for events that should trigger ETA updates
    const handleETAUpdateEvent = (event) => {
      const now = Date.now();
      if ((now - lastInvokeRef.current) < COOLDOWN_MS) {
        return; // debounce rapid successive events
      }
      const requestedMaxStops = Number(event?.detail?.maxStops);
      console.log('🔔 [ETATracker] Event received - updating ETAs');
      updateETAs(Number.isFinite(requestedMaxStops) && requestedMaxStops > 0 ? requestedMaxStops : 5);
    };

    // CRITICAL: Listen for status changes, route optimization, and pending->in_transit transitions
    window.addEventListener('deliveryStatusChanged', handleETAUpdateEvent);
    window.addEventListener('routeOptimizationComplete', handleETAUpdateEvent);
    window.addEventListener('pendingToInTransit', handleETAUpdateEvent);

    // REMOVED: Automatic ETA update on mount/refresh - causing excessive Google Maps API hits
    // ETAs now only update on specific events (status changes, route optimization)

    return () => {
      window.removeEventListener('deliveryStatusChanged', handleETAUpdateEvent);
      window.removeEventListener('routeOptimizationComplete', handleETAUpdateEvent);
      window.removeEventListener('pendingToInTransit', handleETAUpdateEvent);
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
    };
  // CRITICAL: Only depend on stable values to prevent re-running on every render
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedDriverId, selectedDate, currentUser?.id, currentUser?.driver_status, isActive]);

  // Render nothing - this is a background service
  return null;
}