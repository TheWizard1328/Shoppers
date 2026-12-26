import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { MapContainer, Polyline, CircleMarker, Tooltip, useMap } from 'react-leaflet';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Loader2, PlayCircle, Route as RouteIcon, AlertCircle, RefreshCw, ShieldCheck } from 'lucide-react';
import 'leaflet/dist/leaflet.css';
import '@/components/utils/leafletPatch';

import { base44 } from '@/api/base44Client';
import { getEffectiveUser } from '@/components/utils/auth';
import { isAppOwner } from '@/components/utils/userRoles';
import { useAppData } from '@/components/utils/AppDataContext';
import { getDeliveryCoords } from '@/components/utils/clientRouteEngine';
import { decodePolyline } from '@/components/utils/routePolylineManager';
import { CachedTileLayer } from '@/components/utils/hereTileCache';
import { getActiveHereApiKey } from '@/functions/getActiveHereApiKey';
import { toValidRecordIds } from '@/components/utils/recordIdUtils';
import { edmontonTodayKey } from '@/components/utils/albertaTime';
import { useCompanyStoreScope, filterDeliveriesByCompanyScope } from '@/components/utils/companyScope';
import { useGlobalFilters } from '@/components/utils/globalFilters';
import {
  buildReplayStops,
  actualOrder,
  simulateDay,
  drivenLegs,
  drivenKm,
  driversWithRoutes,
  parseHHMM,
  minutesToHHMM
} from '@/components/simulator/routeReplay';

/**
 * Route Simulator — App Owner only.
 *
 * OWNER SPEC (Dec 25 2026): "pick a past day and driver, load that day's real
 * stops, replay them through the optimizer on a virtual clock, and show the order
 * and ETAs it produces beside what actually happened", with the one change
 * "instead of using the encoded polylines we will try to use the encoded
 * breadcrumb polylines" — so the map is the trail the driver actually drove,
 * decoded from DeliveryBreadcrumbs.encoded_polyline, never the planned line.
 *
 * READ ONLY. It reads deliveries, breadcrumbs, patients and stores, runs the
 * REAL shared ordering pipeline in memory, and writes nothing: no stop_order
 * change, no polyline regeneration, no HERE findsequence2 call. A replay can
 * never disturb a live route.
 */

const yesterdayKey = () => {
  const today = edmontonTodayKey();
  const d = new Date(`${today}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
};

const STATUS_COLOURS = {
  completed: '#16a34a',
  failed: '#dc2626',
  cancelled: '#64748b',
  in_transit: '#2563eb',
  en_route: '#2563eb',
  pending: '#eab308'
};

const statusColour = (status) => STATUS_COLOURS[String(status || '').toLowerCase()] || '#94a3b8';

const FitToPoints = ({ points }) => {
  const map = useMap();
  const lastKey = useRef('');
  useEffect(() => {
    if (!map || !Array.isArray(points) || points.length === 0) return;
    const first = points[0];
    const lat = Number(Array.isArray(first) ? first[0] : first?.lat);
    const lng = Number(Array.isArray(first) ? first[1] : first?.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
    const key = `${points.length}:${lat.toFixed(4)}:${lng.toFixed(4)}`;
    if (lastKey.current === key) return;
    lastKey.current = key;
    try { map.fitBounds(points, { padding: [24, 24] }); } catch {/* one bad point is not fatal */}
  }, [map, points]);
  return null;
};

const Tile = () => {
  const [apiKey, setApiKey] = useState(null);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const res = await getActiveHereApiKey({}).catch(() => null);
      if (!cancelled && res?.data?.apiKey) setApiKey(res.data.apiKey);
    })();
    return () => { cancelled = true; };
  }, []);
  if (!apiKey) return null;
  return (
    <CachedTileLayer
      url={`https://maps.hereapi.com/v3/base/mc/{z}/{x}/{y}/png?style=explore.day&size=512&apiKey=${apiKey}`}
      attribution='&copy; <a href="https://www.here.com/">HERE</a>'
      tileSize={512}
      zoomOffset={-1}
      maxNativeZoom={20}
    />
  );
};

