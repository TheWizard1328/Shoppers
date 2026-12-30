import React from 'react';
import RecoveringLogo from '@/components/common/RecoveringLogo';
import { useDevice } from '@/components/utils/DeviceContext';
import { useState, useEffect, useMemo, useCallback } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { globalFilters } from '../utils/globalFilters';

// ── Fridge temp thresholds for sidebar driver badges ──────────────────────
let _sidebarFridgeCfg = { safe_min: 2, safe_max: 6, danger_buffer: 2 };
(async () => {
  try {
    const { getAppSettingRows } = await import('@/components/utils/appSettingsCache');
    const s = await getAppSettingRows('refresh_intervals');
    const ft = s?.[0]?.setting_value?.fridge_temp_settings;
    if (typeof ft?.safe_min === 'number') _sidebarFridgeCfg.safe_min = ft.safe_min;
    if (typeof ft?.safe_max === 'number') _sidebarFridgeCfg.safe_max = ft.safe_max;
    if (typeof ft?.danger_buffer === 'number') _sidebarFridgeCfg.danger_buffer = ft.danger_buffer;
  } catch (_) {}
})();
import { userHasRole, isAppOwner, isSquareBlocked, isSidebarRestricted } from '../utils/userRoles';
// CODE SCAN (Nov 24 2026, #2 follow-up): the 158KB balances module used to be imported
// statically here, which kept it in the boot bundle. Only the colour scale is needed
// eagerly; the loader and the two dialogs are lazy chunks now.
import { BALANCE_LEVELS } from '../square/balanceLevels';
const SidebarSquareData = React.lazy(() => import('./SidebarSquareData'));
const SquareLowBalanceAlert = React.lazy(() => import('../square/SquareLowBalanceAlert'));
const SquareBalanceRequestDialog = React.lazy(() => import('../square/SquareBalanceRequestDialog'));
import { edmontonWallString } from '../utils/albertaTime';
import { useBookedOffBadge } from './useBookedOffBadge';

