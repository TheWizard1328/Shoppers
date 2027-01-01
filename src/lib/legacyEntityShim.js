/**
 * LEGACY ENTITY SHIM — the `@/entities/Delivery` style imports, routed through the
 * app's own client.
 *
 * WHY (owner request Dec 23 2026: "the entire app should be only showing the demo
 * data and not the real world data when in Demo mode"):
 *
 * `@/entities/X` is served by the Base44 vite plugin's compat shim, which builds
 * its OWN SDK client (node_modules/@base44/vite-plugin/compat/base44Client.cjs).
 * That client knows nothing about this app: no demo twin swap, no demo isolation,
 * no read coalescer, no timeout policy. 28 imports still use that style — the sync
 * and mutation machinery among them — so in demo mode those paths read and WROTE
 * the REAL Delivery/Patient/AppUser/Store tables behind the demo proxy's back.
 *
 * vite.config.js resolves those specifiers here instead (a pre plugin, because the
 * plugin's own resolveId wins over a resolve.alias). Each export is a live proxy
 * over base44.entities, so every call resolves at CALL time: demo mode gets the
 * Demo* twins, hidden entities answer empty, regular mode is unchanged, and
 * flipping the demo toggle takes effect without a reload.
 *
 * Named exports are required (Rollup cannot see through a default proxy), so the
 * names below are the full set this app imports that way.
 */
import { base44 } from '@/api/base44Client';

if (typeof window !== 'undefined') window.__rxLegacyEntityShim = 'app-client';

const USER_PASSTHROUGH = {
  me: 'me',
  loginWithRedirect: 'loginWithRedirect',
  login: 'loginWithRedirect',
  logout: 'logout',
  updateMyUserData: 'updateMe',
};

const entityProxy = (entityName) => new Proxy({}, {
  get(_target, prop) {
    if (entityName === 'User' && USER_PASSTHROUGH[prop]) {
      const authMethod = base44.auth[USER_PASSTHROUGH[prop]];
      return typeof authMethod === 'function' ? authMethod.bind(base44.auth) : authMethod;
    }
    const entity = base44.entities[entityName];
    const value = entity?.[prop];
    return typeof value === 'function' ? value.bind(entity) : value;
  },
});

export const ActiveDeliveries = entityProxy('ActiveDeliveries');
export const AppUser = entityProxy('AppUser');
export const City = entityProxy('City');
export const Company = entityProxy('Company');
export const Delivery = entityProxy('Delivery');
export const InterStoreLocation = entityProxy('InterStoreLocation');
export const Patient = entityProxy('Patient');
export const Payroll = entityProxy('Payroll');
export const RxTempLogs = entityProxy('RxTempLogs');
export const Store = entityProxy('Store');
export const UserSettings = entityProxy('UserSettings');
export const User = entityProxy('User');

export default new Proxy({}, {
  get: (_target, entityName) => entityProxy(entityName),
});
