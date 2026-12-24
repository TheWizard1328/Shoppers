import { base44 } from '@/api/base44Client';
import { resolveEntityName, isDemoModeActiveSync } from './dataManagerDemoMode';

/**
 * ── DEMO-AWARE ENTITY MAP (owner request Dec 22 2026) ────────────────────────
 * "I need the demo mode to run just like the regular mode when it comes to the
 * Route optimizer and the Manual Route optimizer FAB too."
 *
 * Every reader and writer in the app reaches for this map, so the map itself now
 * picks the twin: in demo mode Delivery IS DemoRoute, Patient IS DemoPatient, and
 * so on. A getter is evaluated at access time, so flipping demo mode takes effect
 * on the next call without a reload, and regular mode is byte-for-byte unchanged
 * (the getter simply returns the real entity). The Demo* keys always return their
 * own entity so an explicit demo read never bounces back to the real table.
 */
const twin = (realName, demoName) => (
  isDemoModeActiveSync() && base44.entities[demoName] ? base44.entities[demoName] : base44.entities[realName]
);

export const entities = {
  get Patient() { return twin('Patient', 'DemoPatient'); },
  get Delivery() { return twin('Delivery', 'DemoRoute'); },
  get Store() { return twin('Store', 'DemoStore'); },
  get AppUser() { return twin('AppUser', 'DemoAppUser'); },
  User: base44.entities.User,
  City: base44.entities.City,
  get Company() { return twin('Company', 'DemoCompany'); },
  SquareLocationConfig: base44.entities.SquareLocationConfig,
  SquareTransaction: base44.entities.SquareTransaction,
  DemoPatient: base44.entities.DemoPatient,
  DemoRoute: base44.entities.DemoRoute,
  DemoStore: base44.entities.DemoStore,
  DemoSettings: base44.entities.DemoSettings,
  DemoAppUser: base44.entities.DemoAppUser,
  DemoCompany: base44.entities.DemoCompany
};

/**
 * DEMO-AWARE WRITE TARGET (owner request Dec 22 2026: "I need the demo mode to run
 * just like the regular mode when it comes to the Route optimizer and the Manual
 * Route optimizer FAB too").
 *
 * Reads already resolve through resolveEntityName (getData), so the demo dashboard
 * shows DemoRoute/DemoPatient/DemoStore rows — but every WRITE still addressed the
 * real Delivery entity with a DemoRoute id, so the commit 404'd and the route fell
 * back to its stored order on the next pull. Any writer that must behave the same
 * in both modes resolves its target here: regular mode returns the real entity
 * untouched, demo mode returns the Demo* twin.
 */
export const getEntityFor = async (entityName) => {
  const resolved = await resolveEntityName(entityName);
  return entities[resolved] || entities[entityName] || null;
};
