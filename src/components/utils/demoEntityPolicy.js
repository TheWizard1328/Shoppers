/**
 * DEMO ISOLATION POLICY — which entity answers in demo mode.
 *
 * OWNER REQUEST (Dec 23 2026): "when in demo mode I do not want to see the real
 * drivers or their home locations or the real route or patient or store data
 * unless I have used the Generate Realistic Week" and then "the entire app should
 * be only showing the demo data and not the real world data when in Demo mode".
 *
 * Three groups, and nothing else may answer with real rows while demo is on:
 *
 *   1. TWINS — the generated demo tables. The proxy in base44Client and the entity
 *      map in dataManagerEntities hand these back instead of the real table, so
 *      demo mode runs exactly like regular mode.
 *   2. REAL-ONLY — operational tables that hold real-world rows and have no demo
 *      counterpart (payroll, Square money, documents, alerts, chat, driver
 *      activity). In demo mode these answer EMPTY instead of showing real data.
 *   3. SHARED — reference/config tables the demo itself needs to work (City,
 *      Company, AppSettings, InterStoreLocation, holidays, the demo tables
 *      themselves). These keep answering normally.
 *
 * Anything not listed as REAL-ONLY keeps its real behaviour, so adding a new
 * entity can never silently start leaking: to leak it would have to be added to
 * this list on purpose.
 *
 * This module has no imports on purpose: base44Client, offlineDatabase and the
 * data layer all need it without a circular import.
 */
export const DEMO_TWIN_ENTITIES = {
  Delivery: 'DemoRoute',
  Patient: 'DemoPatient',
  Store: 'DemoStore',
  AppUser: 'DemoAppUser',
};

// Real-world operational data with no demo equivalent: empty while demo is on.
export const DEMO_HIDDEN_ENTITIES = new Set([
  'Payroll',
  'SquareTransaction',
  'SquareLedgerEntry',
  'SquareBalancesSnapshot',
  'SquareLocationConfig',
  'DriverDocument',
  'DocAccessRequest',
  'DocAuditLog',
  'ComplianceDocument',
  'DriverDailyActivity',
  'DriverScheduleOverride',
  'DriverAvailabilityRequest',
  'DriverOverviewStats',
  'AdminMetricsCache',
  'KmRefreshLog',
  'EmergencyAlert',
  'StopTwinAlert',
  'MessageRule',
  'Message',
  'PatientMessage',
  'PatientThread',
  'PushSubscription',
  'ApkBootDiag',
]);

/**
 * IndexedDB stores that hold real-world rows. In demo mode a read of one of these
 * returns only rows the generators stamped with is_demo, so the cached real
 * deliveries, patients, stores, drivers, payroll and Square money from regular
 * use cannot paint a demo screen.
 */
export const DEMO_SCOPED_IDB_STORES = new Set([
  'patients',
  'deliveries',
  'app_users',
  'stores',
  'payroll',
  'square_transactions',
  'square_ledger',
  'square_balances_summary',
  'square_catalog_items',
  'driver_daily_activity',
  'driver_schedule_overrides',
  'driver_overview_stats',
  'admin_metrics_cache',
  'messages',
  'rx_temp_logs',
  'delivery_breadcrumbs',
  'pending_breadcrumbs',
]);

export const isDemoHiddenEntity = (entityName) => DEMO_HIDDEN_ENTITIES.has(entityName);

/**
 * The inert stand-in handed back for a hidden entity in demo mode. Every method
 * resolves to the empty answer, so a page renders its "nothing here" state
 * instead of real payroll, real documents or real money.
 */
export const buildDemoEmptyEntity = (entityName) => ({
  __demoHidden: true,
  entityName,
  list: async () => [],
  filter: async () => [],
  get: async () => null,
  read: async () => null,
  create: async () => null,
  bulkCreate: async () => [],
  bulkUpdate: async () => [],
  update: async () => null,
  updateMany: async () => ({ updated: 0 }),
  delete: async () => ({ success: true }),
  deleteMany: async () => ({ deleted: 0 }),
  subscribe: () => () => {},
});
