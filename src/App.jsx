import '@/components/utils/storageQuotaGuard'
import ChunkErrorBoundary from '@/components/utils/ChunkErrorBoundary'
import PullToRestart from '@/components/layout/PullToRestart'
import { SingleInstanceGate } from '@/components/utils/singleInstanceGuard'
import '@/components/utils/remoteLoggerInit'
import '@/components/utils/nativeCrashReporter'
import './App.css'
import { QueryClientProvider } from '@tanstack/react-query'
import { queryClientInstance } from '@/lib/query-client'
import NavigationTracker from '@/lib/NavigationTracker'
import { pagesConfig } from './pages.config'
import { BrowserRouter as Router, Route, Routes } from 'react-router-dom';
import PageNotFound from './lib/PageNotFound';
import { AuthProvider, useAuth } from '@/lib/AuthContext';
import { MobileNavigationProvider } from '@/components/navigation/MobileNavigationProvider';
import MobileTabScrollManager from '@/components/navigation/MobileTabScrollManager';
import UserNotRegisteredError from '@/components/UserNotRegisteredError';
import { DeviceProvider } from '@/components/utils/DeviceContext';
// ROOT CAUSE (Dec 20 2026, owner: "still no visible toast messages"): the sonner
// <Toaster /> was never mounted anywhere in the app. 36 files call toast() from
// sonner and every one of those calls rendered into nothing, which is why the
// non-driver sign-in alert could never be seen even once the stamping was fixed.
// Mounted here, above the router, so a toast shows on every page, the login
// screen and the error screens alike. Top-centre because the bottom of a phone
// is taken by the stop cards, the map FABs and the bottom nav, and the APK
// safe-area CSS already reserves the status bar for a top-positioned toaster.
import { Toaster } from '@/components/ui/sonner';
import ProtectedRoute from '@/components/ProtectedRoute';
// OWNER DIRECTIVE (Dec 15 2026): Riyaz must not see any Square link or page.
// Every Square route renders through this gate, so a bookmark or typed URL is refused.
import SquareAccessGate from '@/components/square/SquareAccessGate';
import { Navigate } from 'react-router-dom';
import { lazy, Suspense } from 'react';
import { lazy as lazyReact, Suspense as SuspenseReact } from 'react';
const OAuthCallback = lazy(() => import('@/pages/OAuthCallback'));

// Lazy-load pages that are imported directly (not in pages.config.js)
const SquareSyncAudit = lazyReact(() => import('@/pages/SquareSyncAudit'));
const StatHolidays = lazyReact(() => import('@/pages/StatHolidays'));
const CrashDetectionSettings = lazyReact(() => import('@/pages/CrashDetectionSettings'));
const SecureDocViewer = lazyReact(() => import('@/pages/SecureDocViewer'));
const Companies = lazyReact(() => import('@/pages/Companies'));
const DriverActivity = lazyReact(() => import('@/pages/DriverActivity'));
const DriverScheduleCalendar = lazyReact(() => import('@/pages/DriverScheduleCalendar'));
const PatientLogin = lazyReact(() => import('@/pages/PatientLogin'));
const PatientPortal = lazyReact(() => import('@/pages/PatientPortal'));
const Login = lazyReact(() => import('@/pages/Login'));
const Register = lazyReact(() => import('@/pages/Register'));
const ForgotPassword = lazyReact(() => import('@/pages/ForgotPassword'));
const ResetPassword = lazyReact(() => import('@/pages/ResetPassword'));

const cleanupLocalStorageQuota = () => {
  try {
    // CRITICAL: protect idbCrypto key material — if these are deleted, the AES key is
    // re-derived from new material on next boot and EVERY existing encrypted offline-DB
    // record (deliveries, patients, app_users, payroll, square_transactions, rx_temp_logs)
    // becomes undecryptable → purgeUndecryptableRecords wipes them (recurring data loss).
    const protectedKeys = new Set(['base44_server_url', 'base44_data_env', 'rxdeliver_device_identifier', 'rxdeliver_idb_salt', 'rxdeliver_idb_key_material']);
    const isProtected = (key) => protectedKeys.has(key) || key.startsWith('base44_') || key.startsWith('rxdeliver_idb_');
    const getSize = (key) => {
      const value = localStorage.getItem(key) || '';
      return key.length + value.length;
    };
    const keys = Object.keys(localStorage);
    let totalSize = keys.reduce((sum, key) => sum + getSize(key), 0);
    if (totalSize < 4000000) return;

    const removableKeys = keys
      .filter((key) => !isProtected(key))
      .map((key) => ({ key, size: getSize(key) }))
      .sort((a, b) => b.size - a.size);

    for (const entry of removableKeys) {
      localStorage.removeItem(entry.key);
      totalSize -= entry.size;
      if (totalSize < 3000000) break;
    }
  } catch (error) {
    console.warn('Storage cleanup skipped:', error?.message || error);
  }
};

cleanupLocalStorageQuota();

const { Pages, Layout, mainPage } = pagesConfig;
const mainPageKey = mainPage ?? Object.keys(Pages)[0];
const MainPage = mainPageKey ? Pages[mainPageKey] : <></>;

const LayoutWrapper = ({ children, currentPageName }) => Layout ?
  <Layout currentPageName={currentPageName}>{children}</Layout>
  : <>{children}</>;

