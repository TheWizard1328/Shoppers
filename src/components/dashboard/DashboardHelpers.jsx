// DashboardHelpers.jsx - Extracted helper components and utilities from Dashboard

import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { format } from 'date-fns';
import { haversineKm } from '@/components/utils/geoUtils';
import {
  crowFliesKm as sharedCrowFliesKm,
  distanceAcceptStamp as sharedDistanceAcceptStamp,
  parseTimeToMinutes as sharedParseTimeToMinutes,
  formatMinutesToTime as sharedFormatMinutesToTime,
} from '../../../base44/functions/rxServerRouteOptimizer/routeRules.js';

// StatBadge - simple component without hooks to avoid violations
export const StatBadge = ({ icon: Icon, value, color, label, tooltip, driverCount }) => {
  const colorClasses = {
    blue: "bg-blue-100 text-blue-600",
    purple: "bg-purple-100 text-purple-600",
    emerald: "bg-emerald-100 text-emerald-600",
    green: "bg-green-100 text-green-600",
    red: "bg-red-100 text-red-600",
    slate: "bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400"
  };

  const badge =
    <div className="px-1 flex items-center gap-2 cursor-help">
      <div className={`p-1.5 rounded-lg ${colorClasses[color]}`}>
        <Icon className="w-3.5 h-3.5" />
      </div>
      <div className="relative">
        {driverCount !== undefined && driverCount > 0 &&
          <span className="absolute -top-1 -right-1 text-[9px] font-bold text-soft">
            {driverCount}
          </span>
        }
        <span className="text-lg font-bold text-body">{value}</span>
      </div>
    </div>;

  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          {badge}
        </TooltipTrigger>
        <TooltipContent className="z-[9999] border text-body bg-surface" style={{ borderColor: 'var(--border-slate-300)' }}>
          <p>{tooltip || ''}</p>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
};

// Helper function to calculate distance between two coordinates (Haversine formula)
// Consolidated into geoUtils (Sep 6 2026) — re-exported from the shared
// canonical wrapper since the Oct 21 2026 scan (#3): km, no input guards.
export { calculateDistanceKm as calculateDistance } from '../utils/geoUtils';

// Helper function to generate unique SID (3-character alphanumeric)
export const generateUniqueSID = (existingDeliveriesForDate) => {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const existingSIDs = new Set(
    (existingDeliveriesForDate || []).map((d) => d && d.stop_id).filter(Boolean)
  );
  let sid;
  let attempts = 0;
  do {
    sid = '';
    for (let i = 0; i < 3; i++) sid += chars.charAt(Math.floor(Math.random() * chars.length));
    if (++attempts > 10000) throw new Error('Unable to generate unique SID');
  } while (existingSIDs.has(sid));
  return sid;
};

// Helper: add minutes to HH:mm time string
export const addMinutesToTime = (timeString, minutes) => {
  if (!timeString) return null;
  const [hours, mins] = timeString.split(':').map(Number);
  const totalMinutes = hours * 60 + mins + minutes;
  const newHours = Math.floor(totalMinutes / 60) % 24;
  const newMins = totalMinutes % 60;
  return `${String(newHours).padStart(2, '0')}:${String(newMins).padStart(2, '0')}`;
};

// Round ISO timestamp to nearest 5-minute mark
export const roundCompletionTime = (timeISO) => {
  if (!timeISO) return timeISO;
  try {
    const [datePart, timePart] = timeISO.split('T');
    const [hours, minutesRaw] = timePart.split(':').map(Number);
    const roundedMinutes = Math.round(minutesRaw / 5) * 5;
    const finalHours = Math.floor((hours * 60 + roundedMinutes) / 60) % 24;
    const finalMinutes = roundedMinutes % 60;
    return `${datePart}T${String(finalHours).padStart(2, '0')}:${String(finalMinutes).padStart(2, '0')}:00`;
  } catch {
    return timeISO;
  }
};

/**
 * Calculates stable map padding for fit-bounds calls.
 *
 * Padding uses COLLAPSED (non-expanded) heights only — never the expanded
 * card heights. No map updates (panning/zooming) should fire when cards
 * expand or contract.
 *
 *   ┌─────────────┬───────────────────┬──────────────────┬──────────────┐
 *   │             │  Mobile Immersive │  Mobile Normal   │  Desktop     │
 *   ├─────────────┼───────────────────┼──────────────────┼──────────────┤
 *   │ TOP         │  BASE_PADDING     │  statsCardHeight │  BASE_PADDING│
 *   │ BOTTOM      │  EXTRA_ITEMS      │  EXTRA_ITEMS +   │  EXTRA_ITEMS+│
 *   │             │                   │  stopCardsHeight │  stopCardsH  │
 *   │ LEFT/RIGHT  │  BASE_PADDING     │  BASE_PADDING    │  BASE_PADDING│
 *   └─────────────┴───────────────────┴──────────────────┴──────────────┘
 *
 * Desktop ignores statsCardHeight for top padding — plenty of screen space
 * means the stats card doesn't obscure map markers.
 */
