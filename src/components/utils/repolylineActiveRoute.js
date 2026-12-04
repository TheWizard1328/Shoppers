/**
 * FULL ACTIVE-SET REPOLYLINE (owner rule, Nov 27 2026)
 *
 * "When the polyline generator runs after a route optimization it's the entire
 * active set of stops that need to get re-polylined completely. We're not trying
 * to save time by deciding whether a leg changed. Polyline everything from the
 * origin point of the most recent finished stop all the way through to the last
 * stop in the order the sequencer generated, including the current stop's
 * deviation points and the driver's current location if he is not at a stop.
 * It's that simple."
 *
 * So this module has NO staleness detection, NO stamp comparison and NO leg
 * reuse. It takes the sequenced order, chains the whole active set from the
 * finished origin in ONE generator call, and returns a fresh leg for every
 * active stop. The coordinator merges the result straight into the
 * optimization's writeBatch, so what the map draws is exactly the route that
 * was just sequenced.
 */

import { decodeGooglePolyline, encodeGooglePolyline, getMultiStopRouteByProvider, mergeGooglePolylines, legEndsAtStop } from './routePolylineGenerator';
import { getOrFetchPolylineConfig } from './polylineKeyStore';
import { resolvePolylineOrigin } from './polylineOriginRules';
import { buildSequentialLegs } from './sequentialPolylineBuilder';
import { getDeliveryCoords } from './clientRouteEngine';

const ACTIVE_STATUSES = new Set(['pending', 'en_route', 'in_transit']);
const FINISHED_STATUSES = new Set(['completed', 'failed', 'cancelled']);

/**
 * @returns {Promise<{ patches: Map<string, object>, stops: number, legs: number }>}
 */
