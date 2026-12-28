import axios from 'axios';
import { createClient } from '@base44/sdk';
import { appParams } from '@/lib/app-params';
import { connectionMonitor } from '@/components/utils/connectionMonitor';
import { publishApiIssue } from '@/components/utils/apiIssueBus';
import { installEntityReadCoalescer } from '@/components/utils/entityReadCoalescer';
import { isDemoModeActiveSync } from '@/components/utils/demoModeFlag';
import { DEMO_TWIN_ENTITIES, isDemoHiddenEntity, buildDemoEmptyEntity } from '@/components/utils/demoEntityPolicy';

const { appId, serverUrl, token, functionsVersion } = appParams;

// The SDK creates its own Axios instances from the shared defaults. A hard
// timeout prevents a black-holed cellular connection from leaving UI actions,
// auth/bootstrap, GPS uploads, or sync queues pending forever.
axios.defaults.timeout = 15000;

// Known-slow backend functions: the Square COD/Finance syncs legitimately run
// 17-25s+ (multi-location paginated Square API fetches, 90-day delivery pulls,
// ledger backfills). The 15s global cap kills them ("timeout of 15000ms
// exceeded" on the Square Management page).
//
// CRITICAL MECHANICS: the SDK's axios instances snapshot axios.defaults at
// createClient() time — mutating axios.defaults.timeout LATER is invisible to
// them. The correct hook is axios.create itself: wrap it so every instance the
// SDK builds gets a request interceptor that raises the timeout per request,
// matched by function name in the URL. All other requests keep the 15s cap.
const LONG_TIMEOUT_FUNCTIONS = new Set([
  // Square balances compute (owner report Oct 19 2026): the same multi-driver
  // paginated Square fetches as the other sync fns — runs 17-25s+ on cold
  // paths. Left at the 15s cap it "timed out", returned no payload, and every
  // owner device retried every ~2 min all night while the Editor host slept.
  'squareBalancesCompute',
  'squareSyncCatalog2',
  'squareSyncCatalogItems',
  'squareCodTenderPeek',
  // Full-year payroll/metrics pull: computes a year of deliveries, payroll
  // records and driver stats server-side — legitimately 20-60s on cold cache.
  'getAdminMetricsAndPayrollData',
  'squareGetCodData2',
  'syncSquareCods',
  'squareCodReconcile',
  'squareLedgerSync',
  'squareVerifyCatalog',
  'squareSyncHealth',
  'squarePurgeBookkeepingTxs',
  'squareSyncOnline',
  'squareFetchPmts',
  'squareMirrorCatalog',
  // Demo generation (owner report Dec 23 2026: "Generate Realistic Week is failing
  // after a 15 sec timeout error"). Both generators write hundreds of demo rows and
  // legitimately need 20-40s; the global 15s cap killed the call mid-write, so the
  // dialog showed "timeout of 15000ms exceeded" and the demo was left half built.
  // The server side is now batched too, and these two get the long cap.
  'generateDemoWeekV2',
  'generateDemoData',
]);
const LONG_TIMEOUT_MS = 120000;
// ── SILENT BACKGROUND HOUSEKEEPING (owner report Nov 4 2026) ────────────────
// "I'm still seeing a lot of these errors quite regularly just after completing
// stops or just driving along between stops": syncPendingBreadcrumbs,
// SquareBalancesSnapshot, DriverDailyActivity and patientPortalWatchers all
// fired within one second of each other on a weak cellular link, all four hit
// the hard 15s cap, and all four painted an ERROR box over the map.
// None of them is user-facing: every one retries on its own next cycle. So they
// get a longer cap (a slow link is not a failure) and they never publish an
// issue balloon. Real failures still land in the console.
const SILENT_BACKGROUND_ENDPOINTS = new Set([
  'syncPendingBreadcrumbs',
  'patientPortalWatchers',
  'DriverDailyActivity',
  'SquareBalancesSnapshot',
]);
const SILENT_BACKGROUND_MS = 45000;
const endpointOfRequest = (url) => {
  if (typeof url !== 'string') return null;
  const fn = url.match(/\/functions\/([A-Za-z0-9_]+)(?:\?|$)/);
  if (fn) return fn[1];
  const ent = url.match(/\/entities\/([A-Za-z0-9_]+)/);
  if (ent) return ent[1];
  return null;
};
// OWNER REPORT (Nov 12 2026, My-Phone): four ERROR balloons in a row — 
// DeliveryBreadcrumbs / Store GET and Delivery / Patient PUT, all 15s timeouts —
// during one weak-link minute. The GETs are background reads that retry on their
// own next cycle, so they no longer paint an issue balloon (the timeout itself is
// left at 15s so a dead link still fails fast). WRITES stay visible on purpose:
// a PUT that times out may not have landed, and that is worth surfacing.
const SILENT_BACKGROUND_READ_ENTITIES = new Set(['DeliveryBreadcrumbs', 'Store']);
const isSilentBackground = (url, method) => {
  const endpoint = endpointOfRequest(url);
  if (SILENT_BACKGROUND_ENDPOINTS.has(endpoint)) return true;
  const verb = String(method || 'get').toLowerCase();
  return verb === 'get' && SILENT_BACKGROUND_READ_ENTITIES.has(endpoint);
};

