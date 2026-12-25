/* global __WEB_BUNDLE_HASH__ */
// Redeployed on 2026-05-21 - Via Superagent The Boss
import { getEnvironmentLabel } from '@/components/utils/envUtils';
import React, { useState, useEffect, Fragment, useMemo, useCallback, useRef } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
// import "./components/utils/globalErrorHandler";
import { createPageUrl } from "./utils";
import { format, getData, invalidate, loadDeliveries } from './components/utils/dataManager';
import { smartRefreshManager } from './components/utils/smartRefreshManager';
import { backgroundSyncManager } from './components/utils/backgroundSyncManager';
import { offlineDB } from './components/utils/offlineDatabase';
import {
  LayoutDashboard, Users, Package, MapPin, Truck, Bell, HeartPulse, Building, Building2, BarChart3,
  LogOut, UserCheck, Clock, CheckCircle, AlertCircle, ChevronDown, Undo2, Menu, X, RefreshCw, Phone,
  BellRing, Settings, Home, Wrench, UserCog, Stethoscope, MoreVertical, MessageCircle, DollarSign,
  Smartphone } from
"lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from
"@/components/ui/dropdown-menu";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { getEffectiveUser, clearUserCache } from "./components/utils/auth";
import { applyTestModeOverlay } from "./components/utils/testMode";
import TestModeBanner from "./components/layout/TestModeBanner";
import OwnerPinResetDialog from "./components/patients/OwnerPinResetDialog";
import { base44 } from '@/api/base44Client';
import { motion, AnimatePresence } from "framer-motion";
import { userHasRole, getPrimaryRole, formatRoles, isAppOwner } from './components/utils/userRoles';
import EmergencyController from './components/emergency/EmergencyController';
import { BUILD_NUMBER, PUSH_COUNT, buildsAhead, entriesSince } from './changeLog';
import { getChangeLogStateSync, loadChangeLogState, detectPublishAndCollect } from './components/utils/changeLogState';
import { getPublishedBundleHashSync } from './components/utils/publishedBuildInfo';
import { usePublishedBuildNumber, usePublishedPushCount, usePublishedVersionDigits } from './components/utils/publishedBuildInfo';
import { alignedBuildsAhead } from './components/utils/versionDelta';
import { getAudienceOverridesSync, loadAudienceOverrides, saveAudienceOverrides, applyAudienceOverrides, entryAudienceKey } from './components/utils/changeLogAudience';
import BuildUpdateDialog from './components/common/BuildUpdateDialog';
import DispatcherLocationGate from './components/common/DispatcherLocationGate';
import { getDriverDisplayName } from './components/utils/driverUtils';
import { filterDeleted } from './components/utils/deletedDeliveryRegistry';
import { applyRealtimeMergeWithLockout } from './components/utils/completionLockout';
import { formatPhoneNumber } from './components/utils/phoneFormatter';
import { sortUsers, sortStores } from './components/utils/sorting';
import { UserProvider } from './components/utils/UserContext';
import { AppDataProvider } from './components/utils/AppDataContext';
import { setFormOverlayBlocked } from './components/utils/formOverlayLock';
import MobileHeader from './components/layout/MobileHeader';
import PageTransition from './components/layout/PageTransition';
import { ResizableDivider } from './components/ui/resizable-divider';
import { globalFilters } from './components/utils/globalFilters';
import { syncOnFilterChange, isUiLocked } from './components/utils/filterChangeSync';
import { getActiveDriversForCity, getAvailableDrivers } from './components/utils/driverSelectors';
// Removed: getCitiesWithinRadius - no longer using geographic filtering
import { getUserAgentInfo, isMobileDeviceForTheme } from './components/utils/deviceUtils';
import { DeviceProvider, useDevice } from './components/utils/DeviceContext';

import DriverStatusToggle from './components/layout/DriverStatusToggle';
import LocationTrackingToggle from './components/layout/LocationTrackingToggle';
import AppErrorBoundary from './components/layout/AppErrorBoundary';
import { loadUserSettings, saveSetting, clearSettingsCache, getDeviceType, getDeviceIdentifier, defaultThemePreference } from './components/utils/userSettingsManager';
import useAutoThemeSync from './components/utils/useAutoThemeSync';
import DeviceSelectionModal from './components/devices/DeviceSelectionModal';
import SmartRefreshIndicator from './components/layout/SmartRefreshIndicator';
import { isMobileDevice } from './components/utils/deviceUtils';
import { QrCode } from 'lucide-react';
import { toast } from 'sonner';
import { performInitialSync, processPendingMutations, performBackgroundSync } from './components/utils/offlineSync';
import { requestThrottler } from './components/utils/requestThrottler';
import OfflineSyncIndicator from './components/layout/OfflineSyncIndicator';
import { subscribeMutations } from './components/utils/entityMutations';
import { realtimeSync, subscribeToRealtime } from './components/utils/realtimeSync';
import { calculateUserCodTotal, calculateRouteCodBalance } from './components/utils/codTotalCalculator';
import BatteryIndicator from './components/layout/BatteryIndicator';
import SettingsMenu from './components/layout/SettingsMenu';
import { getCompanyBranding, applyBrandingStyles } from './components/utils/brandingManager';
// OptimizationSpinner removed — replaced by the black KITT bar above stop cards in DashboardView
import PatientViewOverlay from './components/patient-portal/PatientViewOverlay';
import MobileBottomNav from './components/layout/MobileBottomNav';
// TEMPORARY iOS/PWA layout diagnostics (owner request Nov 15 2026).
import GuideAssistant from './components/guide/GuideAssistant';
// OWNER REQUEST (Dec 25 2026): one device can be restarted from the Devices panel.
// This listens for that device's own request stamp and reloads only this device.
import DeviceReloadCommand from './components/devices/DeviceReloadCommand';
import NonDriverSignInAlerts from './components/common/NonDriverSignInAlerts';
import PresenceStamp from './components/common/PresenceStamp';
import AutoIdleDetector from './components/utils/autoIdleDetector';
import SidebarUserFooter from './components/layout/SidebarUserFooter';
import AdminNavigationSection from './components/layout/AdminNavigationSection';
import AppLoadingScreen from './components/layout/AppLoadingScreen';
import SidebarDivider from './components/layout/SidebarDivider';
import SidebarSectionLabel from './components/layout/SidebarSectionLabel';
import getAdminNavigationItems from './components/layout/getAdminNavigationItems';
import { getLayoutStyles } from './components/layout/layoutStyles';
import { useWakeLockAndVisibility } from './components/layout/useWakeLockAndVisibility';
import { mergePatients } from './components/layout/layoutDataHelpers';
import { dedupeAppUsers } from './components/utils/appUserDedupe';
import { initializeAppLoadDataFlow, executeAppLoadDataSync } from './components/layout/AppLoadDataManager';
import { initPushNotifications } from '@/components/utils/pushNotifications';
import { isNativePushAvailable, checkNativePushPermission } from '@/components/utils/nativePushNotifications';
import { initializeGlobalFilters, createMergedUser, hasCurrentUserRefreshImpact } from './components/layout/initializeGlobalFilters';
import { usePayrollBadge } from './components/layout/usePayrollBadge';
import { useDriverRouteTotals } from './components/layout/useDriverRouteTotals';
import { usePayrollHistorySync } from './components/utils/payrollHistorySync';
import { useLayoutEventHandlers } from './components/layout/useLayoutEventHandlers';
import { useLayoutInit } from './components/layout/useLayoutInit';
import AppSidebar from './components/layout/AppSidebar';
import { useLatestApkBuildInfo, useInstalledAppVersion } from './components/utils/useBuildInfo';
import { takeUpdateRequestedByUser, markUpdateRequestedByUser } from './components/utils/updateNoticeStamp';
import { formatAppVersion, formatVersionDigits, apkUpdatesFromSuccessCount, APP_VERSION_MAJOR, WEB_VERSION, BAKED_APK_DIGIT } from './version';
import { useWebUpdateCheck } from './components/utils/useWebUpdateCheck';
import { initInteractionIdleTracker, getIdleMs } from './components/utils/interactionIdleTracker';
import { canAttemptUpdate, recordUpdateAttempt, hardRefreshToNewBuild } from './components/utils/updateLoopGuard';
import { useAndroidAppUpdateCheck } from './components/utils/nativeAppUpdateCheck';
import GlobalOverlays from './components/layout/GlobalOverlays';
import { useDispatcherMessageAutoOpen } from './components/messaging/useDispatcherMessageAutoOpen';
import { useSystemUpdatesReadSync } from './components/messaging/useSystemUpdatesReadSync';

// App version will be loaded from AppSettings
const DEFAULT_APP_VERSION = formatAppVersion(0); // v1.0.334 — GitHub unreachable fallback

import QuickStats from './components/layout/DashboardQuickStats';
import { initTileCacheManager } from '@/components/utils/tileCacheManager';
import { installGlobalFocusTrap } from '@/components/utils/focusTrapManager';


const CollapsibleSidebarLink = ({ title, icon: Icon, children, open, onToggle, count, isActive }) => {
  return (
    <div>
      <div
        onClick={onToggle}
        className={`group hover:bg-slate-50 transition-all duration-200 rounded-xl mb-1 cursor-pointer flex items-center justify-between gap-3 px-4 py-3 ${
        isActive ? 'bg-slate-100 text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'}`
        }>

        <div className="flex items-center gap-3">
          {Icon && <Icon className="w-5 h-5" />}
          <span className="font-semibold">{title}</span>
          {count !== undefined && <Badge variant="secondary" className="bg-slate-200 text-slate-600">{count}</Badge>}
        </div>
        <ChevronDown className={`w-4 h-4 transition-transform ${open ? 'rotate-180' : ''}`} />
      </div>
      <AnimatePresence>
        {open &&
        <motion.div
          initial={{ height: 0, opacity: 0 }}
          animate={{ height: 'auto', opacity: 1 }}
          exit={{ height: 0, opacity: 0 }}
          transition={{ duration: 0.15, ease: "easeInOut" }}
          className="overflow-hidden pl-6">

            <div className="py-2 border-l border-slate-200 space-y-1">
              {children}
            </div>
          </motion.div>
        }
      </AnimatePresence>
    </div>);

};

