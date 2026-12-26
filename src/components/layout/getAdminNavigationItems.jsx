import { createPageUrl } from '@/utils';
import { Building, Building2, BarChart3, Truck, Users2, FileText, CreditCard, MapPinned, ReceiptText, CalendarDays, ShieldAlert, Route, FlaskConical } from 'lucide-react';
import { isAppOwner } from '@/components/utils/userRoles';

export default function getAdminNavigationItems({
  currentUser,
  entityCounts,
  onlineCounts,
  stores,
  drivers,
  users,
  adminImportEnabled
}) {
  const isAdmin = !!currentUser?.app_roles?.includes('admin');

  const items = [
    {
      title: 'Companies',
      pageName: 'Companies',
      url: createPageUrl('Companies'),
      icon: Building2
    },
    {
      title: 'Cities',
      pageName: 'Cities',
      count: entityCounts.cities,
      url: createPageUrl('Cities'),
      icon: MapPinned
    },
    {
      title: 'Users',
      pageName: 'AppUsers',
      count: isAdmin ? `${onlineCounts.totalActiveUsersCount}/${users.length}` : entityCounts.users,
      url: createPageUrl('AppUsers'),
      icon: Users2
    }
  ];

  if (currentUser && (isAppOwner(currentUser) || isAdmin)) {
    items.push(
      {
        // OWNER REQUEST (Nov 26 2026): crash detection settings moved out of
        // Admin Utilities > Alerts into their own link, just above Stat Holidays.
        title: 'Crash Detection',
        pageName: 'CrashDetectionSettings',
        url: createPageUrl('CrashDetectionSettings'),
        icon: ShieldAlert
      },
      {
        title: 'Stat Holidays',
        pageName: 'StatHolidays',
        url: createPageUrl('StatHolidays'),
        icon: CalendarDays
      },
      // Admin Metrics moved OUT of the Admin section (owner request Dec 15 2026):
      // it is its own row in AppSidebar between the two dividers that sit between
      // Drivers and Driver Activity, so it survives the Admin section being closed
      // to an account.
      {
        // OWNER REQUEST (Dec 9 2026): the Route Viewer moved out of
        // Admin Utilities > Data > Routes and became its own Admin section link,
        // directly below Admin Metrics.
        title: 'Route Viewer',
        pageName: 'PolylineRouteViewer',
        url: createPageUrl('PolylineRouteViewer'),
        icon: Route
      }
      // Store Invoices moved OUT of the Admin section on the same request: it now
      // sits in the main sidebar list between Documents and User Settings.
    );
  }

  // OWNER SPEC (Dec 25 2026): the Route Simulator replays a past day's stops
  // through today's ordering rules beside what the driver actually did, drawn on
  // the driven breadcrumb trail. App Owner only — it can open any driver's day.
  if (currentUser && isAppOwner(currentUser)) {
    items.push({
      title: 'Route Simulator',
      pageName: 'RouteSimulator',
      url: createPageUrl('RouteSimulator'),
      icon: FlaskConical
    });
  }

  if (currentUser && isAppOwner(currentUser) && adminImportEnabled) {
    items.push({
      title: 'Admin Utilities',
      pageName: 'AdminUtilities',
      url: createPageUrl('AdminUtilities'),
      icon: BarChart3
    });
  }


  return items;
}