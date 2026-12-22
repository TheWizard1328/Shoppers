/**
 * routeModelFit.js — the pure fitting half of the AI route model.
 *
 * Split out of entry.ts so the exact shipped maths can be run against real
 * delivery history in a Node harness (no Deno, no network) before anyone trusts
 * the numbers. entry.ts only loads the rows and writes the result.
 */

/** Parse an ISO local timestamp or an 'HH:MM[:SS]' time-of-day into minutes-of-day. */
const parseStamp = (value) => {
  if (!value) return null;
  const text = String(value);
  if (text.includes('T')) {
    const d = new Date(text);
    if (Number.isNaN(d.getTime())) return null;
    // Delivery timestamps are written as Edmonton-local wall clock without an
    // offset, so read the components back rather than converting a zone.
    const m = text.match(/T(\d{2}):(\d{2})/);
    if (!m) return null;
    return Number(m[1]) * 60 + Number(m[2]) + Number((text.match(/T\d{2}:\d{2}:(\d{2})/) || [])[1] || 0) / 60;
  }
  const m = text.match(/^(\d{1,2}):(\d{2})/);
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
};

const median = (values) => {
  const arr = (values || []).filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!arr.length) return null;
  const k = (arr.length - 1) / 2;
  const lo = Math.floor(k);
  const hi = Math.min(lo + 1, arr.length - 1);
  return arr[lo] + (arr[hi] - arr[lo]) * (k - lo);
};

const round = (v, dp = 2) => (Number.isFinite(v) ? Number(v.toFixed(dp)) : null);

const haversineKm = (aLat, aLon, bLat, bLon) => {
  if (![aLat, aLon, bLat, bLon].every((v) => Number.isFinite(Number(v)))) return null;
  const R = 6371;
  const toRad = (d) => (Number(d) * Math.PI) / 180;
  const dLat = toRad(bLat) - toRad(aLat);
  const dLon = toRad(bLon) - toRad(aLon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};

const TERMINAL = new Set(['completed', 'failed']);


/**
 * Fit the model from deliveries the caller already loaded.
 * `coordsFor(delivery)` returns { lat, lon } or null — used only for the detour
 * factor, so missing coordinates never block the time model.
 */
export const fitRouteModel = ({ deliveries = [], coordsFor = () => null, windowDays = 60, window = null } = {}) => {
  // ── Build legs and stops exactly the way the driver lived them ──────────
  const byRoute = new Map();
  for (const d of deliveries || []) {
    if (!d?.driver_id || !d?.delivery_date) continue;
    const key = `${d.driver_id}|${d.delivery_date}`;
    if (!byRoute.has(key)) byRoute.set(key, []);
    byRoute.get(key).push(d);
  }

  const legOffsetsByHour = new Map();
  const speedsByHour = new Map();
  const serviceByStore = new Map();
  const serviceAll = [];
  const ladderByIndex = new Map();
  const ladderAll = [];
  const detourByBand = new Map();
  let legCount = 0;
  let stopCount = 0;

  const push = (map, key, value) => {
    if (!Number.isFinite(value)) return;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(value);
  };

  for (const stops of byRoute.values()) {
    const live = (stops || [])
      .filter((s) => s && TERMINAL.has(String(s.status || '').toLowerCase()))
      .sort((a, b) => (Number(a.stop_order) || 999) - (Number(b.stop_order) || 999));
    let prevDepart = null;
    let prevCoords = null;
    live.forEach((stop, index) => {
      const arrival = parseStamp(stop.arrival_time);
      const completed = parseStamp(stop.actual_delivery_time);

      if (Number.isFinite(arrival) && Number.isFinite(completed)) {
        const dwell = completed - arrival;
        if (dwell >= 0 && dwell <= 180) {
          stopCount += 1;
          serviceAll.push(dwell);
          push(serviceByStore, stop.store_id || 'unknown', dwell);
        }
      }

      const eta = parseStamp(stop.delivery_time_eta);
      if (Number.isFinite(arrival) && Number.isFinite(eta)) {
        let diff = arrival - eta;
        if (diff > 720) diff -= 1440;
        if (diff < -720) diff += 1440;
        if (Math.abs(diff) <= 240) {
          ladderAll.push(diff);
          push(ladderByIndex, Math.min(index + 1, 20), diff);
        }
      }

      if (Number.isFinite(prevDepart) && Number.isFinite(arrival)) {
        let drive = arrival - prevDepart;
        if (drive < 0) drive += 1440;
        const est = Number(stop.estimated_duration_minutes);
        const km = Number(stop.estimated_distance_km);
        if (drive > 0.5 && drive <= 120) {
          const hour = Math.floor((prevDepart % 1440) / 60);
          if (Number.isFinite(est) && est > 0) {
            legCount += 1;
            push(legOffsetsByHour, hour, drive - est);
          }
          if (Number.isFinite(km) && km > 0.05) push(speedsByHour, hour, km / (drive / 60));
          const here = coordsFor(stop);
          if (here && prevCoords) {
            const crow = haversineKm(prevCoords.lat, prevCoords.lon, here.lat, here.lon);
            if (Number.isFinite(km) && crow > 0.15 && km > 0.15) {
              const band = crow < 0.5 ? 'lt0_5' : crow < 1 ? 'lt1' : crow < 2 ? 'lt2' : crow < 5 ? 'lt5' : 'gte5';
              push(detourByBand, band, km / crow);
            }
          }
          prevCoords = here || prevCoords;
        }
      }
      prevDepart = Number.isFinite(completed) ? completed : arrival;
    });
  }

  const tableFrom = (map, { minSamples = 20, fallback = null, dp = 2 } = {}) => {
    const out = {};
    for (const [key, values] of [...map.entries()].sort((a, b) => String(a[0]).localeCompare(String(b[0])))) {
      out[key] = values.length >= minSamples ? round(median(values), dp) : fallback;
    }
    return out;
  };

  const globalLegOffset = median([...legOffsetsByHour.values()].flat());
  const globalService = median(serviceAll);
  const globalLadder = median(ladderAll);
  const globalSpeed = median([...speedsByHour.values()].flat());
  const globalDetour = median([...detourByBand.values()].flat());

  return {
    fittedAt: new Date().toISOString(),
    windowDays,
    window,
    samples: {
      deliveries: (deliveries || []).length,
      routes: byRoute.size,
      legs: legCount,
      stops: stopCount,
      etaChecks: ladderAll.length,
    },
    ladderOffsetMinutesGlobal: round(globalLadder),
    ladderOffsetMinutesByStopIndex: tableFrom(ladderByIndex, { minSamples: 25, fallback: round(globalLadder) }),
    legOffsetMinutesGlobal: round(globalLegOffset),
    legOffsetMinutesByHour: tableFrom(legOffsetsByHour, { minSamples: 25, fallback: round(globalLegOffset) }),
    speedKmhGlobal: round(globalSpeed, 1),
    speedKmhByHour: tableFrom(speedsByHour, { minSamples: 25, fallback: round(globalSpeed, 1), dp: 1 }),
    serviceMinutesGlobal: round(globalService),
    serviceMinutesByStore: tableFrom(serviceByStore, { minSamples: 20, fallback: round(globalService) }),
    detourFactorGlobal: round(globalDetour),
    detourFactorByBand: tableFrom(detourByBand, { minSamples: 40, fallback: round(globalDetour) }),
    version: 1,
  };
};

export default fitRouteModel;