export async function repolylineActiveRoute({
  deliveries = [],
  writeBatch = [],
  patients = [],
  stores = [],
  appUsers = [],
  hereApiKey = null,
  polylineProvider = 'here',
  polylineApiKey = null,
  driverId = null,
  userName = null,
  currentLocation = null,
  source = 'optimizer',
} = {}) {
  const patches = new Map();
  const out = { patches, stops: 0, legs: 0 };
  if (!Array.isArray(deliveries) || deliveries.length === 0) return out;

  const patientMap = new Map((patients || []).filter((p) => p?.id).map((p) => [p.id, p]));
  const storeMap = new Map((stores || []).filter((s) => s?.id).map((s) => [s.id, s]));

  // Post-run view: the optimization's own writes win over the in-memory record.
  const patchById = new Map();
  (writeBatch || []).forEach((w) => { if (w?.id) patchById.set(w.id, w.data || {}); });
  const merged = deliveries.map((d) => ({ ...d, ...(patchById.get(d.id) || {}), id: d.id }));

  const coordsOf = (d) => {
    try { return getDeliveryCoords(d, patientMap, storeMap) || null; } catch (_) { return null; }
  };

  // 1. The sequenced order — stop_order as the optimizer just wrote it.
  const active = merged
    .filter((d) => d && ACTIVE_STATUSES.has(String(d.status || '').toLowerCase()))
    .sort((a, b) => (Number(a.stop_order) || 99999) - (Number(b.stop_order) || 99999));
  if (active.length === 0) return out;
  out.stops = active.length;

  // 2. Driver record, home and live position.
  //    OWNER REPORT (Nov 30 2026): "after accepting my stops at Beverly the
  //    polyline from the last finished stop to Beverly got cleared and is
  //    basically just from my current location to Beverly... Why does this keep
  //    happening". It kept happening because THIS module put the live GPS at the
  //    head of the chain (`origin: liveVia ? liveVia : originPoint`), so every
  //    post-optimization repolyline replaced the real current leg with a stub
  //    from wherever the driver was parked. The owner rule is explicit: the
  //    current leg originates at the most recent finished stop, runs through
  //    that stop's deviation points, then the live position as a WAYPOINT, and
  //    ends at the stop. Live GPS is never an origin.
  const driverRec = (appUsers || []).find((au) => String(au?.user_id || '') === String(driverId) || String(au?.id) === String(driverId)) || null;
  let liveVia = null;
  if (currentLocation && Number.isFinite(Number(currentLocation.lat))) {
    liveVia = { lat: Number(currentLocation.lat), lon: Number(currentLocation.lng ?? currentLocation.lon) };
  } else {
    const lat = Number(driverRec?.current_latitude);
    const lng = Number(driverRec?.current_longitude);
    if (Number.isFinite(lat) && Number.isFinite(lng) && lat !== 0 && lng !== 0) liveVia = { lat, lon: lng };
  }
  const homePosition = (Number.isFinite(Number(driverRec?.home_latitude)) && Number.isFinite(Number(driverRec?.home_longitude)) && Number(driverRec?.home_latitude) !== 0)
    ? { lat: Number(driverRec.home_latitude), lon: Number(driverRec.home_longitude) }
    : null;

  // OWNER RULE (Nov 24 + Nov 27 2026): a PENDING stop is never a polyline leg and
  // never an anchor. The chain is finished origin -> en_route/in_transit stops in
  // stop_order. Pending stops keep no leg (their geometry is cleared below), so
  // stop #29 / #31 can no longer be drawn from a pending neighbour.
  const _isPendingStatus = (d) => String(d?.status || '').toLowerCase() === 'pending';
  // The stop the driver is actually driving to keeps its geometry even while its
  // status still reads pending - blanking it is what made the blue current leg
  // vanish after a break return (owner report Dec 2 2026).
  const _pendingToClear = active.filter((d) => _isPendingStatus(d) && d?.isNextDelivery !== true);
  const chain = active
    .filter((d) => !_isPendingStatus(d))
    .map((d) => {
      const c = coordsOf(d);
      if (!c) return null;
      return { delivery: d, lat: Number(c.lat), lng: Number(c.lon ?? c.lng) };
    })
    .filter(Boolean);
  // Pending stops carry no leg: wipe any stale geometry they still hold.
  _pendingToClear.forEach((d) => {
    if (d.encoded_polyline || d.polyline_from_order != null) {
      patches.set(d.id, { encoded_polyline: null, polyline_from_order: null });
    }
  });
  if (chain.length === 0) { out.legs = patches.size; return out; }

  // 3. Origin of record: the most recent finished stop that is NOT sitting on the
  //    first active stop (a finished stop in the same parking lot as the stop we
  //    are heading to can only paint a round trip), else home, else none — in
  //    which case the stored current leg is left alone.
  const firstStop = chain[0];
  const _originPick = resolvePolylineOrigin({
    finishedDeliveries: merged,
    resolveCoords: coordsOf,
    homePosition,
    firstTargetCoords: { lat: firstStop.lat, lon: firstStop.lng },
    gpsPosition: liveVia,
    log: (msg) => console.debug(`[FullRepolyline] ${source} — origin: ${msg}`),
  });
  const originPoint = _originPick.origin;

  const _legPatch = (delivery, seg, encoded) => ({
    encoded_polyline: encoded,
    polyline_from_order: Number(delivery.stop_order) || null,
    ...(Number.isFinite(Number(seg?.estimatedDistanceKm)) ? { estimated_distance_km: Number(seg.estimatedDistanceKm) } : {}),
    ...(Number.isFinite(Number(seg?.estimatedDurationMinutes)) ? { estimated_duration_minutes: Number(seg.estimatedDurationMinutes) } : {}),
    ...(seg?.transportMode ? { transport_mode: seg.transportMode } : {}),
  });

  // ── POLYLINE PROVIDER FROM ADMIN UTILITIES (owner rule, Dec 1 2026) ─────────
  // "Every which way the app works, any sequencing and polyline generation
  // always uses the Admin Utilities settings for the API keys." This module used
  // to call HERE Router directly for every leg, so a Google-configured app
  // (the current setting) spent HERE quota here and drew with the wrong provider.
  // Callers may pass the config; when they do not, it is resolved here so no
  // path can bypass the setting.
  let _provider = polylineProvider;
  let _polyKey = polylineApiKey;
  if (!_polyKey) {
    try {
      const _cfg = await getOrFetchPolylineConfig();
      if (_cfg?.provider) _provider = _cfg.provider;
      if (_cfg?.apiKey) _polyKey = _cfg.apiKey;
    } catch (_cfgErr) {
      console.warn(`[FullRepolyline] ${source} — polyline config resolve failed, using ${_provider}:`, _cfgErr?.message || _cfgErr);
    }
  }
  console.log(`[FullRepolyline] ${source} — polyline provider=${_provider}${_provider === 'google' ? `, googleKey=${_polyKey ? 'set' : 'MISSING'}` : ''}`);

  try {
    let _fallbackCount = 0;
    let _keptStoredCount = 0;

    // ── The current leg: origin → the stop's deviation vias → live GPS → stop ──
    if (originPoint) {
      const vias = [];
      const rawDev = Array.isArray(firstStop.delivery?.deviation_waypoints) ? firstStop.delivery.deviation_waypoints : [];
      rawDev.forEach((v) => {
        const vLat = Number(v?.lat);
        const vLon = Number(v?.lng ?? v?.lon);
        if (Number.isFinite(vLat) && Number.isFinite(vLon)) vias.push({ lat: vLat, lon: vLon });
      });
      // OWNER RULE (Dec 2 2026): the live location only belongs in the chain
      // when it is genuinely between the two ends. Sitting on the origin or on
      // the next stop makes the provider collapse the leg, which is how the
      // current leg kept coming back as a stub.
      if (liveVia) {
        const _km = (a, b) => {
          const dLat = (Number(b.lat) - Number(a.lat)) * 111.32;
          const dLon = (Number(b.lon ?? b.lng) - Number(a.lon ?? a.lng)) * 111.32 * Math.max(Math.cos(((Number(a.lat) + Number(b.lat)) / 2) * Math.PI / 180), 0.01);
          return Math.hypot(dLat, dLon);
        };
        const _viaOriginKm = _km(originPoint, liveVia);
        const _viaStopKm = _km(firstStop, liveVia);
        if (_viaOriginKm <= 0.1 || _viaStopKm <= 0.1) {
          console.warn(`[FullRepolyline] ${source} — live GPS sits ${(_viaOriginKm * 1000).toFixed(0)}m from the origin / ${(_viaStopKm * 1000).toFixed(0)}m from the next stop — ignored for this leg (owner Dec 2)`);
        } else {
          vias.push(liveVia);
        }
      }
      const pts = [{ lat: Number(originPoint.lat), lon: Number(originPoint.lon ?? originPoint.lng) }, ...vias, { lat: firstStop.lat, lon: firstStop.lng }];
      const _mode = String(firstStop.delivery?.transport_mode || 'driving');
      // OWNER REPORT (Dec 1 2026): "the manual re-optimize caused the straight
      // lines and the route deviation corrected it". When HERE answered empty or
      // threw for the current leg, this branch encoded origin -> via -> stop as a
      // straight line and WROTE it over the good road leg, until the deviation
      // monitor redrew it. A straight line is never a leg worth persisting:
      //   1. retry once WITHOUT the live-GPS via (a via sitting on or near the
      //      route collapses the call),
      //   2. still nothing -> keep the stored leg (no patch) and say why.
      const _hereLeg = async (legPts, tag) => {
        try {
          const res = await getMultiStopRouteByProvider(legPts, _mode, {
            provider: _provider,
            polylineApiKey: _polyKey,
            hereApiKey,
            driverId,
            userName,
            logPurpose: `Current leg (${source})${tag}`,
          });
          // usedFallbackPolyline means HERE gave no geometry and the helper drew a
          // crow-flies line itself; that is not a usable provider section.
          if (res?.usedFallbackPolyline) return { sec: null, why: `${tag || 'first try'}: HERE returned no section (straight stub discarded)` };
          // OWNER REPORT (Dec 4 2026): "the current leg only drew from my home to
          // the first deviation point, and from that deviation point to the
          // Hamptons pickup there is no polyline". The chain is
          // origin -> deviation vias -> (live GPS) -> stop, and the provider
          // answers ONE SECTION PER HOP. Keeping sections[0] alone therefore
          // stored only the first hop: origin -> first deviation point. Merge
          // every section so the drawn leg runs the whole chain and reaches the
          // stop; the LAST section still drives the distance/duration because it
          // is the hop that remains to be driven.
          const _secs = (Array.isArray(res?.sections) ? res.sections : [])
            .slice(0, Math.max(1, legPts.length - 1))
            .filter((sec) => sec && sec.encoded_polyline);
          if (_secs.length === 0) return { sec: null, why: `${tag || 'first try'}: empty section` };
          let merged = _secs.length > 1
            ? _secs.reduce((acc, sec) => mergeGooglePolylines(acc, sec.encoded_polyline), null)
            : _secs[0].encoded_polyline;
          const last = _secs[_secs.length - 1];
          // A chain that still stops short of the stop (a dropped final hop) is
          // closed with a short straight tail rather than stored half-drawn.
          const _target = legPts[legPts.length - 1];
          if (merged && _target && !legEndsAtStop(merged, Number(_target.lat), Number(_target.lon))) {
            try {
              const _hp = decodeGooglePolyline(merged);
              const _tail = _hp[_hp.length - 1];
              if (_tail) {
                merged = encodeGooglePolyline([..._hp, [Number(_target.lat), Number(_target.lon)]]);
                console.warn(`[FullRepolyline] ${source} — current leg stopped short of its stop after merging ${_secs.length} section(s); closed with a straight tail`);
              }
            } catch (_) { /* leave as returned */ }
          }
          if (!merged) return { sec: null, why: `${tag || 'first try'}: sections did not merge` };
          return {
            sec: {
              encoded_polyline: merged,
              estimated_distance_km: last?.estimated_distance_km,
              estimated_duration_minutes: last?.estimated_duration_minutes,
            },
            why: null,
            sections: _secs.length,
          };
        } catch (e) {
          return { sec: null, why: `${tag || 'first try'}: ${e?.name || 'Error'} ${String(e?.message || e).slice(0, 80)}` };
        }
      };
      let _try = await _hereLeg(pts, '');
      let sec = _try.sec;
      const _whys = [];
      if (_try.why) _whys.push(_try.why);
      if (!sec && vias.length > 0) {
        const noViaPts = [pts[0], pts[pts.length - 1]];
        _try = await _hereLeg(noViaPts, ' (retry, no vias)');
        sec = _try.sec;
        if (_try.why) _whys.push(_try.why);
      }
      const encoded = sec?.encoded_polyline || null;
      if (encoded) {
        patches.set(firstStop.delivery.id, _legPatch(firstStop.delivery, {
          estimatedDistanceKm: sec.estimated_distance_km,
          estimatedDurationMinutes: sec.estimated_duration_minutes,
          transportMode: _mode,
        }, encoded));
      } else {
        _keptStoredCount += 1;
        console.warn(`[FullRepolyline] ${source} — current leg for ${String(firstStop.delivery?.id || '').slice(0, 8)} could not be drawn on roads (${_whys.join(' | ') || 'no reason'}); KEEPING the stored leg instead of a straight line`);
      }
    } else {
      console.warn(`[FullRepolyline] ${source} — no usable origin (${_originPick.source}); keeping the stored current leg for ${String(firstStop.delivery?.id || '').slice(0, 8)}`);
    }

    // ── Remaining legs: every other active stop in stop_order, chained from the
    //    stop before it (the first one chains from the current stop itself) ─────
    const rest = chain.slice(1);
    if (rest.length > 0) {
      const { legs } = await buildSequentialLegs({
        stops: rest.map((c) => ({
          id: c.delivery.id,
          lat: c.lat,
          lng: c.lng,
          stopOrder: Number(c.delivery.stop_order) || 0,
          transportMode: c.delivery.transport_mode || 'driving',
        })),
        origin: { lat: firstStop.lat, lon: firstStop.lng },
        hereApiKey,
        polylineProvider: _provider,
        polylineApiKey: _polyKey,
        driverId,
        userName,
        source,
      });

      for (let ci = 0; ci < rest.length; ci += 1) {
        const { delivery, lat, lng } = rest[ci];
        const seg = legs.get(delivery.id) || null;
        let encoded = seg?.encodedPolyline || null;
        if (!encoded) {
          // Same rule as the current leg: never persist a crow-flies line over a
          // leg that already exists. A stop that has NO stored leg at all still
          // gets the straight stub so it is not left blank.
          if (delivery.encoded_polyline) {
            _keptStoredCount += 1;
            console.warn(`[FullRepolyline] ${source} — stop ${String(delivery.id || '').slice(0, 8)} (#${delivery.stop_order}) had no provider section; KEEPING its stored leg instead of a straight line`);
            continue;
          }
          const prev = ci > 0 ? rest[ci - 1] : firstStop;
          const pLat = Number(prev.lat);
          const pLng = Number(prev.lng);
          if ([pLat, pLng, Number(lat), Number(lng)].every(Number.isFinite)) {
            encoded = encodeGooglePolyline([[pLat, pLng], [Number(lat), Number(lng)]]);
            _fallbackCount += 1;
          }
        }
        if (!encoded) continue;
        patches.set(delivery.id, _legPatch(delivery, seg, encoded));
      }
    }

    out.legs = patches.size;
    if (_fallbackCount > 0) {
      console.warn(`[FullRepolyline] ${source} — ${_fallbackCount} leg(s) had no provider section and no stored leg, so they were drawn straight from their real predecessor`);
    }
    if (_keptStoredCount > 0) {
      console.warn(`[FullRepolyline] ${source} — ${_keptStoredCount} leg(s) had no provider section; their stored road legs were kept (no straight lines written)`);
    }
    console.log(`[FullRepolyline] ${source} — ${out.legs}/${chain.length} active stop leg(s) redrawn from origin ${originPoint ? `${Number(originPoint.lat).toFixed(5)},${Number(originPoint.lon ?? originPoint.lng).toFixed(5)} (${_originPick.source})` : 'none — stored current leg kept'}${liveVia ? ' with live GPS as a via' : ''}`);

  } catch (err) {
    console.warn(`[FullRepolyline] ${source} — full active-set repolyline failed:`, err?.message || err);
  }

  return out;
}
