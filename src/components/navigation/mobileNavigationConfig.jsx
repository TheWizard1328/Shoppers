const normalizePath = (path = '') => path.toLowerCase();

export const MOBILE_TAB_CONFIG = {
  dashboard: {
    rootPath: '/dashboard',
    matches: ['/', '/dashboard'],
  },
  patients: {
    rootPath: '/patients',
    matches: ['/patients'],
  },
  routes: {
    rootPath: '/deliveries',
    matches: ['/deliveries'],
  },
  scheduling: {
    rootPath: '/driverschedulecalendar',
    matches: ['/driverschedulecalendar'],
  },
  square: {
    rootPath: '/squaremanagement',
    matches: ['/squaremanagement'],
  },
  squarebalances: {
    rootPath: '/squarebalances',
    matches: ['/squarebalances'],
  },
  messages: {
    rootPath: '/messages',
    matches: ['/messages'],
  },
  payroll: {
    rootPath: '/driverpayroll',
    matches: ['/driverpayroll'],
  },
  settings: {
    rootPath: '/settings',
    matches: ['/settings', '/devicesettings'],
  },
  // OWNER DIRECTIVE (Dec 14 2026): store owners get a dispatcher-like mobile nav
  // that includes their invoices, so the tab needs a real key or the highlight
  // never lands on it.
  invoices: {
    rootPath: '/storeinvoices',
    matches: ['/storeinvoices'],
  },
};

export function getTabKeyForPath(path = '') {
  const normalizedPath = normalizePath(path);

  return Object.entries(MOBILE_TAB_CONFIG).find(([, config]) =>
    config.matches.some((match) => normalizedPath === match || normalizedPath.startsWith(`${match}/`))
  )?.[0] || null;
}