// ── RESUME GRACE (owner report Dec 2 2026) ───────────────────────────────────
// "these errors and many others like it keep popping up every time I bring the
// app back from being minimized or background": the two he showed were
// "UserDevice · PUT timeout of 15000ms" and "AppUser · PUT timeout of 15000ms".
// Coming back from background the radio is still reacquiring, so the resume
// burst of heartbeat writes — AppUser last_seen/location and UserDevice
// last_active_at — all die on the 15s cap and each one paints an ERROR box over
// the map. They are heartbeats: every one retries on its own next cycle, none is
// user-facing. For 25s after a foreground return they get a longer cap and their
// timeout/network failures are logged but never published. Real 4xx answers and
// every other entity write stay visible exactly as before.
const RESUME_GRACE_MS = 25000;
const RESUME_GRACE_TIMEOUT_MS = 30000;
const HEARTBEAT_WRITE_ENTITIES = new Set(['AppUser', 'UserDevice']);
let resumeGraceUntil = 0;
const markResume = () => { resumeGraceUntil = Date.now() + RESUME_GRACE_MS; };
try {
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') markResume();
    });
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('focus', markResume);
    window.addEventListener('pageshow', markResume);
  }
} catch (_) { /* no DOM */ }
const inResumeGrace = () => Date.now() < resumeGraceUntil;
const isResumeHeartbeat = (url, method) => {
  if (!inResumeGrace()) return false;
  if (String(method || 'get').toLowerCase() === 'get') return false;
  return HEARTBEAT_WRITE_ENTITIES.has(endpointOfRequest(url));
};
// OWNER REPORT (Dec 4 2026): "why every time the app on my phone always gives me
// these warning messages whenever I foreground the app after it's been
// backgrounded for a short period of time" — four balloons in a row:
// GoogleAPILog · GET, Delivery · GET, fn getDailyApiLogCount and fn
// dashboardWeatherPoll. All four are background housekeeping that fires in the
// same second the dashboard remounts, while the radio is still reacquiring after
// a background stretch, so every one dies on the 15s cap. Inside the same 25s
// resume grace the heartbeat writes already get, these read paths get the longer
// cap and never paint. Outside the grace window they behave exactly as before, so
// a genuine route-load failure while the driver is working still surfaces.
const RESUME_QUIET_READS = new Set(['GoogleAPILog', 'Delivery', 'getDailyApiLogCount', 'dashboardWeatherPoll']);
const isResumeQuietRead = (url, method) => {
  if (!inResumeGrace()) return false;
  if (!RESUME_QUIET_READS.has(endpointOfRequest(url))) return false;
  const verb = String(method || 'get').toLowerCase();
  return verb === 'get' || verb === 'post';
};

const isResumeHeartbeatFailure = (url, method, error) => {
  if (!isResumeHeartbeat(url, method)) return false;
  const status = Number(error?.response?.status || error?.status || 0);
  if (status >= 400 && status < 500) return false;
  const msg = String(error?.message || '').toLowerCase();
  if (error?.code === 'ECONNABORTED' || msg.includes('timeout') || msg.includes('network')) return true;
  return typeof navigator !== 'undefined' && navigator.onLine === false;
};

// OWNER REPORT (Dec 28 2026): offline testing buried him in 'Get & Put' balloons.
// Every failed SDK request publishes an issue balloon tagged entity+method, and a
// dead link fails EVERY read (GET) and write (PUT). A transport failure while the
// device is offline, or while the monitor already knows the link is bad, is
// expected and already handled by the offline queue: not an API issue.
const isExpectedOfflineFailure = (error) => {
  const status = Number(error?.response?.status || error?.status || 0);
  if (status >= 400) return false;
  const msg = String(error?.message || '').toLowerCase();
  const transport = error?.code === 'ECONNABORTED' || msg.includes('network error') ||
    msg.includes('timeout') || msg.includes('failed to fetch') || msg.includes('networkerror');
  if (!transport) return false;
  try { if (typeof navigator !== 'undefined' && navigator.onLine === false) return true; } catch (_) {}
  try {
    if (connectionMonitor?.canAttemptNetwork && !connectionMonitor.canAttemptNetwork()) return true;
    if (connectionMonitor?.quality === 'offline' || connectionMonitor?.quality === 'poor') return true;
  } catch (_) {}
  return false;
};