export default function Layout({ children, currentPageName }) {
  const location = useLocation();
  const [currentUser, setCurrentUser] = useState(null);
  // Test Mode ("Test as Dispatcher") — App Owner sees the app as a dispatcher.
  // Layout's INTERNAL logic (boot sync, payroll, user merges) keeps the real
  // Owner; only the outward-facing context + sidebar/nav props get the overlay.
  const effectiveCurrentUser = useMemo(() => applyTestModeOverlay(currentUser), [currentUser]);
  // OWNER RULE (Nov 23 2026): only a driver's device or an admin device may set
  // isNextDelivery. Register the signed-in roles so the write funnel can refuse
  // a dispatcher (store) dashboard. Uses the effective user so test mode follows
  // the impersonated roles.
  useEffect(() => {
    import('@/components/utils/nextFlagOwnership')
      .then(({ setFlagWriterRoles }) => setFlagWriterRoles(effectiveCurrentUser?.app_roles || null))
      .catch(() => {});
  }, [effectiveCurrentUser?.app_roles]);
  const [collapsed, setCollapsed] = useState(false);
  const [isLoadingLayout, setIsLoadingLayout] = useState(true);
  const [hasAccess, setHasAccess] = useState(false);

  const [initialGlobalFiltersSet, setInitialGlobalFiltersSet] = useState(false);
  const [showCitySelectionPopup, setShowCitySelectionPopup] = useState(false);

  const skipInitialFullDataLoadRef = useRef(false);

  const [isFormOverlayOpen, setIsFormOverlayOpen] = useState(false);
  const [isEntityUpdating, setIsEntityUpdating] = useState(false);
  const [smartRefreshActivity, setSmartRefreshActivity] = useState({ active: false, updatedEntities: [] });
  const [showPatientImport, setShowPatientImport] = useState(false);
  const [showDeliveryImport, setShowDeliveryImport] = useState(false);

  const [deliveries, setDeliveries] = useState([]);
  const [patients, setPatients] = useState([]);
  const [cities, setCities] = useState([]);
  const [stores, setStores] = useState([]);
  const [users, setUsers] = useState([]);
  const [drivers, setDrivers] = useState([]);
  const [appUsers, setAppUsers] = useState([]);
  const [selectedStoreId, setSelectedStoreId] = useState(null);
  const [openMenu, setOpenMenu] = useState(null);
  const [dataLoaded, setDataLoaded] = useState(false);
  const [catalogItems, setCatalogItems] = useState([]);
  const [totalCodsDue, setTotalCodsDue] = useState(0);
  const [squareLocationConfigs, setSquareLocationConfigs] = useState([]);
  const [squareTransactions, setSquareTransactions] = useState([]);

  // Persisted FAB map cycle phase — loaded from UserSettings on boot, saved on every manual change
  const [initialFabPhase, setInitialFabPhase] = useState(1);

  // ── Device layout — single source of truth via DeviceContext ────────────
  // DeviceProvider (wrapping the return) handles all detection + tablet orientation.
  // Destructure here so the rest of this component keeps working without changes.
  const { isMobile, isTabletPortrait, deviceType, os } = useDevice();
  const isMobileDeviceForUI = isMobile; // alias kept for components that reference this name

  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [screenWidth, setScreenWidth] = useState(window.innerWidth);
  const [cardWidth, setCardWidth] = useState(300);

  const refreshIntervalRef = useRef(null);
  const wakeLockRef = useRef(null);
  const onSmartRefreshCompleteRef = useRef(null);
  const type1PolylineRefreshRef = useRef(new Map());

  // Remove unused driverLocationIntervalRef - now handled by unified refresh

  const [sidebarWidth, setSidebarWidth] = useState(260); // Will be loaded from user settings
  // SEEDED FROM THE CACHE (owner report Nov 1 2026: after a soft refresh a
  // handful of elements came up dark again on a dark-OS PC and only a full
  // close + reopen fixed it). The state used to start as 'auto', so the boot
  // painted auto-theme + dark from the OS for a moment - and any path where the
  // saved settings did not arrive left it there. The cached preference written
  // by useAutoThemeSync (and read by the head script in index.html) is the
  // right first value; DEFAULT IS LIGHT (owner spec Nov 13 2026) and the OS is
  // never consulted.
  const [themePreference, setThemePreference] = useState(() => {
    try {
      const cached = localStorage.getItem('rxdeliver_theme_preference');
      if (cached === 'light' || cached === 'dark' || cached === 'auto') return cached;
    } catch { /* private mode / blocked storage */ }
    // DEVICE-AWARE DEFAULT (owner directive Nov 13 2026): phones/tablets start
    // in Auto, PC/laptop starts in Light.
    return defaultThemePreference();
  });
  const [userSettingsLoaded, setUserSettingsLoaded] = useState(false);

  useAutoThemeSync(themePreference);

  // FIX (Sep 29 2026): the Settings > Appearance dialog dispatches
  // 'themePreferenceChanged' after saving a new theme, but NOTHING listened for
  // it — the saved theme only took effect after a full page reload (and on
  // desktop it never took effect at all, see useLayoutInit). Listen here and
  // apply immediately so a theme switch is live everywhere, on every device.
  useEffect(() => {
    const onThemePreferenceChanged = (e) => {
      const nextTheme = e?.detail?.theme;
      if (nextTheme) setThemePreference(nextTheme);
    };
    window.addEventListener('themePreferenceChanged', onThemePreferenceChanged);
    return () => window.removeEventListener('themePreferenceChanged', onThemePreferenceChanged);
  }, []);

  // GLOBAL FOCUS TRAP (owner request Oct 8 2026): while any hand-rolled dialog
  // or form overlay is open, Tab cycles only through that overlay's elements
  // (Radix/shadcn dialogs already trap their own focus). One listener for the
  // whole app — installed once here, never per-dialog.
  useEffect(() => installGlobalFocusTrap(), []);

  const [dataSource, setDataSource] = useState('offline'); // 'offline' or 'online'
  const [branding, setBranding] = useState({
    // Default to the actual App Logo served by the platform so freshly-installed /
    // fully-reset devices render it on first paint, before any Company branding
    // is fetched. A real Company logo (when present) replaces this after fetch.
    logo_url: '/icons/app-logo-192.png',
    favicon_url: '',
    primary_color: '#000000',
    secondary_color: '#FFFFFF',
    accent_color: '#0066CC'
  });

  const handleThemeChange = async (newTheme) => {
    setThemePreference(newTheme);
    if (currentUser?.id) {
      saveSetting(currentUser.id, 'theme_preference', newTheme);
    }
  };

  const handleDataSourceChange = async (newSource) => {
    setDataSource(newSource);
    if (currentUser?.id) {
      saveSetting(currentUser.id, 'data_source', newSource);
    }

    // Dispatch event for Dashboard to re-load data from selected source
    window.dispatchEvent(new CustomEvent('dataSourceChanged', {
      detail: { source: newSource }
    }));
  };
  const [showMessaging, setShowMessaging] = useState(false);
  const navigate = useNavigate();
  // OWNER SPEC (Nov 23 2026): every messaging entry point (header icon, chat
  // push, app-issue watchdog, driver auto-open) routes to the /Messages page so
  // only ONE nav tab can ever be green. Payload rides in router state.
  useEffect(() => {
    const onNav = (e) => navigate('/Messages', { state: { initialConversation: e?.detail?.initialConversation || null } });
    window.addEventListener('navigateToMessages', onNav);
    return () => window.removeEventListener('navigateToMessages', onNav);
  }, [navigate]);
  const [unreadMessageCount, setUnreadMessageCount] = useState(0);
  const [initialConversation, setInitialConversation] = useState(null);
  const [pendingBlinkConversationId, setPendingBlinkConversationId] = useState(null);
  const [appVersion, setAppVersion] = useState(DEFAULT_APP_VERSION);
  const [adminImportEnabled, setAdminImportEnabled] = useState(false);

  // Build version (owner fix Oct 25 2026, supersedes the Oct 22 all-displayVersion
  // rule): the sidebar must describe what THIS DEVICE is actually running.
  // OWNER REPORT: his phone showed v1.14.2 — mixing the LATEST published APK's
  // digit (14, still uninstalled on GitHub) with the live web digit (2) — while
  // his installed shell was 1.13.x. NATIVE installs now show THEIR OWN installed
  // APK digit + THIS BUNDLE's WEB_VERSION (the WebView runs the live site, so
  // the web digit moves on every deploy — the Oct 21 problem stays fixed, the
  // Oct 22 baked-label problem stays fixed, and no pre-install APK digit leaks
  // onto installed devices). WEB/PWA keeps the Oct 22 label (latest APK digit +
  // this bundle's web digit — there is no installed shell to describe, and the
  // label doubles as the "what's available" beacon for dispatchers)."
  // installedVersion.versionLabel remains the network-failure fallback.
  const installedVersion = useInstalledAppVersion();
  const latestBuild = useLatestApkBuildInfo();
  // PREVIEW vs LIVE at a glance (owner Oct 22): preview and live can run the
  // same buildId and therefore the same v-number — the only honest difference
  // is WHERE it is served from. Preview deployments get a (Prev) suffix on the
  // sidebar badge so he can instantly tell he is looking at the preview path,
  // not the published live site.
  const isPreviewEnv = getEnvironmentLabel() === '(Prev)';
  const sidebarVersion = (() => {
    // NATIVE: installed APK digit + THIS bundle's WEB digit (honest label:
    // "APK 13 shell running web bundle 2" = v1.13.2). WEB/PWA: latest APK
    // digit + this bundle's web digit (Oct 22 behavior, kept).
    let base = null;
    if (installedVersion && (installedVersion.versionLabel || installedVersion.buildNumber)) {
      const midMatch = installedVersion.versionLabel
        ? /v?(\d+)\.(\d+)\.(\d+)/.exec(installedVersion.versionLabel)
        : null;
      const installedMid = midMatch
        ? Number(midMatch[2])
        : apkUpdatesFromSuccessCount(installedVersion.buildNumber);
      if (Number.isFinite(installedMid) && installedMid > 0) {
        base = formatAppVersion(installedMid); // v1.<installedMid>.<WEB_VERSION>
      }
    }
    if (!base) base = latestBuild.displayVersion || installedVersion?.versionLabel || appVersion;
    // OWNER REQUEST (Oct 31 2026): the "(Prev)" tag is deliberately NOT shown
    // next to the sidebar version any more — it already appears in the user
    // badge at the bottom of the sidebar, and showing it twice was noise.
    return base;
  })();

  // ── Builds-ahead counter + publish summary (owner request Oct 30 2026) ─────
  // Baseline = the BUILD_NUMBER that was live at the last detected publish, so
  // (+X) stays honest across APK bumps and the WEB_VERSION reset to 0.
  const [changeLogBaseline, setChangeLogBaseline] = useState(() => getChangeLogStateSync().baselineBuild);
  const [buildUpdateEntries, setBuildUpdateEntries] = useState(null);
  // OWNER REQUEST (Oct 31 2026): on-demand update log. The automatic "What's
  // new" dialog only fires on the live domain after a publish, and non-owners
  // do not see it yet — this lets the owner open the same view any time,
  // including on preview, to confirm a publish landed correctly.
  const [showUpdateLog, setShowUpdateLog] = useState(false);
  // Owner-edited audiences for the log entries (tap a badge in the dialog).
  const [audienceOverrides, setAudienceOverrides] = useState(() => getAudienceOverridesSync());
  const isOwnerDevice = isAppOwner(currentUser);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const state = await loadChangeLogState();
        if (!cancelled && state.baselineBuild) setChangeLogBaseline(state.baselineBuild);
        // Publish detection is OWNER + LIVE domain only: a non-preview bundle
        // that is ahead of the stamped baseline means this build was just
        // published, so stamp it and show that publish's grouped summary once.
        if (!isOwnerDevice || isPreviewEnv) return;
        const { stamped, entries } = await detectPublishAndCollect(entriesSince);
        if (cancelled || !stamped) return;
        setChangeLogBaseline(BUILD_NUMBER);
        if (entries.length > 0) setBuildUpdateEntries(entries);
      } catch (_) { /* non-fatal — the sidebar simply shows no counter */ }
    })();
    return () => { cancelled = true; };
  }, [currentUser?.id, isOwnerDevice, isPreviewEnv]);

  // OWNER REPORT (Oct 31 2026): the counter read (+42) instead of (+1) because
  // the baseline was only stamped when an owner device was open on the LIVE
  // domain — with nobody on live it stayed 0, so every build counted. The
  // baseline is now the LIVE deployment's own build number (cached 5 min);
  // the stamped baseline is only a fallback, and with neither resolved the
  // badge shows nothing rather than an invented number.
  const publishedBuildNumber = usePublishedBuildNumber(isOwnerDevice);
  // OWNER REPORT (Nov 5 2026 23:39): the badge read (+1) while 34 real changes
  // had been pushed since the last publish. BUILD_NUMBER only moves on APK
  // releases, so it cannot count web pushes. The git push count moves on every
  // push and travels in the LIVE deployment's version.json, so (+X) is now this
  // bundle's push count minus the live one: exactly the changes since the last
  // publish, web-only pushes included. The build-number comparison stays as the
  // fallback when either push count is unavailable.
  const publishedPushCount = usePublishedPushCount(isOwnerDevice);
  // OWNER DECISION (Nov 6 2026): a WRONG counter is worse than none. The badge
  // stays hidden when nothing honest can be computed. Since Nov 7 2026 the
  // primary source is the WEB_VERSION difference (see buildsAheadCount below),
  // and these two values are only the fallback.
  // (the computation lives further down, after the live version digits are
  // resolved — see buildsAheadCount below)

  // LIVE VERSION LINE (owner spec Nov 6 2026): v2.[APK].[WEB] as the LIVE site
  // reports it — the APK digit baked into the bundle that is actually published
  // plus that bundle's own WEB digit. It therefore holds 2.[20].212 until the
  // next web publish even though a newer APK run already bumped the live count.
  const publishedVersionInfo = usePublishedVersionDigits(isOwnerDevice);
  const _liveApkDigit = publishedVersionInfo
    ? (publishedVersionInfo.apkDigit > 0
        ? publishedVersionInfo.apkDigit
        : apkUpdatesFromSuccessCount(latestBuild?.successCount ?? 0))
    : 0;
  // (v2.[APK].[WEB]) — live site's own digits, 3-digit web tail. Rendered on
  // its OWN row under the preview version for the owner (owner spec Nov 6 2026).
  const liveVersionLabel = isOwnerDevice && publishedVersionInfo
    ? formatVersionDigits(_liveApkDigit, publishedVersionInfo.webVersion)
    : null;

  // BUILDS-AHEAD COUNTER — VERSION DIGITS, NOT COMMITS (owner report Nov 7 2026)
  // ─────────────────────────────────────────────────────────────────────────
  // The same pair of builds showed (+13) on the desktop Editor and (+15) on the
  // PWA while 010 -> 024 is exactly 14 pushes. The counter was git COMMITS
  // (git rev-list --count HEAD), which is not a push count: merge commits and CI
  // commits inflate it, and two bundles built from different HEADs disagree.
  // The version digits cannot drift: this bundle's WEB_VERSION minus the LIVE
  // deployment's own webVersion is exactly the number of web pushes since the
  // last publish, so every device shows the same number (24 - 10 = 14).
  // Commit/push counts stay only as the fallback for a bundle that cannot line
  // up its digits (an APK build resets WEB to 0 and moves the APK digit).
  // EDITOR-PREVIEW FALLBACK (owner report Nov 12 2026): the (+n) builds-ahead
  // badge was missing ONLY in the editor preview. That surface builds the app
  // without the repo's .build-push-count file, so PUSH_COUNT is 0 there while
  // every real deployment has it — and the digit branch cannot fire because the
  // bundle's baked APK digit (26) never equals the live one (25). The running
  // deployment's own version.json carries the same push count, so read it from
  // this origin when the baked one is missing.
  const [ownDeployPushCount, setOwnDeployPushCount] = useState(0);
  useEffect(() => {
    // OWNER NOTE (Nov 30 2026): the APK and the PWA for Robert both run the
    // PREVIEW path, so the served version.json always describes the bundle that
    // is actually running. Fetch it even when the bundle carries a baked
    // PUSH_COUNT — a baked count is frozen at APK build time and goes stale.
    if (!isOwnerDevice) return;
    let cancelled = false;
    (async () => {
      // OWNER REPORT (Nov 30 2026): the PWA read (+24) while both APKs read
      // (+13) on the same preview bundle. (+13) is exactly WEB_VERSION(22) minus
      // the live digit (9) — the digit fallback — so the APKs never resolved a
      // served push count. The APK lands on the preview SANDBOX
      // (preview-sandbox--...), a separate deployment that rebuilds on its own
      // schedule, so its own /version.json lags the real preview bundle by a
      // dozen pushes and the badge disagreed with the PWA.
      // The count is therefore read from the CANONICAL preview deployment
      // through the backend (server-side, no CORS or WebView limits), which is
      // the same number on every owner surface. Own-origin fetch is only the
      // fallback when the backend lookup fails.
      const PREVIEW_ORIGIN = 'https://preview--rx-deliver-2408a9d6.base44.app';
      for (let attempt = 0; attempt < 2 && !cancelled; attempt++) {
        try {
          const res = await base44.functions.invoke('getPublishedBuildInfo', { host: PREVIEW_ORIGIN });
          const data = res?.data || res;
          const n = Number(data?.pushCount);
          if (Number.isFinite(n) && n > 0) { if (!cancelled) setOwnDeployPushCount(n); return; }
        } catch (_) { /* retry */ }
        await new Promise((r) => setTimeout(r, 1200));
      }
      // FINAL fallback (owner report Nov 30 2026): the APK cannot read its own
      // version.json at all, so GitHub's HEAD commit count decides. It needs no
      // preview auth, so the APK and the PWA end up on the same number.
      for (let attempt = 0; attempt < 2 && !cancelled; attempt++) {
        try {
          const res = await base44.functions.invoke('getRepoPushCount', {});
          const data = res?.data || res;
          const n = Number(data?.pushCount);
          if (Number.isFinite(n) && n > 0) { if (!cancelled) setOwnDeployPushCount(n); return; }
        } catch (_) { /* retry */ }
        await new Promise((r) => setTimeout(r, 1200));
      }
      for (let attempt = 0; attempt < 2 && !cancelled; attempt++) {
        try {
          const res = await fetch(`/version.json?ts=${Date.now()}-${attempt}`, { cache: 'no-store', credentials: 'include' });
          if (res.ok) {
            const data = await res.json();
            const n = Number(data?.pushCount);
            if (Number.isFinite(n) && n > 0) { if (!cancelled) setOwnDeployPushCount(n); return; }
          }
        } catch (_) { /* retry */ }
        await new Promise((r) => setTimeout(r, 1200));
      }
    })();
    return () => { cancelled = true; };
  }, [isOwnerDevice]);

  // OWNER RULE (Dec 19 2026): "we need to make sure that the (+2) allignes with
  // the actual difference between live and preview versions." The badge is drawn
  // on the preview row with the live row in parentheses directly beneath it, so
  // it must equal THAT difference. It is now derived from the two labels
  // themselves (src/components/utils/versionDelta.js), which makes disagreement
  // impossible: Live 2.55.419 / Preview 2.55.420 reads (+1). The push count is
  // kept only for the case where the rows cannot be subtracted — an APK build
  // moves the middle digit and resets the web digit to 0.
  const alignedAhead = alignedBuildsAhead({
    previewLabel: sidebarVersion,
    liveLabel: liveVersionLabel,
  });

  const buildsAheadCount = (() => {
    if (!isOwnerDevice) return 0;
    // OWNER REPORT (Dec 10 2026): "Preview v2.51.058 (+8), Live v2.51.058 ...
    // they both cannot be right if I am 8 steps ahead of the live path." They
    // were both right: eight backend-only pushes moved the commit count, not a
    // single web file. When the live fingerprint matches this bundle's, the web
    // is identical, so nothing is ahead of the live path and the badge must read
    // zero instead of implying a pending web publish.
    const _liveBundleHash = getPublishedBundleHashSync();
    const _builtBundleHash = typeof __WEB_BUNDLE_HASH__ !== 'undefined' ? String(__WEB_BUNDLE_HASH__ || '') : '';
    if (_builtBundleHash && _liveBundleHash && _builtBundleHash === _liveBundleHash) return 0;
    // The two rows are on the same release and APK digit, so their difference is
    // the honest answer and the only one that matches what is on screen.
    if (alignedAhead !== null) return alignedAhead;
    const liveWeb = Number(publishedVersionInfo?.webVersion) || 0;
    const liveApk = Number(_liveApkDigit) || 0;
    const bundleApk = BAKED_APK_DIGIT > 0
      ? BAKED_APK_DIGIT
      : apkUpdatesFromSuccessCount(latestBuild?.successCount ?? 0);
    // OWNER BUG (Nov 30 2026): the APK showed no "(+N)" while the PWA showed
    // "(+20)". The web count was gated on bundleApk === liveApk, so an installed
    // APK built before the newest APK build fell through to the baked push count,
    // which is frozen at build time and came out at 0. The APK loads the preview
    // web bundle, so the web-version difference is valid regardless of the APK
    // digit: take the larger of the web count and the push count.
    const webAhead = (liveWeb > 0 && WEB_VERSION >= liveWeb) ? (WEB_VERSION - liveWeb) : 0;
    // Served count first (live from the running preview bundle), baked second.
    // OWNER REPORT (Nov 30 2026): the APK lost the (+N) entirely. On the APK
    // the served fetch and the live lookup can both fail (preview 401s a
    // WebView), leaving 0 - and a stale baked count BELOW the live one made
    // pushAhead clamp to 0 as well. Take the LARGEST count any source offers,
    // and never hide a badge while the web digit says this bundle is ahead.
    const ownPushCount = Math.max(ownDeployPushCount || 0, PUSH_COUNT || 0);
    const pushAhead = (ownPushCount > 0 && publishedPushCount > 0)
      ? Math.max(0, ownPushCount - publishedPushCount)
      : 0;
    // OWNER RULE (Nov 30 2026): the (+N) must be right on the APK and the PWA
    // alike, and TWO APK builds landed inside this count. WEB_VERSION is reset
    // to 0 by every successful APK build, so the digit difference is not
    // comparable across builds (22 - 9 read +13 while the real count was +24).
    // The git push count is the only monotonic counter, so it decides whenever
    // BOTH push counts are known — including zero, which hides the badge. The
    // digit difference is a last resort for a surface that cannot resolve one.
    if (ownPushCount > 0 && publishedPushCount > 0 && pushAhead > 0) return pushAhead;
    return Math.max(webAhead, pushAhead);
  })();

  // Load the saved audience corrections on the owner device (non-owners never
  // edit them, but they still read the same shared record when they show them).
  useEffect(() => {
    let cancelled = false;
    loadAudienceOverrides().then((overrides) => {
      if (!cancelled && overrides) setAudienceOverrides(overrides);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, []);

  const handleSetAudience = useCallback((entry, audience) => {
    const key = entryAudienceKey(entry);
    setAudienceOverrides((prev) => {
      const next = { ...(prev || {}), [key]: audience };
      saveAudienceOverrides(next);
      return next;
    });
  }, []);

  // Entries shown by the on-demand log: everything newer than the live build
  // (the same window the publish dialog would report). With nothing pending it
  // falls back to the newest few builds so the log is never empty.
  const updateLogEntries = (() => {
    if (!showUpdateLog) return [];
    if (publishedBuildNumber) {
      const pending = entriesSince(publishedBuildNumber);
      if (pending.length > 0) return pending;
    }
    const recent = entriesSince(BUILD_NUMBER - 6);
    return recent.length > 0 ? recent : entriesSince(0);
  })();

  // Web code update detection — polls /version.json every 5 min
  const { hasUpdate: hasWebUpdate, currentBuildId: pendingBuildId } = useWebUpdateCheck();

  // ── Auto-update while backgrounded (owner request, Sep 28 2026) ────────────
  // When an update bubble is showing and the app stays backgrounded/minimized
  // for 10+ minutes, clear the user cache and reload so the new build loads
  // WITHOUT the driver having to tap anything. A one-shot localStorage flag
  // then makes the update balloon reappear on next foreground with a
  // "your app was just updated automatically" message instead of the
  // "update available" prompt.
  const [autoUpdatedNotice, setAutoUpdatedNotice] = useState(false);
  // When the update really landed (the stamp the auto-update writes), formatted in
  // Edmonton time for the top right of the Update installed balloon.
  const [autoUpdatedAtLabel, setAutoUpdatedAtLabel] = useState(null);

  useEffect(() => {
    // Boot side: show the "Update installed" confirmation ONLY when the user
    // actually tapped an update prompt before this restart (owner rule Dec 17
    // 2026). An automatic reload — idle auto-apply or the preview host picking
    // up a new build — leaves no stamp, so the restart greets them with nothing.
    try {
      const ts = takeUpdateRequestedByUser();
      if (ts) {
        try {
          setAutoUpdatedAtLabel(new Date(ts).toLocaleTimeString('en-CA', { timeZone: 'America/Edmonton', hour: 'numeric', minute: '2-digit' }));
        } catch { /* label is cosmetic */ }
        if (document.hidden) {
          const onVis = () => {
            if (!document.hidden) {
              document.removeEventListener('visibilitychange', onVis);
              setAutoUpdatedNotice(true);
            }
          };
          document.addEventListener('visibilitychange', onVis);
          return () => document.removeEventListener('visibilitychange', onVis);
        }
        setAutoUpdatedNotice(true);
      }
    } catch { /* storage unavailable — skip notice */ }
  }, []);

  // OWNER REQUEST (Dec 17 2026): "the update has been installed message balloon
  // ... let's make sure that it clears itself after 5 minutes. It's currently it
  // stays on the screen permanently unless the balloon itself is clicked." The
  // update-AVAILABLE prompt keeps its never-auto-hide rule (Nov 25 2026) — only
  // this post-update confirmation expires.
  useEffect(() => {
    if (!autoUpdatedNotice) return;
    const timer = setTimeout(() => setAutoUpdatedNotice(false), 5 * 60 * 1000);
    return () => clearTimeout(timer);
  }, [autoUpdatedNotice]);

  useEffect(() => {
    // Idle clock must start counting from app boot, not from when the update
    // is detected — this is what detects "already idle 10+ min" at the moment
    // the update becomes ready.
    initInteractionIdleTracker();
  }, []);

  useEffect(() => {
    if (!hasWebUpdate) return; // no pending update — nothing to auto-apply

    // Case 1 (backgrounded/minimized): apply after 10 min away.
    const BACKGROUND_THRESHOLD_MS = 10 * 60 * 1000;
    // Case 2 (foreground but idle 10+ min when the update appears): the update
    // bubble is already showing to nobody — give it its 1 minute of visibility,
    // then restart onto the new build. Any tap/key/scroll during that minute
    // cancels the restart (someone is watching; they can tap the bubble
    // themselves) and re-arms later if they idle out again.
    const IDLE_THRESHOLD_MS = 10 * 60 * 1000;
    const IDLE_RESTART_DELAY_MS = 60 * 1000;

    // LOOP BREAKER (owner report Nov 4 2026): an auto-reload that keeps landing
    // on the same old bundle used to repeat forever, which is what restarted
    // drivers' devices every few idle minutes. After a few failed attempts at the
    // SAME build we stop reloading and stop prompting instead of churning.
    const applyUpdate = async () => {
      if (!canAttemptUpdate(pendingBuildId)) {
        console.warn('[Update] auto-reload cap reached for', pendingBuildId, '— leaving the device alone');
        return;
      }
      recordUpdateAttempt(pendingBuildId, pendingBuildId);
      // OWNER RULE (Dec 17 2026, corrected): the app restarting ITSELF to apply an
      // update also earns the "Update installed" balloon — a plain reload or cold
      // launch does not.
      markUpdateRequestedByUser();
      try { clearUserCache(); } catch { /* silent — reload still picks up the build */ }
      // A plain reload can be served the OLD index.html from the webview cache,
      // which still points at the old hashed chunks — the reload then changes
      // nothing and the banner returns. hardRefreshToNewBuild clears Cache
      // Storage, drops stale service workers and navigates to a unique URL so
      // the new bundle is guaranteed to load.
      await hardRefreshToNewBuild('auto_update');
    };

    let backgroundedAt = document.hidden ? Date.now() : null;
    let idleRestartTimer = null;
    const armIdleRestart = () => {
      if (idleRestartTimer) return;
      idleRestartTimer = setTimeout(() => {
        if (document.hidden) return; // background path owns that case
        applyUpdate();
      }, IDLE_RESTART_DELAY_MS);
    };
    const disarmIdleRestart = () => {
      if (idleRestartTimer) { clearTimeout(idleRestartTimer); idleRestartTimer = null; }
    };

    // ── Case 3 (owner report Nov 2 2026): SHORT background gaps ─────────────
    // Drivers keep the app open all day, so the 10-minute background window and
    // the 10-minute idle window almost never fire and devices ran HOURS-old
    // code (Anna finished a whole route on pre-DST-fix code because of it).
    // Coming back from a normal short background gap (a delivery at the door)
    // is the safest natural boundary there is: the app re-hydrates from IDB and
    // the route is never mid-tap. Reload once the gap reaches 45 seconds.
    const SHORT_BACKGROUND_THRESHOLD_MS = 45 * 1000;

    // Update just became ready — if the device is already foreground-idle past
    // the threshold, arm the 1-minute restart right away.
    if (!document.hidden && getIdleMs() >= IDLE_THRESHOLD_MS && canAttemptUpdate(pendingBuildId)) armIdleRestart();

    const tick = () => {
      if (document.hidden) {
        disarmIdleRestart();
        if (backgroundedAt == null) backgroundedAt = Date.now();
        if (Date.now() - backgroundedAt >= BACKGROUND_THRESHOLD_MS) {
          applyUpdate(); // same refresh path as the bubble's own tap
        }
      } else {
        backgroundedAt = null;
        if (getIdleMs() >= IDLE_THRESHOLD_MS) armIdleRestart();
      }
    };
    const iv = setInterval(tick, 60 * 1000);
    const hiddenSince = { t: document.hidden ? Date.now() : null };
    const onVis = () => {
      if (document.hidden) {
        hiddenSince.t = Date.now();
        backgroundedAt = hiddenSince.t;
        disarmIdleRestart();
        return;
      }
      const awayMs = hiddenSince.t ? (Date.now() - hiddenSince.t) : 0;
      hiddenSince.t = null;
      backgroundedAt = null;
      // Short-gap resume (Case 3): load the new build now, while nothing is in
      // flight. Falls through to the idle/background cases when the gap is tiny.
      if (awayMs >= SHORT_BACKGROUND_THRESHOLD_MS) {
        applyUpdate();
        return;
      }
      if (getIdleMs() >= IDLE_THRESHOLD_MS) armIdleRestart();
    };
    // A user coming back cancels a pending idle restart mid-countdown.
    const onActivity = () => disarmIdleRestart();
    window.addEventListener('pointerdown', onActivity, { capture: true, passive: true });
    window.addEventListener('keydown', onActivity, { capture: true, passive: true });
    window.addEventListener('touchstart', onActivity, { capture: true, passive: true });
    return () => {
      clearInterval(iv);
      disarmIdleRestart();
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('pointerdown', onActivity, { capture: true });
      window.removeEventListener('keydown', onActivity, { capture: true });
      window.removeEventListener('touchstart', onActivity, { capture: true });
    };
  }, [hasWebUpdate, pendingBuildId]);
  // APK update detection — compares installed build vs latest GitHub Actions build
  const { updateAvailable: hasApkUpdate } = useAndroidAppUpdateCheck(latestBuild?.buildNumber ?? null);

  const [showInviteQRModal, setShowInviteQRModal] = useState(false);
  const [deviceRegistered, setDeviceRegistered] = useState(false);
  // True ONLY while init is paused on the Device Registration chooser (set and cleared by
  // useLayoutInit). An init error or any other path that leaves deviceRegistered false must
  // never blank the app, so the dashboard gate keys on this, not on deviceRegistered.
  const [awaitingDeviceChooser, setAwaitingDeviceChooser] = useState(false);
  const [showDeviceSelectionModal, setShowDeviceSelectionModal] = useState(false);
  const [deviceTypeDetected, setDeviceTypeDetected] = useState(null);
  const [isSettingUpDevice, setIsSettingUpDevice] = useState(false);
  const [showInitRetryHint, setShowInitRetryHint] = useState(false);

  // ─── Web Push: subscribe as soon as possible ────────────────────────────────
  // If permission is already granted → subscribe immediately.
  // If permission is 'default' (not yet asked) → wait for first user gesture
  // so the browser permission prompt feels natural (iOS/Android requirement).
  useEffect(() => {
    if (!currentUser?.id || typeof Notification === 'undefined') return;

    if (Notification.permission === 'granted') {
      // Already permitted — subscribe right away (safe to call repeatedly, idempotent)
      initPushNotifications(currentUser.id).catch(() => {});
      return;
    }

    if (Notification.permission !== 'default') return; // 'denied' — nothing to do

    // Not yet asked — request on first meaningful gesture
    const handleFirstGesture = () => {
      document.removeEventListener('pointerdown', handleFirstGesture, true);
      document.removeEventListener('keydown', handleFirstGesture, true);
      initPushNotifications(currentUser.id).catch(() => {});
    };
    document.addEventListener('pointerdown', handleFirstGesture, true);
    document.addEventListener('keydown', handleFirstGesture, true);
    return () => {
      document.removeEventListener('pointerdown', handleFirstGesture, true);
      document.removeEventListener('keydown', handleFirstGesture, true);
    };
  }, [currentUser?.id]);

  // ─── Deep-link: open chat from push notification tap ────────────────────
  useEffect(() => {
    if (!currentUser?.id) return;
    try {
      const params = new URLSearchParams(window.location.search);
      const openChatUserId = params.get('openChat');
      if (!openChatUserId) return;
      const openChatName = params.get('openChatName') || 'User';
      const openChatType = params.get('openChatType');
      if (openChatType === 'group') {
        setInitialConversation({ conversationId: openChatUserId, otherUserId: null, otherUserName: decodeURIComponent(openChatName) });
      } else {
        const conversationId = [currentUser.id, openChatUserId].sort().join('_');
        setInitialConversation({ conversationId, otherUserId: openChatUserId, otherUserName: decodeURIComponent(openChatName) });
      }
      setShowMessaging(true);
      params.delete('openChat');
      params.delete('openChatName');
      params.delete('openChatType');
      const newSearch = params.toString();
      window.history.replaceState({}, '', `${window.location.pathname}${newSearch ? `?${newSearch}` : ''}${window.location.hash}`);
    } catch (_) {}
  }, [currentUser?.id]);

  // AppSettings sync via WebSocket realtime only (no polling)
  // adminImportEnabled updates are received through the realtimeSync WebSocket subscription
  // The realtimeSync module subscribes to AppSettings entity changes and dispatches events
  useEffect(() => {
    if (!currentUser) return;
    if (isAppOwner(currentUser)) return; // App owner controls the toggle directly

    const handleAppSettingsUpdate = (event) => {
      const updated = event.detail?.data || event.detail;
      if (!updated) return;
      if (updated.setting_key === 'refresh_intervals' && updated.setting_value) {
        const newValue = updated.setting_value.adminImportEnabled === true;
        setAdminImportEnabled(newValue);
      }
    };

    window.addEventListener('appSettingsUpdated', handleAppSettingsUpdate);
    return () => window.removeEventListener('appSettingsUpdated', handleAppSettingsUpdate);
  }, [currentUser]);

  // Patients synced from the server (priority sync / patient DB priority sync /
  // filter date-change sync) — merge them into the patients state the moment
  // they land. Without this, a patient missing from the boot IDB snapshot kept
  // its stop card showing "Unknown" for the whole session even though the
  // record had been saved to IndexedDB seconds after boot.
  useEffect(() => {
    const onPatientsSynced = (e) => {
      const synced = e?.detail?.patients;
      if (Array.isArray(synced) && synced.length > 0) {
        setPatients((prev) => mergePatients(prev, synced));
      }
    };
    window.addEventListener('patientsSyncedFromServer', onPatientsSynced);
    return () => window.removeEventListener('patientsSyncedFromServer', onPatientsSynced);
  }, []);

  // ATOMIC INIT: Unified loading state - keeps spinner until device+auth+data confirmed
  // ─── App bootstrap + sync lifecycle ────────────────────────────────────
  // Extracted to useLayoutInit (init sequence, cleanup, retry timer, bg sync).
  useLayoutInit({
    isLoadingLayout, isFormOverlayOpen, dataLoaded, currentUser, currentPageName,
    setIsLoadingLayout, setDeviceTypeDetected, setHasAccess, setCurrentUser,
    setDataLoaded, setDeviceRegistered, setAwaitingDeviceChooser, setSidebarWidth, setThemePreference,
    setDataSource, setUserSettingsLoaded, setAppVersion, setAdminImportEnabled,
    setBranding, setCities, setShowCitySelectionPopup, setSquareLocationConfigs,
    setCatalogItems, setSquareTransactions, setDeliveries, setPatients,
    setAppUsers, setStores, setInitialGlobalFiltersSet, setShowInitRetryHint,
    setInitialFabPhase,
  });

  // Real-time sync broadcasts removed - relying on smart refresh only

  // Pause sync managers when forms are open
  useEffect(() => {
    if (isFormOverlayOpen) {
      smartRefreshManager.pause();
      backgroundSyncManager.pause();
    } else {
      smartRefreshManager.resume();
      backgroundSyncManager.resume();
    }
  }, [isFormOverlayOpen]);

  // ─── Push notification action button handler ─────────────────────────────
  // When the user taps "Mark as Read" or "Acknowledge" on a push notification
  // while the app is open, the SW posts a message that main.jsx re-dispatches
  // as a 'notification_action' CustomEvent. Update the UI accordingly.
  const handleNotificationAction = useCallback((event) => {
    const { action, result, message_id, delivery_ids, reply_to, reply_to_name, request_id, availability_response } = event?.detail || {};
    if (action === 'mark_read' && result && message_id) {
      // Decrement unread count — the backend already marked the message as read
      setUnreadMessageCount((prev) => Math.max(0, prev - 1));
    } else if (action === 'acknowledge' && result && delivery_ids) {
      // Refresh delivery data so the acknowledged status is reflected
      window.dispatchEvent(new CustomEvent('dataSourceChanged', { detail: { source: 'notification_acknowledge' } }));
    } else if (action === 'reply' && reply_to) {
      // Open the chat with the sender of the original message
      const openName = reply_to_name ? decodeURIComponent(reply_to_name) : 'User';
      const conversationId = currentUser?.id ? [currentUser.id, reply_to].sort().join('_') : '';
      setInitialConversation({ conversationId, otherUserId: reply_to, otherUserName: openName });
      setShowMessaging(true);
    } else if (action === 'update_now') {
      // Reload the app to apply the pending update
      window.location.reload();
    } else if (action === 'availability_yes' && result && request_id) {
      // Driver said Yes to availability request — open chat with dispatcher
      if (reply_to) {
        const openName = reply_to_name ? decodeURIComponent(reply_to_name) : 'Dispatcher';
        const conversationId = currentUser?.id ? [currentUser.id, reply_to].sort().join('_') : '';
        setInitialConversation({ conversationId, otherUserId: reply_to, otherUserName: openName });
        setShowMessaging(true);
      }
      setUnreadMessageCount((prev) => prev + 1);
    } else if (action === 'availability_no') {
      // Driver said No — silently dismissed. Dispatcher UI updates via WS poll.
    }
  }, [setUnreadMessageCount, currentUser?.id]);

  // Listen for pause/resume sync events from dialogs (+ push notification actions)
  useEffect(() => {
    const handlePauseSync = () => {
      smartRefreshManager.pause();
      backgroundSyncManager.pause();
    };
    const handleResumeSync = () => {
      smartRefreshManager.resume();
      backgroundSyncManager.resume();
    };
    window.addEventListener('pauseBackgroundSync', handlePauseSync);
    window.addEventListener('resumeBackgroundSync', handleResumeSync);
    window.addEventListener('notification_action', handleNotificationAction);
    return () => {
      window.removeEventListener('pauseBackgroundSync', handlePauseSync);
      window.removeEventListener('resumeBackgroundSync', handleResumeSync);
      window.removeEventListener('notification_action', handleNotificationAction);
    };
  }, [handleNotificationAction]);

  // ─── Event Subscriptions are wired after callbacks are defined (see below) ───

  // Mirror squareLocationConfigs to window for synchronous access in Square POS launcher
  useEffect(() => {
    window.__squareLocationConfigCache = squareLocationConfigs;
  }, [squareLocationConfigs]);

  // Recalculate COD total whenever catalog items or user changes
  useEffect(() => {
    if (!currentUser || catalogItems.length === 0) {
      setTotalCodsDue(0);
      return;
    }

    const codTotal = calculateUserCodTotal(currentUser, catalogItems, squareLocationConfigs, stores, squareTransactions);
    setTotalCodsDue(codTotal);
  }, [currentUser, catalogItems, squareLocationConfigs, stores, squareTransactions]);

  // SquareTransaction realtime updates are handled from cached/offline data only

  // CRITICAL: Message polling DISABLED - causes rate limits
  // Messages will only load when user opens messaging panel

  useEffect(() => {
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        if (sidebarOpen) {
          setSidebarOpen(false);
        } else if (collapsed) {
          setCollapsed(false);
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);

    const handleClickOutside = (event) => {
      if (sidebarOpen && isMobile) {
        const sidebar = document.querySelector('.app-sidebar');
        const menuButton = event.target.closest('button');

        // Don't close if clicking the menu button itself
        if (menuButton && menuButton.querySelector('.lucide-menu, .lucide-x')) {
          return;
        }

        if (sidebar && !sidebar.contains(event.target)) {
          setSidebarOpen(false);
        }
      }
    };
    document.addEventListener('mousedown', handleClickOutside);

    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('mousedown', handleClickOutside);
      if (refreshIntervalRef.current) {
        clearInterval(refreshIntervalRef.current);
      }
    };
  }, [sidebarOpen, isMobile]);

  // Ref to track if we're currently reloading data due to AppUser change
  const isReloadingFromAppUserChange = useRef(false);
  const needsDataReload = useRef(false);
  const bottomNavRef = useRef(null);

  // Measure the actual bottom nav height into a DEDICATED CSS variable
  // (--actual-bottom-nav-height). We deliberately do NOT touch the existing
  // --bottom-nav-height variable — that one is hardcoded to 0px everywhere
  // in the app (StopCardsSection, RouteManagementHeader, Deliveries.jsx,
  // PhotoCapture, SignatureCapture, etc. all assume it's 0) and changing it
  // globally shifts every one of those layouts. Only components that
  // explicitly opt in (like BulkEditStopsPanel) should read the real value.
  useEffect(() => {
    let appliedIosReserve = 0;
    const measureNav = () => {
      const nav = bottomNavRef.current;
      const h = nav ? nav.offsetHeight : 0;
      document.documentElement.style.setProperty('--actual-bottom-nav-height', `${h}px`);
      // Drawer bounds (owner request Nov 15 2026): the mobile sidebar must sit BETWEEN
      // the in-app header and the in-app bottom nav, not cover the phone's status bar
      // or swallow the nav. Measured, never assumed: header bottom edge -> top inset,
      // viewport bottom minus nav top edge -> bottom inset.
      try {
        const hdr = document.querySelector('[data-mobile-header]');
        const navEl = bottomNavRef.current;
        const vh = window.innerHeight;
        // Never overwrite a good value with 0: a transient null (page switch, header
        // hidden mid-render) would snap the drawer back to the screen edges.
        if (hdr) {
          // Clamp: the header can never legitimately be taller than ~a third of the
          // screen. A bad read (mid-render, doubled safe area) used to be written
          // straight through and showed up as a header-height band above the drawer.
          const raw = Math.round(hdr.getBoundingClientRect().bottom);
          const clamped = Math.min(Math.max(0, raw), Math.round(vh * 0.34));
          document.documentElement.style.setProperty('--drawer-top', `${clamped}px`);
        }
        if (navEl) {
          document.documentElement.style.setProperty('--drawer-bottom', `${Math.max(0, Math.round(vh - navEl.getBoundingClientRect().top))}px`);
        }
      } catch {}
      // OWNER REPORT (Dec 20 2026, second pass): "The bottom Nav bar is still partially
      // blocked by the iPhones bottom gesture bar." Measured, not assumed: this device's
      // own logs (RemoteLogEntry, iOS 18 WKWebView UA, device_shell "apk") show the iPhone
      // app runs the PREVIEW bundle, and inside a Capacitor WKWebView
      // env(safe-area-inset-bottom) resolves to 0 - so .app-container reserved nothing and
      // the nav sat on the last pixel of the screen. Guessing at a padding was wrong twice;
      // this reads the REAL gap between the nav's bottom edge and the bottom of the viewport
      // and raises --native-safe-bottom by exactly the shortfall, which .app-container and
      // every other bottom-anchored surface already fold into --app-inset-bottom. Because
      // that variable is max()'d with env(), a device where env() already works is untouched,
      // and the value is applied once per distinct target so it can never creep.
      try {
        const navEl = bottomNavRef.current;
        const cap = typeof window !== 'undefined' ? window.Capacitor : null;
        const isNativeIOS = !!(cap && cap.isNativePlatform && cap.isNativePlatform()
          && cap.getPlatform && cap.getPlatform() === 'ios');
        if (isNativeIOS && navEl) {
          const gap = Math.round(window.innerHeight - navEl.getBoundingClientRect().bottom);
          const injected = parseFloat(getComputedStyle(document.documentElement)
            .getPropertyValue('--native-safe-bottom')) || 0;
          // OWNER REPORT (Dec 20 2026, after build 11): "better but now too much dead space."
          // The phone's OS inset is 34px, but the home-indicator pill itself is only ~5px tall
          // and its top edge sits ~14px above the screen edge (measured from the owner's photo
          // at 2.74 photo px per CSS px). Reserving the whole 34px band, plus the native
          // layer's 6px buffer, left ~44px between the nav and the screen edge. The nav only
          // has to end above the pill, so the floor is 20px: ~6px of air over the pill, ~20px
          // less dead space. A real value injected by the native layer still wins.
          const need = injected > 0 ? injected : 20;
          if (gap < need - 1) {
            const target = Math.max(need, need - Math.min(0, gap));
            if (target !== appliedIosReserve) {
              appliedIosReserve = target;
              document.documentElement.style.setProperty('--native-safe-bottom', `${target}px`);
            }
          }
        }
      } catch {}
      // --bottom-nav-height stays 0px: the nav is back in normal flow (Nov 15 2026
      // revert), so every consumer that assumes 0 keeps its original geometry and
      // the dashboard FAB stack / stop cards sit where they always did.
    };
    measureNav();
    let ro = null;
    try {
      if (typeof ResizeObserver !== 'undefined') {
        ro = new ResizeObserver(() => measureNav());
        const hdr = document.querySelector('[data-mobile-header]');
        if (hdr) ro.observe(hdr);
        if (bottomNavRef.current) ro.observe(bottomNavRef.current);
      }
    } catch {}
    // Re-measure on resize and orientation change
    window.addEventListener('resize', measureNav);
    window.addEventListener('orientationchange', measureNav);
    if (window.visualViewport) window.visualViewport.addEventListener('resize', measureNav);
    // Also re-measure after a delay (fonts/layout may shift)
    const t = setTimeout(measureNav, 500);
    // The mobile header drops rows while the drawer is open, and the nav re-lays
    // out at the same time, so settle the drawer bounds over a few frames.
    const settle = [0, 60, 180, 400].map((ms) => setTimeout(measureNav, ms));
    // Owner report Nov 15 2026: "the gap was gone the first time, now it is back."
    // The mobile header keeps changing height while the app runs (battery pill, unread
    // badges, driver status toggle, a page switch remounting the header), so a finite
    // set of settles can leave --drawer-top stale and the drawer drops below the header
    // again. While the drawer is open the bounds are re-read continuously: every 150ms
    // plus a requestAnimationFrame chase for the first 1.2s.
    let drawerTimer = null;
    let rafId = null;
    if (sidebarOpen) {
      drawerTimer = setInterval(measureNav, 150);
      const chaseUntil = Date.now() + 1200;
      const chase = () => {
        measureNav();
        if (Date.now() < chaseUntil) rafId = requestAnimationFrame(chase);
      };
      rafId = requestAnimationFrame(chase);
    }
    return () => {
      window.removeEventListener('resize', measureNav);
      window.removeEventListener('orientationchange', measureNav);
      clearTimeout(t);
      settle.forEach(clearTimeout);
      if (drawerTimer) clearInterval(drawerTimer);
      if (rafId) cancelAnimationFrame(rafId);
      if (window.visualViewport) window.visualViewport.removeEventListener('resize', measureNav);
      if (ro) ro.disconnect();
    };
  }, [isMobile, currentUser, sidebarOpen]);

  // Granular delivery update function for immediate UI synchronization
  const updateDeliveriesLocally = useCallback((newDeliveries, isFullReplacement = false) => {
    // CRITICAL: Build the deleted-IDs set once per call so both branches filter consistently.
    // This prevents syncOnFilterChange → applyFullDataToState → updateDeliveriesLocally
    // from resurrecting deleted deliveries that the server returned due to propagation lag.
    // handleDeliveriesUpdated already filters via getDeletedDeliveryIds(), but this function
    // is called from a DIFFERENT path (applyFullDataToState) that bypasses that handler.
    let _deletedIds = null;
    try {
      const _stored = JSON.parse(sessionStorage.getItem('__deletedDeliveryIds') || '[]');
      if (_stored.length > 0) _deletedIds = new Set(_stored);
    } catch (_) {}

    if (isFullReplacement) {
      setDeliveries((prev) => {
        let next = [...(newDeliveries || []).filter(Boolean)];
        // Filter out deleted IDs from the replacement set
        if (_deletedIds && _deletedIds.size > 0) {
          next = next.filter(d => d?.id && !_deletedIds.has(d.id));
        }
        // Apply completion lockout — a full-replacement snapshot taken before the
        // optimistic write propagated to the server would otherwise stomp status,
        // isNextDelivery, stop_order, etc. back to their pre-action values. This
        // mirrors the guard already applied on the WS path (AppDataContext).
        if (prev && prev.length > 0) {
          const prevById = new Map(prev.filter(Boolean).map((d) => [d.id, d]));
          next = next.map((d) => {
            const existing = prevById.get(d?.id);
            return existing ? applyRealtimeMergeWithLockout(d.id, d, existing) : d;
          });
          // CRITICAL: Preserve locally-created, not-yet-server-synced records.
          // Full replacements are built from server reads (driver change, Pull to
          // Sync, data-source toggle, Step 9 priority refresh). A record created
          // offline-first (temp ID + _isLocal=true — cycling markers, pickups,
          // returns) is ABSENT from that read while its bulkCreate is in flight or
          // queued, and would be silently dropped from the UI until a manual app
          // refresh (the "cycling markers keep disappearing" bug). Carry unsynced
          // local records over unless they were explicitly deleted here.
          const nextIds = new Set(next.filter(Boolean).map((d) => d.id));
          const unsyncedLocal = prev.filter(Boolean).filter((d) =>
            d?._isLocal === true && d.id && !nextIds.has(d.id) && !(_deletedIds && _deletedIds.has(d.id))
          );
          if (unsyncedLocal.length > 0) next = [...next, ...unsyncedLocal];
        }
        // Only use the replacement if it has content or prev is empty
        next = next.length || !prev.length ? next : prev;
        // Sync window.__appDeliveries SYNCHRONOUSLY so flushRealtimeBatch sees latest
        // state immediately — before the useEffect in AppDataContext fires after paint.
        // CRITICAL: Filter out any deliveries in the deleted registry — this is the
        // last line of defense against resurrection via React state reconciliation.
        if (typeof window !== 'undefined') window.__appDeliveries = filterDeleted(next);
        return next;
      });
    } else {
      setDeliveries((prevDeliveries) => {
        const merged = new Map((prevDeliveries || []).filter(Boolean).map((delivery) => [delivery.id, delivery]));
        // Purge any deleted IDs that might be present in prev from a previous resurrection
        if (_deletedIds && _deletedIds.size > 0) {
          for (const id of _deletedIds) merged.delete(id);
        }
        (newDeliveries || []).filter(Boolean).forEach((delivery) => {
          if (!delivery?.id) return;
          if (_deletedIds && _deletedIds.has(delivery.id)) return; // NEVER re-insert deleted stops
          const existing = merged.get(delivery.id);
          // Apply completion lockout — protects optimistic fields (status, isNextDelivery,
          // stop_order, actual_delivery_time, ...) from being reverted by a stale server
          // snapshot merged in via full-data-load or smart-refresh paths. Same guard the
          // WS path uses; without it these merges bypass the lockout entirely.
          const baseRecord = existing ? { ...existing, ...delivery } : delivery;
          const guardedRecord = existing ? applyRealtimeMergeWithLockout(delivery.id, baseRecord, existing) : baseRecord;
          merged.set(delivery.id, guardedRecord);
        });
        const next = Array.from(merged.values());
        // Sync window.__appDeliveries SYNCHRONOUSLY so flushRealtimeBatch sees latest
        // state immediately — before the useEffect in AppDataContext fires after paint.
        // CRITICAL: Filter out any deliveries in the deleted registry.
        if (typeof window !== 'undefined') window.__appDeliveries = filterDeleted(next);
        return next;
      });
    }
  }, []);

  // PERF (Oct 9 2026 deep dive, GPS re-render fix): every remote driver GPS
  // tick used to commit a brand-new appUsers array, re-rendering the whole
  // Layout/Dashboard tree (map, header, dialogs) several times a minute.
  // Location-only changes are now coalesced to at most ONE React commit per
  // second; the window.__appUsers mirror stays synchronous (flushRealtimeBatch
  // and merge paths still see fresh coords instantly), and any non-location
  // change (duty status, name, role, ...) commits immediately, flushing any
  // pending GPS coalescing first so ordering is preserved.
  const LOC_ONLY_USER_FIELDS = new Set(['current_latitude', 'current_longitude', 'location_updated_at', 'last_seen_at', 'last_seen_device', 'updated_date']);
  const isLocationOnlyUserDiff = (a, b) => {
    if (!a || !b) return false;
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const k of keys) {
      if (a[k] === b[k]) continue;
      if (LOC_ONLY_USER_FIELDS.has(k)) continue;
      return false;
    }
    return true;
  };
  const pendingLocOnlyUsersRef = useRef(null);
  const locOnlyFlushTimerRef = useRef(null);
  const locOnlyEpochRef = useRef(0); // bumped by every immediate (non-loc) commit
  const committedAppUsersRef = useRef([]); // last committed array (mirror of window.__appUsers)
  const committedAppUsersSync = () => {
    const arr = committedAppUsersRef.current;
    if (typeof window !== 'undefined') window.__appUsers = arr;
    return arr;
  };
  const commitAppUsersCoalesced = useCallback((next) => {
    // ONE canonical row per user_id (owner report Nov 15 2026): a duplicate
    // leftover row in the offline store made driver labels flip between the
    // AppUser name ("Robert") and the platform profile name ("Robert Tauber").
    next = dedupeAppUsers(next);
    committedAppUsersRef.current = next;
    const prev = committedAppUsersSync();
    if (next === prev) return;
    let locOnly = false;
    if (prev.length === next.length) {
      locOnly = true;
      const byId = new Map(prev.filter(Boolean).map((u) => [u.id, u]));
      for (const nu of next) {
        if (!nu?.id) continue;
        const pu = byId.get(nu.id);
        if (pu === nu) continue;
        if (!isLocationOnlyUserDiff(pu, nu)) { locOnly = false; break; }
      }
    }
    if (typeof window !== 'undefined') window.__appUsers = next; // sync mirror always fresh
    if (!locOnly) {
      // Non-location change (or shape change): commit immediately and drop the timer.
      locOnlyEpochRef.current += 1; // invalidates any pending coalesced GPS commit
      if (locOnlyFlushTimerRef.current) { clearTimeout(locOnlyFlushTimerRef.current); locOnlyFlushTimerRef.current = null; }
      pendingLocOnlyUsersRef.current = null;
      setAppUsers(next);
      return;
    }
    // Location-only: coalesce — commit at most once per second.
    pendingLocOnlyUsersRef.current = next;
    if (!locOnlyFlushTimerRef.current) {
      const epoch = locOnlyEpochRef.current;
      locOnlyFlushTimerRef.current = setTimeout(() => {
        locOnlyFlushTimerRef.current = null;
        const pending = pendingLocOnlyUsersRef.current;
        pendingLocOnlyUsersRef.current = null;
        // A full/merge commit happened since scheduling — pending is stale, drop it.
        if (epoch !== locOnlyEpochRef.current || !pending) return;
        setAppUsers(pending);
      }, 1000);
    }
  }, []);

  // Granular AppUser update function for immediate UI synchronization
  const updateAppUsersLocally = useCallback((newAppUsers, isFullReplacement = false) => {
    // PERF: computed OUTSIDE setAppUsers (the committed-array mirror is the
    // synchronous source the merge paths already rely on) so the location
    // coalescer can classify the diff before committing.
    const prev = committedAppUsersRef.current || [];
    let next;
    if (isFullReplacement) {
      next = newAppUsers?.filter(Boolean).length || !prev.length ? [...newAppUsers.filter(Boolean)] : prev;
    } else {
      const updatesMap = new Map((newAppUsers || []).map((u) => [u.id, u]));
      next = prev.map((appUser) => {
        if (!appUser) return appUser;
        const update = updatesMap.get(appUser.id);
        if (update) return { ...appUser, ...update };
        return appUser;
      });
    }
    commitAppUsersCoalesced(next);
  }, [commitAppUsersCoalesced]);

  // WS realtime sync AppUser changes (upserts + deletes) — same coalescer.
  const applyAppUserChangesLocally = useCallback(({ upserts = [], deleteIds = [] } = {}) => {
    const prev = committedAppUsersRef.current || [];
    const map = new Map((prev || []).filter(Boolean).map((item) => [item?.id, item]).filter(([id]) => !!id));
    (deleteIds || []).forEach((id) => map.delete(id));
    (upserts || []).forEach((item) => { if (item?.id) map.set(item.id, map.has(item.id) ? { ...map.get(item.id), ...item } : item); });
    commitAppUsersCoalesced(Array.from(map.values()));
  }, [commitAppUsersCoalesced]);

  // Callback to update state from smartRefreshManager
  const updateAppDataState = useCallback(async (updates) => {
    if (isFormOverlayOpen) return;

    // Wipe guard (Sep 4 2026): an empty result set for ONE entity must not abort the
    // whole update (it used to early-return and skip stores/appUsers too), and must never
    // replace non-empty state. Empty = "no changes fetched", not "clear the UI".
    if (updates.deliveries) updateDeliveriesLocally(updates.deliveries, false); // CRITICAL: merge, never replace — prevents wiping other drivers' stops
    if (Array.isArray(updates.patients) && updates.patients.length > 0) setPatients((prev) => mergePatients(prev, updates.patients));
    // CRITICAL: Merge stores — never replace. SmartRefresh may return a city-scoped
    // subset; a full replacement would wipe stores from other cities/pages.
    if (updates.stores && updates.stores.length > 0) {
      setStores((prev) => {
        const map = new Map((prev || []).filter(Boolean).map((s) => [s.id, s]));
        updates.stores.forEach((s) => { if (s?.id) map.set(s.id, s); });
        return sortStores(Array.from(map.values()));
      });
    }
    if (updates.appUsers) {

      if (currentUser && !isReloadingFromAppUserChange.current) {
        const updatedAppUserForCurrentUser = updates.appUsers.find((au) => au && au.user_id === currentUser.id);

        // CRITICAL: Never reload for driver_status / location-only changes.
        // DriverStatusToggle writes these fields; a full reload would wipe sidebar + all data.
        const RELOAD_SKIP_KEYS = new Set(['driver_status', 'location_tracking_enabled', 'current_latitude', 'current_longitude', 'location_updated_at', 'updated_date', 'id', 'user_id']);
        const hasOnlyTransientChanges = updatedAppUserForCurrentUser &&
          Object.keys(updatedAppUserForCurrentUser).every(k => RELOAD_SKIP_KEYS.has(k));

        if (updatedAppUserForCurrentUser && !hasOnlyTransientChanges) {
          if (hasCurrentUserRefreshImpact(currentUser, updatedAppUserForCurrentUser)) {
            isReloadingFromAppUserChange.current = true;
            committedAppUsersRef.current = updates.appUsers;
            if (typeof window !== 'undefined') window.__appUsers = updates.appUsers;
            setAppUsers(updates.appUsers);
            clearUserCache();
            invalidate('AppUser');
            const refreshedUser = await getEffectiveUser();

            if (refreshedUser) {
              invalidate('Store');
              invalidate('Patient');
              invalidate('Delivery');
              invalidate('User');
              setCurrentUser(refreshedUser);
              needsDataReload.current = true;
            }

            isReloadingFromAppUserChange.current = false;
            return;
          }
        }
      }

      committedAppUsersRef.current = updates.appUsers;
      if (typeof window !== 'undefined') window.__appUsers = updates.appUsers;
      setAppUsers(updates.appUsers);
    }
    if (updates.users) setUsers(updates.users);
  }, [currentUser, isFormOverlayOpen, deliveries, patients, updateDeliveriesLocally]);

  const triggerFullDataLoadRef = useRef();

  // ─── Event Subscriptions ────────────────────────────────────────────────
  // Placed here so all callbacks (triggerFullDataLoad, updateDeliveriesLocally, etc.) are defined first.
  useLayoutEventHandlers({
    currentUser, currentPageName, initialGlobalFiltersSet, dataLoaded,
    isFormOverlayOpen, deliveries, patients, appUsers, stores, cities, drivers,
    setDeliveries, setPatients, setAppUsers, setStores, setCities, setUsers,
    setCatalogItems, setCurrentUser, setShowMessaging, setInitialConversation,
    setUnreadMessageCount,
    triggerFullDataLoad: triggerFullDataLoadRef, updateDeliveriesLocally, updateAppUsersLocally, updateAppDataState,
  });

  // CRITICAL: Background sync moved to useEffect with proper dependencies

  useWakeLockAndVisibility({ currentPageName, initialGlobalFiltersSet, currentUser, dataLoaded, isFormOverlayOpen, stores });

  // CRITICAL: Rapid reload from offline DB when page changes
  useEffect(() => {
    if (!initialGlobalFiltersSet || !currentUser || !dataLoaded) return;

    const reloadPageData = async () => {
      try {
        const mod = await import('./components/utils/pageDataReloader');
        const filters = { selectedDate: globalFilters.getSelectedDate(), selectedCityId: globalFilters.getSelectedCityId(), selectedDriverId: globalFilters.getSelectedDriverId(), currentUser };
        await mod.pageDataReloader.reloadPageData(currentPageName, filters);
      } catch (_) {/* non-critical — pages filter data locally */}
    };

    reloadPageData();

    // Force immediate refresh when navigating to Dashboard
    if (currentPageName === 'Dashboard') {
      smartRefreshManager.lastRefreshTimes = {
        driverLocation: 0,
        activeDeliveries: 0,
        todayDeliveries: 0,
        appUsers: 0,
        patients: 0,
        stores: 0
      };
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentPageName]);

  useEffect(() => {
    const handleResize = () => {
      setScreenWidth(window.innerWidth);

      if (!isMobile && sidebarOpen) {
        setSidebarOpen(false);
      }
    };

    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, [sidebarOpen, isMobile]);

  const updatePolylineOnRefresh = async (driverId, dateStr, currentLocation = null) => {
    if (!driverId || driverId === 'all') return;

    try {
      const deliveryDate = dateStr || format(new Date(), 'yyyy-MM-dd');
      const refreshKey = `${driverId}:${deliveryDate}`;
      const lastRefreshAt = type1PolylineRefreshRef.current.get(refreshKey) || 0;
      if (Date.now() - lastRefreshAt < 30000) return;

      let nextLocation = currentLocation;
      if (!nextLocation?.lat || !nextLocation?.lon) {
        const appUsers = await base44.entities.AppUser.filter({ user_id: driverId });
        const driverAppUser = appUsers?.[0];
        if (!driverAppUser?.current_latitude || !driverAppUser?.current_longitude) return;
        nextLocation = {
          lat: Number(driverAppUser.current_latitude),
          lon: Number(driverAppUser.current_longitude)
        };
      }

      type1PolylineRefreshRef.current.set(refreshKey, Date.now());
      const { performRouteOptimization } = await import('@/components/utils/routeOptimizationCoordinator');
      await performRouteOptimization({
        driverId,
        deliveryDate,
        currentLocation: nextLocation,
        preserveExistingOrder: true,
        bypassDriverStatus: true,
        source: 'layout_refresh',
      }).catch(() => null);
    } catch (error) {

      // Silent fail
    }}; //const currentUser = currentUser;
  const handleCitySelected = useCallback(async (cityId) => {try {globalFilters.setSelectedCityId(cityId);const today = new Date();globalFilters.setSelectedDate(today);const refreshedUser = await getEffectiveUser();if (refreshedUser) {
          setCurrentUser(refreshedUser);
          globalFilters.setSelectedDriverId('all');
        }

        setShowCitySelectionPopup(false);
        setInitialGlobalFiltersSet(true);
      } catch (error) {
        alert('Failed to save city selection. Please try again.');
        setShowCitySelectionPopup(true);
      }
    }, []);

  const triggerFullDataLoad = useCallback(async (forceRefresh = false) => {
    if (isFormOverlayOpen) return;
    if (triggerFullDataLoad.isRunning) return;

    // COOLDOWN GUARD: skip automatic syncs within 5 minutes of last refresh.
    // forceRefresh=true (city change, pull-to-sync, connection recovery) always bypasses.
    if (!globalFilters.isRefreshNeeded(forceRefresh)) {
      console.log('⏳ [Layout] triggerFullDataLoad skipped — within 5-min cooldown');
      return;
    }

    triggerFullDataLoad.isRunning = true;

    try {
      const selectedCityId = globalFilters.getSelectedCityId();
      const selectedDateStr = globalFilters.getSelectedDate();

      if (!currentUser || !selectedCityId || selectedCityId === 'waiting-for-selection') {
        setDataLoaded(false);
        return;
      }

      // CRITICAL: Load Square data from offline DB first (non-blocking, no API call)
      const { offlineDB } = await import('./components/utils/offlineDatabase');
      const [sqConfigs, sqTx, sqCatalog] = await Promise.all([
      offlineDB.getAll(offlineDB.STORES.SQUARE_LOCATION_CONFIGS),
      offlineDB.getAll(offlineDB.STORES.SQUARE_TRANSACTIONS),
      offlineDB.getAll(offlineDB.STORES.SQUARE_CATALOG_ITEMS)]
      );
      setSquareLocationConfigs(sqConfigs || []);
      setCatalogItems(sqCatalog || []);
      setSquareTransactions(sqTx || []);

      // Helper — applies a complete dataset to all state in one pass (single UI update)
      const applyFullDataToState = ({ deliveries, patients, appUsers, stores, cities }) => {
      if (cities && cities.length > 0) setCities(cities.sort((a, b) => (a.sort_order ?? Infinity) - (b.sort_order ?? Infinity)));
      if (stores && stores.length > 0) setStores(stores.sort((a, b) => (a.sort_order ?? Infinity) - (b.sort_order ?? Infinity)));
      // CRITICAL: Merge patients to preserve full patient DB during syncs
      if (patients) setPatients((prev) => mergePatients(prev, patients));
      // Stamp AppUsers as refreshed so the SmartRefresh poll cooldown starts from now
      if (appUsers && appUsers.length > 0 && typeof smartRefreshManager?.stampAppUsersAsRefreshed === 'function') {
        smartRefreshManager.stampAppUsersAsRefreshed(appUsers);
      }
      const mergedUsersMap = new Map();
        if (currentUser) mergedUsersMap.set(currentUser.id, currentUser);
        (appUsers || []).forEach((appUser) => {
          if (!appUser || mergedUsersMap.has(appUser.user_id)) return;
          const pseudoUser = createMergedUser(null, appUser);
          if (pseudoUser) mergedUsersMap.set(pseudoUser.id, pseudoUser);
        });
        const initialUsers = Array.from(mergedUsersMap.values()).filter(Boolean);
        const activeDrivers = sortUsers(initialUsers.filter((user) =>
        user && Array.isArray(user.app_roles) && (
        user.app_roles.includes('driver') || user.app_roles.includes('admin')) &&
        user.user_name && user.status === 'active'
        ));
        setUsers(initialUsers);
        setDrivers(activeDrivers);
        if (appUsers && appUsers.length > 0) {
          const canonicalAppUsers = dedupeAppUsers(appUsers);
          committedAppUsersRef.current = canonicalAppUsers;
          if (typeof window !== 'undefined') window.__appUsers = canonicalAppUsers;
          setAppUsers(canonicalAppUsers);
        }
        // CRITICAL: Merge deliveries — never replace. A full replacement wipes other
        // drivers' data if the incoming set is date-scoped or city-filtered.
        updateDeliveriesLocally(deliveries || [], false);
        setDataLoaded(true);
        setTotalCodsDue(calculateUserCodTotal(currentUser, sqCatalog || [], sqConfigs || [], stores, sqTx || []));
      };

      // ── 4-STEP UI-SAFE FILTER CHANGE SYNC ───────────────────────────────────
      // Step 1: Snapshot offline DB → UI immediately (no "Unknown" flash)
      // Step 2: Lock UI
      // Step 3: Sync patients + deliveries from server
      // Step 4: Unlock + push fresh data
      await syncOnFilterChange(
        selectedDateStr,
        selectedCityId,
        // applySnapshot (Step 1 — immediate offline render)
        (snapshotData) => {
          console.log(`📸 [Layout] Applying offline snapshot: ${snapshotData.deliveries?.length || 0} deliveries, ${snapshotData.patients?.length || 0} patients`);
          applyFullDataToState(snapshotData);
        },
        // applyFresh (Step 4 — after sync completes)
        (freshData) => {
          console.log(`✅ [Layout] Applying fresh sync data: ${freshData.deliveries?.length || 0} deliveries, ${freshData.patients?.length || 0} patients`);
          applyFullDataToState(freshData);
          globalFilters.markRefreshComplete();
        }
      );

    } catch (error) {
      console.warn('⚠️ [Layout] Full data reload failed - preserving current dashboard data:', error?.message || error);
      setDataLoaded(true);
    } finally {
      triggerFullDataLoad.isRunning = false;
    }
  }, [currentUser, isFormOverlayOpen]); // eslint-disable-line react-hooks/exhaustive-deps

  triggerFullDataLoadRef.current = triggerFullDataLoad;

  // Initialize the SW tile cache manager once when the user and city are known
  useEffect(() => {
    if (!currentUser) return;
    const cityId = globalFilters.getSelectedCityId();
    if (!cityId || cityId === 'all' || cityId === 'waiting-for-selection') return;
    initTileCacheManager(cityId).catch(() => {});
    // Flush pending tile discoveries when driver backgrounds the app
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        import('@/components/utils/tileCoverageManager')
          .then(m => m.flushPendingDiscoveries())
          .catch(() => {});
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange);
  }, [currentUser]); // eslint-disable-line react-hooks/exhaustive-deps

  // Subscribe this device to Web Push once the user is known.
  //
  // IMPORTANT: Notification.requestPermission() must run inside a real user
  // gesture (tap/click) — iOS Safari and modern mobile Chrome silently ignore
  // (or auto-deny) permission requests fired from a useEffect on page load,
  // so calling initPushNotifications() directly here would never actually
  // prompt anyone. Instead:
  //   - if permission is already 'granted' (returning user), re-subscribe
  //     silently right away — no gesture needed for an already-granted permission.
  //   - if permission is 'default' (never asked), wait for the user's very next
  //     tap anywhere in the app and fire the request from inside that gesture.
  useEffect(() => {
    if (!currentUser?.id) return;

    // ── Native Android (FCM) ──────────────────────────────────────────
    // In the Capacitor WebView, the Web Notification API may not exist.
    // Route to native FCM push directly, bypassing the Notification checks.
    if (isNativePushAvailable()) {
      (async () => {
        const perm = await checkNativePushPermission();
        if (perm === 'granted') {
          initPushNotifications(currentUser.id).then(r => {
            if (r && !r.ok) console.warn('[Layout] Native push init result:', r.reason);
          }).catch(() => {});
          return;
        }
        if (perm !== 'prompt') return; // 'denied' or 'unsupported' — nothing to do

        // Wait for first user gesture to request permission (Android requires this)
        const handleFirstGesture = () => {
          document.removeEventListener('pointerdown', handleFirstGesture, true);
          document.removeEventListener('keydown', handleFirstGesture, true);
          initPushNotifications(currentUser.id).then(r => {
            if (r && !r.ok) console.warn('[Layout] Native push init result:', r.reason);
          }).catch(() => {});
        };
        document.addEventListener('pointerdown', handleFirstGesture, true);
        document.addEventListener('keydown', handleFirstGesture, true);
        return () => {
          document.removeEventListener('pointerdown', handleFirstGesture, true);
          document.removeEventListener('keydown', handleFirstGesture, true);
        };
      })();
      return;
    }

    // ── Web (browser) ──────────────────────────────────────────────────
    if (typeof Notification === 'undefined') return;

    if (Notification.permission === 'granted') {
      initPushNotifications(currentUser.id).then(r => {
        if (r && !r.ok) console.warn('[Layout] Push init result:', r.reason);
      }).catch(() => {});
      return;
    }

    if (Notification.permission !== 'default') return; // 'denied' — nothing to do

    const handleFirstGesture = () => {
      document.removeEventListener('pointerdown', handleFirstGesture, true);
      document.removeEventListener('keydown', handleFirstGesture, true);
      initPushNotifications(currentUser.id).then(r => {
        if (r && !r.ok) console.warn('[Layout] Push init result:', r.reason);
      }).catch(() => {});
    };
    document.addEventListener('pointerdown', handleFirstGesture, true);
    document.addEventListener('keydown', handleFirstGesture, true);
    return () => {
      document.removeEventListener('pointerdown', handleFirstGesture, true);
      document.removeEventListener('keydown', handleFirstGesture, true);
    };
  }, [currentUser?.id]);

  // Deep-link handler: a push notification for a chat message opens the app at
  // /?openChat=<senderId>&openChatName=<encoded name>. Open that conversation once
  // the messaging state setters and currentUser are ready, then clean the URL.
  useEffect(() => {
    if (!currentUser?.id) return;
    try {
      const params = new URLSearchParams(window.location.search);
      const openChatUserId = params.get('openChat');
      if (!openChatUserId) return;
      const openChatName = params.get('openChatName') || 'User';
      const openChatType = params.get('openChatType');
      if (openChatType === 'group') {
        setInitialConversation({ conversationId: openChatUserId, otherUserId: null, otherUserName: decodeURIComponent(openChatName) });
      } else {
        const conversationId = [currentUser.id, openChatUserId].sort().join('_');
        setInitialConversation({ conversationId, otherUserId: openChatUserId, otherUserName: decodeURIComponent(openChatName) });
      }
      setShowMessaging(true);
      params.delete('openChat');
      params.delete('openChatName');
      params.delete('openChatType');
      const newSearch = params.toString();
      const newUrl = `${window.location.pathname}${newSearch ? `?${newSearch}` : ''}${window.location.hash}`;
      window.history.replaceState({}, '', newUrl);
    } catch (_) {
      // Non-fatal — worst case the deep link query param just lingers in the URL
    }
  }, [currentUser?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const initialDataLoadFiredRef = useRef(false);
  useEffect(() => {
    if (!initialGlobalFiltersSet || !currentUser) return;
    if (!globalFilters.isReadyForDataFetch()) return;
    // CRITICAL: Only fire ONCE. WebSocket currentUser updates must NOT retrigger full reload.
    if (initialDataLoadFiredRef.current && !needsDataReload.current) return;
    initialDataLoadFiredRef.current = true;
    const forceRefresh = needsDataReload.current;
    if (forceRefresh) needsDataReload.current = false;
    triggerFullDataLoadRef.current(forceRefresh);
  }, [initialGlobalFiltersSet, currentUser]);

  // BRANDING FALLBACK RECOVERY: Removed - branding fallback no longer dispatches
  // the brandingFallbackDetected event (see useLayoutInit.jsx). The previous
  // implementation caused a redundant second full data load in Layout.jsx on top
  // of the __forceDataReload already handled by useLayoutInit, which was the
  // root cause of the branding boot loop. Branding fallback alone is not a signal
  // that other entities are broken - the criticalDataMissing check in useLayoutInit
  // handles genuinely missing data.
  useEffect(() => {
    if (!dataLoaded) return;
    const unsubscribe = globalFilters.subscribe(() => {});
    return unsubscribe;
  }, [dataLoaded]);

  // FAB LOCK (Dec 3 2026): push the form-overlay flag into a direct store so the
  // map-cycle FAB reacts the instant a form opens or closes, without waiting on
  // a context re-render landing on that component.
  useEffect(() => {
    setFormOverlayBlocked(isFormOverlayOpen === true);
  }, [isFormOverlayOpen]);

  useDispatcherMessageAutoOpen({
    currentUser,
    appUsers,
    isFormOverlayOpen,
    showMessaging,
    setShowMessaging,
    setInitialConversation,
    setPendingBlinkConversationId,
  });

  // After a restart/refresh, clear unread state in the System Updates thread
  useSystemUpdatesReadSync(currentUser);

  const filteredDeliveries = useMemo(() => {
    if (!deliveries.length || !currentUser) return [];
    let data = deliveries.filter((delivery) => delivery);

    if (selectedStoreId && selectedStoreId !== 'all') {
      data = data.filter((delivery) => delivery && delivery.store_id === selectedStoreId);
    }

    if (userHasRole(currentUser, 'admin')) {

      // Admins see all
    } else if (userHasRole(currentUser, 'dispatcher')) {const sIds = currentUser.store_ids || [];if (selectedStoreId && selectedStoreId !== 'all' && !sIds.includes(selectedStoreId)) return [];const relIds = selectedStoreId && selectedStoreId !== 'all' ? [selectedStoreId] : sIds;const pIds = new Set(patients.filter((p) => p && relIds.includes(p.store_id)).map((p) => p.id));data = data.filter((d) => d && (d.patient_id ? pIds.has(d.patient_id) : relIds.includes(d.store_id)));} else if (userHasRole(currentUser, 'driver')) {data = data.filter((d) => d && d.driver_id === currentUser.id);if (selectedStoreId && selectedStoreId !== 'all' && currentUser.store_id !== selectedStoreId) return [];}return data;
  }, [deliveries, currentUser, patients, selectedStoreId]);

  const filteredPatients = useMemo(() => {
    if (!patients.length || !currentUser) return [];
    let data = patients.filter((patient) => patient);

    if (selectedStoreId && selectedStoreId !== 'all') {
      data = data.filter((p) => p && p.store_id === selectedStoreId);
    }

    if (userHasRole(currentUser, 'admin')) {

      // Admins see all
    } else if (userHasRole(currentUser, 'dispatcher')) {const sIds = currentUser.store_ids || [];if (selectedStoreId && selectedStoreId !== 'all' && !sIds.includes(selectedStoreId)) return [];const relIds = selectedStoreId && selectedStoreId !== 'all' ? [selectedStoreId] : sIds;data = data.filter((p) => p && relIds.includes(p.store_id));} else if (userHasRole(currentUser, 'driver')) {const sIds = currentUser.store_ids || (currentUser.store_id ? [currentUser.store_id] : []);if (sIds.length > 0) {const relIds = selectedStoreId && selectedStoreId !== 'all' ? [selectedStoreId] : sIds;data = data.filter((p) => p && relIds.includes(p.store_id));}}return data;}, [patients, currentUser, selectedStoreId]); // Route count - for dispatchers: unique dates with at least 1 delivery for their stores (YTD)
  // for others: count driver-routes (each driver-date combination) for the selected month
  // Yearly routes badge source (owner spec Oct 26 2026) — server-cached year stats.
  // MUST be declared before totalRoutesCount useMemo (which reads yearRoutesByDriver).
  const { routesByDriver: yearRoutesByDriver, totalRoutes: yearTotalRoutes, selectedDriverId: badgeSelectedDriverId, companyWide: yearRoutesCompanyWide } = useDriverRouteTotals(currentUser);

  const totalRoutesCount = useMemo(() => {
      // YEARLY ROUTES BADGE (owner spec Oct 26 2026): the Layout `deliveries` array
      // only holds the selected-date slice since the IDB-first boot work, so the old
      // local compute degraded the badge to a single-day count. The yearly aggregate
      // now comes from the server-cached getDriverOverviewStats (routesWorked per
      // driver) — no full-IDB read. The legacy local computation below is only a
      // boot-time fallback until the first stats fetch lands.
      if (yearRoutesByDriver) {
        // OWNER SPEC (Oct 26 2026, v2): drivers count their own days-with-stops;
        // DISPATCHERS always show the all-driver date total for their stores
        // (regardless of driver selection); admins follow the selected driver.
        if (userHasRole(currentUser, 'driver') && !userHasRole(currentUser, 'admin')) {
          return yearRoutesByDriver[currentUser.id] || 0;
        }
        if ((userHasRole(currentUser, 'dispatcher') || userHasRole(currentUser, 'store_owner')) && !userHasRole(currentUser, 'admin')) {
          // A store owner's Routes badge counts the dates their own stores ran.
          return yearTotalRoutes;
        }
        // COMPANY PRIMARY CONTACT (owner directive Dec 15 2026): an admin who is
        // their company's primary contact always sees the whole company's route
        // count, never one selected driver's.
        if (yearRoutesCompanyWide) return yearTotalRoutes;
        if (badgeSelectedDriverId && badgeSelectedDriverId !== 'all') {
          return yearRoutesByDriver[badgeSelectedDriverId] || 0;
        }
        return yearTotalRoutes;
      }
      if (!deliveries || deliveries.length === 0 || !currentUser) return 0;
      const selectedDateStr = globalFilters.getSelectedDate();
      if (!selectedDateStr) return 0;

      const selectedDate = new Date(selectedDateStr + 'T00:00:00');
      const selectedYear = selectedDate.getFullYear();
      const selectedMonth = selectedDate.getMonth();

      // CRITICAL: Filter deliveries based on user role
      let relevantDeliveries = deliveries;

      if ((userHasRole(currentUser, 'dispatcher') || userHasRole(currentUser, 'store_owner')) && !userHasRole(currentUser, 'admin')) {
        // DISPATCHERS (and store owners, same rule): count unique dates with at
        // least 1 delivery in their own stores (YTD)
        const dispatcherStoreIds = new Set(currentUser.store_ids || []);

        // Filter to deliveries from dispatcher's stores only
        const storeDeliveries = deliveries.filter((d) => d && dispatcherStoreIds.has(d.store_id));

        // Get unique dates in the current year
        const uniqueDates = new Set();
        storeDeliveries.forEach((delivery) => {
          if (!delivery || !delivery.delivery_date) return;

          const deliveryDate = new Date(delivery.delivery_date + 'T00:00:00');
          if (deliveryDate.getFullYear() !== selectedYear) return;

          uniqueDates.add(delivery.delivery_date);
        });

        return uniqueDates.size;
      } else if (userHasRole(currentUser, 'driver') && !userHasRole(currentUser, 'admin')) {
        // Drivers: only count their own routes
        relevantDeliveries = relevantDeliveries.filter((d) => d && d.driver_id === currentUser.id);
      }

      // For admins and drivers: For each date in the selected month, count unique drivers
      const dateDriverMap = new Map();

      relevantDeliveries.forEach((delivery) => {
        if (!delivery || !delivery.delivery_date || !delivery.driver_id) return;

        const deliveryDate = new Date(delivery.delivery_date + 'T00:00:00');
        if (deliveryDate.getFullYear() !== selectedYear ||
        deliveryDate.getMonth() !== selectedMonth) return;

        const dateKey = delivery.delivery_date;
        if (!dateDriverMap.has(dateKey)) {
          dateDriverMap.set(dateKey, new Set());
        }
        dateDriverMap.get(dateKey).add(delivery.driver_id);
      });

      // Sum up the number of drivers across all dates
      let totalRoutes = 0;
      dateDriverMap.forEach((driverSet) => {
        totalRoutes += driverSet.size;
      });

      return totalRoutes;
    }, [deliveries, currentUser, yearRoutesByDriver, yearTotalRoutes, badgeSelectedDriverId]);

  const getPatientStoreData = useCallback(() => {
    if (!stores.length || !patients.length) return [];
    const sortedStores = [...stores].sort((a, b) => (a.sort_order ?? Infinity) - (b.sort_order ?? Infinity));

    let relevantPatients = patients;
    if (userHasRole(currentUser, 'dispatcher') && !userHasRole(currentUser, 'admin')) {
      const sIds = new Set(currentUser.store_ids || []);
      relevantPatients = patients.filter((p) => p && sIds.has(p.store_id));
    }

    return sortedStores.map((store) => ({
      ...store,
      patientCount: relevantPatients.filter((p) => p && p.store_id === store.id).length
    }));
  }, [stores, patients, currentUser]);

  const getLatestDateWithDeliveries = useCallback((driverId = null) => {
    let relevantDeliveries = filteredDeliveries.filter((delivery) => delivery);
    if (driverId) {
      const driver = users.find((u) => u && u.id === driverId);
      if (driver) {
        relevantDeliveries = relevantDeliveries.filter((delivery) => delivery && delivery.driver_id === driver.id);
      }
    }

    if (!relevantDeliveries || relevantDeliveries.length === 0) {
      return format(new Date(), 'yyyy-MM-dd');
    }

    const dates = [...new Set(relevantDeliveries.filter((delivery) => delivery && delivery.delivery_date).map((delivery) => delivery.delivery_date))];
    dates.sort((a, b) => b.localeCompare(a));

    return dates[0] || format(new Date(), 'yyyy-MM-dd');
  }, [filteredDeliveries, users]);

  const patientStoreData = getPatientStoreData();

  const [entityCounts, setEntityCounts] = useState({ patients: '...', companies: '...', cities: '...', stores: '...', users: '...' });

  useEffect(() => {if (!currentUser || !dataLoaded) return;setEntityCounts({ patients: patients.length, cities: cities.length, stores: stores.length, users: users.length });}, [currentUser, dataLoaded, patients.length, cities.length, stores.length, users.length]);

  // CRITICAL: Keep drivers + users in sync with appUsers at ALL times.
  // applyFullDataToState sets them during triggerFullDataLoad, but appUsers is seeded
  // much earlier (from offlineDB in useLayoutInit). This effect bridges that gap so the
  // sidebar, delivery form, and bulk edit form always have a populated drivers list.
  useEffect(() => {
    if (!appUsers || appUsers.length === 0) return;
    const mergedUsersMap = new Map();
    if (currentUser) mergedUsersMap.set(currentUser.id, currentUser);
    appUsers.forEach((appUser) => {
      if (!appUser || mergedUsersMap.has(appUser.user_id)) return;
      const pseudoUser = createMergedUser(null, appUser);
      if (pseudoUser) mergedUsersMap.set(pseudoUser.id, pseudoUser);
    });
    const allUsers = Array.from(mergedUsersMap.values()).filter(Boolean);
    const activeDrivers = sortUsers(allUsers.filter((u) =>
      u && Array.isArray(u.app_roles) &&
      (u.app_roles.includes('driver') || u.app_roles.includes('admin')) &&
      u.user_name && u.status === 'active'
    ));
    setUsers(allUsers);
    setDrivers(activeDrivers);
  }, [appUsers, currentUser]);
  const currentPayrollNetPay = usePayrollBadge(currentUser, appUsers, dataLoaded);
  // Oct 15 owner spec: payroll HISTORY accuracy is owned by the idle host
  // (THE-DESKTOP(Editor), PWA fallback) which verifies hourly and broadcasts
  // changed cycles; every other device applies the marker to its offline DB.
  usePayrollHistorySync(currentUser);

  // Calculate online user counts based on heartbeat (location_updated_at < 5 min = online)
  const onlineCounts = useMemo(() => {
    const ONLINE_THRESHOLD_MS = 5 * 60 * 1000; // 5 minutes
    const now = Date.now();

    const isHeartbeatActive = (au) => {
      if (!au?.location_updated_at) return false;
      return (now - new Date(au.location_updated_at).getTime()) < ONLINE_THRESHOLD_MS;
    };

    // Stores: a store is "online" if it has at least one dispatcher with an active heartbeat
    const onlineStores = new Set();
    appUsers.forEach((au) => {
      if (au?.app_roles?.includes('dispatcher') && isHeartbeatActive(au)) {
        au.store_ids?.forEach((storeId) => onlineStores.add(storeId));
      }
    });

    // Drivers online = active heartbeat AND on_duty/online status
    const onlineDrivers = appUsers.filter(
      (au) => au?.app_roles?.includes('driver') &&
        (au.driver_status === 'on_duty' || au.driver_status === 'online') &&
        isHeartbeatActive(au)
    );

    // All active users (dispatchers/admins online + drivers on_duty) by heartbeat
    const totalActiveUsers = appUsers.filter((au) => {
      if (!isHeartbeatActive(au)) return false;
      const isDriver = au?.app_roles?.includes('driver');
      if (isDriver) return au.driver_status === 'on_duty' || au.driver_status === 'online';
      return true; // dispatchers and admins count if heartbeat is active
    });

    const onlineNonDriverNonDispatcherUsers = appUsers.filter(
      (au) =>
      !au?.app_roles?.includes('driver') &&
      !au?.app_roles?.includes('dispatcher') &&
      isHeartbeatActive(au)
    );

    return {
      onlineStoresCount: onlineStores.size,
      onlineDriversCount: onlineDrivers.length,
      totalActiveUsersCount: totalActiveUsers.length,
      onlineNonDriverNonDispatcherUsersCount: onlineNonDriverNonDispatcherUsers.length
    };
  }, [appUsers, stores]);

  const adminNavigationItems = useMemo(() => getAdminNavigationItems({
    currentUser, entityCounts, onlineCounts, stores, drivers, users, adminImportEnabled
  }), [currentUser, entityCounts, onlineCounts, stores, drivers, users, adminImportEnabled]);

  const constructUrlWithParams = useCallback((baseUrl) => {
    const currentParams = new URLSearchParams(location.search);
    const url = new URL(baseUrl, window.location.origin);

    const cityParam = currentParams.get('city');
    if (cityParam) {
      url.searchParams.set("city", cityParam);
    }

    if (selectedStoreId && selectedStoreId !== 'all') {
      url.searchParams.set("store", selectedStoreId);
    } else {
      url.searchParams.delete("store");
    }

    return url.pathname + url.search;
  }, [location.search, selectedStoreId]);

  const getOverviewUrl = useCallback((pageName) => {
    const currentParams = new URLSearchParams(location.search);
    const url = new URL(createPageUrl(pageName), window.location.origin);

    const cityParam = currentParams.get('city');
    if (cityParam) {
      url.searchParams.set("city", cityParam);
    }

    if (selectedStoreId && selectedStoreId !== 'all') {
      url.searchParams.set("store", selectedStoreId);
    } else {
      url.searchParams.delete("store");
    }

    if (pageName === 'Deliveries') {
      const latestDate = getLatestDateWithDeliveries();
      url.searchParams.set("date", latestDate);
    }

    url.searchParams.delete('driver');
    url.searchParams.delete('search');
    return url.pathname + url.search;
  }, [location.search, selectedStoreId, getLatestDateWithDeliveries]);

  const getRouteNavigationUrl = useCallback((pageName) => {
    const currentParams = new URLSearchParams(location.search);
    const url = new URL(createPageUrl(pageName), window.location.origin);

    const cityParam = currentParams.get('city');
    if (cityParam) {
      url.searchParams.set("city", cityParam);
    }

    if (selectedStoreId && selectedStoreId !== 'all') {
      url.searchParams.set("store", selectedStoreId);
    } else {
      url.searchParams.delete("store");
    }

    if (pageName === 'Deliveries') {
      // CRITICAL: Use year/month only, not date
      const latestDate = getLatestDateWithDeliveries();
      const [y, m] = latestDate.split('-');
      url.searchParams.set("year", y);
      url.searchParams.set("month", m);
      return url.pathname + url.search;
    }

    return getOverviewUrl(pageName);
  }, [location.search, selectedStoreId, getLatestDateWithDeliveries, getOverviewUrl]);

  const handleStoreChange = useCallback((storeId) => {
    setSelectedStoreId(storeId);
    const urlParams = new URLSearchParams(window.location.search);
    if (storeId === 'all' || !storeId) {
      urlParams.delete('store');
    } else {
      urlParams.set('store', storeId);
    }
    window.history.replaceState({}, '', `${window.location.pathname}?${urlParams.toString()}`);
  }, []);

  const availableStoresForSelect = useMemo(() => {
    if (!currentUser || !stores.length) return [];

    let userStores = [];
    if (userHasRole(currentUser, 'admin')) {
      userStores = stores;
    } else if (currentUser.store_ids && currentUser.store_ids.length > 0) {
      userStores = stores.filter((store) => store && currentUser.store_ids.includes(store.id));
    } else if (currentUser.store_id) {
      userStores = stores.filter((store) => store && store.id === currentUser.store_id);
    }

    if (userHasRole(currentUser, 'admin') && userStores.length > 1) {
      return [{ id: 'all', name: 'All Stores' }, ...userStores];
    }
    return userStores;
  }, [currentUser, stores]);

  const deliveryDates = useMemo(() => {
    if (!deliveries || deliveries.length === 0) {
      return [];
    }

    const dateCountMap = {};
    deliveries.forEach((delivery) => {
      if (delivery && delivery.delivery_date) {
        if (!dateCountMap[delivery.delivery_date]) {
          dateCountMap[delivery.delivery_date] = 0;
        }
        dateCountMap[delivery.delivery_date]++;
      }
    });

    const dates = Object.keys(dateCountMap).map((dateStr) => {
      const [year, month, day] = dateStr.split('-').map(Number);
      const dateObj = new Date(year, month - 1, day);
      return {
        date: dateObj,
        dateStr: dateStr,
        count: dateCountMap[dateStr]
      };
    });

    dates.sort((a, b) => b.date.getTime() - a.date.getTime());

    return dates;
  }, [deliveries]);

  return (
    <AppErrorBoundary>
      <style>{getLayoutStyles({ branding, sidebarWidth })}</style>

      {/* Connection Recovery Banner - auto-shows on connection issues */}
      {/* ─── Global Overlays (modals, panels, banners) ────────────────────── */}
      <GlobalOverlays
        sidebarOpen={sidebarOpen}
        showMessaging={showMessaging}
        showInviteQRModal={showInviteQRModal}
        showCitySelectionPopup={showCitySelectionPopup}
        isFormOverlayOpen={isFormOverlayOpen}
        deviceRegistered={deviceRegistered}
        setDeviceRegistered={setDeviceRegistered}
        showInitRetryHint={showInitRetryHint}
        currentUser={currentUser}
        cities={cities}
        users={users}
        stores={stores}
        initialConversation={initialConversation}
        unreadMessageCount={unreadMessageCount}
        onRequestCloseOverlay={() => {
          if (sidebarOpen) setSidebarOpen(false);
          if (showMessaging) { setShowMessaging(false); setInitialConversation(null); }
          if (showInviteQRModal) setShowInviteQRModal(false);
          if (isFormOverlayOpen) window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
        }}
        handleCitySelected={handleCitySelected}
        setShowMessaging={setShowMessaging}
        setInitialConversation={setInitialConversation}
        setUnreadMessageCount={setUnreadMessageCount}
        setShowInviteQRModal={setShowInviteQRModal}
        setSidebarOpen={setSidebarOpen}
        pendingBlinkConversationId={pendingBlinkConversationId}
        setPendingBlinkConversationId={setPendingBlinkConversationId}
      />

      {isLoadingLayout ?
      <AppLoadingScreen showRetryHint={showInitRetryHint} onRetry={() => window.location.reload()} /> :
      !hasAccess || !currentUser ?
      <AuthRedirectScreen /> :
      // DEVICE CHOOSER OWNS THE SCREEN (owner report Dec 7 2026, video): on a device
      // with no registered UserDevice the boot pauses for the chooser but used to
      // release the loading gate, so the whole dashboard mounted behind it (map, GPS
      // tracker, header, bottom nav) and its work (location prompts, native
      // permission sheet, map gestures) competed with the chooser for touches, which
      // is why a device row could not be tapped and the panel would not close. Until
      // a device is registered nothing but the chooser may render; registration
      // dispatches deviceRegistrationCompleted, init resumes, and the app mounts.
      awaitingDeviceChooser ?
      <AppLoadingScreen showRetryHint={false} onRetry={() => window.location.reload()} /> :

      <UserProvider initialUser={currentUser}>
           <AppDataProvider value={{
          deliveries: deliveries || [], patients: patients || [], stores: stores || [], drivers: drivers || [], users: users || [], appUsers: appUsers || [], cities: cities || [], currentUser: effectiveCurrentUser,
          squareLocationConfigs: squareLocationConfigs || [],
          isDataLoaded: dataLoaded, refreshData: triggerFullDataLoadRef.current, updateDeliveriesLocally, updateAppUsersLocally,
          applyDeliveryChangesLocally: ({ upserts = [], deleteIds = [] }) => setDeliveries((prev) => {const map = new Map((prev || []).filter(Boolean).map((item) => [item?.id, item]).filter(([id]) => !!id));(deleteIds || []).forEach((id) => map.delete(id));(upserts || []).forEach((item) => {if (item?.id) {const existing = map.get(item.id);const base = existing ? { ...existing, ...item } : item;/* applyRealtimeMergeWithLockout applies the global terminal-stickiness guard even when no per-delivery lock is armed (receiving devices) — prevents stale WS/server payloads from resurrecting just-terminal stops. */map.set(item.id, existing ? applyRealtimeMergeWithLockout(item.id, base, existing) : base);}});return Array.from(map.values());}),
          applyAppUserChangesLocally,
          applyPatientChangesLocally: ({ upserts = [], deleteIds = [] }) => setPatients((prev) => {const map = new Map((prev || []).filter(Boolean).map((item) => [item?.id, item]).filter(([id]) => !!id));(deleteIds || []).forEach((id) => map.delete(id));(upserts || []).forEach((item) => {if (item?.id) map.set(item.id, map.has(item.id) ? { ...map.get(item.id), ...item } : item);});const _next = Array.from(map.values());if (typeof window !== 'undefined') window.__appPatients = _next;return _next;}),
          updatePatientsLocally: ({ upserts = [], deleteIds = [] }) => setPatients((prev) => {const map = new Map((prev || []).filter(Boolean).map((item) => [item?.id, item]).filter(([id]) => !!id));(deleteIds || []).forEach((id) => map.delete(id));(upserts || []).forEach((item) => {if (item?.id) map.set(item.id, map.has(item.id) ? { ...map.get(item.id), ...item } : item);});const _next = Array.from(map.values());if (typeof window !== 'undefined') window.__appPatients = _next;return _next;}),
          isFormOverlayOpen: isFormOverlayOpen, setIsFormOverlayOpen: setIsFormOverlayOpen, isEntityUpdating: isEntityUpdating, setIsEntityUpdating: setIsEntityUpdating,
          smartRefreshActivity: smartRefreshActivity, setSmartRefreshActivity: setSmartRefreshActivity, setOnSmartRefreshComplete: (callback) => {onSmartRefreshCompleteRef.current = callback;},
          dataReadyForSelectedDate: dataLoaded, dataSource: dataSource,
          // Persisted FAB map phase — read by Dashboard on mount to restore last user-set phase
          initialFabPhase: initialFabPhase,
        }}>
            <div className={`app-container ${isTabletPortrait ? 'tablet-portrait' : isMobile ? 'mobile-device' : 'desktop-device'} ${(isMobile || isTabletPortrait) ? 'chrome-mobile' : 'chrome-desktop'}`}>
              {(isMobile || isTabletPortrait) && sidebarOpen &&
            <div
              className="sidebar-overlay"
              onClick={() => setSidebarOpen(false)} />
            }

                {/* Sidebar */}
                <AppSidebar
                  sidebarOpen={sidebarOpen}
                  setSidebarOpen={setSidebarOpen}
                  branding={branding}
                  appVersion={sidebarVersion}
                  buildsAheadCount={buildsAheadCount}
                  liveVersionLabel={liveVersionLabel}
                  // OWNER REQUEST (Nov 25 2026): on a phone the drawer stayed open
                  // over the change log, hiding the panel behind it. Opening the log
                  // closes the sidebar first, on every device size.
                  onOpenUpdateLog={isOwnerDevice ? () => { setSidebarOpen(false); setShowUpdateLog(true); } : undefined}
                  latestBuildNumber={latestBuild?.buildNumber ?? null}
                  hasWebUpdate={hasWebUpdate}
                  autoUpdatedNotice={autoUpdatedNotice}
                  autoUpdatedAtLabel={autoUpdatedAtLabel}
                  onAutoUpdatedDismiss={() => setAutoUpdatedNotice(false)}
                  currentUser={effectiveCurrentUser}
                  setCurrentUser={setCurrentUser}
                  currentPageName={currentPageName}
                  stores={stores}
                  cities={cities}
                  drivers={drivers}
                  users={users}
                  appUsers={appUsers}
                  patients={patients}
                  filteredDeliveries={filteredDeliveries}
                  deliveries={deliveries}
                  screenWidth={screenWidth}
                  unreadMessageCount={unreadMessageCount}
                  setUnreadMessageCount={setUnreadMessageCount}
                  setShowMessaging={setShowMessaging}
                  setInitialConversation={setInitialConversation}
                  setShowInviteQRModal={setShowInviteQRModal}
                  entityCounts={entityCounts}
                  adminNavigationItems={adminNavigationItems}
                  adminImportEnabled={adminImportEnabled}
                  setAdminImportEnabled={setAdminImportEnabled}
                  themePreference={themePreference}
                  handleThemeChange={handleThemeChange}
                  setShowPatientImport={setShowPatientImport}
                  setShowDeliveryImport={setShowDeliveryImport}
                  constructUrlWithParams={constructUrlWithParams}
                  getRouteNavigationUrl={getRouteNavigationUrl}
                  getOverviewUrl={getOverviewUrl}
                  currentPayrollNetPay={currentPayrollNetPay}
                  onlineCounts={onlineCounts}
                  totalRoutesCount={totalRoutesCount}
                />

                {/* Resizable Divider for Sidebar - Only on desktop */}
                {!isMobile &&
            <ResizableDivider
              storageKey="rxdeliver_sidebar_width"
              defaultWidth={260}
              minWidth={200}
              maxWidth={400}
              onWidthChange={(width) => {
                setSidebarWidth(width);
                // Save to user settings (debounced via localStorage in ResizableDivider, but also save to backend)
                if (currentUser?.id) {
                  saveSetting(currentUser.id, 'sidebar_width', width);
                }
              }} />
            }

              {/* Main Content Area */}
              <div className="main-content-area">

                {/* Mobile Header - Integrated header with logo/back button + controls */}
                {(isMobile || isTabletPortrait) &&
              <MobileHeader
                logo={branding.logo_url}
                sidebarOpen={sidebarOpen}
                unreadMessageCount={unreadMessageCount}
                onMessagingClick={() => navigate('/Messages')}
                isMobile={isMobile}
                isTabletPortrait={isTabletPortrait}
                currentUser={currentUser}
                themePreference={themePreference}
                onThemeChange={handleThemeChange}
                cities={cities}
                onInviteQRClick={() => setShowInviteQRModal(true)}
                onCurrentUserUpdate={async () => {
                  clearUserCache();
                  const refreshedUser = await getEffectiveUser();
                  if (refreshedUser) {
                    setCurrentUser(refreshedUser);
                  }
                }}
                isOverlayOpen={sidebarOpen || showMessaging || showInviteQRModal || showCitySelectionPopup || isFormOverlayOpen}
                hasWebUpdate={hasWebUpdate}
                autoUpdatedNotice={autoUpdatedNotice}
                  autoUpdatedAtLabel={autoUpdatedAtLabel}
                onAutoUpdatedDismiss={() => setAutoUpdatedNotice(false)} />
              }

                    <main className="flex-1 overflow-hidden relative flex flex-col" style={{ background: 'var(--bg-slate-50)' }}>
                    <PageTransition>
                      {children}
                    </PageTransition>
                    </main>

                    {/* Mobile Bottom Nav - inside main-content-area so flex column shrinks main naturally */}
                    {/* Bottom nav shows only on mobile phones (portrait) and tablet-portrait — never in landscape */}
                    {currentUser && isMobile &&
              <MobileBottomNav ref={bottomNavRef} currentUser={effectiveCurrentUser} currentPageName={currentPageName} onSidebarToggle={() => setSidebarOpen(true)} hasApkUpdate={hasApkUpdate} />
              }
              </div>
            </div>
            <GuideAssistant />
            <DeviceReloadCommand />
            {/* OWNER REQUEST (Dec 19 2026): an in-app toast whenever a non-driver
                account opens the app or signs in. Owner/admin viewers only. */}
            <NonDriverSignInAlerts currentUser={currentUser} />
            {/* OWNER RULE (Dec 20 2026): last_seen_at is stamped on a genuine app
                open, at most once per 5 minutes away, so an already-open store
                tablet or PWA still announces itself. Drivers are skipped. */}
            <PresenceStamp currentUser={currentUser} appUsers={appUsers} />
            {/* Automatic break / off-duty detector — App Owner only for testing (Nov 6 2026) */}
            <AutoIdleDetector currentUser={currentUser} />
            {/* Emergency system (crash prompt + 5 s map long-press SOS).
                Owner-device pilot only (Nov 14 2026): the component itself
                returns null for every non-owner, so nobody else can trip or
                receive an alert yet. */}
            <EmergencyController currentUser={currentUser} />
            <TestModeBanner />
            {/* Owner-only queue: patient portal PIN reset requests (Dec 2026) */}
            <OwnerPinResetDialog currentUser={currentUser} />
            {/* Dispatcher geo-fence — mobile-only, full-screen block when off-site (Sep 15, 2026) */}
            <DispatcherLocationGate />
          </AppDataProvider>
          </UserProvider>
      }

      {/* OptimizationSpinner removed — KITT bar now in DashboardView */}
      <PatientViewOverlay />
      {/* Version update summary — owner only, once per detected publish */}
      {buildUpdateEntries && buildUpdateEntries.length > 0 && (
        <BuildUpdateDialog
          entries={applyAudienceOverrides(buildUpdateEntries, audienceOverrides)}
          versionLabel={sidebarVersion}
          onClose={() => setBuildUpdateEntries(null)}
          onSetAudience={isOwnerDevice ? handleSetAudience : undefined}
        />
      )}
      {showUpdateLog && updateLogEntries.length > 0 && (
        <BuildUpdateDialog
          entries={applyAudienceOverrides(updateLogEntries, audienceOverrides)}
          versionLabel={publishedBuildNumber ? `${sidebarVersion} · live v${publishedBuildNumber}` : sidebarVersion}
          onClose={() => setShowUpdateLog(false)}
          onSetAudience={isOwnerDevice ? handleSetAudience : undefined}
        />
      )}
    </AppErrorBoundary>);
}

// OWNER REPORT (Nov 18 2026): this screen said "Redirecting to login..." and then
// did nothing at all — there was no navigation, so a weak-connection auth timeout
// left the app stuck on a spinner-shaped dead end. It now really navigates to
// /login (and offers manual buttons in case the router is wedged).
function AuthRedirectScreen() {
  useEffect(() => {
    const t = setTimeout(() => {
      try {
        if (window.location.pathname !== '/login') window.location.replace('/login');
      } catch { /* noop */ }
    }, 1200);
    return () => clearTimeout(t);
  }, []);
  return (
    <div className="h-screen flex items-center justify-center bg-slate-50">
      <div className="text-center p-8">
        <h2 className="text-2xl font-bold text-slate-900 mb-4">RxDeliver</h2>
        <p className="text-slate-600 mb-2">Taking you to the login screen...</p>
        <p className="text-sm text-slate-500 mb-6">If nothing happens in a few seconds, tap below.</p>
        <div className="flex items-center justify-center gap-3">
          <button
            type="button"
            onClick={() => { window.location.replace('/login'); }}
            className="px-4 py-2 rounded-lg bg-slate-900 text-white text-sm font-medium"
          >
            Go to login
          </button>
          <button
            type="button"
            onClick={() => { window.location.reload(); }}
            className="px-4 py-2 rounded-lg border border-slate-300 text-slate-700 text-sm font-medium"
          >
            Refresh
          </button>
        </div>
      </div>
    </div>
  );
}