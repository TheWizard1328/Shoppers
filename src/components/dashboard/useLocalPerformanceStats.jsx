import { useEffect, useRef, useState } from "react";
import { base44 } from '@/api/base44Client';
import { decodeGooglePolyline } from '@/components/utils/routePolylineGenerator';
import { haversineKm } from '@/components/utils/geoUtils';
import { commitDeliveryUpdatesSilently } from '@/components/utils/routeCommitMarker';
import { calculateDeliveryPay } from '@/components/utils/payCalculator';
import { parseAnyTimestamp } from '@/components/utils/albertaTime';
import { totalOnDutyMinutes as sharedTotalOnDutyMinutes, hasOpenSegment, segmentsLookIncoherent, ceilTo5Minutes } from '@/components/utils/driverDutyTime';
import { fetchDriverDailyActivityCached, invalidateDriverDailyActivityCache } from '@/components/utils/driverDailyActivityCache';
import { edmontonTodayKey } from '@/components/utils/albertaTime';

// Polyline-derived leg km cache — key id:polylineSignature so a re-render
// (or a value the server healed) never re-decodes the same leg twice.
const _polylineKmCache = new Map();
const _healedSig = new Set();

// Road length of a stored leg polyline — the AUTHORITATIVE per-stop distance
// under the v372 single-writer rule: travel_dist is supposed to be exactly
// this value. Decoding + haversine per finished leg, memoized by signature.
const _polylineLegKm = (delivery) => _polylineLegGeometry(delivery).km;

// Leg km PLUS the leg's first and last point, because a leg polyline is only
// this leg when it CHAINS from where the previous stop actually ended. A stop
// that was re-planned keeps a polyline drawn from the route origin (store ->
// stop) instead of from the driver's real position, and counting it adds ground
// he never covered (owner report Dec 28 2026: 28.52 km counted on a 3.9 km hop,
// card read 118.02 km against a 90.4 km odometer while the real breadcrumb
// trail was 92.69 km).
const _polylineLegGeometry = (delivery) => {
  const poly = delivery?.encoded_polyline;
  if (typeof poly !== "string" || poly.length <= 10) return { km: 0, first: null, last: null };
  const sig = `${delivery.id}:${poly.length}:${delivery.stop_order || 0}`;
  if (_polylineKmCache.has(sig)) return _polylineKmCache.get(sig);
  let km = 0;
  let first = null;
  let last = null;
  try {
    const pts = decodeGooglePolyline(poly);
    if (Array.isArray(pts) && pts.length > 1) {
      first = [pts[0][0], pts[0][1]];
      last = [pts[pts.length - 1][0], pts[pts.length - 1][1]];
    }
    for (let i = 1; i < pts.length; i++) {
      km += haversineKm(pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]);
    }
  } catch (_) { km = 0; first = null; last = null; }
  const out = { km: Number(km.toFixed(3)), first, last };
  if (_polylineKmCache.size > 500) _polylineKmCache.clear();
  _polylineKmCache.set(sig, out);
  return out;
};

// Last-seen driver_status per driver — duty toggles (on_duty/off_duty/on_break)
// always accompany DriverDailyActivity segment changes, so a status flip is the
// signal to drop that driver's cached segments instead of waiting out the TTL.
const _lastSeenDriverStatus = new Map();
// Last forced DriverDailyActivity revalidate per driver+date. A broken local
// copy retries every 20s until it is coherent (owner report Oct 29 2026: a
// single failed attempt left a tablet on the wrong number all shift).
const _dutyRevalidateAt = new Map();
// Authoritative driver_status per driver+date, resolved when the local AppUser
// copy disagrees with an OPEN segment. OWNER REPORT (Oct 29 2026): "the time on
// duty is still counting up even though I've been on break 8-9 minutes." This
// memo used to be resolved ONCE per session, so a server read taken while the
// driver was on duty ('on_duty') survived the break for the rest of the shift
// and kept the open segment running live. It now expires every 30s.
const _authDutyStatus = new Map();
const _AUTH_DUTY_TTL_MS = 30000;
// Last moment a driver+date was CONFIRMED on duty. When the status leaves
// on_duty (break / off duty) an open segment that was never closed is frozen at
// this instant instead of counting against "now" — the clock stops the moment
// the break started, even if the break's segment-close write never landed.
const _lastOnDutyAt = new Map();
// Warn throttle for the "record exists but has no legs" case (Nov 5 2026): a
// missing row for a driver who has not started their shift yet is normal and
// must never warn; a genuinely empty record warns at most every 10 minutes.
const _dutyWarnAt = new Map();
// Per driver+date break accounting for an UNCLOSED open leg:
// { openStart, pausedMs, since } — see the Break pause block below.
const _dutyPause = new Map();
// OWNER REPORT (Oct 30 2026 11:52): "clocked out twice for breaks, the card
// should read 1h40 but my phone says 1h38 and the tablet is stuck at 1h59."
// The server record (75 + 25 = 100 min) was correct the whole time. Both
// devices were showing a STALE IDB mirror: on a duty transition the code
// invalidated the activity cache but then re-fetched WITHOUT force, and
// fetchDriverDailyActivityCached is IDB-first — so the invalidated key simply
// re-served the same stale mirror and the numbers never caught up. Track the
// last AUTHORITATIVE (server) pull per driver+date so transitions and a slow
// periodic refresh can bypass the IDB copy.
const _dutyAuthoritativeAt = new Map();
const _DUTY_AUTH_REFRESH_MS = 120000;