import { MoreVertical, LayoutDashboard, Users, Package, Building, Truck, DollarSign, BarChart3, Smartphone, CalendarDays, Thermometer, Settings, FolderLock, Activity, Wallet, CreditCard, FileText, ReceiptText } from 'lucide-react';
import { isMobileDevice as isMobileDeviceForTheme } from '../utils/deviceUtils';
import { DropdownMenu, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import SettingsMenu from './SettingsMenu';
import DriverStatusToggle from './DriverStatusToggle';
import LocationTrackingToggle from './LocationTrackingToggle';
import SidebarDivider from './SidebarDivider';
import UpdateArrow from '../common/UpdateArrow';
import { markUpdateRequestedByUser } from '../utils/updateNoticeStamp';
import UpdateInfoBalloon from '../common/UpdateInfoBalloon';
import SidebarSectionLabel from './SidebarSectionLabel';
import SidebarUserFooter from './SidebarUserFooter';
import DriverAvailabilityPanel from './DriverAvailabilityPanel';
import DispatcherRefundBanner from '@/components/dashboard/DispatcherRefundBanner';
import { useSidebarHostsRefundBadge } from '@/components/utils/refundBadgePlacement';
import AdminNavigationSection from './AdminNavigationSection';
import QuickStats from './DashboardQuickStats';
import BatteryIndicator from './BatteryIndicator';
import { base44 } from '@/api/base44Client';
import { getEffectiveUser, clearUserCache } from '../utils/auth';
import { getAppSettings, invalidateConfigCache } from '@/components/utils/configCache';
import { fetchActiveCodItems, invalidateActiveCodItems, computeOutstandingCodByDriver } from '../utils/codTotalCalculator';
import { createPageUrl } from '../../utils';
import { useSidebarEntitySubscriptions } from './useSidebarEntitySubscriptions';
import { useAndroidAppUpdateCheck, NativeUpdateBadge } from '../utils/nativeAppUpdateCheck';
import { hardRefreshToNewBuild } from '@/components/utils/updateLoopGuard';

/**
 * AppSidebar
 * All sidebar JSX extracted from Layout.jsx.
 * Receives props from Layout; zero internal state.
 */
export default function AppSidebar({
  sidebarOpen, setSidebarOpen,
  branding, appVersion, buildsAheadCount, liveVersionLabel, onOpenUpdateLog,
  currentUser, setCurrentUser,
  currentPageName,
  stores, cities, drivers, users, appUsers,
  patients,
  filteredDeliveries,
  deliveries,
  screenWidth,
  unreadMessageCount, setUnreadMessageCount,
  setShowMessaging, setInitialConversation,
  setShowInviteQRModal,
  entityCounts,
  adminNavigationItems,
  adminImportEnabled, setAdminImportEnabled,
  themePreference, handleThemeChange,
  setShowPatientImport, setShowDeliveryImport,
  constructUrlWithParams,
  getRouteNavigationUrl,
  getOverviewUrl,
  currentPayrollNetPay,
  onlineCounts,
  totalRoutesCount,
  latestBuildNumber,
  hasWebUpdate,
  autoUpdatedNotice,
  autoUpdatedAtLabel = null,
  onAutoUpdatedDismiss
}) {
  const { isMobile, isTabletPortrait, isWideScreenMobile, deviceType } = useDevice();
  const navigate = useNavigate();

  // Tracks a logo image that failed to load (expired/signed URL, CDN blip) so we
  // swap to the green Rx badge fallback instead of leaving a blank gap. Resets
  // whenever a new logo URL is supplied.
  // The sidebar mark is the RxDeliver APP logo, always. It is NOT company
  // branding: Wizard Worxx and RGistics are Company records whose logos belong
  // in company contexts, and neither should ever replace this icon (owner rule,
  // Nov 6 2026). Bundled at 16 KB so it renders on weak store Wi-Fi.
  const APP_LOGO_URL = '/icons/app-logo-192.png';

  // Native Android APK update check — lights up a "New" badge beside the User
  // Settings link when a newer build is available (same check as the Settings
  // page Native App section, using the build number Layout already fetches).
  const { updateAvailable: nativeAppUpdateAvailable } = useAndroidAppUpdateCheck(latestBuildNumber);

  // CTRL/CMD + click on the app logo opens User Settings — the only entry point
  // for dispatchers (who don't get the sidebar link). Admins/drivers keep their
  // normal sidebar link.
  const isDispatcherOnly = userHasRole(currentUser, 'dispatcher') &&
  !userHasRole(currentUser, 'admin') && !userHasRole(currentUser, 'driver');
  // The ⋮ menu button (navigation panel) is visible on tablet landscape OR for
  // desktop admins/drivers with cities. When visible, the web update arrow +
  // info balloon prefer the MENU BUTTON over the app icon.
  const menuBtnVisible = deviceType === 'Tablet' && !isTabletPortrait ||
  !isMobile && !isTabletPortrait && (userHasRole(currentUser, 'admin') || userHasRole(currentUser, 'driver')) && cities && cities.length > 0;
  const handleLogoClick = (e) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    navigate(createPageUrl('Settings'));
    setSidebarOpen(false);
  };

  // Subscribe to all key entities for real-time sidebar updates
  useSidebarEntitySubscriptions(currentUser);

  // Resolve the currently selected driver so the toggle targets them (admin only)
  const selectedDriverId = globalFilters.getSelectedDriverId();
  const selectedDriverAppUser = useMemo(() => {
    if (!userHasRole(currentUser, 'admin')) return null;
    if (!selectedDriverId || selectedDriverId === 'all') return null;
    return (appUsers || []).find((au) => au && au.user_id === selectedDriverId) || null;
  }, [currentUser, selectedDriverId, appUsers]);

  // Build a merged user object the toggle can use as targetUser
  const selectedDriverTarget = useMemo(() => {
    if (!selectedDriverAppUser) return null;
    const baseUser = (users || []).find((u) => u && u.id === selectedDriverAppUser.user_id);
    return {
      ...(baseUser || {}),
      ...selectedDriverAppUser,
      id: selectedDriverAppUser.user_id,
      driver_status: selectedDriverAppUser.driver_status || 'off_duty',
      current_latitude: selectedDriverAppUser.current_latitude,
      current_longitude: selectedDriverAppUser.current_longitude
    };
  }, [selectedDriverAppUser, users]);

  // ── Show All driver markers (dashboard Stats card toggle) ──
  // OWNER RULE (Dec 2 2026): the COD's to Collect badge reports the fleet total in
  // Show All mode as well as All Drivers mode. The value comes from the LIVE shared
  // filter state the dashboard publishes — reading the UserSettings cache instead
  // left The-Desktop(editor) stuck on the fleet total while one driver was selected.
  const [showAllDriverMarkers, setShowAllDriverMarkers] = useState(() => globalFilters.getShowAllDriverMarkers());
  // Bumped whenever the shared filters change so the badge recomputes for the
  // newly selected driver even when nothing else in the sidebar re-renders.
  const [filterRevision, setFilterRevision] = useState(0);
  useEffect(() => {
    const syncFilters = () => {
      setShowAllDriverMarkers(globalFilters.getShowAllDriverMarkers());
      setFilterRevision((r) => r + 1);
    };
    const unsubFilters = globalFilters.subscribe(syncFilters);
    window.addEventListener('showAllDriverMarkersChanged', syncFilters);
    syncFilters();
    return () => {
      try { unsubFilters?.(); } catch {}
      window.removeEventListener('showAllDriverMarkersChanged', syncFilters);
    };
  }, []);

  // ── COD's to Collect badge ──
  // OWNER SPEC (Dec 2 2026, w57): the badge must agree with the COD's to Collect
  // page — the ACTIVE Square COD catalogue items, across every date, because an
  // uncollected COD from an earlier day is still money to collect. Delivery rows
  // alone cannot tell: a Cash COD stays open in the catalogue until it is
  // processed, while a COD already collected in Square has no active item.
  const [codToCollect, setCodToCollect] = useState(null);
  useEffect(() => {
    let alive = true;
    let debounce = null;
    const run = async (force = false) => {
      try {
        const items = await fetchActiveCodItems({ force });
        const selectedId = globalFilters.getSelectedDriverId();
        const selectedName = (appUsers || []).find((u) => String(u?.id) === String(selectedId))?.full_name
          || (drivers || []).find((d) => String(d?.id) === String(selectedId))?.full_name
          || null;
        const value = await computeOutstandingCodByDriver({
          items,
          deliveries,
          driverId: selectedId,
          driverName: selectedName,
          includeAllDrivers: selectedId === 'all' || showAllDriverMarkers,
        });
        if (alive) setCodToCollect(value);
      } catch (err) {
        console.warn('[codBadge] compute failed:', err?.message || String(err));
        if (alive) setCodToCollect(0);
      }
    };
    run();
    let unsub = null;
    try {
      unsub = base44.entities.SquareCatalogItems.subscribe(() => {
        invalidateActiveCodItems();
        if (debounce) clearTimeout(debounce);
        debounce = setTimeout(() => run(true), 5000);
      });
    } catch {}
    return () => {
      alive = false;
      if (debounce) clearTimeout(debounce);
      try { unsub?.(); } catch {}
    };
  }, [filterRevision, showAllDriverMarkers, deliveries]);

  // Booked-off scheduling badge — shared hook keeps AppSidebar + MobileBottomNav in sync
  const { count: bookedOffCount } = useBookedOffBadge(currentUser);

  // ── Square card balance badge ──
  // Admin/owner: combined balance of ALL cards. Driver: cards for the stores on
  // their route today (fallback: their assigned stores). Dispatcher: the card for
  // their own store(s) — and the link stays unclickable for them.
  const sidebarHostsRefundBadge = useSidebarHostsRefundBadge();
  const sqIsAdmin = userHasRole(currentUser, 'admin') || isAppOwner(currentUser);
  const sqIsDriver = !sqIsAdmin && userHasRole(currentUser, 'driver');
  const sqIsDispatcher = !sqIsAdmin && !sqIsDriver && userHasRole(currentUser, 'dispatcher');
  // Store owner: dispatcher-like card balances, scoped to their own stores.
  const sqIsStoreOwner = !sqIsAdmin && !sqIsDriver && !sqIsDispatcher && userHasRole(currentUser, 'store_owner');
  // OWNER DIRECTIVE (Dec 15 2026): "need to fix it so that Riyaz does not see the
  // Square Card Balances link or page", then "Actually Riyaz Should not see any of
  // the Square links or pages." Riyaz holds app_roles ['admin','driver'], so every
  // role gate below would open the whole Square section for him; the exclusion is
  // by account, not by role. It removes the Square section label, COD's to Collect,
  // Card Balances, Card Locations and Finance Audit, plus the badge data feed and
  // the low-balance alert. The pages themselves are refused in SquareAccessGate.
  const squareBlocked = isSquareBlocked(currentUser);
  // Same account list, wider scope: the owner also closed the Admin section,
  // Driver Activity and Scheduling to Riyaz (Dec 15 2026).
  const sidebarRestricted = isSidebarRestricted(currentUser);
  // Admin Metrics is no longer part of the Admin section — it is its own row in
  // the band between Drivers and Driver Activity — so it stays for the same
  // accounts the Admin list used to give it to.
  const canSeeAdminMetrics = userHasRole(currentUser, 'admin') || isAppOwner(currentUser);
  // A store-owner-only account (no admin role) — the interface that must not
  // carry Card Locations or Finance Audit.
  const isStoreOwnerOnlyViewer = userHasRole(currentUser, 'store_owner') && !userHasRole(currentUser, 'admin');

  // ── Dispatcher card top-up request dialog ──
  // Dispatchers can't open the balances page — clicking the Square Balances
  // link opens a dialog that asks the App Owner for more money on a card.
  const [showBalanceRequest, setShowBalanceRequest] = useState(false);
  // Square data arrives from the lazily-loaded SidebarSquareData chunk.
  const [sqData, setSqData] = useState({ ready: false, byLocId: null, storeToLoc: null, badge: null, scopeEmpty: false });
  const handleSqData = useCallback((d) => setSqData(d), []);
  const sqReady = sqData.ready;
  const sqByLocId = sqData.byLocId;
  const sqStoreToLoc = sqData.storeToLoc;
  // Owner spec (Nov 11 2026): the badge scope follows the SELECTED date in the
  // global filters (never the current date). Falls back to today only when no
  // date is set at all.
  const sqSelectedDate = String(globalFilters.getSelectedDate?.() || '').slice(0, 10) ||
    edmontonWallString(new Date()).slice(0, 10);
  // Badge, scope and the two dialogs' Maps all come from SidebarSquareData.
  const sqBadge = sqData.badge;
  const sqScopeEmpty = sqData.scopeEmpty;
  const sqBadgeLabel = sqBadge != null ?
  `$${Math.round(sqBadge.total).toLocaleString()}` :
  sqReady && sqScopeEmpty ? 'N/A' : '…';
  const sqBadgeStyle = sqBadge == null ? { background: 'var(--bg-slate-200)' } : BALANCE_LEVELS[sqBadge.level] ? { background: BALANCE_LEVELS[sqBadge.level].chipBg, color: BALANCE_LEVELS[sqBadge.level].chipText } : { background: 'var(--bg-slate-200)' };

  // Pending doc access requests badge
  const [pendingDocRequestCount, setPendingDocRequestCount] = useState(0);
  // Dispatcher-specific doc badges: red = pending requests count, green = approved+unviewed count
  const [dispatcherDocBadges, setDispatcherDocBadges] = useState({ pending: 0, approvedUnviewed: 0 });

  useEffect(() => {
    if (!currentUser?.id) return;
    const fetchPending = async () => {
      try {
        if (userHasRole(currentUser, 'admin')) {
          const requests = await base44.entities.DocAccessRequest.filter({ status: 'pending' }, '-requested_at', 100);
          setPendingDocRequestCount((requests || []).length);
        } else if (userHasRole(currentUser, 'driver')) {
          const requests = await base44.entities.DocAccessRequest.filter({ driver_id: currentUser.id, status: 'pending' }, '-requested_at', 50);
          setPendingDocRequestCount((requests || []).length);
        } else if (userHasRole(currentUser, 'dispatcher')) {
          const allMyRequests = await base44.entities.DocAccessRequest.filter({ requester_id: currentUser.id }, '-requested_at', 100);
          const now = new Date();
          const pending = (allMyRequests || []).filter((r) => r.status === 'pending').length;
          const approvedUnviewed = (allMyRequests || []).filter((r) => {
            if (r.status !== 'approved') return false;
            if (r.first_viewed_at) return false; // already viewed
            if (r.expires_at && now > new Date(r.expires_at)) return false; // expired
            return true;
          }).length;
          setDispatcherDocBadges({ pending, approvedUnviewed });
          setPendingDocRequestCount(pending + approvedUnviewed);
        }
      } catch (_) {}
    };
    fetchPending();
    const unsubscribe = base44.entities.DocAccessRequest.subscribe(() => fetchPending());
    return unsubscribe;
  }, [currentUser?.id]);

  return (
    <>
{/* Sidebar */}
<div className={`app-sidebar ${sidebarOpen ? 'sidebar-open' : ''} border-r flex flex-col z-[200] bg-surface border-surface`}>
  {/* OWNER CLEANUP Nov 6 2026: "clean up the extra white space on both sides of
      the app logo". The header carried a full p-4 (16px) frame plus a 12px row
      gap, which read as dead space around the 64px icon. Padding is now 8px
      horizontally / 10px vertically and the icon-to-text gap is 8px. Nothing
      inside changed size. */}
  {/* OWNER Nov 6 2026 (2nd pass): "I didn't want the logistics part to get
      truncated - reduce the space between the logo column and the text column so
      the text moves left and gets more room." So the gaps and side padding are
      squeezed instead of the label: px-1.5 -> px-1, logo/text gap 4px -> 2px,
      column gap 4px -> 2px. "Pharmacy Logistics" is back to its full width with
      no ellipsis. */}
  <div className="border-b px-1 py-1.5 flex-shrink-0 border-surface">
    <div className="flex items-center justify-between gap-0.5">
      {/* min-w-0 + flex-1 lets this column shrink; the controls on the right are
          shrink-0 so the text can never ride underneath the ⋮ menu button. */}
      <div className="flex items-center gap-0.5 min-w-0 flex-1 overflow-hidden">
        {/* OWNER REQUEST Nov 6 2026: the X close button is gone. Tapping outside
            the panel already closes the sidebar, and the X ate horizontal room
            next to the logo. */}
        {/* App icon — anchors the desktop web-update arrow + info balloon
                                 for ALL roles (dispatchers get the static version; drivers/admins
                                 get the standard repeating balloon). */}
        <div className="relative flex-shrink-0" data-update-logo-btn>
        <RecoveringLogo
                  src={APP_LOGO_URL}
                  alt="RxDeliver"
                  onClick={handleLogoClick}
                  title={isDispatcherOnly ? 'Ctrl + Click for Settings' : ''}
                  className={`rounded object-contain w-16 h-16 ${isDispatcherOnly ? 'cursor-pointer select-none' : ''}`}
                  style={{ filter: 'var(--image-filter, none)' }}
                  fallback={
                    <div
                      onClick={handleLogoClick}
                      title={isDispatcherOnly ? 'Ctrl + Click for Settings' : ''}
                      className={`w-10 h-10 rounded bg-emerald-700 flex items-center justify-center flex-shrink-0 ${isDispatcherOnly ? 'cursor-pointer select-none' : ''}`}>
                      <span className="text-white font-bold text-sm">Rx</span>
                    </div>
                  } />
          {!isMobile && !isTabletPortrait && hasWebUpdate && !menuBtnVisible && <UpdateArrow type="web" size={12} />}
        </div>

        {/* Text block: tight leading, no wrapping. "Pharmacy Logistics" used to
            break onto a second line when the panel was narrow, which pushed the
            version rows and Change Logs down and looked ragged. */}
        <div className="flex flex-col min-w-0 leading-tight">
          <h2 className="font-bold text-lg text-body leading-tight whitespace-nowrap">
            {'RxDeliver'}
          </h2>
          <p className="text-xs text-soft whitespace-nowrap leading-tight">Pharmacy Logistics</p>
          <div className="flex items-start gap-1">
            {/* OWNER LAYOUT (Nov 6 2026): TWO rows, always stacked — the preview
                version on top and the live version in parentheses underneath.
                They used to share one flex row, so on a phone the live number was
                pushed off the panel and the owner only ever saw one number. */}
            <div className="flex flex-col text-left leading-tight">
              <p className="text-xs text-soft">
                {appVersion}
                {/* Owner-only builds-ahead counter. */}
                {buildsAheadCount > 0 && (
                  <span className="ml-1 font-semibold text-amber-600">(+{buildsAheadCount})</span>
                )}
              </p>
              {liveVersionLabel && (
                <p className="text-[11px] text-soft whitespace-nowrap">({liveVersionLabel})</p>
              )}
            </div>
            {!isMobile && !isTabletPortrait && !isWideScreenMobile && !(deviceType === 'Tablet' && !isTabletPortrait) && <BatteryIndicator />}
          </div>
          {onOpenUpdateLog && (
            <button
              type="button"
              onClick={onOpenUpdateLog}
              title="View the change log"
              /* No gap above or below: the -mt-1 pull is gone and leading-none
                 keeps the link flush to the version rows (owner Nov 6 2026). */
              /* index.css forces min-height:44px on every button, which boxed this
                 11px label with dead space above and below (owner report Nov 8 2026).
                 The class utilities win over the element rule, so it collapses tight. */
              className="mt-0 p-0 h-auto min-h-0 leading-none text-[11px] font-semibold text-emerald-700 text-left hover:text-emerald-800 hover:underline cursor-pointer"
            >
              Change Logs
            </button>
          )}
        </div>
      </div>

      {/* Web-update info balloon (desktop, all roles) — expands to the right
                               of the app icon. Dispatchers: STATIC (no hide timer). Drivers/admins:
                               standard auto-hide + 3-minute re-show so it reminds without camping.
                               Tapping (or pressing F5) reloads the app to pick up the new build. */}
      {!isMobile && !isTabletPortrait &&
            <UpdateInfoBalloon
              active={!!hasWebUpdate || !!autoUpdatedNotice}
              anchorSelector={menuBtnVisible ? "[data-update-menu-btn]" : "[data-update-logo-btn]"}
              direction="right"
              offsetY={18}
              // OWNER REQUEST (Nov 25 2026): the balloon stays on screen until the
              // app is updated or restarted for EVERYONE, not just dispatchers —
              // no 10s auto-hide and no 3-minute re-show cycle.
              persistent
              accent="#10b981"
              icon={hasWebUpdate ? "⬆️" : "✅"}
        timeLabel={!hasWebUpdate ? autoUpdatedAtLabel : null}
              title={hasWebUpdate ? "Update available" : "Update installed"}
              message={hasWebUpdate ?
              "A new version of RxDeliver is ready. Click here to refresh, or press F5." :
              "Your app was just updated automatically to the latest version."}
              cta={hasWebUpdate ? "Click to update" : "Got it"}
              onClick={() => {
                // Fresh update still pending = the normal refresh path wins.
                if (hasWebUpdate) {
                  // Owner rule (Dec 17 2026): only a tapped update prompt earns
                  // the "Update installed" balloon after the restart.
                  markUpdateRequestedByUser();
                  try {clearUserCache();} catch (_) {/* silent — reload still picks up the build */}
                  hardRefreshToNewBuild('manual_update');
                  return;
                }
                // Just the "we auto-updated you" confirmation — dismiss the balloon.
                if (onAutoUpdatedDismiss) onAutoUpdatedDismiss();
              }} />

            }

      <div className="flex items-center gap-1 shrink-0">
        {/* Show controls in navigation panel when tablet landscape OR landscape mobile */}
        {deviceType === 'Tablet' && !isTabletPortrait || !isMobile && !isTabletPortrait && (userHasRole(currentUser, 'admin') || userHasRole(currentUser, 'driver')) && cities && cities.length > 0 ?
              <>
            {/* Layout: [menu ⋮ on top, battery below] | [status toggle] */}
            <div className="flex items-center gap-1">
              {/* Left column: menu ⋮ on top, battery below */}
              <div className="flex flex-col items-center gap-1">
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button aria-label="More options" variant="ghost" size="sm" className="h-8 w-8 p-0 relative" data-update-menu-btn>
                      <MoreVertical className="w-4 h-4 text-slate-500 dark:text-slate-400" />
                      {/* Web-update arrow + balloon anchor here (preferred) whenever this
                                         menu button is visible — the app icon copy is the fallback. */}
                      {hasWebUpdate && <UpdateArrow type="web" size={8} />}
                    </Button>
                  </DropdownMenuTrigger>
                  <SettingsMenu
                        currentUser={currentUser}
                        isAppOwner={isAppOwner(currentUser)}
                        hasWebUpdate={hasWebUpdate}
                        adminImportEnabled={adminImportEnabled}
                        onAdminImportToggle={async (checked) => {
                          setAdminImportEnabled(checked);
                          try {
                            const settings = await getAppSettings(true);
                            if (settings) {
                              await base44.entities.AppSettings.update(settings.id, {
                                setting_value: {
                                  ...settings.setting_value,
                                  adminImportEnabled: checked
                                }
                              });
                              invalidateConfigCache('AppSettings', { setting_key: 'refresh_intervals' });
                            }
                          } catch (error) {
                            console.error('Failed to save admin import setting:', error);
                          }
                        }}
                        themePreference={themePreference}
                        onThemeChange={handleThemeChange}
                        cities={cities}
                        onPatientImportClick={() => setShowPatientImport(true)}
                        onDeliveryImportClick={() => setShowDeliveryImport(true)}
                        isMobile={isMobile} />
                </DropdownMenu>
                {(isWideScreenMobile || deviceType === 'Tablet' && !isTabletPortrait) && currentUser &&
                    <BatteryIndicator vertical={true} />
                    }
              </div>
              {/* Right column: status toggle — landscape mobile/tablet AND desktop drivers */}
              {currentUser && (userHasRole(currentUser, 'driver') || userHasRole(currentUser, 'admin')) &&
                  <DriverStatusToggle
                    currentUser={currentUser}
                    targetUser={selectedDriverTarget}
                    vertical={true}
                    onStatusChange={async () => {
                      clearUserCache();
                      const refreshedUser = await getEffectiveUser();
                      if (refreshedUser) setCurrentUser(refreshedUser);
                    }} />
                  }
            </div>
          </> : null
              }
      </div>
    </div>
  </div>

  <div className="pt-1 flex-1 overflow-y-auto custom-scrollbar pr-2 pl-2 pb-2 bg-surface" onClickCapture={(e) => {if ((isMobile || isTabletPortrait) && e.target?.closest?.('a')) {window.dispatchEvent(new CustomEvent('overlayNavigateClose'));}}}>
    <div className="py-0.5">
      <Link
              to={constructUrlWithParams("Dashboard")}
              onClick={() => setSidebarOpen(false)} className="px-4 rounded-xl flex items-center gap-3 transition-all duration-200 hover:opacity-80 py-1"

              style={currentPageName === 'Dashboard' ? {
                background: 'var(--bg-slate-100)',
                color: 'var(--text-slate-900)'
              } : {
                color: 'var(--text-slate-600)'
              }}>
        <LayoutDashboard className="w-5 h-5" />
        <span className="font-semibold">Dashboard</span>
      </Link>

      {/* OWNER REQUEST (Dec 14 2026): store owners get the same navigation a
          dispatcher gets — Routes, Route Metrics, Patients, Stores, Drivers and
          Documents — with their own stores as the scope. */}
      {(userHasRole(currentUser, 'admin') || userHasRole(currentUser, 'dispatcher') || userHasRole(currentUser, 'driver') || userHasRole(currentUser, 'store_owner')) &&
            <Link
              to={getRouteNavigationUrl('Deliveries')}
              onClick={() => setSidebarOpen(false)}
              className={`px-4 rounded-xl flex items-center gap-2 transition-all duration-200 py-0.5 ${
              currentPageName === 'Deliveries' ?
              'shadow-sm' :
              'hover:opacity-80'}`
              }
              style={currentPageName === 'Deliveries' ? {
                background: 'var(--bg-slate-100)',
                color: 'var(--text-slate-900)'
              } : {
                color: 'var(--text-slate-600)'
              }}>
            <Package className="w-5 h-5" />
            <span className="font-semibold">Routes</span>
            <Badge variant="secondary" className="ml-auto justify-center rounded-[10px] w-[50px] text-label" style={{ background: 'var(--bg-slate-200)' }}>{totalRoutesCount}</Badge>
            </Link>
            }

      {!sidebarRestricted && (userHasRole(currentUser, 'admin') || userHasRole(currentUser, 'driver')) &&
            <Link
              to={createPageUrl('DriverScheduleCalendar')}
              onClick={() => setSidebarOpen(false)}
              className={`px-4 rounded-xl flex items-center gap-2 transition-all duration-200 py-1 ${
              currentPageName === 'DriverScheduleCalendar' ?
              'shadow-sm' :
              'hover:opacity-80'}`
              }
              style={currentPageName === 'DriverScheduleCalendar' ? {
                background: 'var(--bg-slate-100)',
                color: 'var(--text-slate-900)'
              } : {
                color: 'var(--text-slate-600)'
              }}>
          <CalendarDays className="w-5 h-5" />
          <span className="font-semibold">Scheduling</span>
          {bookedOffCount > 0 &&
              <Badge variant="secondary" className="ml-auto justify-center rounded-[10px] px-2" style={{ background: '#fff7ed', color: '#c2410c' }}>
              🚫 {bookedOffCount}
            </Badge>
              }
        </Link>
            }



      {/* Driver Payroll - Admins and Drivers, always clickable to see payroll */}
      {(userHasRole(currentUser, 'admin') || userHasRole(currentUser, 'driver')) &&
            <Link
              to={createPageUrl('DriverPayroll')}
              onClick={() => setSidebarOpen(false)}
              className={`px-4 rounded-xl flex items-center gap-2 transition-all duration-200 py-0.5 ${
              currentPageName === 'DriverPayroll' ?
              'shadow-sm' :
              'hover:opacity-80'}`
              }
              style={currentPageName === 'DriverPayroll' ? {
                background: 'var(--bg-slate-100)',
                color: 'var(--text-slate-900)'
              } : {
                color: 'var(--text-slate-600)'
              }}>
            <DollarSign className="w-5 h-5" />
            <span className="font-semibold">Driver Payroll</span>
            {currentPayrollNetPay !== null && currentPayrollNetPay !== undefined &&
              <Badge variant="secondary" className="ml-auto justify-center w-auto px-2 rounded-[10px] text-label" style={{ background: 'var(--bg-slate-200)' }}>
                {currentPayrollNetPay < 0 ? `-$${Math.abs(currentPayrollNetPay).toFixed(2)}` : `$${currentPayrollNetPay.toFixed(2)}`}
              </Badge>
              }
            </Link>
            }

      {(userHasRole(currentUser, 'admin') || userHasRole(currentUser, 'dispatcher') || userHasRole(currentUser, 'driver') || userHasRole(currentUser, 'store_owner')) &&
            <Link
              to={constructUrlWithParams(createPageUrl("DeliveryMetrics"))}
              onClick={() => setSidebarOpen(false)}
              className={`px-4 rounded-xl flex items-center gap-2 transition-all duration-200 py-0 ${
              currentPageName === 'DeliveryMetrics' ?
              'shadow-sm' :
              'hover:opacity-80'}`
              }
              style={currentPageName === 'DeliveryMetrics' ? {
                background: 'var(--bg-slate-100)',
                color: 'var(--text-slate-900)'
              } : {
                color: 'var(--text-slate-600)'
              }}>
          <BarChart3 className="w-5 h-5" />
          <span className="font-semibold">Route Metrics</span>
        </Link>
            }

      {/* Admin Metrics — OWNER REQUEST (Dec 16 2026): "move the Admin metrics
          link on the side bar to right bellow the Route metrics." It is its own
          row immediately under Route Metrics, above the divider that closes the
          routes group. It left the Admin section on Dec 15 2026
          (getAdminNavigationItems no longer lists it) so it stays reachable for
          an account whose Admin section is closed. Same accounts as before: the
          app owner and admins. */}
      {canSeeAdminMetrics &&
            <Link
              to={createPageUrl('AdminMetrics')}
              onClick={() => setSidebarOpen(false)}
              className={`px-4 rounded-xl flex items-center gap-2 transition-all duration-200 py-0.5 ${
              currentPageName === 'AdminMetrics' ?
              'shadow-sm' :
              'hover:opacity-80'}`
              }
              style={currentPageName === 'AdminMetrics' ? {
                background: 'var(--bg-slate-100)',
                color: 'var(--text-slate-900)'
              } : {
                color: 'var(--text-slate-600)'
              }}>
          <BarChart3 className="w-5 h-5" />
          <span className="font-semibold">Admin Metrics</span>
        </Link>
            }

      <SidebarDivider />



      {(userHasRole(currentUser, 'admin') || userHasRole(currentUser, 'dispatcher') || userHasRole(currentUser, 'store_owner')) &&
            <Link
              to={createPageUrl('Patients')}
              onClick={() => setSidebarOpen(false)}
              className={`px-4 rounded-xl flex items-center gap-2 transition-all duration-200 py-0.5 ${
              currentPageName === 'Patients' ?
              'shadow-sm' :
              'hover:opacity-80'}`
              }
              style={currentPageName === 'Patients' ? {
                background: 'var(--bg-slate-100)',
                color: 'var(--text-slate-900)'
              } : {
                color: 'var(--text-slate-600)'
              }}>
            <Users className="w-5 h-5" />
            <span className="font-semibold">Patients</span>
            <Badge variant="secondary" className="ml-auto justify-center rounded-[10px] w-[50px] text-label" style={{ background: 'var(--bg-slate-200)' }}>{userHasRole(currentUser, 'admin') ? entityCounts.patients : patients.filter((p) => p && currentUser?.store_ids?.includes(p.store_id)).length}</Badge>
            </Link>
            }


            {(userHasRole(currentUser, 'admin') || userHasRole(currentUser, 'dispatcher') || userHasRole(currentUser, 'driver') || userHasRole(currentUser, 'store_owner')) &&
            <Link
              to={constructUrlWithParams(createPageUrl('Stores'))}
              onClick={() => {if (currentUser?.status !== 'inactive') setSidebarOpen(false);else {/* prevent navigation */}}}
              className={`px-4 rounded-xl flex items-center gap-2 transition-all duration-200 py-0.5 ${
              currentUser?.status === 'inactive' ? 'opacity-50 pointer-events-none' : currentPageName === 'Stores' ? 'shadow-sm hover:opacity-80' : 'hover:opacity-80'}`
              }
              style={currentPageName === 'Stores' ? {
                background: 'var(--bg-slate-100)',
                color: 'var(--text-slate-900)'
              } : {
                color: 'var(--text-slate-600)'
              }}>
             <Building className="w-5 h-5" />
             <span className="font-semibold">Stores</span>
             <Badge variant="secondary" className="ml-auto justify-center w-[50px] rounded-[10px] text-label" style={{ background: 'var(--bg-slate-200)' }}>{`${onlineCounts.onlineStoresCount}/${stores.length}`}</Badge>
             </Link>
            }

            {(userHasRole(currentUser, 'admin') || userHasRole(currentUser, 'dispatcher') || userHasRole(currentUser, 'driver') || userHasRole(currentUser, 'store_owner')) &&
            <div>
              <Link
                to={constructUrlWithParams('DriverSettings')}
                onClick={() => {if (currentUser?.status !== 'inactive') setSidebarOpen(false);}}
                className={`px-4 rounded-xl flex items-center gap-2 transition-all duration-200 py-0.5 ${
                currentUser?.status === 'inactive' ? 'opacity-50 pointer-events-none' : currentPageName === 'Drivers' ? 'shadow-sm hover:opacity-80' : 'hover:opacity-80'}`
                }
                style={currentPageName === 'Drivers' ? {
                  background: 'var(--bg-slate-100)',
                  color: 'var(--text-slate-900)'
                } : {
                  color: 'var(--text-slate-600)'
                }}>
               <Truck className="w-5 h-5" />
               <span className="font-semibold">Drivers</span>
               <Badge variant="secondary" className="ml-auto justify-center w-[50px] rounded-[10px] text-label" style={{ background: 'var(--bg-slate-200)' }}>{`${onlineCounts.onlineDriversCount}/${drivers.length}`}</Badge>
              </Link>

              {/* Fridge temp badges per driver - dispatchers only */}
              {userHasRole(currentUser, 'dispatcher') && !userHasRole(currentUser, 'admin') && (() => {
                const today = globalFilters.getSelectedDate();
                const activeDriverIds = [...new Set(
                  (deliveries || []).
                  filter((d) => d && d.delivery_date === today && d.driver_id && d.fridge_item).
                  map((d) => d.driver_id)
                )];
                if (activeDriverIds.length === 0) return null;
                return (
                  <div className="pl-10 pr-2 pb-1 space-y-0.5">
                    {activeDriverIds.map((driverId) => {
                      const driver = (appUsers || []).find((au) => au?.user_id === driverId) || (drivers || []).find((d) => d?.id === driverId);
                      const driverName = driver?.user_name || driver?.driver_name || driverId;
                      const fridgeDeliveries = (deliveries || []).filter((d) => d && d.delivery_date === today && d.driver_id === driverId && d.fridge_item);
                      let lastTemp = null;
                      fridgeDeliveries.forEach((d) => {
                        (d.temperature_readings || []).forEach((r) => {
                          if (r.temperature_celsius != null && (!lastTemp || r.timestamp > lastTemp.timestamp)) lastTemp = r;
                        });
                      });
                      const tempDisplay = lastTemp ? `${lastTemp.temperature_celsius.toFixed(1)}°C` : 'N/A';
                      // Color logic: green = within safe zone, yellow = within buffer, red = outside buffer
                      // Uses module-level _sidebarFridgeCfg loaded from AppSettings (defaults: 2/6/±2)
                      const t = lastTemp?.temperature_celsius;
                      const { safe_min: sbMin, safe_max: sbMax, danger_buffer: sbBuf } = _sidebarFridgeCfg;
                      const tempColor = !lastTemp ? '#64748b' :
                      t < sbMin - sbBuf || t > sbMax + sbBuf ? '#991b1b' :
                      t < sbMin || t > sbMax ? '#92400e' :
                      '#166534';
                      const tempBg = !lastTemp ? '#f1f5f9' :
                      t < sbMin - sbBuf || t > sbMax + sbBuf ? '#fee2e2' :
                      t < sbMin || t > sbMax ? '#fef3c7' :
                      '#dcfce7';
                      return null;







                    })}
                  </div>);

              })()}
            </div>
            }

            <div className="border-t mb-2 py-0.5 mt-1 border-surface"></div>

      {/* ── Square section (owner request Oct 4 2026): COD, Balances,
                               Locations and Finance Audit grouped under one header below the
                               Drivers divider, with its own divider above Driver Activity. */}
      {!squareBlocked && (userHasRole(currentUser, 'admin') || userHasRole(currentUser, 'driver') || userHasRole(currentUser, 'dispatcher') || userHasRole(currentUser, 'store_owner') || isAppOwner(currentUser)) &&
            <SidebarSectionLabel>Square</SidebarSectionLabel>
            }
      <div className="space-y-1">
            {/* Square COD - Admins and Drivers only, clickable only if active */}
      {!squareBlocked && (userHasRole(currentUser, 'admin') || userHasRole(currentUser, 'driver')) &&
              <Link
                to={createPageUrl('SquareManagement')}
                onClick={() => {if (currentUser?.status !== 'inactive') setSidebarOpen(false);}}
                className={`px-4 rounded-xl flex items-center gap-2 transition-all duration-200 py-0.5 ${
                currentUser?.status === 'inactive' ? 'opacity-50 pointer-events-none' : currentPageName === 'SquareManagement' ? 'shadow-sm hover:opacity-80' : 'hover:opacity-80'}`
                }
                style={currentPageName === 'SquareManagement' ? {
                  background: 'var(--bg-slate-100)',
                  color: 'var(--text-slate-900)'
                } : {
                  color: 'var(--text-slate-600)'
                }}>
            <DollarSign className="w-5 h-5" />
            <span className="font-semibold">COD's to Collect</span>
            {(() => {
              const bal = codToCollect;
              return <Badge variant="secondary" className="ml-auto justify-center w-auto px-2 rounded-[10px]" style={{ background: bal > 0 ? '#fef3c7' : 'var(--bg-slate-200)', color: bal > 0 ? '#92400e' : 'var(--text-slate-600)' }}>{bal == null ? '$—' : `$${bal.toFixed(2)}`}</Badge>;
            })()}
            </Link>
              }

            {/* Square Balances — everyone sees it; badge = combined card balance for the
                      user's cards. Clickable for admins/owners (all cards) and drivers (their
                      route's cards); dispatchers get a read-only badge (single card at their store). */}
      {!squareBlocked && (sqIsAdmin || sqIsDriver || sqIsDispatcher || sqIsStoreOwner || userHasRole(currentUser, 'driver')) && (() => {
                const sqActive = currentPageName === 'SquareBalances';
                const dispatcherExtra = sqIsDispatcher && sqBadge &&
                <>
            <div className="my-1.5 border-t border-slate-100 dark:border-slate-800" />
            <div className="space-y-0.5 text-[11px] text-slate-500 dark:text-slate-400">
              <div className="flex items-center gap-1.5"><span className="inline-block w-2 h-2 rounded-sm" style={{ background: BALANCE_LEVELS.green.border }} /> more than $20 above avg</div>
              <div className="flex items-center gap-1.5"><span className="inline-block w-2 h-2 rounded-sm" style={{ background: BALANCE_LEVELS.yellow.border }} /> within $20 of avg</div>
              <div className="flex items-center gap-1.5"><span className="inline-block w-2 h-2 rounded-sm" style={{ background: BALANCE_LEVELS.red.border }} /> more than $20 below avg</div>
            </div>
            <div className="my-1.5 border-t border-slate-100 dark:border-slate-800" />
            <div className="flex items-center justify-between gap-3 text-xs whitespace-nowrap">
              <span className="text-slate-600 dark:text-slate-300">7-day avg CODs/day</span>
              <span className="font-semibold tabular-nums text-slate-900 dark:text-slate-50">{`$${Math.round(sqBadge.avg).toLocaleString()}`}</span>
            </div>
            {sqBadge.remaining && sqBadge.remaining.count > 0 &&
                  <div className="flex items-center justify-between gap-3 text-xs whitespace-nowrap">
                <span className="text-slate-600 dark:text-slate-300">CODs left today</span>
                <span className="font-semibold tabular-nums text-slate-900 dark:text-slate-50">{`${sqBadge.remaining.count} · $${Math.round(sqBadge.remaining.total).toLocaleString()}`}</span>
              </div>
                  }
          </>;

                const balloon = sqBadge?.lines?.length > 0 &&
                <div className="hidden group-hover:block absolute left-full top-0 ml-2 z-[70] pointer-events-none rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-lg px-3 py-2 min-w-[210px]">
            <div className="text-[10px] uppercase tracking-wide text-slate-400 mb-1">Store · card balance</div>
            <div className="space-y-0.5">
              {sqBadge.lines.map((l) =>
                    <div key={l.storeId} className="flex items-center justify-between gap-3 text-xs whitespace-nowrap" style={{ color: BALANCE_LEVELS[l.level]?.chipText }}>
                  <span className="truncate max-w-[150px] text-slate-600 dark:text-slate-300">{l.name}</span>
                  <span className="font-semibold tabular-nums">{`$${Math.round(l.balance).toLocaleString()}`}</span>
                </div>
                    )}
            </div>
            {dispatcherExtra}
          </div>;

                const inner =
                <>
            <Wallet className="w-5 h-5 shrink-0" />
            <span className="font-semibold">Card Balances</span>
            <Badge variant="secondary" className="ml-auto justify-center rounded-[10px] text-label tabular-nums font-semibold" style={sqBadgeStyle}>{sqBadgeLabel}</Badge>
            {balloon}
          </>;

                const cls = `relative group px-4 rounded-xl flex items-center gap-2 transition-all duration-200 py-0.5 ${sqActive ? 'shadow-sm' : 'hover:opacity-80'}`;
                const style = sqActive ? { background: 'var(--bg-slate-100)', color: 'var(--text-slate-900)' } : { color: 'var(--text-slate-600)' };
                if (sqIsDispatcher) {
                  // Dispatchers open a card top-up request dialog instead of the balances
                  // page — the click sends the App Owner a push + in-app message asking
                  // for more money on the store's Square card.
                  return (
                    <button
                      type="button"
                      data-square-balances-link
                      onClick={() => {setShowBalanceRequest(true);setSidebarOpen(false);}}
                      className={`${cls} cursor-pointer text-left w-full`}
                      style={style}
                      title="Request a card top-up">
                      
              {inner}
            </button>);

                }
                return (
                  <Link to={createPageUrl('SquareBalances')} data-square-balances-link onClick={() => setSidebarOpen(false)} className={cls} style={style}>
            {inner}
          </Link>);

              })()}

      {/* Owner-only SHADOW Square Balances (owner request Dec 30 2026): a second
          link directly under the real one while the live-Square version is tuned.
          It is a read-only copy of the same layout and nothing in it feeds the
          live page, so the working Balances page cannot be affected from here. */}
      {isAppOwner(currentUser) && (() => {
        const shadowActive = currentPageName === 'SquareBalancesShadow';
        const shadowCls = `relative group px-4 rounded-xl flex items-center gap-2 transition-all duration-200 py-0.5 ${shadowActive ? 'shadow-sm' : 'hover:opacity-80'}`;
        const shadowStyle = shadowActive ? { background: 'var(--bg-slate-100)', color: 'var(--text-slate-900)' } : { color: 'var(--text-slate-600)' };
        return (
          <Link to={createPageUrl('SquareBalancesShadow')} data-square-balances-shadow-link onClick={() => setSidebarOpen(false)} className={shadowCls} style={shadowStyle} title="Shadow Square balances (read-only)">
            <CreditCard className="w-5 h-5 shrink-0" />
            <span className="font-semibold">Shadow Balances</span>
            <span className="ml-auto text-[9px] font-bold uppercase tracking-wider rounded bg-amber-500 text-white px-1.5 py-0.5">Shadow</span>
          </Link>);
      })()}


      {/* Owner-only: low-balance alert balloon (mobile: pops above the side
                                     panel button; desktop: pops out from the Square Balances link while
                                     the sidebar is open) + one deduped push per low-state change. */}
      {!squareBlocked &&
      <React.Suspense fallback={null}>
        <SidebarSquareData
          currentUser={currentUser}
          deliveries={deliveries}
          selectedDate={sqSelectedDate}
          isAdmin={sqIsAdmin}
          isDriver={sqIsDriver}
          isDispatcher={sqIsDispatcher || sqIsStoreOwner}
          onData={handleSqData} />
      </React.Suspense>
      }

      {/* A blocked account gets no low-balance alert either: the balloon and its
          deduped push both quote a card balance. */}
      {!squareBlocked &&
      <React.Suspense fallback={null}>
        <SquareLowBalanceAlert
                  ready={sqReady}
                  byLocId={sqByLocId}
                  currentUser={currentUser}
                  sidebarOpen={sidebarOpen}
                  isMobileLike={isMobile || isTabletPortrait} />
      </React.Suspense>
      }
              

      {/* OWNER RULE (Dec 14 2026): Card Locations and Finance Audit are not part
          of a store owner's interface. A store-owner-only account never sees
          them; a full app owner/admin keeps them. */}
      {!squareBlocked && isAppOwner(currentUser) && !isStoreOwnerOnlyViewer &&
              <Link
                to={createPageUrl('SquareLocationConfigs')}
                onClick={() => setSidebarOpen(false)}
                className={`px-4 rounded-xl flex items-center gap-2 transition-all duration-200 py-0.5 ${
                currentPageName === 'SquareLocationConfigs' ?
                'shadow-sm' :
                'hover:opacity-80'}`
                }
                style={currentPageName === 'SquareLocationConfigs' ? {
                  background: 'var(--bg-slate-100)',
                  color: 'var(--text-slate-900)'
                } : {
                  color: 'var(--text-slate-600)'
                }}>
            <CreditCard className="w-5 h-5" />
            <span className="font-semibold">Card Locations</span>
        </Link>
              }

      {!squareBlocked && isAppOwner(currentUser) && !isStoreOwnerOnlyViewer &&
              <Link
                to={createPageUrl('SquareSyncAudit')}
                onClick={() => setSidebarOpen(false)}
                className={`px-4 rounded-xl flex items-center gap-2 transition-all duration-200 py-0.5 ${
                currentPageName === 'SquareSyncAudit' ?
                'shadow-sm' :
                'hover:opacity-80'}`
                }
                style={currentPageName === 'SquareSyncAudit' ? {
                  background: 'var(--bg-slate-100)',
                  color: 'var(--text-slate-900)'
                } : {
                  color: 'var(--text-slate-600)'
                }}>
            <FileText className="w-5 h-5" />
            <span className="font-semibold">Finance Audit</span>
        </Link>
              }
      </div>

      <div className="border-t mb-2 py-0.5 mt-1 border-surface"></div>


      {/* Driver Activity — admins only */}
      {!sidebarRestricted && userHasRole(currentUser, 'admin') &&
            <Link
              to={createPageUrl('DriverActivity')}
              onClick={() => setSidebarOpen(false)}
              className={`px-4 rounded-xl flex items-center gap-2 transition-all duration-200 py-0.5 ${
              currentPageName === 'DriverActivity' ?
              'shadow-sm' :
              'hover:opacity-80'}`
              }
              style={currentPageName === 'DriverActivity' ? {
                background: 'var(--bg-slate-100)',
                color: 'var(--text-slate-900)'
              } : {
                color: 'var(--text-slate-600)'
              }}>
          <Activity className="w-5 h-5" />
          <span className="font-semibold">Driver Activity</span>
        </Link>
            }


      {/* Documents — visible to all roles */}
      {(userHasRole(currentUser, 'admin') || userHasRole(currentUser, 'dispatcher') || userHasRole(currentUser, 'driver') || userHasRole(currentUser, 'store_owner')) &&
            <Link
              to={createPageUrl('Documents')}
              onClick={() => setSidebarOpen(false)}
              className={`px-4 rounded-xl flex items-center gap-2 transition-all duration-200 py-0 ${
              currentPageName === 'Documents' ?
              'shadow-sm' :
              'hover:opacity-80'}`
              }
              style={currentPageName === 'Documents' ? {
                background: 'var(--bg-slate-100)',
                color: 'var(--text-slate-900)'
              } : {
                color: 'var(--text-slate-600)'
              }}>
          <FolderLock className="w-5 h-5" />
          <span className="font-semibold">Documents</span>
          {userHasRole(currentUser, 'dispatcher') && !userHasRole(currentUser, 'admin') ?
              <div className="ml-auto flex items-center gap-1">
              {dispatcherDocBadges.pending > 0 &&
                <Badge className="justify-center rounded-[10px] px-2" style={{ background: '#fee2e2', color: '#991b1b' }}>
                  {dispatcherDocBadges.pending}
                </Badge>
                }
              {dispatcherDocBadges.approvedUnviewed > 0 &&
                <Badge className="justify-center rounded-[10px] px-2" style={{ background: '#dcfce7', color: '#166534' }}>
                  {dispatcherDocBadges.approvedUnviewed}
                </Badge>
                }
            </div> :
              pendingDocRequestCount > 0 &&
              <Badge className="ml-auto justify-center rounded-[10px] px-2" style={{ background: '#dcfce7', color: '#166534' }}>
              {pendingDocRequestCount}
            </Badge>
              }
        </Link>
            }

      {/* Store Invoices — OWNER REQUEST (Dec 9 2026): moved out of the Admin
          section and placed here, below Documents and above User Settings. */}
      {(userHasRole(currentUser, 'admin') || userHasRole(currentUser, 'store_owner') || isAppOwner(currentUser)) &&
            <Link
              to={createPageUrl('StoreInvoices')}
              onClick={() => setSidebarOpen(false)}
              className={`px-4 rounded-xl flex items-center gap-2 transition-all duration-200 py-0.5 ${
              currentPageName === 'StoreInvoices' ?
              'shadow-sm' :
              'hover:opacity-80'}`
              }
              style={currentPageName === 'StoreInvoices' ? {
                background: 'var(--bg-slate-100)',
                color: 'var(--text-slate-900)'
              } : {
                color: 'var(--text-slate-600)'
              }}>
          <ReceiptText className="w-5 h-5" />
          <span className="font-semibold">Store Invoices</span>
        </Link>
            }

      {(userHasRole(currentUser, 'admin') || userHasRole(currentUser, 'driver')) &&
            <Link
              to={createPageUrl('Settings')}
              onClick={() => setSidebarOpen(false)}
              className={`px-4 rounded-xl flex items-center gap-2 transition-all duration-200 py-0.5 ${
              currentPageName === 'Settings' ?
              'shadow-sm' :
              'hover:opacity-80'}`
              }
              style={currentPageName === 'Settings' ? {
                background: 'var(--bg-slate-100)',
                color: 'var(--text-slate-900)'
              } : {
                color: 'var(--text-slate-600)'
              }}>
          <Settings className="w-5 h-5" />
          <span className="font-semibold">User Settings</span>
          {nativeAppUpdateAvailable && <NativeUpdateBadge className="ml-auto" />}
        </Link>
            }

      </div>

    {!sidebarRestricted && userHasRole(currentUser, 'admin') &&
          <AdminNavigationSection
            adminNavigationItems={adminNavigationItems}
            currentPageName={currentPageName}
            constructUrlWithParams={constructUrlWithParams}
            setSidebarOpen={setSidebarOpen} />
          }

    {currentPageName === 'Dashboard' &&
          <div className="mt-0">
          <div className="border-t mb-2 border-surface"></div>
          <SidebarSectionLabel>Quick Stats</SidebarSectionLabel>
          <QuickStats
              currentUser={currentUser}
              storeIds={stores.filter((s) => s && s.city_id === globalFilters.getSelectedCityId()).map((s) => s.id)}
              isMobile={isMobile}
              screenWidth={screenWidth} />
            

        </div>
          }
  </div>

  <React.Suspense fallback={null}>
    <SquareBalanceRequestDialog
            open={showBalanceRequest}
            onOpenChange={setShowBalanceRequest}
            currentUser={currentUser}
            appUsers={appUsers}
            byLocId={sqByLocId}
            storeToLoc={sqStoreToLoc} />
  </React.Suspense>

  {/* OWNER REQUEST (Dec 19 2026): when the sidebar is still showing and the
      dashboard map is too narrow for the stats card, this pill and the Show
      Polylines / Breadcrumbs panel together, the red refund pill lives here,
      directly above the Request A Driver button. The Dashboard measures the map
      and publishes the decision; the pill's own visibility rules (App Owner and
      the store's own dispatcher / store owner) are unchanged, and it renders
      nothing when there is no refund to show. The App Owner and store owners
      never get the Request A Driver button, so for them it sits in that same spot
      just above the user footer. */}
  {sidebarHostsRefundBadge &&
  <div className="px-2 pt-1 pb-1 flex justify-center border-t bg-surface border-surface">
    <DispatcherRefundBanner currentUser={currentUser} fluid compact />
  </div>
  }

  <DriverAvailabilityPanel
          currentUser={currentUser}
          stores={stores}
          appUsers={appUsers}
          deliveries={filteredDeliveries} />

  <SidebarUserFooter
          currentUser={currentUser}
          users={users}
          appUsers={appUsers}
          unreadMessageCount={unreadMessageCount}
          onOpenMessaging={() => { navigate('/Messages'); setUnreadMessageCount(0); setSidebarOpen(false); }}
          onOpenInviteQR={() => {setShowInviteQRModal(true);setSidebarOpen(false);}}
          onOpenDriverChat={(driver) => {
            const otherUserId = driver.user_id || driver.id;
            const otherUserName = driver.user_name || 'Driver';
            const conversationId = [currentUser.id, otherUserId].sort().join('_');
            setInitialConversation({ conversationId, otherUserId, otherUserName });
            setShowMessaging(true);
            setUnreadMessageCount(0);
            setSidebarOpen(false);
          }}
          stores={stores}
          filteredDeliveries={filteredDeliveries}
          onCloseSidebar={() => setSidebarOpen(false)} />

  </div>
    </>);

}