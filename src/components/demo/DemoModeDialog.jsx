import { useEffect, useMemo, useState } from 'react';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { base44 } from '@/api/base44Client';
import { getData } from '@/components/utils/dataManager';
import { userHasRole } from '@/components/utils/userRoles';
import { withFreshEntityReads } from '@/components/utils/entityReadCoalescer';
import { Calendar, Loader2, Sparkles } from 'lucide-react';
import { getEngineBadge, getActiveOptimizationEngine } from '@/components/utils/serverOptimizationMode';
import { refreshDemoModeState } from '@/components/utils/dataManagerDemoMode';

/**
 * Read a WHOLE demo table.
 *
 * The backend writes demo rows with the service account and a full dataset is
 * hundreds of rows (300 patients, 550 stops for a realistic week), while a plain
 * list() returns one page. The dialog's summary has to describe what is actually
 * there, so every demo table is paged to the end.
 */
const DEMO_PAGE = 500;
const listAllDemoRows = async (entity) => {
  const rows = [];
  for (let skip = 0; skip < 6000; skip += DEMO_PAGE) {
    const page = await entity.filter({}, '-created_date', DEMO_PAGE, skip).catch(() => []);
    if (!Array.isArray(page) || page.length === 0) break;
    rows.push(...page);
    if (page.length < DEMO_PAGE) break;
  }
  return rows;
};

const isDriverRow = (row) => Array.isArray(row?.app_roles) && row.app_roles.includes('driver');

