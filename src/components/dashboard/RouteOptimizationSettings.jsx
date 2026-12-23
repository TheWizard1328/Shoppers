import React, { useState, useEffect, useRef } from "react";
import { getAppSettingRows, getFreshAppSettingRows } from '@/components/utils/appSettingsCache';
import { getWinterModeSettings, invalidateWinterModeCache, DEFAULT_WINTER_MODE } from '@/components/utils/winterModeSettings';
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Settings, MapPin, Clock, Truck, Target, Save, RotateCcw, Navigation, AlertTriangle, Route as RouteIcon, Gauge, Snowflake } from "lucide-react";
import { userHasRole, isAppOwner } from "../utils/userRoles";
import { locationTracker } from "../utils/locationTracker";
import { base44 } from "@/api/base44Client";
import { loadUserSettings, saveSetting } from "../utils/userSettingsManager";

const DEFAULT_SETTINGS = {
  defaultTravelTimeMinutes: 5,
  defaultStopTimeMinutes: 5,
  useDriverHome: true,
  autoDetectHomeLocation: false,
  driverHomeLatitude: null,
  driverHomeLongitude: null,
  prioritizePickups: true,
  maxRouteDistanceKm: null,
  maxRouteTimeMinutes: null,
  respectTimeWindows: true,
  minimizeBacktracking: true,
  // Real-time tracking settings (admin only)
  enableRouteDeviationDetection: true,
  routeDeviationThresholdMeters: 200,
  routeDeviationCooldownMinutes: 5,
  locationUpdateIntervalSeconds: 30,
  minMovementDistanceMeters: 50,
  // OWNER-ONLY (Oct 16 2026): route optimization runs SERVER-SIDE (duplicated
  // engine in rxServerRouteOptimizer) on the app owner's devices while armed.
  serverSideOptimization: false,
  // OWNER REQUEST (Dec 22 2026): the engine is now a three-state choice, and the
  // press-and-hold on the re-optimize FAB walks the same three: client -> server
  // -> ai -> client.
  // OWNER DIRECTIVE (Dec 23 2026): saving 'ai' here now arms the AI engine for
  // EVERY user, not just the owner. Only the owner can change the value (this
  // panel and the hold are owner-gated); everyone else follows it.
  optimizationEngine: 'client',
  // OWNER REQUEST (Oct 29 2026): polyline routing preferences — live traffic and
  // one (and only one) route preference: fastest | shortest | best.
  polylineTrafficAware: false,
  polylineRoutePreference: 'fastest'
};

const getStoredSettings = () => {
  try {
    const stored = localStorage.getItem('rxdeliver_route_optimization_settings');
    if (stored) {
      // OWNER BUG FIX (Oct 28 2026): HOME COORDINATES ARE NEVER READ FROM THE
      // DEVICE CACHE. This key is per BROWSER PROFILE, not per user, so on any
      // device where another driver had saved settings the cached home coords
      // belonged to THAT driver — the panel then showed them and wrote them
      // onto whoever was logged in (Robert's home became Erin's home).
      // Home coords are seeded from the signed-in user's own AppUser record.
      const parsed = JSON.parse(stored) || {};
      delete parsed.driverHomeLatitude;
      delete parsed.driverHomeLongitude;
      return { ...DEFAULT_SETTINGS, ...parsed };
    }
  } catch (error) {
    console.error('Error loading route optimization settings:', error);
  }
  return DEFAULT_SETTINGS;
};