// Loading fallback for lazy-loaded pages
// Same look as AppLoadingScreen on purpose (owner report Dec 8 2026): boot used to
// flash three different loaders in a row (HTML splash, small grey spinner, big green
// one), which read as the app restarting itself. One continuous loader instead.
const PageLoader = () => (
  <div className="fixed inset-0 flex items-center justify-center bg-slate-50 dark:bg-slate-800">
    <div className="text-center px-6">
      <div className="animate-spin w-12 h-12 border-4 border-emerald-500 border-t-transparent rounded-full mx-auto mb-4"></div>
      <p className="text-slate-600 dark:text-slate-400 text-lg font-medium">Loading RxDeliver....</p>
    </div>
  </div>
);

const LazyPageWrapper = ({ children }) => (
  <SuspenseReact fallback={<PageLoader />}>
    {children}
  </SuspenseReact>
);

const AuthenticatedApp = () => {
  const { isLoadingAuth, isLoadingPublicSettings, authError } = useAuth();

  // Show loading spinner while checking app public settings or auth
  if (isLoadingPublicSettings || isLoadingAuth) {
    return <PageLoader />;
  }

  if (authError?.type === 'user_not_registered') {
    return <UserNotRegisteredError />;
  }

  return (
    <Routes>
      {/* Patient Portal — public routes (no platform auth required) */}
      <Route path="/patient-login" element={<LazyPageWrapper><PatientLogin /></LazyPageWrapper>} />
      <Route path="/patient-portal" element={<LazyPageWrapper><PatientPortal /></LazyPageWrapper>} />

      {/* Public auth routes */}
      <Route path="/login" element={<LazyPageWrapper><Login /></LazyPageWrapper>} />
      <Route path="/register" element={<LazyPageWrapper><Register /></LazyPageWrapper>} />
      <Route path="/forgot-password" element={<LazyPageWrapper><ForgotPassword /></LazyPageWrapper>} />
      <Route path="/reset-password" element={<LazyPageWrapper><ResetPassword /></LazyPageWrapper>} />

      {/* All app routes protected — redirect unauthenticated users to /login */}
      <Route element={<ProtectedRoute unauthenticatedElement={<Navigate to="/login" replace />} />}>
        <Route path="/" element={
          <LayoutWrapper currentPageName={mainPageKey}>
            <LazyPageWrapper><MainPage /></LazyPageWrapper>
          </LayoutWrapper>
        } />
        {Object.entries(Pages).map(([path, Page]) => (
          <Route
            key={path}
            path={`/${path}`}
            element={
              <LayoutWrapper currentPageName={path}>
                <LazyPageWrapper>
                  {SQUARE_PAGE_PATHS.has(path) ?
                  <SquareAccessGate><Page /></SquareAccessGate> :
                  <Page />}
                </LazyPageWrapper>
              </LayoutWrapper>
            }
          />
        ))}
        <Route
          path="/Companies"
          element={
            <LayoutWrapper currentPageName="Companies">
              <LazyPageWrapper><Companies /></LazyPageWrapper>
            </LayoutWrapper>
          }
        />
        <Route
          path="/SquareSyncAudit"
          element={
            <LayoutWrapper currentPageName="SquareSyncAudit">
              <LazyPageWrapper><SquareSyncAudit /></LazyPageWrapper>
            </LayoutWrapper>
          }
        />
        <Route
          path="/DriverActivity"
          element={
            <LayoutWrapper currentPageName="DriverActivity">
              <LazyPageWrapper><DriverActivity /></LazyPageWrapper>
            </LayoutWrapper>
          }
        />
        <Route
          path="/DriverScheduleCalendar"
          element={
            <LayoutWrapper currentPageName="DriverScheduleCalendar">
              <LazyPageWrapper><DriverScheduleCalendar /></LazyPageWrapper>
            </LayoutWrapper>
          }
        />
        <Route
          path="/CrashDetectionSettings"
          element={
            <LayoutWrapper currentPageName="CrashDetectionSettings">
              <LazyPageWrapper><CrashDetectionSettings /></LazyPageWrapper>
            </LayoutWrapper>
          }
        />
        <Route
          path="/StatHolidays"
          element={
            <LayoutWrapper currentPageName="StatHolidays">
              <LazyPageWrapper><StatHolidays /></LazyPageWrapper>
            </LayoutWrapper>
          }
        />
        <Route
          path="/secure-docs/:driverId"
          element={<LazyPageWrapper><SecureDocViewer /></LazyPageWrapper>}
        />
      </Route>

      <Route path="/oauth-callback" element={<LazyPageWrapper><OAuthCallback /></LazyPageWrapper>} />
      <Route path="/native-oauth-callback" element={<LazyPageWrapper><OAuthCallback /></LazyPageWrapper>} />
            <Route path="*" element={<PageNotFound />} />
    </Routes>
  );
};


// Every Square page. Kept beside the route loop so a new Square page is one edit away.
const SQUARE_PAGE_PATHS = new Set([
  'SquareBalances',
  'SquareManagement',
  'SquareLocationConfigs',
  'SquareSyncAudit',
]);

function App() {

  return (
    <SingleInstanceGate>
    {/* Owner request Dec 8 2026: pull down from the top of any mobile screen to
        restart the app. Rendered here, above the error boundary and outside the
        router, so it is live on every page AND on the loading and error screens,
        which is where a stalled boot needs it most. */}
    <PullToRestart />
    <ChunkErrorBoundary>
      <AuthProvider>
        <QueryClientProvider client={queryClientInstance}>
          <DeviceProvider>
            <Router>
              <MobileNavigationProvider>
                <NavigationTracker />
                <MobileTabScrollManager />
                <Toaster position="top-center" closeButton={false} />
                <AuthenticatedApp />
              </MobileNavigationProvider>
            </Router>
          </DeviceProvider>
        </QueryClientProvider>
      </AuthProvider>
    </ChunkErrorBoundary>
    </SingleInstanceGate>
  )
}

export default App