export default function DemoModeDialog({ open, onOpenChange }) {
  const [settings, setSettings] = useState(null);
  const [stores, setStores] = useState([]);
  const [drivers, setDrivers] = useState([]);
  const [patients, setPatients] = useState([]);
  const [routes, setRoutes] = useState([]);
  const [cities, setCities] = useState([]);
  const [demoError, setDemoError] = useState('');
  const [demoResult, setDemoResult] = useState(null);
  const [loading, setLoading] = useState(false);
  const [generatingWeek, setGeneratingWeek] = useState(false);
  const [weekResult, setWeekResult] = useState(null);
  const [currentUser, setCurrentUser] = useState(null);
  // OWNER REQUEST (Dec 22 2026): "The Demo Mode dialogue ... should be displaying
  // the Optimizer selected instead of the 'Active API key: GOOGLE_MAPS_API_KEY'".
  // The engine is the thing that actually decides how a demo route is sequenced,
  // so the panel reports the engine the FAB will use (client / server / AI).
  const [optimizerEngine, setOptimizerEngine] = useState('client');
  const [selectedCityId, setSelectedCityId] = useState('');

  const isAdmin = currentUser ? userHasRole(currentUser, 'admin') : false;

  const loadData = async ({ fresh = false } = {}) => {
    const me = await base44.auth.me();
    setCurrentUser(me);
    const [settingsRows, cityRows] = await Promise.all([
      base44.entities.DemoSettings.filter({ user_id: me.id }),
      getData('City')
    ]);
    // `fresh` after a generation: the read coalescer holds settled reads for 4s and
    // a backend function's writes broadcast nothing, so a plain re-read would show
    // the summary from BEFORE the run the owner just waited for.
    const readAll = () => Promise.all([
      listAllDemoRows(base44.entities.DemoStore),
      listAllDemoRows(base44.entities.DemoPatient),
      listAllDemoRows(base44.entities.DemoRoute),
      listAllDemoRows(base44.entities.DemoAppUser)
    ]);
    const [storeRows, patientRows, routeRows, appUserRows] = fresh
      ? await withFreshEntityReads(readAll)
      : await readAll();
    const activeSettings = settingsRows[0] || null;
    const activeDemoStoreId = activeSettings?.demo_store_id || null;
    const demoStores = (storeRows || []).filter((item) => item.is_demo && (!activeDemoStoreId || item.id === activeDemoStoreId));
    const demoStoreIds = demoStores.map((item) => item.id);

    setSettings(activeSettings);
    setStores(demoStores);
    setDrivers((appUserRows || []).filter((item) => isDriverRow(item)));
    setPatients((patientRows || []).filter((item) => item.is_demo && (demoStoreIds.length === 0 || demoStoreIds.includes(item.store_id))));
    setRoutes((routeRows || []).filter((item) => item.is_demo && (demoStoreIds.length === 0 || demoStoreIds.includes(item.store_id))));
    setCities(cityRows || []);
    try {
      const engine = await getActiveOptimizationEngine(me);
      setOptimizerEngine(engine === 'ai' ? 'ai' : engine === 'server' ? 'server' : 'client');
    } catch {
      setOptimizerEngine('client');
    }
  };

  useEffect(() => {
    if (open) {
      setWeekResult(null);
      setDemoError('');
      loadData();
    }
  }, [open]);

  // Preselect the user's own city so the picker is never empty on a first run.
  useEffect(() => {
    if (selectedCityId) return;
    const own = currentUser?.city_id ? cities.find((c) => c.id === currentUser.city_id) : null;
    if (own) setSelectedCityId(own.id);
    else if (cities.length === 1) setSelectedCityId(cities[0].id);
  }, [cities, currentUser, selectedCityId]);

  const patientCountByStore = useMemo(() => {
    return stores.map((store) => ({
      id: store.id,
      name: store.name,
      count: patients.filter((patient) => patient.store_id === store.id).length
    }));
  }, [stores, patients]);

  const lastSession = useMemo(() => {
    const allDates = [...stores, ...patients, ...routes].map((item) => item.created_date).filter(Boolean).sort().reverse();
    return allDates[0] || null;
  }, [stores, patients, routes]);

  const activateDemo = async () => {
    const me = await base44.auth.me();
    if (settings?.id) {
      await base44.entities.DemoSettings.update(settings.id, { is_demo_mode_active: true });
    } else {
      await base44.entities.DemoSettings.create({ user_id: me.id, is_demo_mode_active: true, demo_store_id: activeStore?.id || null });
    }
    window.dispatchEvent(new CustomEvent('demoModeChanged'));
    onOpenChange(false);
  };

  const disableDemo = async () => {
    await clearExistingDemoData();
    if (settings?.id) {
      await base44.entities.DemoSettings.update(settings.id, { is_demo_mode_active: false, demo_store_id: null });
    }
    window.dispatchEvent(new CustomEvent('demoModeChanged'));
    window.location.reload();
  };

  // Clear Data: wipe every demo table, all of it, not just the first page.
  const clearExistingDemoData = async () => {
    // DemoCompany is cleared too: a dataset's company must never outlive its rows,
    // or the next run's stores would answer to a stale company id.
    for (const entity of [base44.entities.DemoRoute, base44.entities.DemoPatient, base44.entities.DemoAppUser, base44.entities.DemoStore, base44.entities.DemoCompany]) {
      for (let round = 0; round < 40; round += 1) {
        const page = await withFreshEntityReads(() => entity.filter({}, '-created_date', DEMO_PAGE, 0).catch(() => []));
        if (!Array.isArray(page) || page.length === 0) break;
        const results = await Promise.all(page.map((item) => entity.delete(item.id).then(() => true).catch(() => false)));
        if (results.every((ok) => !ok)) break;
        if (page.length < DEMO_PAGE) break;
      }
    }

    setStores([]);
    setDrivers([]);
    setPatients([]);
    setRoutes([]);
  };

  // ── NEW DEMO FROM A CITY (owner request Dec 22 2026) ──────────────────────
  // "Ask for a Demo City instead of a Demo Store Address, then have it generate a
  // random (3 to 12) number of Store addresses around the city and a random number
  // of drivers based on the number of Stores with random Home addresses."
  // The city supplies the centre; the function scatters the stores, the drivers and
  // their homes around it and writes plausible local street addresses.
  const startNewDemo = async () => {
    if (loading) return;
    if (!selectedCityId) {
      // No city picked: this is the Clear Data action, exactly as before.
      setLoading(true);
      try {
        await clearExistingDemoData();
        window.dispatchEvent(new CustomEvent('demoModeChanged'));
      } finally {
        setLoading(false);
      }
      return;
    }
    const city = cities.find((item) => item.id === selectedCityId) || null;
    if (!city) { setDemoError('Pick a demo city first'); return; }
    setLoading(true);
    setDemoError('');
    try {
      const res = await base44.functions.invoke('generateDemoData', {
        city_id: city.id,
        city_name: city.name,
        province_state: city.province_state || null,
        latitude: Number(city.latitude),
        longitude: Number(city.longitude),
        shouldClearExisting: true
      });
      const data = res?.data || res;
      if (data?.error) {
        setDemoError(data.error);
        return;
      }
      setDemoResult(data);
      // Prime the demo flag BEFORE the dashboard reads anything back, so the entity
      // proxy already points at DemoRoute/DemoAppUser for the refresh below.
      await refreshDemoModeState().catch(() => null);
      window.dispatchEvent(new CustomEvent('triggerOfflineSyncNow'));
      await loadData({ fresh: true });
      window.dispatchEvent(new CustomEvent('demoModeChanged'));
    } catch (error) {
      setDemoError(error?.message || 'Failed to generate the demo');
    } finally {
      setLoading(false);
    }
  };

  // Generate a realistic 1-week demo dataset using real driver/store data
  // with cycling routes, InterStore pickups/dropoffs, failures, and returns.
  const generateRealisticWeek = async () => {
    if (generatingWeek) return;
    setGeneratingWeek(true);
    setWeekResult(null);
    try {
      const res = await base44.functions.invoke('generateDemoWeekV2', {
        clear_existing: true
      });
      const data = res?.data || res;
      if (data?.error) {
        setWeekResult({ error: data.error });
        return;
      }
      setWeekResult(data);
      window.dispatchEvent(new CustomEvent('triggerOfflineSyncNow'));
      await loadData({ fresh: true });
      window.dispatchEvent(new CustomEvent('demoModeChanged'));
    } catch (error) {
      setWeekResult({ error: error?.message || 'Failed to generate demo week' });
    } finally {
      setGeneratingWeek(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="sm:max-w-xl"
        onPointerDownOutside={(event) => event.preventDefault()}
        onEscapeKeyDown={(event) => event.preventDefault()}
      >
        <DialogHeader>
          <DialogTitle>Demo Mode</DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          <div className="rounded-lg border p-4 space-y-2">
            <div className="text-sm font-medium">
              Current demo: {stores.length} stores · {drivers.length} drivers · {patients.length} patients · {routes.length} stops
            </div>
            <div className="text-xs text-muted-foreground">
              {stores.length === 0
                ? 'Nothing generated yet. New Demo builds a city; Generate Realistic Week replays your real stores.'
                : `Last generated ${lastSession ? new Date(lastSession).toLocaleString() : 'recently'}.`}
            </div>
            {(() => {
              // Never call the table contents "the whole demo" unless the generator that just ran
              // agrees: its own counts must match what is stored, and its clear must have emptied
              // every table. Otherwise say plainly that old rows are mixed in.
              const left = demoResult?.clear_leftovers || weekResult?.stats?.clear_leftovers || {};
              const leftTotal = Object.values(left).reduce((sum, n) => sum + Number(n || 0), 0);
              const expectedStores = demoResult?.success ? Number(demoResult.store_count) : (weekResult?.stats ? Number(weekResult.stats.stores) : null);
              const mismatch = expectedStores !== null && Number.isFinite(expectedStores) && expectedStores !== stores.length;
              if (leftTotal === 0 && !mismatch) return null;
              return (
                <div className="rounded-md border border-amber-300 bg-amber-50 px-2 py-1 text-xs text-amber-800">
                  {leftTotal > 0
                    ? `${leftTotal} rows from an earlier demo could not be deleted and are still mixed in. Run it again to finish clearing.`
                    : `The last run made ${expectedStores} stores but ${stores.length} are showing, so older rows are still mixed in. Run it again to finish clearing.`}
                </div>
              );
            })()}
            <div className="flex items-center gap-2 text-sm">
              <span>Optimizer:</span>
              {(() => {
                const badge = getEngineBadge(optimizerEngine);
                const tone = optimizerEngine === 'ai'
                  ? 'border-violet-300 bg-violet-50 text-violet-700'
                  : optimizerEngine === 'server'
                    ? 'border-blue-300 bg-blue-50 text-blue-700'
                    : 'border-emerald-300 bg-emerald-50 text-emerald-700';
                const chip = optimizerEngine === 'ai'
                  ? 'bg-violet-600'
                  : optimizerEngine === 'server' ? 'bg-blue-600' : 'bg-emerald-600';
                return (
                  <span className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-semibold ${tone}`}>
                    <span className={`inline-flex h-[16px] w-[16px] items-center justify-center rounded-full text-[10px] font-bold text-white ${chip}`}>{badge.letter}</span>
                    {badge.label}
                  </span>
                );
              })()}
            </div>
            <div className="space-y-1">
              {patientCountByStore.map((store) => (
                <div key={store.id} className="text-sm">{store.name}: {store.count} patients</div>
              ))}
            </div>
          </div>

          {/* Generate Realistic Week — admin only */}
          {isAdmin && (
            <div className="rounded-lg border border-blue-200 dark:border-blue-900 p-4 space-y-3">
              <div className="flex items-center gap-2">
                <Sparkles className="w-4 h-4 text-blue-500" />
                <span className="text-sm font-medium">Realistic Week Generator</span>
              </div>
              <p className="text-xs text-muted-foreground">
                Generates a full week of demo deliveries using real drivers, stores, cycling routes, InterStore, failures, and returns. Starts next Monday by default.
              </p>
              {weekResult?.error && (
                <p className="text-xs text-red-500 font-medium">⚠️ {weekResult.error}</p>
              )}
              {weekResult?.success && (
                <div className="text-xs space-y-1">
                  <p className="text-green-600 font-medium">✅ Generated week starting {weekResult.week_start}</p>
                  <div className="flex flex-wrap gap-x-4 gap-y-1 text-muted-foreground">
                    <span>Drivers: {weekResult.stats?.drivers}</span>
                    <span>Stores: {weekResult.stats?.stores}</span>
                    <span>Routes: {weekResult.stats?.total_routes_in_db}</span>
                    <span>Patients: {weekResult.stats?.patients}</span>
                    {weekResult.stats?.cycling_markers > 0 && <span>Cycling: {weekResult.stats.cycling_markers}</span>}
                    {weekResult.stats?.interstore > 0 && <span>InterStore: {weekResult.stats.interstore}</span>}
                    {weekResult.stats?.failed > 0 && <span>Failed: {weekResult.stats.failed}</span>}
                    {weekResult.stats?.returns > 0 && <span>Returns: {weekResult.stats.returns}</span>}
                    {weekResult.stats?.failed_writes > 0 && <span className="text-amber-600">Not saved: {weekResult.stats.failed_writes}</span>}
                  </div>
                </div>
              )}
              <Button
                onClick={generateRealisticWeek}
                disabled={generatingWeek}
                className="w-full gap-2 bg-blue-600 hover:bg-blue-700 text-white">
                {generatingWeek ? (<><Loader2 className="w-4 h-4 animate-spin" /> Generating…</>) : (<><Calendar className="w-4 h-4" /> Generate Realistic Week</>)}
              </Button>
            </div>
          )}

          {/* OWNER REQUEST (Dec 22 2026): "I would like to Ask for a Demo City
              instead of a Demo Store Address, then have it generate a random (3 to
              12) number of Store addresses around the city and a random number of
              drivers based on the number of Stores with random Home addresses." */}
          <div className="space-y-2">
            <div className="text-sm font-medium">Demo city</div>
            <select
              value={selectedCityId}
              onChange={(event) => setSelectedCityId(event.target.value)}
              className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
            >
              <option value="">Select a city…</option>
              {cities.map((city) => (
                <option key={city.id} value={city.id}>
                  {city.name}{city.province_state ? `, ${city.province_state}` : ''}
                </option>
              ))}
            </select>
            <p className="text-xs text-muted-foreground">
              Stores, drivers and home addresses are generated randomly around this city.
            </p>
            {demoError && <p className="text-xs font-medium text-red-500">{demoError}</p>}
            {demoResult?.success && (
              <div className="rounded-md border border-emerald-200 bg-emerald-50 px-2.5 py-2 text-xs text-emerald-800">
                <p className="font-medium">
                  Generated {demoResult.store_count} stores, {demoResult.driver_count} drivers, {demoResult.patient_count} patients and {demoResult.route_count} stops in {demoResult.city}.
                </p>
                <div className="mt-1 space-y-0.5 text-emerald-700">
                  {demoResult.drivers?.map((driver) => (
                    <div key={driver.name}>{driver.name} · {driver.stores} store{driver.stores === 1 ? '' : 's'} · home {driver.home_address}</div>
                  ))}
                </div>
              </div>
            )}
          </div>

          <div className="flex flex-wrap justify-end gap-2">
            <Button
              variant="outline"
              onClick={settings?.is_demo_mode_active ? disableDemo : () => onOpenChange(false)}
            >
              {settings?.is_demo_mode_active ? 'Exit Demo Mode' : 'Cancel'}
            </Button>
            <Button onClick={startNewDemo} disabled={loading}>
              {loading ? 'Creating…' : selectedCityId ? 'New Demo' : 'Clear Data'}
            </Button>
            <Button variant="outline" onClick={activateDemo} disabled={!stores.length}>
              Continue
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