const saveSettings = async (settings) => {
  try {
    // Home coords are per-user and live ONLY on the AppUser record — never in
    // the shared per-device cache (another user's coords would leak).
    const { driverHomeLatitude: _hl, driverHomeLongitude: _hg, ...deviceSafeSettings } = settings || {};
    localStorage.setItem('rxdeliver_route_optimization_settings', JSON.stringify(deviceSafeSettings));
    // Also save to AppSettings entity for backend functions to use
    const adminOnlySettings = {
      enableRouteDeviationDetection: settings.enableRouteDeviationDetection,
      routeDeviationThresholdMeters: settings.routeDeviationThresholdMeters,
      routeDeviationCooldownMinutes: settings.routeDeviationCooldownMinutes,
      locationUpdateIntervalSeconds: settings.locationUpdateIntervalSeconds,
      minMovementDistanceMeters: settings.minMovementDistanceMeters,
      optimizationEngine: ['client', 'server', 'ai'].includes(settings.optimizationEngine)
        ? settings.optimizationEngine
        : (settings.serverSideOptimization === true ? 'server' : 'client'),
      serverSideOptimization: ['server', 'ai'].includes(settings.optimizationEngine)
        ? true
        : (settings.optimizationEngine === 'client' ? false : settings.serverSideOptimization === true),
      polylineTrafficAware: settings.polylineTrafficAware === true,
      polylineRoutePreference: ['fastest', 'shortest', 'best'].includes(settings.polylineRoutePreference)
        ? settings.polylineRoutePreference
        : 'fastest'
    };
    const appSettings = await getFreshAppSettingRows('route_optimization');
    if (appSettings && appSettings.length > 0) {
      await base44.entities.AppSettings.update(appSettings[0].id, {
        setting_value: adminOnlySettings
      });
    } else {
      await base44.entities.AppSettings.create({
        setting_key: 'route_optimization',
        setting_value: adminOnlySettings,
        description: 'Route optimization settings for deviation detection and tracking'
      });
    }
    console.log('✅ Route optimization settings saved to AppSettings');
    // Seed the polyline generator's synchronous preference cache so the next
    // polyline generation already uses the new traffic / route preference.
    try {
      const { seedPolylineRoutePrefs } = await import('@/components/utils/polylineRoutePrefs');
      seedPolylineRoutePrefs(adminOnlySettings);
    } catch (_) { /* non-fatal */ }
    // Cache-bust the engine-mode resolver so FAB/Navigate badges flip promptly.
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('routeOptimizationSettingsSaved'));
    }
  } catch (error) {
    console.error('Error saving route optimization settings:', error);
  }
};

export const getRouteOptimizationSettings = () => {
  return getStoredSettings();
};

