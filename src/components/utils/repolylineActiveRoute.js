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

import { pickDeviationVias } from '@/components/utils/deviationViaPicker';
import { edmontonTodayKey } from '@/components/utils/albertaTime';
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
  deliveryDate = null,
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

  // OWNER REPORT (Dec 22 2026, 11:18): "everything else from stop 8 onward failed
  // to generate". The chain below used to DROP every stop whose coordinates did
  // not resolve and say nothing, so when a patient/store record was missing from
  // the local cache the pass quietly redrew a couple of legs and left the rest of
  // the route blank (the map then paints its straight fallback). getDeliveryCoords
  // returns null for a patient stop with an unknown patient on purpose (w30 — it
  // must never re-address the stop to its store), so the fallback is the record's
  // OWN coordinates when it carries them, never the store's.
  const coordsOf = (d) => {
    try {
      const c = getDeliveryCoords(d, patientMap, storeMap);
      if (c && Number.isFinite(Number(c.lat))) return { lat: Number(c.lat), lng: Number(c.lng ?? c.lon) };
    } catch (_) { /* fall through to the record's own coords */ }
    const lat = Number(d?.latitude ?? d?.lat);
    const lng = Number(d?.longitude ?? d?.lng);
    if (Number.isFinite(lat) && Number.isFinite(lng) && lat !== 0 && lng !== 0) return { lat, lng };
    return null;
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
  // OWNER RULE (Dec 18 2026): "when optimizing or poly lining routes that are on
  // future dates it should ignore the driver's location when poly lining the
  // first leg." The live fix only ever describes TODAY: on a future-dated route
  // it was being pushed into the first leg as a via point, so tomorrow's (or next
  // week's) opening leg bent through wherever the driver happened to be standing.
  // Same rule the engine already applies to its own via (Oct 1 2026: live GPS only
  // belongs on today's route). The date comes from the caller, or from the rows
  // themselves when the caller does not pass one.
  const _routeDate = String(deliveryDate || merged.find((d) => d?.delivery_date)?.delivery_date || '').slice(0, 10);
  const _routeIsToday = !_routeDate || _routeDate === edmontonTodayKey();
  // OWNER RULE (Dec 28 2026): "For future dates there is no last stop... We're
  // only drawing poly lines from stop one through to the last stop." Home is not
  // where a future day starts from, so it must not anchor the opening leg.
  const _originIsFuture = !!_routeDate && _routeDate > edmontonTodayKey();
  let liveVia = null;
  if (_routeIsToday) {
    if (currentLocation && Number.isFinite(Number(currentLocation.lat))) {
      liveVia = { lat: Number(currentLocation.lat), lon: Number(currentLocation.lng ?? currentLocation.lon) };
    } else {
      const lat = Number(driverRec?.current_latitude);
      const lng = Number(driverRec?.current_longitude);
      if (Number.isFinite(lat) && Number.isFinite(lng) && lat !== 0 && lng !== 0) liveVia = { lat, lon: lng };
    }
  } else if (currentLocation || driverRec?.current_latitude != null) {
    console.log(`[FullRepolyline] ${source} — ${_routeDate} is not today, the driver's live location is ignored for the first leg`);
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
  // Unresolvable stops are NAMED, never silently dropped (owner report Dec 22 2026).
  const _unresolved = [];
  const chain = active
    .filter((d) => !_isPendingStatus(d))
    .map((d) => {
      const c = coordsOf(d);
      if (!c) { _unresolved.push(d); return null; }
      return { delivery: d, lat: Number(c.lat), lng: Number(c.lon ?? c.lng) };
    })
    .filter(Boolean);
  out.unresolved = _unresolved.map((d) => String(d?.id));
  if (_unresolved.length > 0) {
    console.warn(`[FullRepolyline] ${source} — ${_unresolved.length} active stop(s) have NO resolvable coordinates (missing patient/store record in the local cache) and cannot be chained: ${_unresolved.map((d) => `#${d?.stop_order ?? '?'} (${String(d?.id || '').slice(0, 8)})`).join(', ')} — their stored legs are kept, nothing is cleared`);
  }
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
    homePosition: _originIsFuture ? null : homePosition,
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

    // ── ONE CHAINED REQUEST FOR THE WHOLE ACTIVE SET (owner cost rule, Dec 4 2026)
    // "Hitting almost 300 Google API hits every day is way too much and it's
    // because every time the road optimizer runs it hits the API three times."
    // Two of those three were here: one request for the current leg and a second
    // for the remaining legs, both drawing the same road the engine had already
    // asked for. They are now ONE request:
    //   origin -> the current stop's deviation vias -> live GPS -> every active
    //   stop in stop_order.
    // The provider answers ONE SECTION PER HOP, so each stop's leg is the
    // section(s) leading into it (the current leg is every hop from the origin up
    // to the first stop, merged). A route that mixes transport modes still needs
    // one request per mode group, because a provider takes a single mode per
    // call; that is the only case where this costs more than one call.
    const _modeOf = (c) => {
      const m = String(c?.delivery?.transport_mode || 'driving').toLowerCase();
      return ['driving', 'cycling', 'pedestrian'].includes(m) ? m : 'driving';
    };
    // ── CYCLING MARKER IDENTITY (owner report Dec 4 2026) ──────────────────
    // "it's ignoring cycling marker loop." The flag is not a safe signal on its
    // own: a lighter local delivery record can arrive without is_cycling_marker,
    // so the marker's own note counts too (same rule as the two sequencing
    // engines).
    const _noteOf = (d) => String(d?.delivery_notes || '').toLowerCase();
    const _isCyclingMarker = (d) => d?.is_cycling_marker === true
      || /cycling\s+route\s+(start|end)/.test(_noteOf(d));
    const _kmBetween = (a, b) => {
      const dLat = (Number(b.lat) - Number(a.lat)) * 111.32;
      const dLon = (Number(b.lon ?? b.lng) - Number(a.lon ?? a.lng)) * 111.32 * Math.max(Math.cos(((Number(a.lat) + Number(b.lat)) / 2) * Math.PI / 180), 0.01);
      return Math.hypot(dLat, dLon);
    };

    // Remaining legs fallback: used only when the single chain could not answer
    // (or when there is no usable origin at all), so a provider failure still
    // leaves the rest of the route drawn instead of blank.
    const _drawRest = async (rest, origin) => {
      if (rest.length === 0) return;
      const { legs } = await buildSequentialLegs({
        stops: rest.map((c) => ({
          id: c.delivery.id,
          lat: c.lat,
          lng: c.lng,
          stopOrder: Number(c.delivery.stop_order) || 0,
          transportMode: c.delivery.transport_mode || 'driving',
        })),
        origin: { lat: Number(origin.lat), lon: Number(origin.lon ?? origin.lng) },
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
          const prev = ci > 0 ? rest[ci - 1] : origin;
          const pLat = Number(prev.lat);
          const pLng = Number(prev.lng ?? prev.lon);
          if ([pLat, pLng, Number(lat), Number(lng)].every(Number.isFinite)) {
            encoded = encodeGooglePolyline([[pLat, pLng], [Number(lat), Number(lng)]]);
            _fallbackCount += 1;
          }
        }
        if (!encoded) continue;
        patches.set(delivery.id, _legPatch(delivery, seg, encoded));
      }
    };

    // A future date has no last stop, so the first stop must not keep a stale
    // inbound leg from an earlier run (that is the leg that appeared to leave
    // from home, or from wherever the driver was parked when it was drawn).
    if (_originIsFuture && firstStop?.delivery?.id && firstStop.delivery.encoded_polyline) {
      patches.set(firstStop.delivery.id, {
        encoded_polyline: null,
        polyline_from_order: null,
        estimated_distance_km: null,
        estimated_duration_minutes: null,
      });
      console.log(`[FullRepolyline] ${source} — ${_routeDate} is a future date: cleared the inbound leg on the first stop (#${firstStop.delivery.stop_order ?? '?'}), the chain starts there`);
    }

    if (!originPoint) {
      console.warn(`[FullRepolyline] ${source} — no usable origin (${_originPick.source}); keeping the stored current leg for ${String(firstStop.delivery?.id || '').slice(0, 8)}`);
      await _drawRest(chain.slice(1), { lat: firstStop.lat, lon: firstStop.lng });
    } else {
      // Deviation vias of the CURRENT stop only, then the live position as a via.
      const vias = [];
      const rawDev = Array.isArray(firstStop.delivery?.deviation_waypoints) ? firstStop.delivery.deviation_waypoints : [];
      const _validDev = [];
      rawDev.forEach((v) => {
        const vLat = Number(v?.lat);
        const vLon = Number(v?.lng ?? v?.lon);
        if (Number.isFinite(vLat) && Number.isFinite(vLon)) _validDev.push({ lat: vLat, lon: vLon });
      });
      // OWNER REPORT (Dec 15 2026): one detour recorded as several fixes close
      // together collapses to ONE via, so the current leg bends through the
      // detour once instead of carrying four near-identical routing points.
      vias.push(...pickDeviationVias(_validDev));
      // OWNER RULE (Dec 2 2026): the live location only belongs in the chain when
      // it is genuinely between the two ends. Sitting on the origin or on the
      // next stop makes the provider collapse the leg, which is how the current
      // leg kept coming back as a stub.
      if (liveVia) {
        const _viaOriginKm = _kmBetween(originPoint, liveVia);
        const _viaStopKm = _kmBetween(firstStop, liveVia);
        if (_viaOriginKm <= 0.1 || _viaStopKm <= 0.1) {
          console.warn(`[FullRepolyline] ${source} — live GPS sits ${(_viaOriginKm * 1000).toFixed(0)}m from the origin / ${(_viaStopKm * 1000).toFixed(0)}m from the next stop — ignored for this leg (owner Dec 2)`);
        } else {
          vias.push(liveVia);
        }
      }

      const _chainPts = (viaList) => {
        const list = [{ lat: Number(originPoint.lat), lon: Number(originPoint.lon ?? originPoint.lng) }, ...viaList];
        const idx = [];
        chain.forEach((c) => { list.push({ lat: Number(c.lat), lon: Number(c.lng) }); idx.push(list.length - 1); });
        return { list, idx };
      };

      // ── TWO PASSES, ALWAYS: ONE DRIVE OVER EVERYTHING, THEN THE RIDE (w58) ──
      // OWNER SPEC (Dec 4 2026): "we could potentially cut down the API calls for
      // the polyline generation by one when there's a cycling route active by
      // poly lining everything on the first pass as driving and then a second
      // pass just for the cycling loop from the cycling start or the last
      // finished cycling stop to the cycling end marker... even if the driver's
      // on their way to the cycling start marker we've already got that initial
      // current leg with that initial pass for all the driving stops."
      //
      // So the shape is fixed instead of derived from the stop flags:
      //   PASS 1 — the WHOLE chain as one DRIVE: origin, deviations, live GPS,
      //            every active stop in stop_order. One provider request.
      //   PASS 2 — only when a loop is on the route: the loop span as one RIDE,
      //            from the loop entry (the cycling start marker, or the point the
      //            chain already stands on when that marker is finished) through
      //            the cycling end marker. Its sections overwrite the drive's for
      //            those hops, so the loop draws on bike routing and everything
      //            else keeps the road line.
      // A route without a loop is one request, a loop route is two, and the
      // pre-loop shape (drive to the start marker, ride, drive on) is two as
      // well because the first pass already carried the drive-in. If the ride
      // ever fails, the loop keeps the road line instead of going blank.
      const _callChain = async (pts, mode, tag) => {
        try {
          const res = await getMultiStopRouteByProvider(pts, mode, {
            provider: _provider,
            polylineApiKey: _polyKey,
            hereApiKey,
            driverId,
            userName,
            logPurpose: `Full active set (${source})${tag || ''} — ${pts.length} points`,
          });
          // usedFallbackPolyline means the helper drew a crow-flies line itself;
          // that is not a usable provider section.
          if (res?.usedFallbackPolyline) {
            console.warn(`[FullRepolyline] ${source}${tag || ''}: no provider section (straight stub discarded)`);
            return null;
          }
          return Array.isArray(res?.sections) ? res.sections : null;
        } catch (e) {
          console.warn(`[FullRepolyline] ${source}${tag || ''} failed: ${e?.name || 'Error'} ${String(e?.message || e).slice(0, 80)}`);
          return null;
        }
      };

      // One hop = one consecutive point pair; the hop belongs to the stop it leads into.
      const _runChain = async (viaList, tag) => {
        const { list, idx } = _chainPts(viaList);
        const nHops = list.length - 1;
        const sectionByHop = new Array(nHops).fill(null);

        // PASS 1 — every hop drawn as a drive.
        const driveSecs = await _callChain(list, 'driving', `${tag || ''} — drive`);
        if (driveSecs) {
          for (let k = 0; k < nHops; k += 1) sectionByHop[k] = driveSecs[k] || null;
        }

        // PASS 2 — the loop span redrawn as a ride.
        const _loopEndIdx = chain.findIndex((c) => _isCyclingMarker(c.delivery) && _noteOf(c.delivery).includes('end'));
        const _loopStartIdx = chain.findIndex((c) => _isCyclingMarker(c.delivery) && _noteOf(c.delivery).includes('start'));
        const _loopSpan = (() => {
          if (_loopEndIdx < 0) return null;
          // The ride starts at the cycling start marker itself when it is still on
          // the route, otherwise at the point the chain already stands on.
          const firstLoopIdx = _loopStartIdx >= 0 ? _loopStartIdx + 1 : 0;
          if (firstLoopIdx > _loopEndIdx) return null;
          const firstHop = idx[firstLoopIdx] - 1;
          const lastHop = idx[_loopEndIdx] - 1;
          if (firstHop < 0 || lastHop < firstHop) return null;
          return { firstHop, lastHop, pts: list.slice(firstHop, lastHop + 2) };
        })();
        if (_loopSpan) {
          const rideSecs = await _callChain(_loopSpan.pts, 'cycling', `${tag || ''} — ride`);
          if (rideSecs) {
            for (let k = 0; k <= _loopSpan.lastHop - _loopSpan.firstHop; k += 1) {
              const sec = rideSecs[k];
              if (sec?.encoded_polyline) sectionByHop[_loopSpan.firstHop + k] = sec;
            }
          } else {
            console.warn(`[FullRepolyline] ${source}${tag || ''} — ride pass returned nothing; the loop keeps the road line from the drive pass`);
          }
        }
        return { sectionByHop, idx };
      };

      let { sectionByHop, idx } = await _runChain(vias, '');
      // A via sitting on or near the road can collapse the whole chain, so one
      // retry without the vias keeps the old current-leg behaviour.
      const _firstStopHasLeg = (() => {
        for (let j = 0; j < idx[0]; j += 1) if (sectionByHop[j]?.encoded_polyline) return true;
        return false;
      })();
      if (!_firstStopHasLeg && vias.length > 0) {
        const retry = await _runChain([], ' (retry, no vias)');
        sectionByHop = retry.sectionByHop;
        idx = retry.idx;
      }

      // Each stop's leg = the section(s) leading into it.
      let _restDrawn = false;
      chain.forEach((c, i) => {
        const startHop = i === 0 ? 0 : idx[i - 1];
        const endHop = idx[i] - 1;
        const secs = [];
        for (let j = startHop; j <= endHop; j += 1) {
          if (sectionByHop[j]?.encoded_polyline) secs.push(sectionByHop[j]);
        }
        const last = secs[secs.length - 1] || null;
        let encoded = secs.length > 1
          ? secs.reduce((acc, sec) => mergeGooglePolylines(acc, sec.encoded_polyline), null)
          : (secs[0]?.encoded_polyline || null);
        // A leg that stops short of its stop (a dropped final hop) is closed with
        // a short straight tail rather than stored half-drawn.
        if (encoded && !legEndsAtStop(encoded, Number(c.lat), Number(c.lng))) {
          try {
            const _hp = decodeGooglePolyline(encoded);
            const _tail = _hp[_hp.length - 1];
            if (_tail) {
              encoded = encodeGooglePolyline([..._hp, [Number(c.lat), Number(c.lng)]]);
              console.warn(`[FullRepolyline] ${source} — leg into stop ${c.delivery?.stop_order ?? ''} stopped short after merging ${secs.length} section(s); closed with a straight tail`);
            }
          } catch (_) { /* leave as returned */ }
        }
        if (encoded) {
          // transportMode stays the STOP's own value: a polyline pass never
          // rewrites a stop's transport_mode (standing rule).
          patches.set(c.delivery.id, _legPatch(c.delivery, {
            estimatedDistanceKm: last?.estimated_distance_km,
            estimatedDurationMinutes: last?.estimated_duration_minutes,
            transportMode: _modeOf(c),
          }, encoded));
          return;
        }
        // No geometry for this stop: keep a stored leg, and only fall back to a
        // straight stub (or the sequential builder) when there is nothing stored.
        if (c.delivery.encoded_polyline) {
          _keptStoredCount += 1;
          console.warn(`[FullRepolyline] ${source} — stop ${String(c.delivery?.id || '').slice(0, 8)} (#${c.delivery?.stop_order}) had no provider section; KEEPING its stored leg instead of a straight line`);
          return;
        }
        const prev = i > 0 ? chain[i - 1] : null;
        if (prev && [prev.lat, prev.lng, c.lat, c.lng].every(Number.isFinite)) {
          patches.set(c.delivery.id, _legPatch(c.delivery, null, encodeGooglePolyline([[Number(prev.lat), Number(prev.lng)], [Number(c.lat), Number(c.lng)]])));
          _fallbackCount += 1;
        } else if (i === 0) {
          // The current leg never gets a straight stub (it would paint over a
          // real road leg); the sequential builder draws the rest instead.
          _restDrawn = true;
        }
      });

      // If the current leg could not be drawn at all, make sure the remaining
      // stops still get their legs from the sequential builder.
      if (_restDrawn && chain.length > 1) {
        await _drawRest(chain.slice(1), { lat: firstStop.lat, lon: firstStop.lng });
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