/**
 * Computes performance stats (pay, km, extra km, duty time) for the currently
 * selected driver using the SAME calculation path for every role — driver
 * self-view, admin viewing any driver, or all-drivers aggregation.
 *
 * Per the user's request: the pay values come straight from the AppUser record of
 * the selected driver. If that driver's pay rates are missing from the React
 * `appUsers` snapshot (which only ~5min later is fully populated by the smart
 * refresh poll), the hook calls AppUser.filter({ user_id }) to fetch them so
 * StatsCard Total Pay never falls back to $0.
 */
// ── Live duty clock (owner request Oct 30 2026) ──────────────────────────────
// "If the app is offline first then the Time On Duty should be recalculated no
// less than once a minute. It could be checked once every 15 seconds with the
// location updates but only update if the time on duty has changed."
//
// The card used to move only when the expensive stats effect happened to re-run
// (a delivery or appUser array arriving), so two devices could sit on different
// numbers until something refreshed them. This ticker re-runs ONLY the shared
// duty math every 15 s from the last snapshot the effect captured, and commits a
// new value only when the displayed minute actually changes — so the number is
// never more than 15 s stale, and no state is churned while it stands still
// (frozen on break, off duty, or between minute boundaries).
const _fmtDutyMinutes = (totalMinutes) => {
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
};