export default function RouteSimulator() {
  const { appUsers = [], stores = [] } = useAppData();
  // The picker follows the sidebar pick: same city, same company as every other
  // page, so the simulator can never offer a driver who drove nothing in view.
  const { selectedCityId } = useGlobalFilters();
  const { companyIds, storeIds } = useCompanyStoreScope();
  const [currentUser, setCurrentUser] = useState(null);
  const [authChecked, setAuthChecked] = useState(false);

  const [driverId, setDriverId] = useState(null);
  const [date, setDate] = useState(yesterdayKey);
  const [clock, setClock] = useState('08:00');
  const [showPlanned, setShowPlanned] = useState(false);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [deliveries, setDeliveries] = useState([]);
  const [breadcrumbs, setBreadcrumbs] = useState([]);
  const [patientMap, setPatientMap] = useState(new Map());
  const [storeMap, setStoreMap] = useState(new Map());
  const [loadedKey, setLoadedKey] = useState('');
  const [roster, setRoster] = useState([]);
  const [rosterLoading, setRosterLoading] = useState(false);
  const [rosterError, setRosterError] = useState(null);

  useEffect(() => {
    (async () => {
      try { setCurrentUser(await getEffectiveUser()); } catch {/* access card below */}
      finally { setAuthChecked(true); }
    })();
  }, []);

  const canUse = isAppOwner(currentUser);

  // The selected city's stores. An empty set means the pick is not resolvable yet
  // (stores still loading), so the city filter is not applied rather than
  // blanking the list for a frame.
  const cityStoreIds = useMemo(() => {
    if (!selectedCityId) return null;
    const set = new Set(
      (Array.isArray(stores) ? stores : [])
        .filter((s) => s && String(s.city_id || '') === String(selectedCityId))
        .map((s) => String(s.id))
    );
    return set.size ? set : null;
  }, [selectedCityId, stores]);

  // Stable keys: the context hands over fresh arrays on every data refresh, and
  // depending on those identities would re-read the day's deliveries each time.
  const cityKey = useMemo(() => (cityStoreIds ? [...cityStoreIds].sort().join(',') : ''), [cityStoreIds]);
  const companyKey = useMemo(() => (companyIds ? [...companyIds].sort().join(',') : ''), [companyIds]);
  const storeKey = useMemo(() => (storeIds ? [...storeIds].sort().join(',') : ''), [storeIds]);

  const accountNameById = useMemo(() => {
    const m = new Map();
    for (const u of Array.isArray(appUsers) ? appUsers : []) {
      if (!u) continue;
      const name = u.user_name || u.full_name;
      if (!name) continue;
      for (const key of [u.id, u.user_id, u.appUserId]) {
        if (key) m.set(String(key), name);
      }
    }
    return m;
  }, [appUsers]);

  // WHO HAD A ROUTE: only drivers with at least one stop on this date, in this
  // city, in this company.
  useEffect(() => {
    if (!canUse || !date) return undefined;
    let cancelled = false;
    const run = async () => {
      setRosterLoading(true);
      setRosterError(null);
      try {
        const query = { delivery_date: date };
        const companyList = companyIds ? [...companyIds] : [];
        if (companyList.length) query.company_id = { $in: companyList };
        else if (cityStoreIds) query.store_id = { $in: [...cityStoreIds] };
        let rows = await base44.entities.Delivery.filter(query, 'driver_name', 1000).catch(() => null);
        if (!rows) rows = await base44.entities.Delivery.filter(query, 'driver_name', 500).catch(() => []);
        const scoped = filterDeliveriesByCompanyScope(
          Array.isArray(rows) ? rows : [],
          storeIds || null,
          companyIds || null
        );
        if (cancelled) return;
        setRoster(driversWithRoutes(scoped, { cityStoreIds }));
      } catch (err) {
        if (!cancelled) {
          setRosterError(String(err?.message || err));
          setRoster([]);
        }
      } finally {
        if (!cancelled) setRosterLoading(false);
      }
    };
    run();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canUse, date, cityKey, companyKey, storeKey]);

  const driverOptions = useMemo(
    () => roster.map((d) => ({
      id: d.id,
      name: accountNameById.get(String(d.id)) || d.name,
      stops: d.stops
    })),
    [roster, accountNameById]
  );

  const load = useCallback(async () => {
    if (!driverId || !date) return;
    setLoading(true);
    setError(null);
    try {
      const [dels, crumbs] = await Promise.all([
        base44.entities.Delivery.filter({ driver_id: driverId, delivery_date: date }, 'stop_order', 300),
        base44.entities.DeliveryBreadcrumbs.filter({ driver_id: driverId, delivery_date: date }, 'stop_order', 300).catch(() => [])
      ]);
      const rows = Array.isArray(dels) ? dels : [];
      const patientIds = [...new Set(rows.map((d) => d.patient_id).filter(Boolean))];
      const storeIds = [...new Set(rows.map((d) => d.store_id).filter(Boolean))];
      const [pats, strs] = await Promise.all([
        patientIds.length ? base44.entities.Patient.filter({ id: { $in: toValidRecordIds(patientIds) } }, 'id', 500).catch(() => []) : Promise.resolve([]),
        storeIds.length ? base44.entities.Store.filter({ id: { $in: storeIds } }, 'id', 500).catch(() => []) : Promise.resolve([])
      ]);
      setDeliveries(rows);
      setBreadcrumbs(Array.isArray(crumbs) ? crumbs : []);
      setPatientMap(new Map((pats || []).map((p) => [p.id, p])));
      setStoreMap(new Map((strs || []).map((s) => [s.id, s])));
      setLoadedKey(`${driverId}|${date}`);
    } catch (err) {
      setError(String(err?.message || err));
      setDeliveries([]);
      setBreadcrumbs([]);
    } finally {
      setLoading(false);
    }
  }, [driverId, date]);

  useEffect(() => {
    if (!canUse || !driverId || !date) return;
    if (loadedKey === `${driverId}|${date}`) return;
    load();
  }, [canUse, driverId, date, loadedKey, load]);

  // Keep the pick inside the roster: if the chosen driver drove nothing on this
  // date/city/company, fall to the first driver who did.
  useEffect(() => {
    if (rosterLoading) return;
    const stillThere = driverOptions.some((d) => String(d.id) === String(driverId));
    if (!stillThere) setDriverId(driverOptions.length ? driverOptions[0].id : null);
  }, [driverId, driverOptions, rosterLoading]);

  // OWNER SPEC: replay on the day's OWN clock. When a day loads, start the
  // virtual clock at the first stop the driver actually reached, else at the
  // earliest window that day, so the replay is not sitting in a car park waiting
  // for a 13:30 window to open. Only fills on a fresh day, never over a time the
  // owner has typed himself.
  useEffect(() => {
    if (!loadedKey) return;
    const actualTimes = deliveries
      .map((d) => String(d.actual_delivery_time || ''))
      .map((v) => (v.includes('T') ? v.slice(11, 16) : v))
      .filter((v) => parseHHMM(v) !== null)
      .sort();
    const windowStarts = deliveries
      .map((d) => d.delivery_time_start)
      .filter((v) => parseHHMM(v) !== null)
      .sort();
    const first = actualTimes[0] || windowStarts[0];
    if (first) setClock(first);
  }, [loadedKey, deliveries]);

  const stops = useMemo(
    () => buildReplayStops(deliveries, { resolveCoords: getDeliveryCoords, patientMap, storeMap }),
    [deliveries, patientMap, storeMap]
  );
  const actual = useMemo(() => actualOrder(stops), [stops]);

  const origin = useMemo(() => {
    const first = actual.find((s) => s.storeId) || actual[0];
    const store = first ? storeMap.get(first.storeId) : null;
    const lat = Number(store?.latitude);
    const lng = Number(store?.longitude);
    if (Number.isFinite(lat) && Number.isFinite(lng) && lat !== 0 && lng !== 0) return { lat, lng };
    return null;
  }, [actual, storeMap]);

  const sim = useMemo(
    () => simulateDay(stops, { nowMinutes: parseHHMM(clock), origin }),
    [stops, clock, origin]
  );

  const legs = useMemo(() => drivenLegs(breadcrumbs, decodePolyline), [breadcrumbs]);
  const masterTrail = useMemo(() => legs.filter((l) => l.isMaster), [legs]);
  const stopLegs = useMemo(() => legs.filter((l) => !l.isMaster), [legs]);
  const realDrivenKm = useMemo(() => drivenKm(legs), [legs]);

  const statusByDeliveryId = useMemo(() => {
    const m = new Map();
    for (const d of deliveries) m.set(d.id, d.status);
    return m;
  }, [deliveries]);

  const actualById = useMemo(() => {
    const m = new Map();
    for (const s of actual) m.set(s.id, s);
    return m;
  }, [actual]);

  const orderChanges = useMemo(() => {
    let changed = 0;
    for (const s of sim.order) {
      const a = actualById.get(s.id);
      if (a && a.actualIndex !== s.simIndex) changed += 1;
    }
    return changed;
  }, [sim.order, actualById]);

  const lastActual = useMemo(() => {
    const times = actual.map((s) => s.actualMinutes).filter((m) => Number.isFinite(m));
    return times.length ? Math.max(...times) : null;
  }, [actual]);

  // Map points are always [lat, lng] pairs of real numbers: drivenLegs normalises
  // the decoded trail, and stops are checked, so the map can never be centred on
  // an undefined coordinate.
  const mapPoints = useMemo(() => {
    const pts = [];
    for (const leg of legs) for (const p of leg.points) pts.push([p[0], p[1]]);
    for (const s of sim.order) {
      const lat = Number(s.lat);
      const lng = Number(s.lng);
      if (Number.isFinite(lat) && Number.isFinite(lng)) pts.push([lat, lng]);
    }
    return pts;
  }, [legs, sim.order]);

  const plannedTrails = useMemo(() => {
    if (!showPlanned) return [];
    return deliveries
      .map((d) => {
        const pts = (decodePolyline(d.encoded_polyline) || [])
          .map((p) => [Number(p?.lat), Number(p?.lng)])
          .filter(([lat, lng]) => Number.isFinite(lat) && Number.isFinite(lng));
        return { id: d.id, points: pts };
      })
      .filter((t) => t.points.length >= 2);
  }, [showPlanned, deliveries]);

  if (!authChecked) {
    return (
      <div className="flex items-center justify-center min-h-[60vh]">
        <Loader2 className="w-6 h-6 animate-spin text-soft" />
      </div>
    );
  }

  if (!canUse) {
    return (
      <div className="p-6 max-w-2xl mx-auto">
        <Card>
          <CardContent className="py-10 text-center space-y-2">
            <AlertCircle className="w-8 h-8 mx-auto text-red-500" />
            <p className="font-semibold text-body">App Owner only</p>
            <p className="text-sm text-soft">The Route Simulator replays any driver's day, so it stays with the App Owner.</p>
          </CardContent>
        </Card>
      </div>
    );
  }

  const simFinish = sim.finishMinutes;
  const lateCount = sim.lateCount;

  return (
    <div className="p-4 md:p-6 space-y-4 max-w-6xl mx-auto">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h1 className="text-xl md:text-2xl font-bold text-body flex items-center gap-2">
            <RouteIcon className="w-5 h-5" /> Route Simulator
          </h1>
          <p className="text-xs md:text-sm text-soft mt-1">
            Replays a past day's stops through today's ordering rules on a virtual clock, beside what the driver actually did.
            The map is the driven breadcrumb trail. Read only.
          </p>
        </div>
        <Badge className="gap-1 bg-emerald-100 text-emerald-800 border border-emerald-300 dark:bg-emerald-900/40 dark:text-emerald-200 dark:border-emerald-700">
          <ShieldCheck className="w-3 h-3" /> No writes
        </Badge>
      </div>

      <Card>
        <CardContent className="pt-4 space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="space-y-1">
              <label className="text-[11px] font-semibold uppercase tracking-wide text-soft">Driver</label>
              <Select value={driverId ? String(driverId) : ''} onValueChange={(v) => setDriverId(v)} disabled={rosterLoading || driverOptions.length === 0}>
                <SelectTrigger className="h-9">
                  <SelectValue placeholder={rosterLoading ? 'Loading drivers…' : 'No driver had a route'} />
                </SelectTrigger>
                <SelectContent>
                  {driverOptions.map((u) => (
                    <SelectItem key={String(u.id)} value={String(u.id)}>
                      {u.name}{u.stops ? ` · ${u.stops}` : ''}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <label className="text-[11px] font-semibold uppercase tracking-wide text-soft">Date</label>
              <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} className="h-9" />
            </div>
            <div className="space-y-1">
              <label className="text-[11px] font-semibold uppercase tracking-wide text-soft">Replay clock</label>
              <Input type="time" value={clock} onChange={(e) => setClock(e.target.value)} className="h-9" />
            </div>
            <div className="flex items-end gap-2">
              <Button onClick={load} disabled={loading || !driverId} className="h-9 gap-1 flex-1">
                {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />} Reload
              </Button>
            </div>
          </div>
          <div className="flex items-center gap-4 flex-wrap text-xs text-soft">
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={showPlanned} onChange={(e) => setShowPlanned(e.target.checked)} className="accent-emerald-600" />
              also show the planned polylines (dashed)
            </label>
            <span>{stops.length} stops · {stopLegs.length} breadcrumb legs · {Math.round(realDrivenKm * 10) / 10} km driven</span>
            <span className="text-soft">
              {rosterLoading
                ? 'Checking who drove…'
                : `${roster.length} driver${roster.length === 1 ? '' : 's'} with a route on this date${selectedCityId ? ' in this city' : ''}${companyIds && companyIds.size ? ' for this company' : ''}`}
            </span>
            {rosterError && <span className="text-red-600 dark:text-red-400">driver list failed: {rosterError}</span>}
          </div>
          {error && (
            <p className="text-xs text-red-600 dark:text-red-400">Could not load that day: {error}</p>
          )}
        </CardContent>
      </Card>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Card><CardContent className="py-3">
          <p className="text-[11px] uppercase tracking-wide text-soft">Simulated finish</p>
          <p className="text-lg font-bold text-body">{minutesToHHMM(simFinish)}</p>
          <p className="text-[11px] text-soft">actual last {minutesToHHMM(lastActual)}</p>
        </CardContent></Card>
        <Card><CardContent className="py-3">
          <p className="text-[11px] uppercase tracking-wide text-soft">Late stops (sim)</p>
          <p className={`text-lg font-bold ${lateCount > 0 ? 'text-red-600 dark:text-red-400' : 'text-emerald-600 dark:text-emerald-400'}`}>{lateCount}</p>
          <p className="text-[11px] text-soft">past its window close</p>
        </CardContent></Card>
        <Card><CardContent className="py-3">
          <p className="text-[11px] uppercase tracking-wide text-soft">Distance</p>
          <p className="text-lg font-bold text-body">{Math.round(sim.totalKm * 10) / 10} km</p>
          <p className="text-[11px] text-soft">driven {Math.round(realDrivenKm * 10) / 10} km</p>
        </CardContent></Card>
        <Card><CardContent className="py-3">
          <p className="text-[11px] uppercase tracking-wide text-soft">Order changes</p>
          <p className="text-lg font-bold text-body">{orderChanges}</p>
          <p className="text-[11px] text-soft">stops the replay moves</p>
        </CardContent></Card>
      </div>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm flex items-center gap-2">
            <PlayCircle className="w-4 h-4" /> Driven trail
            <span className="text-[11px] font-normal text-soft">(breadcrumb polylines, decoded)</span>
          </CardTitle>
        </CardHeader>
        <CardContent className="pt-0">
          <div className="h-[340px] md:h-[440px] rounded-lg overflow-hidden border border-slate-200 dark:border-slate-700">
            {mapPoints.length === 0 ? (
              <div className="h-full flex items-center justify-center text-sm text-soft">No breadcrumbs for that day.</div>
            ) : (
              <MapContainer center={mapPoints[0]} zoom={12} style={{ height: '100%', width: '100%' }} scrollWheelZoom>
                <Tile />
                <FitToPoints points={mapPoints} />
                {masterTrail.map((leg) => (
                  <Polyline key={`master-${leg.id}`} positions={leg.points} pathOptions={{ color: '#94a3b8', weight: 2, opacity: 0.6 }} />
                ))}
                {stopLegs.map((leg) => {
                  const status = statusByDeliveryId.get(leg.linkedDeliveryId);
                  return (
                    <Polyline
                      key={`leg-${leg.id}`}
                      positions={leg.points}
                      pathOptions={{ color: statusColour(status), weight: 4, opacity: 0.9 }} />
                  );
                })}
                {plannedTrails.map((t) => (
                  <Polyline
                    key={`planned-${t.id}`}
                    positions={t.points}
                    pathOptions={{ color: '#6366f1', weight: 2, opacity: 0.55, dashArray: '6 6' }} />
                ))}
                {sim.order.map((s) => (
                  Number.isFinite(s.lat) && Number.isFinite(s.lng) ? (
                    <CircleMarker
                      key={`stop-${s.id}`}
                      center={[s.lat, s.lng]}
                      radius={s.simLate > 0 ? 9 : 7}
                      pathOptions={{
                        color: '#ffffff',
                        weight: 2,
                        fillColor: s.simLate > 0 ? '#dc2626' : (s.isPickup ? '#7c3aed' : '#0f172a'),
                        fillOpacity: 0.95
                      }}>
                      <Tooltip direction="top" offset={[0, -6]} opacity={1}>
                        <span className="text-[11px]">
                          #{s.simIndex} {s.label} · {minutesToHHMM(s.simArrive)}
                          {s.windowEnd ? ` (by ${s.windowEnd})` : ''}
                        </span>
                      </Tooltip>
                    </CircleMarker>
                  ) : null
                ))}
              </MapContainer>
            )}
          </div>
          <div className="flex items-center gap-3 flex-wrap mt-2 text-[11px] text-soft">
            <span className="flex items-center gap-1"><span className="inline-block w-3 h-1 rounded" style={{ background: '#16a34a' }} /> completed</span>
            <span className="flex items-center gap-1"><span className="inline-block w-3 h-1 rounded" style={{ background: '#dc2626' }} /> failed</span>
            <span className="flex items-center gap-1"><span className="inline-block w-3 h-1 rounded" style={{ background: '#eab308' }} /> left pending</span>
            <span className="flex items-center gap-1"><span className="inline-block w-3 h-1 rounded" style={{ background: '#94a3b8' }} /> master trail</span>
            <span className="flex items-center gap-1"><span className="inline-block w-2.5 h-2.5 rounded-full" style={{ background: '#7c3aed' }} /> pickup</span>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm">Simulated order beside what happened</CardTitle>
        </CardHeader>
        <CardContent className="pt-0">
          {sim.order.length === 0 ? (
            <p className="text-sm text-soft py-6 text-center">
              {rosterLoading
                ? 'Loading that day…'
                : driverOptions.length === 0
                  ? 'No driver had a route on that date, city and company.'
                  : 'Pick a driver and a date with stops.'}
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-soft border-b border-slate-200 dark:border-slate-700">
                    <th className="text-left py-1.5 pr-2 font-semibold">Sim</th>
                    <th className="text-left py-1.5 pr-2 font-semibold">Was</th>
                    <th className="text-left py-1.5 pr-2 font-semibold">Stop</th>
                    <th className="text-left py-1.5 pr-2 font-semibold">Window</th>
                    <th className="text-left py-1.5 pr-2 font-semibold">Sim ETA</th>
                    <th className="text-left py-1.5 pr-2 font-semibold">Actual</th>
                    <th className="text-left py-1.5 pr-2 font-semibold">Δ min</th>
                  </tr>
                </thead>
                <tbody>
                  {sim.order.map((s) => {
                    const a = actualById.get(s.id);
                    const delta = a && Number.isFinite(a.actualMinutes) && Number.isFinite(s.simArrive)
                      ? Math.round(s.simArrive - a.actualMinutes)
                      : null;
                    const moved = a ? a.actualIndex - s.simIndex : null;
                    return (
                      <tr key={s.id} className="border-b border-slate-100 dark:border-slate-800">
                        <td className="py-1.5 pr-2 font-semibold text-body">{s.simIndex}</td>
                        <td className="py-1.5 pr-2 text-soft">
                          {a ? a.actualIndex : '—'}
                          {moved !== null && moved !== 0 && (
                            <span className={`ml-1 ${moved > 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400'}`}>
                              {moved > 0 ? `▲${moved}` : `▼${Math.abs(moved)}`}
                            </span>
                          )}
                        </td>
                        <td className="py-1.5 pr-2 text-body">
                          <span className="inline-flex items-center gap-1">
                            {s.isPickup && <span className="inline-block w-1.5 h-1.5 rounded-full" style={{ background: '#7c3aed' }} />}
                            {s.label}
                          </span>
                          <span className="ml-1 text-[10px] text-soft">{String(s.status)}</span>
                        </td>
                        <td className="py-1.5 pr-2 text-soft">
                          {s.windowStart || s.windowEnd ? `${s.windowStart || '—'}${s.windowEnd ? `-${s.windowEnd}` : ''}` : '—'}
                        </td>
                        <td className={`py-1.5 pr-2 font-medium ${s.simLate > 0 ? 'text-red-600 dark:text-red-400' : 'text-body'}`}>
                          {minutesToHHMM(s.simArrive)}
                          {s.simLate > 0 && <span className="ml-1 text-[10px]">+{Math.round(s.simLate)}</span>}
                          {s.simWait > 0 && <span className="ml-1 text-[10px] text-soft">wait {Math.round(s.simWait)}</span>}
                        </td>
                        <td className="py-1.5 pr-2 text-soft">{a && Number.isFinite(a.actualMinutes) ? minutesToHHMM(a.actualMinutes) : '—'}</td>
                        <td className={`py-1.5 pr-2 ${delta === null ? 'text-soft' : delta > 0 ? 'text-red-600 dark:text-red-400' : 'text-emerald-600 dark:text-emerald-400'}`}>
                          {delta === null ? '—' : delta > 0 ? `+${delta}` : String(delta)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {sim.steps.length > 0 && (
            <p className="text-[11px] text-soft mt-2">Rules that moved the order: {sim.steps.join(', ')}</p>
          )}
          <p className="text-[11px] text-soft mt-1">
            Drive times are crow-flies × 1.35 at 40 km/h with 5 min per delivery and 15 min per pickup, so the ETAs are a comparison, not a promise.
          </p>
        </CardContent>
      </Card>
    </div>
  );
}