const originalAxiosCreate = axios.create.bind(axios);
axios.create = (config) => {
  const instance = originalAxiosCreate(config);
  // Owner issue balloon: tag every failed SDK request with entity/function + method
  // (the SDK's own console error drops the URL). Passes the error through untouched.
  instance.interceptors.response.use((r) => r, (error) => {
    const failedUrl = error?.config?.url || error?.response?.config?.url;
    const failedMethod = error?.config?.method || error?.response?.config?.method;
    if (!isExpectedOfflineFailure(error) && !isSilentBackground(failedUrl, failedMethod) && !isResumeHeartbeatFailure(failedUrl, failedMethod, error) && !isResumeQuietRead(failedUrl, failedMethod)) publishApiIssue(error);
    return Promise.reject(error);
  });
  instance.interceptors.request.use((cfg) => {
    const endpoint = endpointOfRequest(cfg?.url);
    if (isResumeQuietRead(cfg?.url, cfg?.method)) {
      cfg.timeout = RESUME_GRACE_TIMEOUT_MS;
    } else if (isResumeHeartbeat(cfg?.url, cfg?.method)) {
      // Radio still waking up after a foreground return — give the heartbeat a
      // chance to land instead of killing it at the 15s cap.
      cfg.timeout = RESUME_GRACE_TIMEOUT_MS;
    } else if (endpoint && LONG_TIMEOUT_FUNCTIONS.has(endpoint)) {
      cfg.timeout = LONG_TIMEOUT_MS;
    } else if (endpoint && SILENT_BACKGROUND_ENDPOINTS.has(endpoint)) {
      cfg.timeout = SILENT_BACKGROUND_MS;
    }
    return cfg;
  });
  return instance;
};

const classifyConnectionError = (error) => {
  const message = String(error?.message || '').toLowerCase();
  const status = Number(error?.status || error?.response?.status || error?.code);
  if (status === 429 || message.includes('rate limit')) return 'rate_limit';
  if (error?.code === 'ECONNABORTED' || message.includes('timeout')) return 'timeout';
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return 'offline';
  if (!status || message.includes('network') || message.includes('fetch')) return 'network';
  return null;
};

export const base44 = createClient({
  appId,
  serverUrl,
  token,
  functionsVersion,
  requiresAuth: false,
  options: {
    onError: (error) => {
      const connectionErrorType = classifyConnectionError(error);
      if (!connectionErrorType) return;
      connectionMonitor.recordError(connectionErrorType);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('connectionError', {
          detail: { errorType: connectionErrorType, message: error?.message || 'Connection error' }
        }));
      }
    }
  }
});

// ── ENTITY READ COALESCER (owner request Nov 16 2026) ─────────────────────────
// The hourly digest kept flagging entity_list 429s (210 calls / 60s). The cause
// was duplicate READS, not bad data: several consumers (AppDataContext, smart
// refresh, priority sync, badges, panels) list/filter the same entity within the
// same second, and each preview tab repeats the set. Coalescing in-flight
// duplicates plus a 4s TTL on settled reads removes the burst; every write
// invalidates the cache so a read after a write is always fresh.
installEntityReadCoalescer(base44);

// ── DEMO-AWARE ENTITIES (owner request Dec 22 2026) ──────────────────────────
// "I need the demo mode to run just like the regular mode when it comes to the
// Route optimizer and the Manual Route optimizer FAB too."
//
// Demo mode stores its data in DemoRoute / DemoPatient / DemoStore / DemoAppUser.
// Readers already resolved through getData, but hundreds of callers address
// `base44.entities.Delivery` (and Patient / Store / AppUser) directly — the
// optimizer's commit, the renumber pass, status writes, the dashboard's own loads.
// With demo mode on they wrote the REAL tables using Demo* ids, so every demo
// action 404'd and the route reverted on the next pull.
//
// One transparent proxy fixes all of them at once: while the per-user demo flag is
// on, those four names hand back their demo twin; in regular mode this is a pure
// pass-through (the flag reads false), so production behaviour is unchanged. The
// Demo* keys themselves are never redirected.
// OWNER REQUEST (Dec 23 2026): "the entire app should be only showing the demo data
// and not the real world data when in Demo mode." Twins replace the real table; the
// hidden list answers EMPTY instead of handing back real payroll, Square money,
// documents, alerts, chat or driver activity. Anything not hidden keeps its real
// behaviour, so a new entity cannot start leaking by accident.
const DEMO_TWINS = DEMO_TWIN_ENTITIES;

const rawEntities = base44.entities;
base44.entities = new Proxy(rawEntities, {
  get(target, prop, receiver) {
    if (typeof prop === 'string' && isDemoModeActiveSync()) {
      if (DEMO_TWINS[prop]) {
        const twin = target[DEMO_TWINS[prop]];
        if (twin) return twin;
      }
      if (isDemoHiddenEntity(prop) && target[prop]) {
        return buildDemoEmptyEntity(prop);
      }
    }
    return Reflect.get(target, prop, receiver);
  },
});
