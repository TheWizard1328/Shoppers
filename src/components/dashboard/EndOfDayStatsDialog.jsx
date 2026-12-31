import React, { useState, useEffect, useRef } from 'react';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { CheckCircle, XCircle, Package, Clock, Home, MapPin, Camera, DollarSign, Car, Bike, Footprints, X } from 'lucide-react';
import { useWinterModeEnabled } from '@/components/utils/travelModeDisplay';
import { format } from 'date-fns';
import { computeBestDay } from '@/components/utils/driverDailyTotals';
import { computeTrustedLegKm, isFinishedForDistance, countsForDrivenKm } from '@/components/utils/legDistanceChain';
import confetti from 'canvas-confetti';

const pickRandom = (arr) => arr[Math.floor(Math.random() * arr.length)];

// A stop counts toward "deliveries" when it has a patient OR is an inter-store stop
// (ISP-/ISD- prefix). Plain store pickups and cycling markers (BIK-/is_cycling_marker)
// are excluded — mirrors the rule used by the route manifest generator.
const isDeliveryCountStop = (d) => {
  if (!d) return false;
  if (d.is_cycling_marker) return false;
  const u = String(d.delivery_id || '').toUpperCase();
  if (u.startsWith('BIK-')) return false;
  if (u.startsWith('ISP-') || u.startsWith('ISD-')) return true;   // inter-store pickup/dropoff
  return !!d.patient_id;                                          // patient delivery (excludes plain store pickups)
};

const getEncouragementMessage = ({ routeComplete, completed, failed, returned, total, timeOnDuty, hourlyRate }) => {
  // Route fully done
  if (routeComplete) {
    return { emoji: '🎉', text: 'Great work today! All deliveries have been completed.', color: 'emerald' };
  }

  // "Done" at the bottom = everything already handled (completed + failed + returned).
  // Pending stops are the only ones still outstanding, so remaining = total − accountedFor.
  const accountedFor = completed + (failed || 0) + (returned || 0);
  const remaining = total - accountedFor;
  const routeStarted = accountedFor > 0;

  // Route not yet started (all pending)
  if (!routeStarted) {
    const messages = [
      { emoji: '🚀', text: `${total} stops ready to roll — let's have a great day out there!` },
      { emoji: '💪', text: `${total} deliveries waiting on you. You've got this — let's get moving!` },
      { emoji: '⭐', text: `A fresh route with ${total} stops ahead. Make it a great one!` },
      { emoji: '🗺️', text: `Ready to hit the road? ${total} stops are counting on you today!` },
    ];
    return { ...pickRandom(messages), color: 'blue' };
  }

  // Route in progress — build a context-aware message
  const timeStr = timeOnDuty && timeOnDuty !== '00:00' ? ` in ${timeOnDuty}` : '';
  const payStr = hourlyRate ? ` at $${hourlyRate}/hr` : '';

  const messages = [
    { emoji: '🚚', text: `${accountedFor} of ${total} done${timeStr}${payStr} — keep the momentum going, ${remaining} more to go!` },
    { emoji: '💨', text: `Halfway there! ${accountedFor} stops crushed${timeStr}${payStr}. ${remaining} left — finish strong!` },
    { emoji: '🔥', text: `${accountedFor} down, ${remaining} to go${timeStr}${payStr}. You're on fire — don't slow down now!` },
    { emoji: '⚡', text: `Great pace! ${accountedFor} completed${timeStr}${payStr}. Just ${remaining} more stops standing between you and done!` },
    { emoji: '🏁', text: `${accountedFor} of ${total} in the bag${timeStr}${payStr}. ${remaining} stops left — the finish line is in sight!` },
  ];
  return { ...pickRandom(messages), color: 'blue' };
};