export default function RouteOptimizationSettings({ onClose, currentUser , fullBleed = false }) {
  const isOwner = currentUser?.role === 'admin';
  const isAppOwnerUser = isAppOwner(currentUser);
  const [settings, setSettings] = useState(getStoredSettings());
  // Winter mode master toggle (owner only). The rest of the winter settings stay
  // in Admin Utilities; this reads and writes only winter_mode.enabled.
  const [winterModeEnabled, setWinterModeEnabled] = useState(false);
  const [winterModeBusy, setWinterModeBusy] = useState(false);
  const [isDetectingLocation, setIsDetectingLocation] = useState(false);
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);
  const [breadcrumbsEnabled, setBreadcrumbsEnabled] = useState(false);
  const [isPrimaryDevice, setIsPrimaryDevice] = useState(false);
  const [isLoadingBreadcrumbsSettings, setIsLoadingBreadcrumbsSettings] = useState(true);

  // Owner-reported bug (Sep 28 2026): this panel used to show whatever was
  // cached in THIS device's localStorage, which only gets updated when a
  // save happens ON that device — so a second device (e.g. the admin's
  // desktop) kept showing the OLD threshold/cooldown even after the admin
  // changed and saved it on their phone. AppSettings 'route_optimization'
  // is the actual shared source of truth; pull it in on mount and overwrite
  // the admin-only fields (leaving personal fields like driver home
  // location untouched) so every device's panel always reflects reality.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const rows = await getAppSettingRows('route_optimization');
        const serverValue = rows?.[0]?.setting_value;
        if (cancelled || !serverValue || typeof serverValue !== 'object') return;
        // The shared record must never carry a user's home coords either —
        // personal fields stay on the AppUser record only.
        const { driverHomeLatitude: _sl, driverHomeLongitude: _sg, ...sharedSafe } = serverValue;
        setSettings((prev) => ({ ...prev, ...sharedSafe }));
      } catch (_) { /* offline or fetch failed — keep showing the local cache */ }
    })();
    return () => { cancelled = true; };
  }, []);

  // TRUE only when the user deliberately sets home coords in THIS session
  // (typed or auto-detected). An untouched panel never rewrites the record.
  const homeCoordsDirtyRef = useRef(false);

  // One-time cleanup: purge home coords left in this device's cache by the
  // pre-fix code so no other user's coordinates linger on the browser.
  useEffect(() => {
    try {
      const raw = localStorage.getItem('rxdeliver_route_optimization_settings');
      if (!raw) return;
      const parsed = JSON.parse(raw) || {};
      if ('driverHomeLatitude' in parsed || 'driverHomeLongitude' in parsed) {
        delete parsed.driverHomeLatitude;
        delete parsed.driverHomeLongitude;
        localStorage.setItem('rxdeliver_route_optimization_settings', JSON.stringify(parsed));
        console.log('[RouteOptimizationSettings] Purged stale device-cached home coords');
      }
    } catch (_) { /* ignore */ }
  }, []);

  const handleSettingChange = (key, value) => {
    if (key === 'driverHomeLatitude' || key === 'driverHomeLongitude') {
      homeCoordsDirtyRef.current = true;
    }
    setSettings((prev) => ({ ...prev, [key]: value }));
    setHasUnsavedChanges(true);
  };

  const handleSave = async () => {
    await saveSettings(settings);
    if (currentUser?.id) {
      const appUsers = await base44.entities.AppUser.filter({ user_id: currentUser.id }, '-updated_date', 1);
      const appUser = appUsers?.[0];
      if (appUser?.id) {
        const patch = {};
        // OWNER BUG FIX (Oct 28 2026): home coords are written ONLY when this
        // session actually changed them (or the use-home switch was turned
        // off, which is an explicit choice). A panel that merely shows the
        // seeded values must never re-stamp the record — that is how a stale
        // cached home from another user used to overwrite the owner's.
        if (homeCoordsDirtyRef.current) {
          patch.home_latitude = settings.useDriverHome ? settings.driverHomeLatitude : null;
          patch.home_longitude = settings.useDriverHome ? settings.driverHomeLongitude : null;
        } else if (!settings.useDriverHome && (appUser.home_latitude != null || appUser.home_longitude != null)) {
          patch.home_latitude = null;
          patch.home_longitude = null;
        }
        if (Object.keys(patch).length) {
          await base44.entities.AppUser.update(appUser.id, patch);
        }
      }
    }
    homeCoordsDirtyRef.current = false;
    setHasUnsavedChanges(false);
    if (onClose) onClose();
  };

  const handleReset = () => {
    if (confirm('Reset all optimization settings to defaults?')) {
      setSettings(DEFAULT_SETTINGS);
      saveSettings(DEFAULT_SETTINGS);
      setHasUnsavedChanges(false);
    }
  };

  const handleAutoDetectLocation = async () => {
    setIsDetectingLocation(true);
    try {
      // Use the tracker's getFreshPosition — cached fallback survives backgrounding
      const pos = await locationTracker.getFreshPosition({ timeout: 10000, maximumAge: 0, enableHighAccuracy: true });
      if (!pos) {
        alert('Failed to detect location. Please enter coordinates manually or enable location access.');
        return;
      }

      handleSettingChange('driverHomeLatitude', pos.latitude);
      handleSettingChange('driverHomeLongitude', pos.longitude);
      handleSettingChange('autoDetectHomeLocation', false);

      alert(`Location detected: ${pos.latitude.toFixed(6)}, ${pos.longitude.toFixed(6)}`);
    } catch (error) {
      console.error('Error detecting location:', error);
      alert('Failed to detect location. Please enter coordinates manually or enable location access.');
    } finally {
      setIsDetectingLocation(false);
    }
  };

  // SEED HOME COORDS FROM THE SIGNED-IN USER'S OWN AppUser RECORD (owner bug
  // fix Oct 28 2026). The record is the single source of truth; the device
  // cache is never consulted, and a user's own untouched values always win
  // over anything left behind on this browser by someone else.
  useEffect(() => {
    if (homeCoordsDirtyRef.current) return; // never clobber a deliberate edit
    const lat = currentUser?.home_latitude ?? null;
    const lng = currentUser?.home_longitude ?? null;
    setSettings((prev) => (
      prev.driverHomeLatitude === lat && prev.driverHomeLongitude === lng
        ? prev
        : { ...prev, driverHomeLatitude: lat, driverHomeLongitude: lng }
    ));
  }, [currentUser?.id, currentUser?.home_latitude, currentUser?.home_longitude]);

  // Load breadcrumbs settings from UserSettings and check if primary device
  useEffect(() => {
    if (!currentUser?.id) return;

    const loadBreadcrumbsSettings = async () => {
      try {
        setIsLoadingBreadcrumbsSettings(true);
        
        // Get device identifier
        const deviceIdentifier = localStorage.getItem('rxdeliver_device_identifier');
        console.log('📱 [Breadcrumbs] Device identifier:', deviceIdentifier);
        
        // Load raw UserSettings record (not merged)
        const userSettingsRecords = await base44.entities.UserSettings.filter({ user_id: currentUser.id }, '-updated', 1);
        const userSettingsRecord = userSettingsRecords?.[0];
        console.log('⚙️ [Breadcrumbs] UserSettings record:', userSettingsRecord);
        
        // Get device-specific profile
        const deviceProfile = userSettingsRecord?.device_settings_profiles?.[deviceIdentifier];
        console.log('📱 [Breadcrumbs] Device profile:', deviceProfile);
        setBreadcrumbsEnabled(deviceProfile?.breadcrumbs_enabled || false);
        
        // Check if this device is the primary tracker
        const userDevices = await base44.entities.UserDevice.filter({ user_id: currentUser.id });
        console.log('📱 [Breadcrumbs] All user devices:', userDevices);
        
        const currentDevice = userDevices?.find(d => d.device_identifier === deviceIdentifier);
        console.log('📱 [Breadcrumbs] Current device:', currentDevice);
        console.log('📱 [Breadcrumbs] is_primary_tracker:', currentDevice?.is_primary_tracker);
        
        const isPrimary = currentDevice?.is_primary_tracker || false;
        setIsPrimaryDevice(isPrimary);
        console.log(`📱 [Breadcrumbs] Setting isPrimaryDevice to: ${isPrimary}`);
        
      } catch (error) {
        console.error('❌ [Breadcrumbs] Error loading settings:', error);
      } finally {
        setIsLoadingBreadcrumbsSettings(false);
      }
    };

    loadBreadcrumbsSettings();
  }, [currentUser?.id]);

  // ── WINTER MODE: read the current master toggle ──────────────────────────
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const w = await getWinterModeSettings({ force: true });
        if (!cancelled) setWinterModeEnabled(w?.enabled === true);
      } catch (_) { /* keep false */ }
    })();
    return () => { cancelled = true; };
  }, []);

  /**
   * Flip winter mode for the WHOLE app. Writes winter_mode.enabled into the same
   * AppSettings row Admin Utilities owns (refresh_intervals), preserving every
   * other winter field, then busts the cache so the next optimization and every
   * polyline generation sees it immediately.
   */
  const handleWinterModeToggle = async (next) => {
    const want = next === true;
    setWinterModeEnabled(want);
    setWinterModeBusy(true);
    try {
      const rows = await getFreshAppSettingRows('refresh_intervals');
      const row = rows?.[0];
      const existing = (row?.setting_value?.winter_mode && typeof row.setting_value.winter_mode === 'object')
        ? row.setting_value.winter_mode
        : {};
      const mergedWinter = { ...DEFAULT_WINTER_MODE, ...existing, enabled: want };
      const nextValue = { ...(row?.setting_value || {}), winter_mode: mergedWinter };
      if (row?.id) {
        await base44.entities.AppSettings.update(row.id, { setting_value: nextValue });
      } else {
        await base44.entities.AppSettings.create({
          setting_key: 'refresh_intervals',
          setting_value: nextValue,
          description: 'Refresh intervals and winter mode settings',
        });
      }
      invalidateWinterModeCache();
      await getWinterModeSettings({ force: true }).catch(() => null);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('appSettingsUpdated'));
        window.dispatchEvent(new CustomEvent('winterModeChanged', { detail: { enabled: want } }));
      }
      console.log(`[RouteOptimizationSettings] winter mode ${want ? 'ENABLED' : 'DISABLED'} for all drivers`);
    } catch (e) {
      console.error('[RouteOptimizationSettings] winter mode save failed:', e?.message || e);
      setWinterModeEnabled(!want); // revert the switch
    } finally {
      setWinterModeBusy(false);
    }
  };

  return (
    <Card className={`w-full max-w-none flex flex-col overflow-hidden flex-1 min-h-0${fullBleed ? ' rounded-none border-0 shadow-none h-full' : ''}`}>
      <CardHeader className="border-b border-slate-200 dark:border-slate-700 shrink-0">
        <div className="flex items-center justify-between">
          <CardTitle className="flex items-center gap-2">
            <Settings className="w-5 h-5 text-emerald-600" />
            Route Optimization Settings
          </CardTitle>
          {/* OWNER REQUEST (Dec 1 2026): Reset / Cancel / Save moved out of the
              header into a static footer, right aligned, and the dialog's X was
              removed - the footer's Cancel is the only way out now. */}
        </div>
      </CardHeader>

      {/* OWNER REPORT (Nov 16 2026): the panel stopped short of the bottom nav
          because this content box was capped at 70vh inside a 90vh dialog - the
          leftover strip read as a black gap. It now takes the panel's flex space
          and scrolls, so the panel fills whatever height it is given. */}
      <CardContent className="p-6 space-y-6 flex-1 min-h-0 overflow-y-auto">
        {/* ── Route & traffic preferences (owner request Oct 29 2026) ──────────
            Applied by the polyline generator on the next generation:
            traffic awareness feeds live traffic into drive times, and exactly
            one route preference is active — fastest (quickest), shortest
            (fewest km) or best (provider's recommendation). */}
        <div className="space-y-4">
          <h3 className="text-sm font-semibold text-slate-700 dark:text-slate-300 flex items-center gap-2">
            <RouteIcon className="w-4 h-4" />
            Route &amp; Traffic
          </h3>

          <div className="flex items-center justify-between gap-3 rounded-lg border border-slate-200 dark:border-slate-700 p-3">
            <div className="space-y-1">
              <Label htmlFor="trafficAware" className="text-sm flex items-center gap-2">
                <Gauge className="w-3.5 h-3.5" />
                Traffic awareness
              </Label>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Factor live traffic into drive times and route choice
              </p>
            </div>
            <Switch
              id="trafficAware"
              checked={settings.polylineTrafficAware === true}
              onCheckedChange={(v) => handleSettingChange('polylineTrafficAware', v)}
            />
          </div>

          {/* ── WINTER MODE (owner request Dec 1 2026) ────────────────────────
              The winter settings themselves stay in Admin Utilities (AppSettings
              refresh_intervals > winter_mode: eta factor, GPS snap, arrival
              radius, cold thresholds, breadcrumb gate). This is only the master
              on/off, moved here so the owner can flip it quickly. App-owner only,
              but it applies to every driver's routing and optimization.
              Winter mode also routes and times every cycling leg as WALKING. */}
          {isAppOwnerUser && (
            <div className="flex items-center justify-between gap-3 rounded-lg border border-sky-200 dark:border-sky-800 bg-sky-50/50 dark:bg-sky-950/20 p-3">
              <div className="space-y-1">
                <Label htmlFor="winterMode" className="text-sm flex items-center gap-2">
                  <Snowflake className="w-3.5 h-3.5" />
                  Winter mode
                </Label>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Pads ETAs and routes cycling legs as walking. Applies to all drivers.
                </p>
              </div>
              <Switch
                id="winterMode"
                checked={winterModeEnabled === true}
                disabled={winterModeBusy}
                onCheckedChange={handleWinterModeToggle}
              />
            </div>
          )}

          <div className="grid grid-cols-3 gap-3">
            {[
              { value: 'fastest', label: 'Fastest', hint: 'Quickest drive' },
              { value: 'shortest', label: 'Shortest', hint: 'Fewest km' },
              { value: 'best', label: 'Best', hint: 'Balanced' }
            ].map((opt) => {
              const active = (settings.polylineRoutePreference || 'fastest') === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => handleSettingChange('polylineRoutePreference', opt.value)}
                  className={`rounded-lg border p-3 text-left transition-colors ${
                    active
                      ? 'border-emerald-500 bg-emerald-50 dark:bg-emerald-950/30 dark:border-emerald-500'
                      : 'border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800/50'
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-semibold text-slate-700 dark:text-slate-200">{opt.label}</span>
                    <span className={`w-3 h-3 rounded-full border ${active ? 'bg-emerald-500 border-emerald-500' : 'border-slate-400'}`} />
                  </div>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">{opt.hint}</p>
                </button>
              );
            })}
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Only one route preference can be active. Shortest and Best compare the provider's alternative routes before choosing.
          </p>
        </div>

        <div className="border-t border-slate-200 dark:border-slate-700"></div>

        {/* Timing Settings */}
        <div className="space-y-4">
          <h3 className="text-sm font-semibold text-slate-700 dark:text-slate-300 flex items-center gap-2">
            <Clock className="w-4 h-4" />
            Timing Parameters
          </h3>
          
          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-2">
              <Label htmlFor="travelTime" className="text-sm">
                Default Travel Time (minutes)
              </Label>
              <Input
                id="travelTime"
                type="number"
                min="1"
                max="30"
                value={settings.defaultTravelTimeMinutes}
                onChange={(e) => handleSettingChange('defaultTravelTimeMinutes', parseInt(e.target.value) || 5)}
                className="h-9" />

              <p className="text-xs text-slate-500 dark:text-slate-400">Time between each stop</p>
            </div>

            <div className="space-y-2">
              <Label htmlFor="stopTime" className="text-sm">
                Default Stop Time (minutes)
              </Label>
              <Input
                id="stopTime"
                type="number"
                min="1"
                max="30"
                value={settings.defaultStopTimeMinutes}
                onChange={(e) => handleSettingChange('defaultStopTimeMinutes', parseInt(e.target.value) || 5)}
                className="h-9" />

              <p className="text-xs text-slate-500 dark:text-slate-400">Time spent at each delivery</p>
            </div>
          </div>
        </div>

        <div className="border-t border-slate-200 dark:border-slate-700"></div>

        {/* Driver Home Location */}
        <div className="space-y-4">
          <h3 className="text-sm font-semibold text-slate-700 dark:text-slate-300 flex items-center gap-2">
            <MapPin className="w-4 h-4" />
            Driver Home Location
          </h3>

          <div className="flex items-center justify-between">
            <div className="space-y-1">
              <Label htmlFor="useDriverHome" className="text-sm">
                Include home in route calculation
              </Label>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Route will start/end at driver home if set
              </p>
            </div>
            <Switch
              id="useDriverHome"
              checked={settings.useDriverHome}
              onCheckedChange={(checked) => handleSettingChange('useDriverHome', checked)} />

          </div>

          {isOwner && (
          <div className="flex items-center justify-between">
            <div className="space-y-1">
              <Label htmlFor="serverSideOptimization" className="text-sm">
                Optimization engine (only you can change it)
              </Label>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Client runs on this device (green, C). Server runs in rxServerRouteOptimizer (blue, S). AI model (violet, A) is your test path and resolves for the App Owner only — every other user stays on the server engine. Holding the re-optimize FAB 2s walks the same three.
              </p>
            </div>
            <div className="flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 p-1">
              {[
                { value: 'client', label: 'Client', hint: 'Green, C — runs on this device' },
                { value: 'server', label: 'Server', hint: 'Blue, S — rxServerRouteOptimizer' },
                { value: 'ai', label: 'AI model', hint: 'Violet, A — orders every user\'s route once armed' },
              ].map((opt) => {
                const active = (['client', 'server', 'ai'].includes(settings.optimizationEngine)
                  ? settings.optimizationEngine
                  : (settings.serverSideOptimization === true ? 'server' : 'client')) === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    title={opt.hint}
                    onClick={() => handleSettingChange('optimizationEngine', opt.value)}
                    className={`px-3 py-1.5 rounded-md text-xs font-semibold transition-colors ${
                      active
                        ? (opt.value === 'ai'
                          ? 'bg-violet-600 text-white'
                          : opt.value === 'server'
                            ? 'bg-blue-600 text-white'
                            : 'bg-emerald-600 text-white')
                        : 'bg-transparent text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                    }`}>
                    {opt.label}
                  </button>);
              })}
            </div>
          </div>
          )}

          {settings.useDriverHome &&
          <div className="space-y-3 pl-4 border-l-2 border-emerald-200">
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-2">
                  <Label htmlFor="homeLatitude" className="text-sm">
                    Home Latitude
                  </Label>
                  <Input
                  id="homeLatitude"
                  type="number"
                  step="0.000001"
                  value={settings.driverHomeLatitude || ''}
                  onChange={(e) => handleSettingChange('driverHomeLatitude', parseFloat(e.target.value) || null)}
                  placeholder="e.g., 53.5461"
                  className="h-9" />

                </div>

                <div className="space-y-2">
                  <Label htmlFor="homeLongitude" className="text-sm">
                    Home Longitude
                  </Label>
                  <Input
                  id="homeLongitude"
                  type="number"
                  step="0.000001"
                  value={settings.driverHomeLongitude || ''}
                  onChange={(e) => handleSettingChange('driverHomeLongitude', parseFloat(e.target.value) || null)}
                  placeholder="e.g., -113.4938"
                  className="h-9" />

                </div>
              </div>

              <Button
              variant="outline"
              size="sm"
              onClick={handleAutoDetectLocation}
              disabled={isDetectingLocation}
              className="w-full gap-2">
                <MapPin className="w-3.5 h-3.5" />
                {isDetectingLocation ? 'Detecting...' : 'Auto-Detect Current Location'}
              </Button>

              {currentUser?.home_latitude && currentUser?.home_longitude &&
            <div className="bg-blue-50 dark:bg-blue-950 border border-blue-200 rounded-md p-2">
                  <p className="text-xs text-blue-700">
                    <strong>Saved in Profile:</strong> {currentUser.home_latitude.toFixed(6)}, {currentUser.home_longitude.toFixed(6)}
                  </p>
                </div>
            }
            </div>
          }
        </div>

        <div className="border-t border-slate-200 dark:border-slate-700"></div>

        {/* Optimization Preferences */}
        <div className="space-y-4">
          <h3 className="text-sm font-semibold text-slate-700 dark:text-slate-300 flex items-center gap-2">
            <Truck className="w-4 h-4" />
            Optimization Preferences
          </h3>

          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <div className="space-y-1">
                <Label htmlFor="prioritizePickups" className="text-sm">
                  Always prioritize store pickups first
                </Label>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Pickups scheduled before deliveries
                </p>
              </div>
              <Switch
                id="prioritizePickups"
                checked={settings.prioritizePickups}
                onCheckedChange={(checked) => handleSettingChange('prioritizePickups', checked)} />

            </div>

            <div className="flex items-center justify-between">
              <div className="space-y-1">
                <Label htmlFor="respectTimeWindows" className="text-sm">
                  Respect delivery time windows
                </Label>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Schedule within patient time windows
                </p>
              </div>
              <Switch
                id="respectTimeWindows"
                checked={settings.respectTimeWindows}
                onCheckedChange={(checked) => handleSettingChange('respectTimeWindows', checked)} />

            </div>

            <div className="flex items-center justify-between">
              <div className="space-y-1">
                <Label htmlFor="minimizeBacktracking" className="text-sm">
                  Minimize backtracking
                </Label>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Optimize for shortest total distance
                </p>
              </div>
              <Switch
                id="minimizeBacktracking"
                checked={settings.minimizeBacktracking}
                onCheckedChange={(checked) => handleSettingChange('minimizeBacktracking', checked)} />

            </div>
          </div>
        </div>

        <div className="border-t border-slate-200 dark:border-slate-700"></div>

        {/* GPS Breadcrumbs Tracking */}
        <div className="space-y-4">
          <h3 className="text-sm font-semibold text-slate-700 dark:text-slate-300 flex items-center gap-2">
            <MapPin className="w-4 h-4" />
            GPS Breadcrumbs Tracking
          </h3>

          <div className="flex items-center justify-between">
            <div className="space-y-1">
              <Label htmlFor="breadcrumbsEnabled" className="text-sm">
                Enable GPS breadcrumb tracking
              </Label>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {isPrimaryDevice ? 
                  'Record GPS location every 15 seconds during deliveries' :
                  'Only available on primary tracking device'
                }
              </p>
            </div>
            <Switch
              id="breadcrumbsEnabled"
              checked={breadcrumbsEnabled}
              disabled={!isPrimaryDevice || isLoadingBreadcrumbsSettings}
              onCheckedChange={async (checked) => {
                setBreadcrumbsEnabled(checked);
                try {
                  await saveSetting(currentUser.id, 'breadcrumbs_enabled', checked);
                  console.log(`✅ Breadcrumbs tracking ${checked ? 'enabled' : 'disabled'}`);
                } catch (error) {
                  console.error('Failed to save breadcrumbs setting:', error);
                  setBreadcrumbsEnabled(!checked); // Revert on error
                }
              }} />

          </div>
          
          {!isPrimaryDevice && !isLoadingBreadcrumbsSettings &&
            <div className="bg-blue-50 dark:bg-blue-950 border border-blue-200 rounded-md p-2">
              <p className="text-xs text-blue-700">
                This device is not set as the primary tracker. Set it as primary in Device Settings to enable breadcrumb tracking.
              </p>
            </div>
          }
        </div>

        {/* Real-Time Tracking Settings - Admin Only */}
        {currentUser && userHasRole(currentUser, 'admin') &&
        <>
            <div className="border-t border-slate-200 dark:border-slate-700"></div>

            <div className="space-y-4">
              <h3 className="text-sm font-semibold text-slate-700 dark:text-slate-300 flex items-center gap-2">
                <Navigation className="w-4 h-4" />
                Real-Time Tracking Settings
                <span className="text-xs bg-blue-100 text-blue-700 px-2 py-0.5 rounded-full">Admin Only</span>
              </h3>

              <div className="flex items-center justify-between">
                <div className="space-y-1">
                  <Label htmlFor="enableRouteDeviationDetection" className="text-sm">
                    Enable route deviation detection
                  </Label>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Auto-recalculate route when driver strays too far
                  </p>
                </div>
                <Switch
                id="enableRouteDeviationDetection"
                checked={settings.enableRouteDeviationDetection}
                onCheckedChange={(checked) => handleSettingChange('enableRouteDeviationDetection', checked)} />

              </div>

              {settings.enableRouteDeviationDetection &&
            <div className="space-y-4 pl-4 border-l-2 border-blue-200">
                  <div className="bg-amber-50 dark:bg-amber-950 border border-amber-200 rounded-md p-2 flex items-start gap-2">
                    <AlertTriangle className="w-4 h-4 text-amber-600 flex-shrink-0 mt-0.5" />
                    <p className="text-xs text-amber-800">
                      Route recalculation uses Google Maps API and incurs costs. Cooldown period prevents excessive API calls.
                    </p>
                  </div>

                  <div className="grid grid-cols-2 gap-4">
                    <div className="space-y-2">
                      <Label htmlFor="deviationThreshold" className="text-sm">
                        Deviation Threshold (meters)
                      </Label>
                      <Input
                    id="deviationThreshold"
                    type="number"
                    min="50"
                    max="1000"
                    step="50"
                    value={settings.routeDeviationThresholdMeters}
                    onChange={(e) => handleSettingChange('routeDeviationThresholdMeters', parseInt(e.target.value) || 200)}
                    className="h-9" />

                      <p className="text-xs text-slate-500 dark:text-slate-400">Distance before re-routing</p>
                    </div>

                    <div className="space-y-2">
                      <Label htmlFor="deviationCooldown" className="text-sm">
                        Re-route Cooldown (minutes)
                      </Label>
                      <Input
                    id="deviationCooldown"
                    type="number"
                    min="1"
                    max="30"
                    value={settings.routeDeviationCooldownMinutes}
                    onChange={(e) => handleSettingChange('routeDeviationCooldownMinutes', parseInt(e.target.value) || 5)}
                    className="h-9" />

                      <p className="text-xs text-slate-500 dark:text-slate-400">Min time between re-routes</p>
                    </div>
                  </div>
                </div>
            }

              <div className="border-t border-slate-100 pt-4"></div>

              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label htmlFor="locationUpdateInterval" className="text-sm">
                    Location Update Interval (seconds)
                  </Label>
                  <Input
                  id="locationUpdateInterval"
                  type="number"
                  min="15"
                  max="120"
                  step="5"
                  value={settings.locationUpdateIntervalSeconds}
                  onChange={(e) => handleSettingChange('locationUpdateIntervalSeconds', parseInt(e.target.value) || 30)}
                  className="h-9" />

                  <p className="text-xs text-slate-500 dark:text-slate-400">How often to update location</p>
                </div>

                <div className="space-y-2">
                  <Label htmlFor="minMovementDistance" className="text-sm">
                    Min Movement Distance (meters)
                  </Label>
                  <Input
                  id="minMovementDistance"
                  type="number"
                  min="10"
                  max="200"
                  step="10"
                  value={settings.minMovementDistanceMeters}
                  onChange={(e) => handleSettingChange('minMovementDistanceMeters', parseInt(e.target.value) || 50)}
                  className="h-9" />

                  <p className="text-xs text-slate-500 dark:text-slate-400">Min distance to trigger update</p>
                </div>
              </div>
            </div>
          </>
        }

        {hasUnsavedChanges &&
        <div className="bg-amber-50 dark:bg-amber-950 border border-amber-200 rounded-md p-3">
            <p className="text-sm text-amber-800">
              You have unsaved changes. Click Save to apply these settings to future route optimizations.
            </p>
          </div>
        }
      </CardContent>

      {/* STATIC FOOTER (owner request Dec 1 2026): always visible, never scrolls
          with the settings, right aligned: Reset, Cancel, green Save. */}
      <div className="shrink-0 border-t border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-4 py-3 flex items-center justify-end gap-2">
        <Button
          variant="outline"
          size="sm"
          onClick={handleReset}
          className="gap-2">
          <RotateCcw className="w-3.5 h-3.5" />
          Reset
        </Button>
        <Button
          variant="outline"
          size="sm"
          onClick={() => { if (onClose) onClose(); }}>
          Cancel
        </Button>
        <Button
          size="sm"
          onClick={handleSave}
          disabled={!hasUnsavedChanges}
          className="bg-emerald-600 hover:bg-emerald-700 gap-2">
          <Save className="w-3.5 h-3.5" />
          Save
        </Button>
      </div>
    </Card>);

}