import React from 'react';
import { useDevice } from '@/components/utils/DeviceContext';
import { createPageUrl } from '@/utils';
import { userHasRole, isSquareBlocked, isSidebarRestricted } from '@/components/utils/userRoles';
import { useNavigate } from 'react-router-dom';
import { useMobileNavigation } from '@/components/navigation/MobileNavigationProvider';
import { useBookedOffBadge } from './useBookedOffBadge';
import ShiftCoverageBalloon from './ShiftCoverageBalloon';

// Lazily loaded so the 158KB Square balances module never enters the boot bundle.
const SquareNavBadge = React.lazy(() => import('./SquareNavBadge'));

import UpdateArrow from '../common/UpdateArrow';
import UpdateInfoBalloon from '../common/UpdateInfoBalloon';
import {
  LayoutDashboard,
  Users,
  Package,
  MessageCircle,
  CreditCard,
  DollarSign,
  Settings,
  Menu,
  CalendarDays,
  Banknote,
  ReceiptText,
} from 'lucide-react';

const MobileBottomNav = React.forwardRef(function MobileBottomNav({ currentUser, currentPageName, onSidebarToggle, hasApkUpdate }, ref) {
  const { activeTab, navigateToTab } = useMobileNavigation();
  // OWNER SPEC (Nov 23 2026): the nav scrolls horizontally, so the active tab
  // (Messages sits off-screen on narrow phones) must be scrolled into view.
  React.useEffect(() => {
    const timer = setTimeout(() => {
      try {
        document
          .querySelector('[data-mobile-bottom-nav-scroll] [data-nav-active="true"]')
          ?.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' });
      } catch (_) { /* noop */ }
    }, 60);
    return () => clearTimeout(timer);
  }, [activeTab]);
  const navigate = useNavigate();
  const { count: bookedOffCount, records: bookedOffRecords } = useBookedOffBadge(currentUser);
  const { os, deviceType } = useDevice();
  const isIOS = os === 'iOS' && deviceType === 'Mobile';

  // SQUARE BALANCES NAV BADGE (owner request Oct 9 2026): the nav item shows
  // the combined card balance under the dollar-bill icon instead of a static
  // label. Same number as the sidebar badge: sum of cardEstimate across the
  // relevant cards (all cards for admins/owner; the user's own stores' cards
  // for drivers/dispatchers). The hook serves its IDB snapshot instantly, so
  // this is offline-safe and adds no boot API calls.
  const isDriverNav = userHasRole(currentUser, 'driver');
  const isDispatcherNav = userHasRole(currentUser, 'dispatcher');
  const isAdminNav = userHasRole(currentUser, 'admin');
  // CODE SCAN (Nov 24 2026, #2): the balances hook used to be imported STATICALLY here
  // while the same module was also imported dynamically below, so the split never
  // happened and every driver downloaded the full 158KB Square balances + IndexedDB
  // layer at boot. The badge now renders from a lazily-loaded SquareNavBadge chunk.
  const [sqNavAmount, setSqNavAmount] = React.useState(null);
  // DRIVER NAV BADGE STORE SCOPE (owner report Oct 27 2026: every driver's
  // badge showed $0.00): driver AppUser records carry EMPTY store_ids, so the
  // old store_ids-only scope summed zero cards. Same fallback as the
  // balances page + sidebar: today's route stores from the IDB delivery
  // mirror (zero API calls). Retry ladder covers the boot window when IDB
  // has not hydrated yet.
  const driverScopeNeeded = !isAdminNav && (isDriverNav || isDispatcherNav);
  const [driverNavStoreIds, setDriverNavStoreIds] = React.useState(null);
  // Messages is a PAGE now, not a floating dialog (owner, Nov 18 2026), so its nav
  // item highlights while the panel is mounted. MessagingPanel dispatches the state.
  const [messagingPageOpen, setMessagingPageOpen] = React.useState(false);
  React.useEffect(() => {
    const onState = (e) => setMessagingPageOpen(!!e?.detail?.open);
    window.addEventListener('messagingPanelState', onState);
    return () => window.removeEventListener('messagingPanelState', onState);
  }, []);
  React.useEffect(() => {
    if (!currentUser || !driverScopeNeeded) { setDriverNavStoreIds(null); return; }
    let alive = true;
    let attempts = 0;
    const resolve = async () => {
      attempts += 1;
      try {
        const assigned = (currentUser?.store_ids || []).map(String).filter(Boolean);
        if (assigned.length || !isDriverNav) { if (alive) setDriverNavStoreIds(assigned); return; }
        const { getAllDeliveriesIdb, resolveDriverBadgeStoreIds } = await import('@/components/square/useSquareBalancesSummary');
        const { edmontonWallString } = await import('@/components/utils/albertaTime');
        const { globalFilters } = await import('@/components/utils/globalFilters');
        // Owner spec (Nov 11 2026): scope follows the SELECTED date, never the
        // current date, through the same gates as the sidebar badge (default
        // assigned stores -> scheduled stores -> that date's stops -> N/A).
        // Stat holidays skip the schedule gates.
        const selectedDate = String(globalFilters.getSelectedDate?.() || '').slice(0, 10) ||
          edmontonWallString(new Date()).slice(0, 10);
        const rows = (await getAllDeliveriesIdb()) || [];
        const scope = await resolveDriverBadgeStoreIds({
          driverId: currentUser.id,
          dateStr: selectedDate,
          defaultStoreIds: currentUser.store_ids,
          deliveries: rows,
        });
        const routeIds = scope?.storeIds || [];
        if (alive) setDriverNavStoreIds(routeIds);
        // Boot-lag retry: only when the IDB mirror itself was empty (not yet
        // hydrated) — a hydrated mirror with no route is a real empty.
        if (!routeIds.length && !rows.length && attempts < 6) {
          setTimeout(() => { if (alive) resolve(); }, 60000);
        }
      } catch {
        if (alive && attempts < 6) setTimeout(() => { if (alive) resolve(); }, 60000);
      }
    };
    resolve();
    return () => { alive = false; };
  }, [currentUser?.id, driverScopeNeeded, isDriverNav]);
  const handleSqNavAmount = React.useCallback((v) => setSqNavAmount(v), []);

  if (!currentUser) return null;

  // Lazily loaded money badge: renders nothing, reports its formatted amount.
  const squareBadge = (
    <React.Suspense fallback={null}>
      <SquareNavBadge
        currentUser={currentUser}
        isAdminNav={isAdminNav}
        isDriverNav={isDriverNav}
        isDispatcherNav={isDispatcherNav}
        driverNavStoreIds={driverNavStoreIds}
        onAmount={handleSqNavAmount} />
    </React.Suspense>);

  const isDriver = userHasRole(currentUser, 'driver');
  const isDispatcher = userHasRole(currentUser, 'dispatcher');
  const isAdmin = userHasRole(currentUser, 'admin');
  const isStoreOwner = userHasRole(currentUser, 'store_owner');

  // OWNER DIRECTIVE (Dec 15 2026): Riyaz must not see any Square link or page, so
  // his admin branch below loses both the Balances and the Square COD tabs.
  const squareBlocked = isSquareBlocked(currentUser);
  // The same account list also loses the Scheduling tab (owner directive Dec 15
  // 2026: "hide Driver Activity & Scheduling for Riyaz").
  const sidebarRestricted = isSidebarRestricted(currentUser);

  let navItems = [];

  if (isDriver && !isAdmin) {
    navItems = [
      { name: 'Dashboard', page: 'Dashboard', icon: LayoutDashboard, tabKey: 'dashboard' },
      { name: 'Balances', page: 'SquareBalances', icon: Banknote, tabKey: 'squarebalances', showAmount: true },
      { name: 'Routes', page: 'Deliveries', icon: Package, tabKey: 'routes' },
      { name: 'Schedule', page: 'DriverScheduleCalendar', icon: CalendarDays, tabKey: 'scheduling', badgeCount: bookedOffCount },
      { name: 'Payroll', page: 'DriverPayroll', icon: DollarSign, tabKey: 'payroll' },
      { name: 'Messages', action: 'messaging', icon: MessageCircle },
      { name: 'Square COD', page: 'SquareManagement', icon: CreditCard, tabKey: 'square' },
      { name: 'Settings', page: 'Settings', icon: Settings, tabKey: 'settings' },
    ];
  } else if (isStoreOwner && !isAdmin) {
    // OWNER DIRECTIVE (Dec 14 2026): "Store owners still need to have access to
    // some of the bottom nav button options on the mobile platform." A store
    // owner matched none of the three branches, so the bar rendered with only the
    // side-panel button. They get the dispatcher set plus Invoices, because their
    // dispatcher-like interface carries invoice access. Checked BEFORE the
    // dispatcher branch so an account holding both roles keeps the invoice tab.
    navItems = [
      { name: 'Dashboard', page: 'Dashboard', icon: LayoutDashboard, tabKey: 'dashboard' },
      { name: 'Balances', page: 'SquareBalances', icon: Banknote, tabKey: 'squarebalances', showAmount: true },
      { name: 'Patients', page: 'Patients', icon: Users, tabKey: 'patients' },
      { name: 'Routes', page: 'Deliveries', icon: Package, tabKey: 'routes' },
      { name: 'Invoices', page: 'StoreInvoices', icon: ReceiptText, tabKey: 'invoices' },
      { name: 'Messages', action: 'messaging', icon: MessageCircle },
      { name: 'Settings', page: 'Settings', icon: Settings, tabKey: 'settings' },
    ];
  } else if (isDispatcher && !isAdmin) {
    navItems = [
      { name: 'Dashboard', page: 'Dashboard', icon: LayoutDashboard, tabKey: 'dashboard' },
      { name: 'Balances', page: 'SquareBalances', icon: Banknote, tabKey: 'squarebalances', showAmount: true },
      { name: 'Patients', page: 'Patients', icon: Users, tabKey: 'patients' },
      { name: 'Routes', page: 'Deliveries', icon: Package, tabKey: 'routes' },
      { name: 'Messages', action: 'messaging', icon: MessageCircle },
      { name: 'Settings', page: 'Settings', icon: Settings, tabKey: 'settings' },
    ];
  } else if (isAdmin) {
    navItems = [
      { name: 'Dashboard', page: 'Dashboard', icon: LayoutDashboard, tabKey: 'dashboard' },
      { name: 'Balances', page: 'SquareBalances', icon: Banknote, tabKey: 'squarebalances', showAmount: true },
      { name: 'Patients', page: 'Patients', icon: Users, tabKey: 'patients' },
      { name: 'Routes', page: 'Deliveries', icon: Package, tabKey: 'routes' },
      { name: 'Schedule', page: 'DriverScheduleCalendar', icon: CalendarDays, tabKey: 'scheduling', badgeCount: bookedOffCount },
      { name: 'Payroll', page: 'DriverPayroll', icon: DollarSign, tabKey: 'payroll' },
      { name: 'Messages', action: 'messaging', icon: MessageCircle },
      { name: 'Square COD', page: 'SquareManagement', icon: CreditCard, tabKey: 'square' },
      { name: 'Settings', page: 'Settings', icon: Settings, tabKey: 'settings' },
    ];
  }

  if (squareBlocked) {
    navItems = navItems.filter((item) => item.page !== 'SquareBalances' && item.page !== 'SquareManagement');
  }
  if (sidebarRestricted) {
    navItems = navItems.filter((item) => item.page !== 'DriverScheduleCalendar' && item.page !== 'DriverActivity');
  }

  return (
    <nav
      ref={ref}
      data-mobile-bottom-nav
      className="relative z-[150] shrink-0 border-t bg-surface border-surface"
      /* No safe-area-inset-bottom here — the .app-container already handles it.
         Adding it here too creates a double-padding dead bar at the bottom. */
      style={{ boxShadow: '0 -2px 10px var(--shadow-color)' }}>
      {!squareBlocked && squareBadge}
      <div className="flex items-center gap-1 px-1">
        <button
          type="button"
          onClick={onSidebarToggle}
          className="flex h-11 w-11 items-center justify-center rounded-lg transition-colors shrink-0 relative text-soft"
          aria-label="Open side panel"
          data-apk-menu-btn
        >
          <Menu className="w-5 h-5" />
          {hasApkUpdate && <UpdateArrow type="apk" />}
        </button>

        {/* OWNER REQUEST Nov 6 2026: keep the horizontal scroll but hide its
            bar. scrollbar-width alone is ignored by older Android WebViews, so
            the ::-webkit-scrollbar rule in index.css keyed on this data
            attribute does the hiding. */}
        <div data-mobile-bottom-nav-scroll className="flex-1 flex overflow-x-auto" style={{ scrollbarWidth: 'none', msOverflowStyle: 'none', overscrollBehaviorX: 'contain' }}>
          {navItems.map((item) => {
            const isMessagingItem = item.action === 'messaging';
            // PAGE TAB (Nov 23 2026): Messages is a real route now, so the green
            // highlight comes from the active tab like every other page.
            // ONE green tab only (owner report Nov 23 2026): the overlay used to
            // keep Dashboard green while Messages was open.
            const isActive = isMessagingItem ? activeTab === 'messages' : activeTab === item.tabKey;
            const Icon = item.icon;
            // Even distribution: every tab grows equally to fill the row width, so
            // wider screens show MORE tabs. The 76px floor keeps them from
            // crowding — when even the floored tabs don't fit (narrow phones),
            // the row keeps its horizontal scroll instead of squishing.
            const sharedProps = {
              // OWNER REQUEST Nov 6 2026: shrink the bar without shrinking the icons
              // or labels. The active dot is gone (the green icon + label already
              // mark the tab), so the stack is icon + label only and the vertical
              // padding drops to a hairline: 56px -> ~46px.
              className: 'flex min-h-11 flex-col items-center justify-center px-2 py-0.5 transition-colors',
              'data-nav-active': isActive ? 'true' : undefined,
              style: {
                flex: '1 1 0',
                minWidth: '76px',
                color: isActive ? '#10b981' : 'var(--text-slate-500)',
              },
            };

            if (isMessagingItem) {
              return (
                <button
                  key={item.name}
                  type="button"
                  {...sharedProps}
                  onClick={() => navigate('/Messages')}
                >
                  <Icon className="w-5 h-5 mb-0.5" style={{ color: isActive ? '#10b981' : undefined, opacity: isActive ? 1 : undefined }} />
                  <span className={`text-sm font-medium truncate ${isActive ? '' : 'text-soft'}`} style={{ maxWidth: '80px', color: isActive ? '#10b981' : undefined }}>
                    {item.name}
                  </span>
                </button>
              );
            }

            return (
              <button
                key={item.name}
                type="button"
                {...sharedProps}
                data-nav-tab={item.tabKey}
                aria-current={isActive ? 'page' : undefined}
                onClick={() => navigateToTab(item.tabKey, createPageUrl(item.page))}
              >
                <div className="relative">
                  {/* OWNER REQUEST (Dec 19 2026): "for narrow screened mobile
                      devices we do not show the refund requested red badge. for
                      mobile devices with the bottom nav bar lets make the Square
                      Balances button dollar bill red." The red dollar bill is the
                      standing cue that refunds are handled on that page, so the
                      Balances banknote is always red except while its own tab is
                      active (the green active state stays consistent with every
                      other tab). */}
                  <Icon
                    className="w-5 h-5 mb-0.5"
                    style={{ color: isActive ? '#10b981' : item.page === 'SquareBalances' ? '#dc2626' : 'var(--text-slate-500)' }} />
                  {item.badgeCount > 0 &&
                    <span
                      className="absolute -top-1.5 -right-2 flex h-4 min-w-[16px] items-center justify-center rounded-full px-1 text-[10px] font-bold leading-none text-white"
                      style={{ background: '#ea580c' }}
                    >
                      {item.badgeCount > 99 ? '99+' : item.badgeCount}
                    </span>
                  }
                </div>
                {item.showAmount ?
                  <span className="text-xs font-semibold tabular-nums truncate" style={{ color: isActive ? '#10b981' : 'var(--text-slate-500)', maxWidth: '80px' }} title="Square card balance estimate">
                    {sqNavAmount || item.name}
                  </span> :
                  <span className="text-sm font-medium truncate" style={{ color: isActive ? '#10b981' : 'var(--text-slate-500)', maxWidth: '80px' }}>
                    {item.name}
                  </span>
                }
              </button>
            );
          })}
        </div>
      </div>

      {/* Shift-coverage balloon — pinned above the Schedule button.
          Shows for ANY user with the driver role, including admins who also
          drive (they pick up shifts too). The admin nav variant includes the
          Schedule tab, so the anchor + navigation work there as well. */}
      {isDriver && bookedOffRecords.length > 0 && (
        <ShiftCoverageBalloon
          currentUser={currentUser}
          records={bookedOffRecords}
          anchorSelector="[data-nav-tab='scheduling']"
          onGoToSchedule={() => navigateToTab('scheduling', createPageUrl('DriverScheduleCalendar'))}
        />
      )}

      {/* APK-update info balloon — expands upward from the menu button the
          moment the blue APK UpdateArrow appears. Tapping it takes the user
          to the Settings page where the APK update/download lives. */}
      <UpdateInfoBalloon
        active={!!hasApkUpdate}
        anchorSelector="[data-apk-menu-btn]"
        direction="up"
        accent="#2563EB"
        icon="📦"
        title="APK update available"
        message="A new app build is ready to install. Tap to open Settings and update."
        cta="Go to Settings"
        onClick={() => navigateToTab('settings', createPageUrl('Settings'))}
      />
    </nav>
  );
});

MobileBottomNav.displayName = "MobileBottomNav";

export default MobileBottomNav;