export const buildMapPadding = ({ isMobile, isImmersiveModeOn, statsCardHeight, stopCardsBaseHeight }) => {
  const EXTRA_ITEMS_HEIGHT = 60;
  let BASE_PADDING = 15;

  let topPadding;
  let bottomPadding;

  // OWNER DECISION (Dec 20 2026): "lets just make it back to the very old way
  // where even the desktops and wide screened mobile devices follow the same
  // rules as the narrow screened mobile devices. and always use the same mobile
  // top padding to keep everything below the statscard/driver legend parent
  // container height."
  //
  // So there is no desktop branch any more. Every non-immersive device reserves
  // the stats container height (card + driver legend, passed in as statsCardHeight
  // from statsContainerRef offsetTop + offsetHeight) as its TOP padding, which is
  // what keeps markers below the panel by construction. Desktop previously used a
  // fixed 35px on the assumption that "plenty of screen space means the stats card
  // doesn't obscure map markers" - that assumption is what caused weeks of
  // markers-behind-the-panel reports.
  if (isImmersiveModeOn) {
    topPadding = 90 + BASE_PADDING;
    bottomPadding = EXTRA_ITEMS_HEIGHT;
  } else {
    topPadding = (statsCardHeight || 0) + BASE_PADDING + 10;
    bottomPadding = EXTRA_ITEMS_HEIGHT + (stopCardsBaseHeight || 0);
  }

  return {
    paddingTopLeft:     [BASE_PADDING + 20, topPadding],
    paddingBottomRight: [BASE_PADDING + 20, bottomPadding],
    topPadding,
    bottomPadding,
    _debug: {
      isImmersiveModeOn,
      isMobile,
      EXTRA_ITEMS_HEIGHT,
      statsCardHeight,
      stopCardsBaseHeight,
      topPadding,
      bottomPadding,
    },
  };
};

// ── ACCEPT-ANCHOR (owner report Nov 9 2026) ────────────────────────────────
// Four stops from ONE pickup came back with 17:02 while a sibling stop got
// 16:48, right after accepting at 16:43. The inherited anchor was the pickup's
// SLOT start (16:57) + 5, even though that slot had not been reached and the
// driver was standing at the store. Every sibling of a batch must share the
// accept anchor. Rule: anchor = max(now, candidate) + 5, so a slot that has
// already started (or is now) collapses to now + 5 and only a genuinely FUTURE
// slot keeps a later time.
const _hhmmToMin = (t) => {
  const m = String(t || '').match(/(\d{1,2}):(\d{2})/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
};

export const inheritStartAfterAccept = (candidateTime) => {
  const nowPlus5 = addMinutesToTime(format(new Date(), 'HH:mm'), 5);
  const nowMin = _hhmmToMin(nowPlus5);
  const candMin = _hhmmToMin(candidateTime);
  if (!Number.isFinite(candMin)) return nowPlus5;
  const cand = addMinutesToTime(candidateTime, 5);
  const candPlus = _hhmmToMin(cand);
  return Number.isFinite(candPlus) && candPlus > nowMin ? cand : nowPlus5;
};

// ── ACCEPT STAMP (owner rule Dec 17 2026) ─────────────────────────────────
// "Whenever deliveries are accepted it doesn't matter what the time windows are
// for their assigned pickup. The deliveries start times are supposed to be
// stamped with the accepted time plus 5 minutes." The pickup's slot start, its
// ETA and its end time must never leak into that stamp: Mathew's Meadows PM
// pickup was handed over at 3:23 p.m. while it still carried a 5-6 p.m. slot, so
// half his batch was stamped 5:05 and the rest fell back to the clock (3:28,
// then 3:35) and the route looked split. A patient's OWN window still wins,
// because that is a real delivery constraint rather than a pickup slot.
export const acceptStampStart = () => addMinutesToTime(format(new Date(), 'HH:mm'), 5);

// Populate temporary start times for deliveries with blank time windows.
// ACCEPT STAMP (Dec 17 2026): a blank window is stamped with the clock + 5, never
// the parent pickup's completion, ETA or slot start.
export const populateTemporaryStartTimes = (deliveries, stores) => {
  const deliveriesCopy = deliveries.map((d) => ({ ...d }));
  // One clock for the whole batch (owner directive Dec 24 2026): each stop then
  // starts that many minutes after it according to its own distance from its
  // store, so the batch arrives at the optimizer already in nearest-first order
  // inside its time window instead of every stop sharing one identical stamp.
  const baseMinutes = sharedParseTimeToMinutes(format(new Date(), 'HH:mm'));
  deliveriesCopy.forEach((delivery) => {
    if (!delivery.patient_id || delivery.delivery_time_start) return;
    const store = (stores || []).find((st) => st && st.id === delivery.store_id);
    const lat = Number(delivery.latitude);
    const lng = Number(delivery.longitude);
    const sLat = Number(store?.latitude);
    const sLng = Number(store?.longitude);
    const km = (Number.isFinite(lat) && Number.isFinite(lng) && Number.isFinite(sLat) && Number.isFinite(sLng))
      ? sharedCrowFliesKm({ lat: sLat, lon: sLng }, { lat, lon: lng })
      : null;
    const stampMin = sharedDistanceAcceptStamp({
      acceptMinutes: baseMinutes,
      distanceKm: km,
      isCyclingStop: delivery.is_cycling_marker !== true
        && String(delivery.transport_mode || '').toLowerCase() === 'cycling',
    });
    delivery.delivery_time_start = stampMin != null ? sharedFormatMinutesToTime(stampMin) : acceptStampStart();
    delivery.time_window_inferred = true;
  });
  return deliveriesCopy;
};