export default function EndOfDayStatsDialog({ 
  isOpen, 
  onClose, 
  deliveries = [],
  allYearDeliveries = [],
  dailyTotals = null,
  bestDayScope = 'driver',
  driver,
  deliveryDate,
  isProcessing = false,
  performanceStats,
  localStats,
  isRouteComplete = false,
}) {
  const [stats, setStats] = useState(null);
  // OWNER REQUEST (Dec 2 2026): winter mode shows cycling as walking everywhere.
  const winterModeOn = useWinterModeEnabled();
  const encouragementRef = useRef(null);
  const messageLockedRef = useRef(false);
  const confettiFiredRef = useRef(false);

  // Reset lock when dialog closes so next open gets a fresh message
  useEffect(() => {
    if (!isOpen) {
      messageLockedRef.current = false;
      confettiFiredRef.current = false;
      encouragementRef.current = null;
    }
  }, [isOpen]);

  // Broadcast open/close so the Guide Assistant FAB fades out while the dialog is shown.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    window.dispatchEvent(new CustomEvent('eodDialogStateChange', { detail: { open: !!isOpen } }));
    return () => {
      window.dispatchEvent(new CustomEvent('eodDialogStateChange', { detail: { open: false } }));
    };
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;

    // POD count still needs to be derived from deliveries
    const patientDeliveries = (deliveries || []).filter(d => d && d.patient_id);
    const successfulDeliveries = patientDeliveries.filter(d => d.status === 'completed');
    const deliveriesWithPOD = successfulDeliveries.filter(d => {
      return !!d.signature_image_url || (Array.isArray(d.proof_photo_urls) && d.proof_photo_urls.length > 0);
    }).length;

    // Use dashboard card values directly
    const total = localStats?.total ?? patientDeliveries.length;
    const completed = localStats?.completed ?? successfulDeliveries.length;
    const failed = localStats?.failed ?? patientDeliveries.filter(d => d.status === 'failed').length;
    const returned = localStats?.returned ?? 0;
    const pending = patientDeliveries.filter(d => d.status === 'pending' || d.status === 'in_transit' || d.status === 'en_route').length;
    // DRIVEN KM — the SAME chain-validated calculation the stats card uses
    // (utils/legDistanceChain.js). OWNER REPORT (Dec 28 2026): the stats card was
    // corrected but this panel was still ~25 km high for the same shift, because
    // it summed travel_dist across every stop, and travel_dist is stamped from
    // the same leg polyline. A re-planned stop keeps a polyline drawn from the
    // route origin instead of from where the driver actually was, so summing it
    // counts ground he never covered (stop 23: 28.52 km on a 3.9 km hop).
    // Only FINISHED stops count — the in-progress leg joins the total when its
    // stop is completed (owner rule Oct 21 2026).
    const allStops = (deliveries || []).filter(d => d);
    // ONE PREDICATE for the driven-km stop set, shared with the stats card and
    // the Route Viewer header (owner decision Dec 30 2026).
    const _finishedForKm = allStops.filter(countsForDrivenKm);
    const _trustedKm = computeTrustedLegKm(_finishedForKm);
    const drivingKm = _trustedKm.drivingKm;
    const cyclingKm = _trustedKm.cyclingKm;
    // Total is always the sum of breakdown values so they're guaranteed to match
    const totalKm = drivingKm + cyclingKm;
    const totalPay = performanceStats?.totalPay ?? null;
    // Time on duty comes from performanceStats (already computed from
    // DriverDailyActivity segments in useLocalPerformanceStats).  That value
    // accounts for the full on-duty window — including time before the first
    // delivery (driving to the store, pickups, etc.) — NOT just first-stop-to-now.
    let timeOnDuty = performanceStats?.totalTimeOnDuty ?? null;
    // Route is complete when nothing is still pending/in-transit.
    // inTransit covers all non-terminal stops (pending, en_route) regardless of type (patient, ISP/ISD, returns).
    const routeActuallyComplete = isRouteComplete || (
      localStats?.total > 0 &&
      (localStats?.completed ?? 0) > 0 &&
      (localStats?.inTransit ?? 1) === 0
    );

    // Fallback: if performanceStats hasn't loaded yet (async activity-segments
    // fetch still in flight), estimate from first completed stop to NOW so the
    // dialog doesn't show blank.  Once the real value arrives the dialog re-renders.
    if (!timeOnDuty || timeOnDuty === '00:00') {
      if (!routeActuallyComplete) {
        const completedDeliveries = (deliveries || []).filter(d => d && d.actual_delivery_time && d.status === 'completed');
        if (completedDeliveries.length > 0) {
          const times = completedDeliveries.map(d => new Date(d.actual_delivery_time).getTime());
          const firstTime = Math.min(...times);
          const nowMs = Date.now();
          const diffMin = Math.max(0, Math.round((nowMs - firstTime) / 60000));
          const hh = String(Math.floor(diffMin / 60)).padStart(2, '0');
          const mm = String(diffMin % 60).padStart(2, '0');
          timeOnDuty = `${hh}:${mm}`;
        }
      } else {
        // Route complete but no activity data — use last completed stop time as end
        const completedDeliveries = (deliveries || []).filter(d => d && d.actual_delivery_time && d.status === 'completed');
        if (completedDeliveries.length > 0) {
          const times = completedDeliveries.map(d => new Date(d.actual_delivery_time).getTime());
          const firstTime = Math.min(...times);
          const lastTime = Math.max(...times);
          const diffMin = Math.max(0, Math.round((lastTime - firstTime) / 60000));
          const hh = String(Math.floor(diffMin / 60)).padStart(2, '0');
          const mm = String(diffMin % 60).padStart(2, '0');
          timeOnDuty = `${hh}:${mm}`;
        }
      }
    }

    // Hourly rate from dashboard pay / duty time
    let hourlyRate = null;
    if (totalPay && timeOnDuty && timeOnDuty !== '00:00') {
      const [hh, mm] = timeOnDuty.split(':').map(Number);
      const totalHours = hh + mm / 60;
      if (totalHours > 0) hourlyRate = (totalPay / totalHours).toFixed(2);
    }

    const routeStarted = completed > 0;
    // Remaining estimated distance = sum of estimated_distance_km for incomplete stops
    const incompleteStops = (deliveries || []).filter(d => d && !['completed', 'failed', 'cancelled'].includes(d.status));
    const remainingEstKm = !routeActuallyComplete && incompleteStops.length > 0
      ? incompleteStops.reduce((sum, d) => sum + (d.estimated_distance_km || 0), 0)
      : null;
    // For a not-yet-started route, show total estimated distance
    const estimatedTotalKm = !routeStarted
      ? (deliveries || []).filter(d => d).reduce((sum, d) => sum + (d.estimated_distance_km || 0), 0)
      : null;

    // ── Best day of the year (owner report Oct 28 2026) ──────────────────────
    // This used to be built from the CURRENT day's deliveries only, so today won
    // by default ("always making today the best day because it's the only daily
    // total it has stored"). dailyTotals now carries the driver's real per-date
    // stop counts for the year (getDriverDailyTotals). allYearDeliveries is
    // still used as the fallback when history could not be loaded.
    const yearStr = String(deliveryDate || '').slice(0, 4) || String(new Date().getFullYear());
    const driverIdToMatch = driver?.user_id || driver?.id || null;

    const dayMap = new Map();
    if (Array.isArray(dailyTotals) && dailyTotals.length > 0) {
      dailyTotals.forEach(entry => {
        if (!entry?.date || !String(entry.date).startsWith(yearStr)) return;
        dayMap.set(entry.date, { stops: Number(entry.stops) || 0, pay: 0 });
      });
    } else {
      // loud fallback: without history every day looks like a record
      (allYearDeliveries || []).forEach(d => {
        if (!d || !d.delivery_date || !String(d.delivery_date).startsWith(yearStr)) return;
        if (!d.patient_id) return; // patient deliveries only — matches Total Stops card
        if (driverIdToMatch && d.driver_id !== driverIdToMatch) return;
        const entry = dayMap.get(d.delivery_date) || { stops: 0, pay: 0 };
        entry.stops += 1;
        dayMap.set(d.delivery_date, entry);
      });
    }

    // Override today's entry with the live Total Stops card value so the
    // best-day record reflects the exact same count shown in the dialog.
    // (allYearDeliveries can lag behind the freshly-computed card total.)
    // Only for a SINGLE driver: `total` is this driver's card count, so folding it
    // into a fleet-wide history would compare one driver's day against every
    // driver's day (owner report Nov 20 2026 — "all drivers" must show the fleet
    // best day, not today's single-driver count).
    if (bestDayScope !== 'all' && deliveryDate && String(deliveryDate).startsWith(yearStr) && total > 0) {
      dayMap.set(deliveryDate, { stops: total, pay: 0 });
    }

    let bestDayByEarned = null;
    const _best = computeBestDay({
      days: Array.from(dayMap.entries()).map(([date, entry]) => ({ date, stops: entry.stops })),
      deliveryDate,
    });
    const bestDayByStops = _best.bestDate ? { date: _best.bestDate, stops: _best.bestStops } : null;
    const priorBestStops = _best.priorBestStops;
    const isNewStopsRecord = _best.isNewRecord;

    const newStats = {
      total,
      completed,
      pending,
      failed,
      returned,
      deliveriesWithPOD,
      successfulDeliveries: successfulDeliveries.length,
      totalDistance: Number(totalKm).toFixed(2),
      // A leg with no usable polyline is measured straight between the real
      // endpoints instead of reading 0, and listed here so a broken polyline is
      // never mistaken for a co-located stop (owner rule Dec 30 2026).
      geometryIssueCount: (_trustedKm.geometryIssues || []).length,
      geometryIssueStops: (_trustedKm.geometryIssues || [])
        .map((g) => g.stopOrder)
        .filter((v) => v != null),
      estimatedDistance: estimatedTotalKm != null ? Number(estimatedTotalKm).toFixed(2) : null,
      remainingDistance: remainingEstKm != null ? Number(remainingEstKm).toFixed(2) : null,
      drivingDistance: Number(drivingKm).toFixed(2),
      cyclingDistance: Number(cyclingKm).toFixed(2),
      totalPay: totalPay ? totalPay.toFixed(2) : null,
      timeOnDuty,
      hourlyRate,
      routeComplete: routeActuallyComplete,
      routeStarted,
      bestDayByStops,
      priorBestStops,
      isNewStopsRecord,
      bestDaySource: Array.isArray(dailyTotals) && dailyTotals.length > 0 ? 'history' : 'fallback',
      bestDayScope,
    };
    // Pick a random message only once per open session
    if (!messageLockedRef.current) {
      encouragementRef.current = getEncouragementMessage({
        routeComplete: routeActuallyComplete,
        completed,
        failed,
        returned,
        total,
        timeOnDuty,
        hourlyRate,
      });
      messageLockedRef.current = true;
    }
    setStats(newStats);

    // Only fire confetti when the route is fully complete, and only ONCE per open
    // (this effect now re-runs when the year history arrives).
    if (routeActuallyComplete && !confettiFiredRef.current) {
      confettiFiredRef.current = true;
      confetti({
        particleCount: 100,
        spread: 70,
        origin: { y: 0.6 },
        zIndex: 60100,
      });
    }
    // ROOT CAUSE (owner report Nov 20 2026: "the best day for the year is still
    // constantly only showing today's date"). The per-date year history loads
    // ASYNCHRONOUSLY, but this effect only depended on performanceStats/localStats,
    // so the stats were computed once from the today-only fallback and never
    // recomputed when dailyTotals arrived. Depend on the history inputs so the
    // best-day line updates as soon as the real year data lands.
  }, [isOpen, performanceStats, localStats, dailyTotals, bestDayScope, deliveryDate, driver, allYearDeliveries]);

  // VISIBLE FREE BAND (owner spec Nov 18 2026, tenth pass). Two things were wrong:
  //  1. The APK lays the app out taller than the visible screen, so the bottom nav's rect can
  //     sit BELOW the fold. Measuring the outer band off raw rects put its midpoint ~30px too
  //     low, which is why the card kept landing halfway through the nav.
  //  2. Widening the band to header-top -> nav-bottom let the card grow into the nav at all.
  // Now the band is the FREE visible area: header bottom to nav top, clamped into
  // window.visualViewport (the real visible box, not the inflated layout). The card centres on
  // that band's midpoint, its height hugs the content, and maxHeight is the band so a tall
  // aspect ratio simply gives it more room and a short one scrolls instead of sliding under
  // the chrome.
  // SINGLE SOURCE (owner, Nov 18 2026): the header-to-nav band is no longer measured
  // locally. src/components/utils/appChrome.js owns that measurement (visualViewport
  // clamped, so the APK's taller-than-visible layout cannot drag it down) and every panel
  // that needs it asks the same hook.

  // MEASURED, TRANSFORM-FREE FRAME (owner report Nov 18 2026, eleventh pass: "again off
  // center and the z levels lower than the bottom nav bar"). Two root causes:
  //  1. OFFSET. The card was centred with left:50% + translate(-50%,-50%), but ui/dialog's
  //     base class ships tailwindcss-animate's enter animation
  //     (data-[state=open]:slide-in-from-left-1/2 data-[state=open]:slide-in-from-top-[48%])
  //     with fill-mode both. The animation's final transform OVERRIDES the inline transform,
  //     so the card settled on the animation's end pose instead of the one we asked for.
  //     It is now positioned with explicit px left/top/width from window.visualViewport
  //     (offsetLeft + width, the REAL visible box) and the card's own measured height, so
  //     there is no transform to fight and nothing to be "slightly left".
  //  2. Z-LEVEL. The phone/tablet chrome rules in layoutStyles set z-index:51000 !important,
  //     and an !important declaration beats a normal inline zIndex:60000 — which is why the
  //     bottom nav painted OVER the card whenever the two overlapped. layoutStyles now
  //     carries an equally-!important, higher-specificity rule for [data-eod-stats-panel].
  // FULL-VIEWPORT FLEX FRAME (owner spec Nov 18 2026, twelfth pass: "the EOD stats panel
  // is supposed to have a higher z than the mobile header and the bottom nav and be
  // vertically centred within the app's vertical height. It is currently too low on all
  // accounts"). Every previous pass tried to compute a top offset: band midpoint, measured
  // card height, translate. Each one landed low, because the APK lays the app out taller
  // than the screen and a measured height is always one render stale.
  // Now there is NO offset to compute: the dialog CONTENT is a transparent fixed container
  // the exact size of the real visible viewport (window.visualViewport), and the card is a
  // child centred by flexbox. Centring is done by the layout engine, so it cannot drift.
  // The card scrolls inside itself when the content is taller than the screen.
  // Z: layoutStyles carries an !important, higher-specificity [data-eod-stats-panel] rule
  // that beats the chrome's z-index:51000 !important, so this sits above BOTH the mobile
  // header and the bottom nav.
  const vv = typeof window !== 'undefined' ? window.visualViewport : null;
  const viewLeft = Math.round(vv?.offsetLeft || 0);
  const viewTop = Math.round(vv?.offsetTop || 0);
  const viewWidth = Math.round(vv?.width || (typeof window !== 'undefined' ? window.innerWidth : 0));
  const viewHeight = Math.round(vv?.height || (typeof window !== 'undefined' ? window.innerHeight : 0));
  const containerFrame = {
    position: 'fixed',
    zIndex: 60000,
    left: viewLeft,
    top: viewTop,
    width: viewWidth,
    height: viewHeight,
    maxWidth: 'none',
    maxHeight: 'none',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: '0 16px',
    border: 'none',
    background: 'transparent',
    boxShadow: 'none',
    transform: 'none',
    animation: 'none',
    overflow: 'visible',
    // The container spans the whole visible screen so flexbox can centre the card. It must
    // not swallow taps meant for the header or nav underneath, so only the card is clickable.
    pointerEvents: 'none',
  };
  const cardClass = 'relative w-full max-w-md max-h-full overflow-y-auto rounded-2xl border bg-surface p-4 pb-2 shadow-2xl sm:p-6 sm:pb-3';
  const cardStyle = { borderColor: 'var(--border-slate-300)', pointerEvents: 'auto' };

  if (!stats && !isProcessing) return null;
  if (!stats) return (
    <Dialog open={isOpen} onOpenChange={() => {}}>
      <DialogContent
        data-eod-stats-panel="true"
        className="p-0 border-0 bg-transparent shadow-none"
        style={containerFrame}
      >
        <div data-eod-stats-card="true" className={cardClass} style={cardStyle}>
        <button type="button" onClick={onClose} aria-label="Close" className="absolute right-3 top-3 w-8 h-8 rounded-lg bg-slate-100 dark:bg-slate-800 flex items-center justify-center">
          <X className="w-4 h-4 text-slate-500 dark:text-slate-400" />
        </button>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <CheckCircle className="w-6 h-6 text-emerald-600" />
            <span className="text-body">Route Complete!</span>
          </DialogTitle>
        </DialogHeader>
        <div className="flex flex-col items-center justify-center py-10 gap-3">
          <div className="w-8 h-8 border-4 border-emerald-200 border-t-emerald-600 rounded-full animate-spin" />
          <p className="text-sm text-label">Finalizing your route stats...</p>
        </div>
        </div>
      </DialogContent>
    </Dialog>
  );

  return (
    <Dialog open={isOpen} onOpenChange={onClose}>
      {/* OWNER SPEC (Nov 18 2026): the EOD stats are a FLOATING panel centred on the
          screen, even on a phone — never a full-height sheet behind the header/nav.
          Z-LEVEL (owner report Nov 18 2026, second attempt): the phone / tablet-portrait
          chrome is forced to z-index 51000 !important by layoutStyles, which outranked the
          old z-[10050] and painted the header and bottom nav OVER this card. The panel now
          sits at 60000 — above the chrome, below the New Patient form (65000) and the
          settings menu (99999).
          Z VIA INLINE STYLE (third attempt, Nov 18 2026): ui/dialog's base class z-[10001]
          competes with any z-[...] class on the same element and CSS ORDER decides the
          winner, not the class attribute order — which is why the class-only bump still
          lost to the chrome. zIndex in the style object always wins.
          Width stays inset from the edges and the height is capped to the free
          space between the mobile header and bottom nav, scrolling inside if needed. */}
      <DialogContent
        data-eod-stats-panel="true"
        className="p-0 border-0 bg-transparent shadow-none"
        style={containerFrame}
      >
        <div data-eod-stats-card="true" className={cardClass} style={cardStyle}>
        <button type="button" onClick={onClose} aria-label="Close" className="absolute right-3 top-3 w-8 h-8 rounded-lg bg-slate-100 dark:bg-slate-800 flex items-center justify-center">
          <X className="w-4 h-4 text-slate-500 dark:text-slate-400" />
        </button>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-emerald-600">
            <CheckCircle className="w-6 h-6" />
            <span className="text-body">{stats?.routeComplete ? 'Route Complete!' : 'Route Summary'}</span>
          </DialogTitle>
        </DialogHeader>

        <div className="space-y-3 pt-1">
          {/* Driver & Date */}
          <div className="text-center pb-3 border-b border-surface">
            <p className="text-lg font-semibold text-body">
              {driver?.user_name || driver?.full_name || 'Driver'}
            </p>
            <p className="text-sm text-label">
              {deliveryDate ? format(new Date(deliveryDate + 'T00:00:00'), 'EEEE, MMMM d, yyyy') : ''}
            </p>
          </div>

          {/* Stats Grid */}
          <div className="grid grid-cols-2 gap-3">
            <div className="p-3 rounded-lg border text-center border-surface" style={{ background: 'var(--bg-slate-50)' }}>
              <Package className="w-5 h-5 mx-auto mb-1 text-slate-600 dark:text-slate-400" />
              <div className="text-2xl font-bold text-body">{stats.total}</div>
              <div className="text-xs text-label">Total Stops</div>
            </div>

            {stats.timeOnDuty && (
              <div className="p-3 rounded-lg border text-center border-surface" style={{ background: 'var(--bg-slate-50)' }}>
                <Clock className="w-5 h-5 mx-auto mb-1 text-slate-600 dark:text-slate-400" />
                <div className="text-lg font-bold text-body">{stats.timeOnDuty}</div>
                <div className="text-xs text-label">Time on Duty</div>
              </div>
            )}

            {/* Completed / Pending — single card with split values when incomplete */}
            <div className="p-3 rounded-lg border text-center" style={{ background: 'var(--bg-emerald-50)', borderColor: 'var(--border-emerald-200)' }}>
              <CheckCircle className="w-5 h-5 mx-auto mb-1 text-emerald-600" />
              {!stats.routeComplete ? (
                <>
                  <div className="flex justify-center items-baseline gap-1.5">
                    <span className="text-2xl font-bold text-emerald-700">{stats.completed}</span>
                    <span className="text-base font-semibold text-slate-400 dark:text-slate-400">/</span>
                    <span className="text-2xl font-bold text-amber-600">{stats.pending}</span>
                  </div>
                  <div className="flex justify-center gap-2 mt-0.5">
                    <span className="text-xs text-emerald-600">Done</span>
                    <span className="text-xs text-slate-400 dark:text-slate-400">/</span>
                    <span className="text-xs text-amber-600">Pending</span>
                  </div>
                </>
              ) : (
                <>
                  <div className="flex justify-center items-baseline gap-1.5">
                    <span className="text-2xl font-bold text-emerald-700">{stats.completed}</span>
                    <span className="text-2xl font-semibold text-emerald-500">/ {stats.total > 0 ? Math.min(100, Math.max(0, Math.round(((stats.total - stats.returned) / stats.total) * 100))) : 0}%</span>
                  </div>
                  <div className="text-xs text-emerald-600">Completed</div>
                </>
              )}
            </div>

            <div className="p-3 rounded-lg border text-center" style={{ background: 'var(--bg-red-50)', borderColor: 'var(--border-red-200)' }}>
              <XCircle className="w-5 h-5 mx-auto mb-1 text-red-600" />
              <div className="text-2xl font-bold text-red-700">{stats.failed} / {stats.returned}</div>
              <div className="text-xs text-red-600">Failed / Returns</div>
            </div>

            {/* Distance — single card, shows Total + Remaining when incomplete */}
            <div className="p-3 rounded-lg border text-center border-surface" style={{ background: 'var(--bg-slate-50)' }}>
              <MapPin className="w-5 h-5 mx-auto mb-1 text-slate-600 dark:text-slate-400" />
              {stats.estimatedDistance != null ? (
                // Not started — show full est. total
                <>
                  <div className="text-lg font-bold text-body">{stats.estimatedDistance} km</div>
                  <div className="text-xs text-label">Est. Distance</div>
                </>
              ) : stats.remainingDistance != null ? (
                // In progress — show actual total + remaining est.
                <>
                  <div className="flex justify-center items-baseline gap-1.5">
                    <span className="text-lg font-bold text-body">{stats.totalDistance}</span>
                    <span className="text-xs font-semibold text-slate-400 dark:text-slate-400">+{stats.remainingDistance}</span>
                    <span className="text-xs text-soft">km</span>
                  </div>
                  <div className="flex justify-center gap-2 mt-0.5">
                    <span className="text-xs text-label">Done</span>
                    <span className="text-xs text-slate-400 dark:text-slate-400">/</span>
                    <span className="text-xs text-soft">Est. Rem.</span>
                  </div>
                </>
              ) : (
                // Complete
                <>
                  <div className="text-lg font-bold text-body">{stats.totalDistance} km</div>
                  <div className="text-xs text-label">Total Distance</div>
                </>
              )}
              {(parseFloat(stats.drivingDistance) > 0 && parseFloat(stats.cyclingDistance) > 0) && (
                <div className="flex justify-center gap-3 mt-1.5 pt-1.5 border-t border-surface">
                  <div className="flex items-center gap-1">
                    <Car className="w-3 h-3 text-blue-600 shrink-0" />
                    <span className="text-xs font-medium text-blue-700">{stats.drivingDistance} km</span>
                  </div>
                  <div className="flex items-center gap-1" title={winterModeOn ? 'Walking distance' : 'Cycling distance'}>
                    {winterModeOn ? <Footprints className="w-3 h-3 text-green-600 shrink-0" /> : <Bike className="w-3 h-3 text-green-600 shrink-0" />}
                    <span className="text-xs font-medium text-green-700">{stats.cyclingDistance} km</span>
                  </div>
                </div>
              )}
              {stats.geometryIssueCount > 0 && (
                <div
                  className="mt-1.5 pt-1.5 border-t border-surface text-[10px] font-medium text-amber-700 dark:text-amber-400"
                  title={`No usable leg polyline: measured straight between the real endpoints${stats.geometryIssueStops.length ? ` (stop ${stats.geometryIssueStops.join(', ')})` : ''}`}
                >
                  {stats.geometryIssueCount} leg{stats.geometryIssueCount === 1 ? '' : 's'} measured straight
                </div>
              )}
            </div>

            <div className="p-3 rounded-lg border text-center border-surface" style={{ background: 'var(--bg-slate-50)' }}>
              <Camera className="w-5 h-5 mx-auto mb-1 text-slate-600 dark:text-slate-400" />
              <div className="text-lg font-bold text-body">{stats.deliveriesWithPOD} / {stats.successfulDeliveries}</div>
              <div className="text-xs text-label">Proof of Delivery</div>
            </div>

            {stats.totalPay !== null && (
              <div className="p-3 rounded-lg border text-center" style={{ background: 'var(--bg-emerald-50)', borderColor: 'var(--border-emerald-200)' }}>
                <DollarSign className="w-5 h-5 mx-auto mb-1 text-emerald-600" />
                <div className="text-lg font-bold text-emerald-700">${stats.totalPay}</div>
                <div className="text-xs text-emerald-600">Total Pay</div>
              </div>
            )}

            {stats.hourlyRate !== null && (
              <div className="p-3 rounded-lg border text-center" style={{ background: 'var(--bg-purple-50)', borderColor: 'var(--border-purple-200)' }}>
                <DollarSign className="w-5 h-5 mx-auto mb-1 text-purple-600" />
                <div className="text-lg font-bold text-purple-700">${stats.hourlyRate}/hr</div>
                <div className="text-xs text-purple-600">Hourly Rate</div>
              </div>
            )}
          </div>

          {/* Completion Message */}
          {encouragementRef.current && (() => {
            const { emoji, text, color } = encouragementRef.current;
            const bgVar = color === 'emerald' ? 'var(--bg-emerald-50)' : 'var(--bg-blue-50)';
            const borderVar = color === 'emerald' ? 'var(--border-emerald-200)' : 'var(--border-blue-200)';
            const textClass = color === 'emerald' ? 'text-emerald-700' : 'text-blue-700';
            const bestDay = stats?.bestDayByStops;
            const bestDayLabel = bestDay
              ? format(new Date(bestDay.date + 'T00:00:00'), 'MMM d')
              : null;
            // "New record" only when today strictly BEAT the previous best from
            // real history. Never claim a record off the local-only fallback —
            // that is what made every route look like a record day.
            const isNewRecord = stats?.bestDaySource === 'history'
              && stats?.bestDayScope !== 'all'
              && !!stats?.isNewStopsRecord;
            const bestDayPrefix = stats?.bestDayScope === 'all' ? 'Best Day (all drivers): ' : 'Best Day: ';
            return (
              <div className="text-center py-3 px-4 rounded-lg border" style={{ background: bgVar, borderColor: borderVar }}>
                <p className={`text-sm font-medium ${textClass}`}>{emoji} {text}</p>
                {bestDay && (
                  <p className="text-xs mt-1.5 opacity-70" style={{ color: color === 'emerald' ? 'var(--text-emerald-700)' : 'var(--text-blue-700)' }}>
                    {isNewRecord ? '🏆 New record! ' : ''}{bestDayPrefix}{bestDayLabel} — {bestDay.stops} Stop{bestDay.stops !== 1 ? 's' : ''}
                  </p>
                )}
              </div>
            );
          })()}

          {/* Action Buttons */}
          <div className="flex gap-3 pt-2">
            <Button
              className="flex-1 bg-emerald-600 hover:bg-emerald-700 text-white disabled:opacity-60"
              onClick={onClose}
              disabled={isProcessing}
            >
              {isProcessing ? (
                <>
                  <div className="w-4 h-4 mr-2 border-2 border-white border-t-transparent rounded-full animate-spin" />
                  Processing...
                </>
              ) : (
                <>
                  <Home className="w-4 h-4 mr-2" />
                  Close
                </>
              )}
            </Button>
          </div>
        </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}