export function useLocalPerformanceStats({
  currentUser,
  isDataLoaded,
  isDispatcher,
  isAdmin,
  isDriver,
  selectedDriverId,
  filteredDeliveries,
  patients,
  appUsers,
  setPerformanceStats,
  setIsLoadingPayrollStats
}) {
  // Cached fresh AppUser record(s) fetched on demand when pay rates are missing.
  // Keyed by user_id so multiple selections are remembered within the session.
  const [freshAppUserMap, setFreshAppUserMap] = useState({});
  // OWNER REPORT (Dec 11 2026): the end-of-day panel's Total Pay showed only the
  // viewer's own earnings in All Drivers mode while every other figure (stops,
  // completed, failed, km, and even the 09:35 duty span, which is computed across
  // all four drivers) was the whole team's. The all-drivers loop DID run: each
  // driver is priced with calculateDeliveryPay, which returns 0 when the driver
  // record is missing, and the only pay-rate enrich in here ran for a SINGLE
  // selected driver. So any driver absent from the AppUser snapshot silently
  // contributed nothing. This map throttles the per-driver rate fetch.
  const rateFetchAt = useRef(new Map());
  // Bumped whenever a DriverDailyActivity row arrives (WS broadcast from the
  // device that toggled duty). Without this the stats effect never re-ran on an
  // activity change, so each device kept its own copy until some unrelated
  // delivery/appUser update happened to refresh it (the 2-minute drift).
  const [driverActivityVersion, setDriverActivityVersion] = useState(0);
  // Last duty-clock snapshot captured by the stats effect (record + whether the
  // open leg is live + the paused/frozen clock inputs). The 15 s ticker below
  // recomputes from it without re-running the whole stats effect.
  const dutyLiveRef = useRef(null);
  useEffect(() => {
    const handler = () => setDriverActivityVersion((v) => v + 1);
    window.addEventListener('driverActivityUpdated', handler);
    return () => window.removeEventListener('driverActivityUpdated', handler);
  }, []);

  // 15-second duty clock tick — commits only when the minute value changes.
  useEffect(() => {
    const id = setInterval(() => {
      const live = dutyLiveRef.current;
      if (!live?.record?.activity_segments?.length) return;
      try {
        const clockMs = live.isLive ? (Date.now() - (live.pausedMs || 0)) : (live.frozenAt || Date.now());
        const rawMinutes = Math.min(
          sharedTotalOnDutyMinutes(live.record, clockMs, { liveOpenSegment: live.isLive || !!live.frozenAt }),
          1440
        );
        // Frozen clock (break / off duty) = the shift is final, so it carries the
        // same 5-minute round-up the stored activity record has.
        const minutes = live.roundUp5 ? ceilTo5Minutes(rawMinutes) : rawMinutes;
        const text = _fmtDutyMinutes(minutes);
        if (text === live.lastText) return;
        live.lastText = text;
        setPerformanceStats((prev) => (prev ? { ...prev, totalTimeOnDuty: text } : prev));
      } catch (_) { /* keep the current value */ }
    }, 15000);
    return () => clearInterval(id);
  }, [setPerformanceStats]);

  useEffect(() => {
    if (!currentUser?.id || !isDataLoaded || isDispatcher) {
      setPerformanceStats(null);
      setIsLoadingPayrollStats(false);
      return;
    }

    const finishedStatuses = ["completed", "failed", "cancelled", "returned"];
    const patientMap = new Map((patients || []).filter((p) => p?.id).map((p) => [p.id, p]));
    const driverAppUserMap = new Map((appUsers || []).filter((au) => au?.user_id).map((au) => [au.user_id, au]));

    const extractLocalTimeMinutes = (timeStr) => {
      if (!timeStr) return null;
      const match = timeStr.match(/T(\d{2}):(\d{2})/);
      if (!match) return null;
      return parseInt(match[1], 10) * 60 + parseInt(match[2], 10);
    };

    const formatMinutes = (totalMinutes) => {
      const hours = Math.floor(totalMinutes / 60);
      const minutes = totalMinutes % 60;
      return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
    };

    const isReturnStop = (delivery) => {
      if (!delivery) return false;
      const patient = delivery.patient_id ? patientMap.get(delivery.patient_id) : null;
      const notes = delivery.delivery_notes || "";
      const patientName = delivery.patient_name || patient?.full_name || "";
      if (notes.toLowerCase().includes("(rtn)") || patientName.toLowerCase().includes("(rtn)")) return true;
      return /\breturn\b/i.test(notes) || /\breturn\b/i.test(patientName);
    };

    const isFailedStop = (delivery) => {
      if (!delivery || isReturnStop(delivery)) return false;
      if (delivery.status === "failed") return true;
      if (delivery.status === "cancelled" && !delivery.patient_id) return true;
      return false;
    };

    const isCompletedStop = (delivery) => {
      if (!delivery || delivery.status !== "completed") return false;
      return !isReturnStop(delivery);
    };

    // TRUE if the AppUser record we just resolved has pay rate data present.
    // Used to decide whether we need an async fetch to enrich it.
    const hasPayRates = (au) =>
      au != null && (au.pay_rate_per_delivery != null || au.extra_km_rate != null || au.oversized_item_rate != null);

    const resolveSelectedAppUserMapSync = () => {
      const map = new Map();
      // Prefer freshly fetched records; fall back to the React appUsers snapshot.
      Object.entries(freshAppUserMap).forEach(([uid, au]) => { if (au) map.set(uid, au); });
      (appUsers || []).forEach((au) => {
        if (!au?.user_id) return;
        if (map.has(au.user_id)) {
          // Fresh single-driver record wins on pay fields only — keep the rest.
          const fresh = map.get(au.user_id);
          map.set(au.user_id, { ...au, ...fresh });
        } else {
          map.set(au.user_id, au);
        }
        // ID-CONVENTION SAFETY NET: Delivery.driver_id stores the AUTH user id
        // (AppUser.user_id), but a row written by an older path can carry the
        // AppUser record id instead. Keying the record under both ids means such
        // a row still prices instead of silently paying $0 in an all-drivers sum.
        if (au?.id && !map.has(au.id)) map.set(au.id, map.get(au.user_id) || au);
      });
      return map;
    };

    // We run the calculation synchronously whenever we have *some* AppUser data;
    // if pay rates are missing for the selected driver, we fetch fresh and re-run.
    const compute = (resolvedMap) => {
      const driverIds = selectedDriverId && selectedDriverId !== "all"
        ? [selectedDriverId]
        : [...new Set((filteredDeliveries || []).map((d) => d?.driver_id).filter(Boolean))];

      if (driverIds.length === 0) {
        return {
          totalPay: 0,
          totalKm: 0,
          totalExtraKm: 0,
          totalTimeOnDuty: "00:00",
          extraKmLimit: 0,
          _driverId: selectedDriverId || null
        };
      }

      let totalPay = 0;
      let totalKm = 0;
      let totalExtraKm = 0;
      let totalDutyMinutes = 0;
      let singleDriverExtraKmLimit = 0;

      let allDriversEarliestMinutes = null;
      let allDriversLatestMinutes = null;
      const isAllDrivers = driverIds.length > 1;

      driverIds.forEach((driverId) => {
        const driverAppUser = resolvedMap.get(driverId);
        const extraKmLimit = driverAppUser?.extra_km_limit || 0;
        const driverStatus = driverAppUser?.driver_status;
        const driverDeliveries = (filteredDeliveries || []).filter((d) => d?.driver_id === driverId);

        if (driverIds.length === 1) {
          singleDriverExtraKmLimit = extraKmLimit;
        }

        const isInterStore = (d) => { const id = String(d?.delivery_id || '').toUpperCase(); return id.startsWith('ISD-') || id.startsWith('ISP-'); };

        // A return is payable only once it is FINISHED. OWNER REPORT (Dec 10 2026):
        // tomorrow's card showed $6.15 earned with nothing finished, because the
        // bare isReturnStop clause made a return payable the moment it existed on
        // the day, whatever its status, so an in-transit return already paid its
        // base rate. The clause exists so a failed or cancelled return still pays;
        // a finished gate keeps that and stops paying unfinished ones. Note
        // isCompletedStop and isFailedStop both exclude returns on purpose, so the
        // return clause has to carry the terminal check itself. The payroll
        // backend (calculateDriverPayroll) already gates the same way.
        const FINISHED_STATUSES = ['completed', 'failed', 'cancelled'];
        const paidDeliveries = driverDeliveries.filter((delivery) => {
          if (!delivery) return false;
          if (delivery.patient_id) {
            const finishedReturn = isReturnStop(delivery) &&
              FINISHED_STATUSES.includes(String(delivery.status || '').toLowerCase());
            return isCompletedStop(delivery) || isFailedStop(delivery) || finishedReturn;
          }
          if (delivery.after_hours_pickup) return delivery.status === "completed" || delivery.status === "cancelled";
          if (isInterStore(delivery)) return delivery.status === "completed" || delivery.status === "failed";
          return false;
        });

        // Use the canonical per-delivery pay calculator — keeps StatsCard Total Pay
        // identical to the stop-card badges (AH patient deliveries pay 2x base;
        // AH store pickups pay 1x base; regular pickups pay 0; N/C deliveries skip
        // base pay but oversized + extra km are still payable).
        paidDeliveries.forEach((delivery) => {
          const patient = delivery?.patient_id ? patientMap.get(delivery.patient_id) : null;
          totalPay += calculateDeliveryPay(delivery, driverAppUser, patient);

          // Extra km debug total feeds the "Extra" badge — not part of calculateDeliveryPay's return.
          const distance = (Number(delivery.paid_km_override) > 0) ? Number(delivery.paid_km_override) : (Number(patient?.distance_from_store) || 0);

          if (typeof distance === "number" && !Number.isNaN(distance) && distance > extraKmLimit) {
            totalExtraKm += distance - extraKmLimit;
          }
        });

        const finishedDeliveries = driverDeliveries.filter((delivery) => {
          if (!delivery?.actual_delivery_time) return false;
          return isCompletedStop(delivery) || isFailedStop(delivery) || isReturnStop(delivery);
        });

        const _healQueue = [];

        // CHAIN VALIDATION (owner report Dec 28 2026). Count the finished stops
        // in the order they were completed and only accept a leg polyline whose
        // first point chains from the previous leg's last point. A broken chain
        // means the polyline belongs to a different plan (route origin -> stop),
        // so fall back to the straight line between the two real endpoints: a
        // small undercount instead of tens of phantom kilometres.
        const _LEG_CHAIN_TOLERANCE_KM = 0.5;
        const _legOrder = [...finishedDeliveries].sort((a, b) => {
          const ta = new Date(a?.actual_delivery_time || 0).getTime();
          const tb = new Date(b?.actual_delivery_time || 0).getTime();
          if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
          return Number(a?.stop_order || 0) - Number(b?.stop_order || 0);
        });
        let _prevLegEnd = null;

        _legOrder.forEach((delivery) => {
          // OWNER RULE (Oct 21 2026): every finished stop's leg distance
          // counts — stop one included. travel_dist is the polyline-stamped
          // leg km (v372 single-writer rule). A 0/absent travel_dist is the
          // OLD completion-zeroing bug's stamp (the pre-v372 code wrote
          // travel_dist=0 to the first finished stop) — fall through to the
          // leg estimate instead of counting the stop as 0 km.
          const _estKm = typeof delivery?.estimated_distance_km === "number" ? delivery.estimated_distance_km : 0;
          // OWNER RULE (Oct 21 2026, retro correction): the stored leg
          // polyline is the source of truth for a finished stop's km —
          // today's route was completed under the old writers (stop one
          // zeroed, others stamped with straight-line last-stop->this-stop
          // haversines), so travel_dist UNDERCOUNTS (~61 vs ~100 km).
          // Polyline km wins; stale/zero/absent travel_dist values are
          // healed to it via one silent bulk commit (fire-and-forget).
          const _plGeom = _polylineLegGeometry(delivery);
          let _plKm = _plGeom.km;
          let _chainBroken = false;
          if (_plKm > 0 && _prevLegEnd && _plGeom.first) {
            const _gapKm = haversineKm(_prevLegEnd[0], _prevLegEnd[1], _plGeom.first[0], _plGeom.first[1]);
            if (Number.isFinite(_gapKm) && _gapKm > _LEG_CHAIN_TOLERANCE_KM) {
              _chainBroken = true;
              const _straightKm = _plGeom.last
                ? haversineKm(_prevLegEnd[0], _prevLegEnd[1], _plGeom.last[0], _plGeom.last[1])
                : 0;
              _plKm = Number.isFinite(_straightKm) && _straightKm > 0 ? Number(_straightKm.toFixed(3)) : 0;
            }
          }
          if (_plGeom.last) _prevLegEnd = _plGeom.last;
          const distToUse =
            (_plKm > 0) ? _plKm
            : (typeof delivery?.travel_dist === "number" && delivery.travel_dist > 0) ? delivery.travel_dist
            : (_estKm > 0 ? _estKm
            : (() => {
                const patient = delivery?.patient_id ? patientMap.get(delivery.patient_id) : null;
                return typeof patient?.distance_from_store === "number" ? patient.distance_from_store : 0;
              })());
          totalKm += distToUse;
          const _sig = `${delivery.id}:${(delivery.encoded_polyline || "").length}:${delivery.stop_order || 0}`;
          if (!_chainBroken && _plKm > 0 && Math.abs(Number(delivery.travel_dist || 0) - _plKm) > 0.05 && !_healedSig.has(_sig)) {
            _healedSig.add(_sig);
            _healQueue.push({ id: delivery.id, data: { travel_dist: _plKm } });
          }
        });

        // RETRO CORRECTION (owner, Oct 21 2026): heal stale travel_dist stamps
        // (old straight-line/zeroed writers) to the polyline-derived road km.
        // One silent bulk commit — zero WS broadcasts, deduped by signature so
        // a recompute never re-writes the same leg.
        if (_healQueue.length > 0) {
          const batch = _healQueue.splice(0, _healQueue.length);
          commitDeliveryUpdatesSilently(batch).catch(() => {});
        }

        // OWNER RULE (Oct 21 2026): total distance = FINISHED stops only.
        // The in-progress leg does NOT count — its km joins the total when
        // the stop is completed (polyline leg, v372 single-writer rule).

        const finishedStopsWithTimes = driverDeliveries
          .filter((delivery) => delivery?.actual_delivery_time)
          .map((delivery) => ({
            ...delivery,
            localMinutes: extractLocalTimeMinutes(delivery.actual_delivery_time)
          }))
          .filter((delivery) => delivery.localMinutes !== null)
          .sort((a, b) => a.localMinutes - b.localMinutes);

        if (finishedStopsWithTimes.length > 0) {
          const firstMinutes = finishedStopsWithTimes[0].localMinutes;
          const patientDeliveriesOnly = driverDeliveries.filter((delivery) => delivery?.patient_id);
          const routeComplete = patientDeliveriesOnly.length > 0 && patientDeliveriesOnly.every((delivery) => finishedStatuses.includes(delivery.status));
          let endMinutes = finishedStopsWithTimes[finishedStopsWithTimes.length - 1].localMinutes;

          if (!routeComplete && driverStatus === "on_duty") {
            const now = new Date();
            endMinutes = now.getHours() * 60 + now.getMinutes();
          }

          if (isAllDrivers) {
            if (allDriversEarliestMinutes === null || firstMinutes < allDriversEarliestMinutes) {
              allDriversEarliestMinutes = firstMinutes;
            }
            if (allDriversLatestMinutes === null || endMinutes > allDriversLatestMinutes) {
              allDriversLatestMinutes = endMinutes;
            }
          } else {
            let rawDurationMinutes = endMinutes - firstMinutes;
            if (rawDurationMinutes < 0) rawDurationMinutes += 24 * 60;
            totalDutyMinutes += Math.max(0, rawDurationMinutes);
          }
        }
      });

      if (isAllDrivers && allDriversEarliestMinutes !== null && allDriversLatestMinutes !== null) {
        let span = allDriversLatestMinutes - allDriversEarliestMinutes;
        if (span < 0) span += 24 * 60;
        totalDutyMinutes = Math.max(0, span);
      }

      return {
        totalPay,
        totalKm,
        totalExtraKm,
        totalTimeOnDuty: isAllDrivers ? formatMinutes(totalDutyMinutes) : undefined,
        totalDutyMinutesRaw: totalDutyMinutes, // used by single-driver branch below
        extraKmLimit: isAllDrivers ? 0 : singleDriverExtraKmLimit,
        _singleDriver: !isAllDrivers,
        _singleDriverId: !isAllDrivers ? driverIds[0] : null,
        _driverIds: driverIds
      };
    };

    // Single-driver path: always use DriverDailyActivity segments for duty time.
    const finalizeSingleDriverDuty = (stats, totalDutyMinutes) => {
      setPerformanceStats(prev => ({
        totalPay: stats.totalPay,
        totalKm: stats.totalKm,
        totalExtraKm: stats.totalExtraKm,
        totalTimeOnDuty: prev?.totalTimeOnDuty ?? '00:00',
        extraKmLimit: stats.extraKmLimit
      }));
      setIsLoadingPayrollStats(false);

      if (!stats._singleDriverId) return;
      const segDriverId = stats._singleDriverId;
      const segDate = (() => {
        const anyDelivery = (filteredDeliveries || []).find(d => d?.driver_id === segDriverId && d?.delivery_date);
        return anyDelivery?.delivery_date || edmontonTodayKey();
      })();

      (async () => {
        try {
          // Duty-toggle invalidation: driver_status change ⇒ segments changed.
          // (Was a raw server fetch on EVERY WS event — see driverDailyActivityCache.js)
          const segAppUser = (appUsers || []).find(au => au?.user_id === segDriverId)
            || (freshAppUserMap && freshAppUserMap[segDriverId]);
          const segStatus = segAppUser?.driver_status || null;
          const prevStatus = _lastSeenDriverStatus.get(segDriverId);
          const _statusJustChanged = prevStatus !== undefined && prevStatus !== segStatus;
          if (_statusJustChanged) {
            invalidateDriverDailyActivityCache(segDriverId, segDate);
            // Counters are final the moment the status leaves on_duty: pull the
            // server record (the activity page's number) instead of re-serving
            // the local mirror that just got invalidated.
            _dutyAuthoritativeAt.set(`${segDriverId}:${segDate}`, Date.now());
          }
          _lastSeenDriverStatus.set(segDriverId, segStatus);
          const _authPulledAt = _dutyAuthoritativeAt.get(`${segDriverId}:${segDate}`) || 0;
          const _needsAuthoritative = _statusJustChanged || (Date.now() - _authPulledAt > _DUTY_AUTH_REFRESH_MS);
          // OWNER REPORT (Oct 28 2026): the card must show the SAME number as
          // the Driver Activity page and must never keep counting once the
          // driver is off duty. Two failure modes caused the drift:
          //   • phone kept counting: the local record held an OPEN segment long
          //     after auto-off-duty closed it server-side, and the math ran that
          //     segment against "now" forever.
          //   • tablet showed 2h: the IDB-first cache served a stale record and
          //     never revalidated, while the activity page read the server.
          // Fix: read the authoritative record ONCE when the driver is off duty
          // or their stale copy still has an open segment (forced revalidate,
          // memoized per driver+date), and stop running open segments against
          // the clock while off duty.
          let dailyRec = await fetchDriverDailyActivityCached(segDriverId, segDate, { force: _needsAuthoritative });
          // Stamp the pull so the periodic refresh stays periodic (a stamp that
          // never advances would force a server read on every single tick).
          if (_needsAuthoritative) _dutyAuthoritativeAt.set(`${segDriverId}:${segDate}`, Date.now());
          const _isOnDutyStatus = String(segStatus || '').toLowerCase() === 'on_duty';
          // "Route finished" also ends the live clock: the owner's report was a
          // driver whose route was done while the card kept counting. Duty time
          // stops accruing once every stop for that day is terminal.
          const _FINISHED = ['completed', 'failed', 'cancelled'];
          const _dayStops = (filteredDeliveries || []).filter(d => d?.driver_id === segDriverId && d?.delivery_date === segDate);
          const _routeFinishedToday = _dayStops.length > 0 && _dayStops.every(d => _FINISHED.includes(String(d?.status || '').toLowerCase()));
          const isOnDutyNow = _isOnDutyStatus && !_routeFinishedToday;
          // OWNER REPORT (Oct 29 2026): also revalidate when the LOCAL legs are
          // incoherent with the live duty state — driver on duty but no open leg
          // (phone: only the closed 160 min showed) or an open leg that starts
          // before the last closed leg ends (tablet: the 25-minute break was
          // never banked, so it displayed as one long 5h19 shift). Normal local
          // records are still computed entirely on-device, no server pull.
          const _localIncoherent = segmentsLookIncoherent(dailyRec, { onDutyNow: _isOnDutyStatus && !_routeFinishedToday, routeFinished: _routeFinishedToday, nowMs: Date.now() });
          const _noSegments = !Array.isArray(dailyRec?.activity_segments) || dailyRec.activity_segments.length === 0;
          const needsFresh = !isOnDutyNow || _localIncoherent || _noSegments;
          if (needsFresh) {
            // RETRY, DON'T GIVE UP (owner report Oct 29 2026): the tablet kept
            // showing the break-inclusive 5h29 because its revalidate is a single
            // shot per session — one 429/timeout and that device was stuck on a
            // broken copy for the rest of the shift no matter how many restarts.
            // Now a still-broken copy is retried at most every 20s until a
            // coherent record arrives; a coherent copy never triggers a pull.
            const _forceKey = `${segDriverId}:${segDate}`;
            const _lastTry = _dutyRevalidateAt.get(_forceKey) || 0;
            // On duty a broken copy retries every 20s (the number must be right
            // while the shift is running). Off duty / on break there is nothing
            // live to fix, so back off to once a minute.
            const _retryMs = isOnDutyNow ? 20000 : 60000;
            if (Date.now() - _lastTry > _retryMs) {
              _dutyRevalidateAt.set(_forceKey, Date.now());
              try {
                const _fresh = await fetchDriverDailyActivityCached(segDriverId, segDate, { force: true });
                if (_fresh) dailyRec = _fresh;
              } catch (_) { /* keep the local copy; retried in 20s */ }
            }
          }
          // ── AUTHORITATIVE DUTY STATE (owner report Oct 29 2026) ──────────
          // Phone showed 2h40 while the tablet showed 4h45 for the SAME record
          // (closed 160 min + an OPEN segment since 12:45). The phone's local
          // AppUser copy still said off_duty, so `liveOpenSegment` was false and
          // the open shift simply vanished — half the number. A record that
          // still holds an OPEN segment while the day has unfinished stops and
          // the local status says otherwise means the LOCAL status is the stale
          // side; read the server's driver_status once and decide from that. The
          // guarded reference resolution above already handles the genuine
          // off-duty case.
          let _dutyStatusFinal = segStatus;
          const _localStatusLc = String(segStatus || '').toLowerCase();
          // A BREAK is a deliberate transition the driver just made on THIS
          // device — never overrule it with a server read (that is what kept the
          // clock running through the break). Only a stale-looking off_duty is
          // cross-checked.
          // OWNER REPORT (Oct 30 2026 11:22): phone read 1h29 and tablet 1h31
          // while the driver sat on a break since 11:05; the activity page (the
          // server record) read the correct 1h15. Both devices still believed
          // they were on_duty — they never received the break transition, and
          // this cross-check was gated on `!_isOnDutyStatus`, so a STALE
          // on_duty copy never asked the server at all and kept the open leg
          // running. The check now runs for any non-break local copy, so a
          // missed break/off-duty transition is always corrected from the
          // server within one TTL instead of counting all shift.
          if (_localStatusLc !== 'on_break' && !_routeFinishedToday && hasOpenSegment(dailyRec)) {
            const _authKey = `${segDriverId}:${segDate}`;
            const _cached = _authDutyStatus.get(_authKey);
            if (!_cached || Date.now() - _cached.at > _AUTH_DUTY_TTL_MS) {
              try {
                const _authRows = await base44.entities.AppUser.filter({ user_id: segDriverId }, '-updated_date', 1);
                const _authStatus = _authRows?.[0]?.driver_status;
                if (_authStatus) _authDutyStatus.set(_authKey, { value: String(_authStatus).toLowerCase(), at: Date.now() });
              } catch (_) { /* keep the local copy on failure */ }
            }
            const _authStatus = _authDutyStatus.get(_authKey)?.value;
            if (_authStatus) {
              _dutyStatusFinal = _authStatus;
              if (_authStatus === 'on_duty') {
                console.log(`[DutyTime] local status "${segStatus || 'unknown'}" disagreed with an OPEN segment — using server status "on_duty" for ${segDriverId}`);
              }
              // A server state that differs from the local copy (break / off
              // duty taken elsewhere, this device missed the WS event) means the
              // local activity record is behind too — it still holds the OPEN
              // leg the break should have closed. Freezing at "now" would keep
              // the already-inflated number; re-read the authoritative record so
              // the banked breaks come back (owner's 1h31 -> 1h15).
              if (_authStatus !== _localStatusLc) {
                try {
                  const _authoritative = await fetchDriverDailyActivityCached(segDriverId, segDate, { force: true });
                  if (_authoritative) dailyRec = _authoritative;
                  console.log(`[DutyTime] local status "${segStatus || 'unknown'}" != server "${_authStatus}" — pulled the authoritative activity record for ${segDriverId}`);
                } catch (_) { /* keep the local copy; the frozen clock is still safer than a running one */ }
              }
            }
          }
          const isOnDutyNowFinal = (String(_dutyStatusFinal || '').toLowerCase() === 'on_duty') && !_routeFinishedToday;

          // Remember the last confirmed on-duty instant for this driver+date.
          const _dutyKey = `${segDriverId}:${segDate}`;
          if (isOnDutyNowFinal) _lastOnDutyAt.set(_dutyKey, Date.now());

          const segments = dailyRec?.activity_segments;

          // ── Break pause (owner report Oct 29 2026) ─────────────────────────
          // "I went on break 8-9 minutes ago and it's still counting up every
          // minute." The break did not close the open activity leg, so the leg
          // kept running against the wall clock. Track the pause per driver+date
          // and per open leg: while off duty the clock FREEZES at the break
          // instant, and when the driver resumes the paused time is subtracted
          // so the break is never counted (and never jumps back on return).
          const _openSeg = Array.isArray(segments)
            ? [...segments].reverse().find((sg) => sg?.start_time && !sg?.end_time) || null
            : null;
          const _openSegStart = _openSeg?.start_time || null;
          let _pause = _dutyPause.get(_dutyKey);
          if (!_pause || _pause.openStart !== _openSegStart) {
            _pause = { openStart: _openSegStart, pausedMs: 0, since: null };
            _dutyPause.set(_dutyKey, _pause);
          }
          if (!isOnDutyNowFinal) {
            if (_pause.since == null) _pause.since = Date.now();
          } else if (_pause.since != null) {
            _pause.pausedMs += Math.max(0, Date.now() - _pause.since);
            _pause.since = null;
          }
          const _pausedMs = _pause.pausedMs;
          if (Array.isArray(segments) && segments.length > 0) {
            const nowMs = Date.now();

            // SHARED DUTY MATH (owner directive Oct 27 2026): the stats card
            // uses the EXACT same on-duty computation as the Admin Driver
            // Activity page — one shared module (driverDutyTime.js), per-segment
            // sum. liveOpenSegment is TRUE only while the driver is actually on
            // duty, so a route-finished driver's clock stops.
            // OWNER REPORT (Oct 29 2026): during a break the clock kept ticking
            // once a minute. The open segment was never closed (break-close
            // write lost / stale mirror), so it ran against "now". Freeze the
            // live leg at the moment the driver was last confirmed on duty:
            // the banked shift is correct and the counter stops dead at break.
            const _frozenAt = _pause.since || _lastOnDutyAt.get(_dutyKey);
            const _clockMs = isOnDutyNowFinal
              ? (nowMs - _pausedMs) // break time never counts
              : (_frozenAt || nowMs); // frozen at the break / off-duty instant
            const _liveLeg = isOnDutyNowFinal || !!_frozenAt;
            const segMinutes = sharedTotalOnDutyMinutes(dailyRec, _clockMs, { liveOpenSegment: _liveLeg });

            // OWNER REPORT (Dec 1 2026): once the shift is frozen (off duty at
            // the end of the day, or on a break) the card must show the SAME
            // number the stored DriverDailyActivity record holds, which rounds
            // the closing boundary UP to the next 5 minutes. Robert saw 8h32
            // for a shift that is 8h35. While the driver is still on duty the
            // clock keeps its exact minute - only a finalized shift rounds.
            const _finalMinutes = isOnDutyNowFinal ? segMinutes : ceilTo5Minutes(segMinutes);
            const cappedMinutes = Math.min(_finalMinutes, 1440);
            // Snapshot for the 15 s live ticker: same record, same live/frozen
            // inputs, so a re-compute lands on exactly the same number.
            dutyLiveRef.current = {
              record: dailyRec,
              isLive: isOnDutyNowFinal,
              pausedMs: _pausedMs,
              frozenAt: _frozenAt || null,
              roundUp5: !isOnDutyNowFinal,
              lastText: formatMinutes(cappedMinutes),
            };
            setPerformanceStats(prev => prev ? { ...prev, totalTimeOnDuty: formatMinutes(cappedMinutes) } : null);
          } else {
            // No activity legs at all. The old fallback here was first-stop ->
            // now, which counts breaks and is exactly the tablet's inflated
            // 5h29. Hold the value already on the card and let the 20s retry
            // land the real record instead.
            // OWNER REPORT Nov 5 2026 (hourly digest: "DutyTime no activity legs
            // readable" repeating on Erin's device): in RxDeliver THIS MESSAGE
            // FIRED ON A PERFECTLY HEALTHY RECORD. Erin's own row for today is
            // driver_id 6a0530f5..., activity_date 2026-11-05, one OPEN leg from
            // 13:50 — but before her first duty toggle of the day no row exists
            // at all, so every 15 s tick before that shift warned. A missing row
            // is "not started yet", not a fault: stay silent, and only warn when
            // a record DOES exist and still carries no usable legs, once per
            // driver+date per 10 minutes so the digest stays readable.
            const _hasRecord = !!dailyRec;
            if (_hasRecord) {
              const _warnKey = `${segDriverId}:${segDate}`;
              const _lastWarn = _dutyWarnAt.get(_warnKey) || 0;
              if (Date.now() - _lastWarn > 600000) {
                _dutyWarnAt.set(_warnKey, Date.now());
                console.debug('[DutyTime] activity record exists but has no legs for', segDriverId, segDate, '— holding the current value while retrying');
              }
            }
          }
        } catch (_err) {
          console.warn('[DutyTime] activity read failed for', segDriverId, '— holding the current value:', _err?.message || _err);
        }
      })();
    };

    const run = () => {
      const resolvedMap = resolveSelectedAppUserMapSync();
      const stats = compute(resolvedMap);

      if (stats._singleDriver) {
        finalizeSingleDriverDuty(stats, stats.totalDutyMinutesRaw);
      } else {
        // Multi-driver / all
        setPerformanceStats({
          totalPay: stats.totalPay,
          totalKm: stats.totalKm,
          totalExtraKm: stats.totalExtraKm,
          totalTimeOnDuty: stats.totalTimeOnDuty,
          extraKmLimit: stats.extraKmLimit
        });
        setIsLoadingPayrollStats(false);
      }

      // PAY-RATE ENRICH (owner report Dec 11 2026). Every driver in the current
      // route set who has no usable rates in the AppUser snapshot is fetched by
      // user_id and merged, so the All Drivers total is the real sum instead of
      // whatever subset happened to resolve. Throttled per driver so a genuinely
      // rate-less record (a store account) cannot spin.
      const _missingRates = (stats._driverIds || []).filter((id) => !hasPayRates(resolvedMap.get(id)));
      if (_missingRates.length > 0) {
        console.debug(`[PayStats] ${_missingRates.length} driver(s) have no pay rates in the snapshot — fetching`, _missingRates.length);
      }
      _missingRates.forEach((id) => {
        const lastAt = rateFetchAt.current.get(id) || 0;
        if (Date.now() - lastAt < 60000) return;
        rateFetchAt.current.set(id, Date.now());
        (async () => {
          try {
            const fresh = await base44.entities.AppUser.filter({ user_id: id });
            const freshAu = fresh?.[0];
            if (!freshAu) return;
            setFreshAppUserMap(prev => (prev?.[id] ? prev : { ...prev, [id]: freshAu }));
          } catch (_) {
            // Ignore — leave the current calc in place; the cooldown stops a storm.
          }
        })();
      });
    };

    run();
  }, [
    currentUser?.id,
    isDataLoaded,
    isDispatcher,
    isAdmin,
    isDriver,
    selectedDriverId,
    filteredDeliveries,
    patients,
    appUsers,
    freshAppUserMap,
    driverActivityVersion,
    setPerformanceStats,
    setIsLoadingPayrollStats
  ]);
}