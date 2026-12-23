/**
 * DEMO-MODE FLAG — one tiny module with no imports.
 *
 * The app decides demo mode per user (DemoSettings.is_demo_mode_active) and caches
 * that answer in sessionStorage for five minutes (dataManagerDemoMode). Two very
 * low-level places need the answer SYNCHRONOUSLY and cannot import the data layer
 * without a circular import:
 *
 *   1. src/api/base44Client.js  — so `base44.entities.Delivery` can hand back
 *      DemoRoute while demo mode is on, which is what makes demo mode "run just
 *      like the regular mode" for the route optimizer, the FAB, status writes and
 *      every other caller that addresses an entity directly (owner request
 *      Dec 22 2026).
 *   2. src/components/utils/dataManagerEntities.jsx — the entity map used by
 *      getData and the renumber/commit paths.
 *
 * Unknown reads as false (regular mode), which is always the safe answer.
 */
export const DEMO_STATE_CACHE_KEY = 'rxdeliver_demo_mode_state';
const CACHE_MS = 5 * 60 * 1000;

export const isDemoModeActiveSync = () => {
  try {
    if (typeof sessionStorage === 'undefined') return false;
    const raw = sessionStorage.getItem(DEMO_STATE_CACHE_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw);
    if (!parsed || !Number.isFinite(parsed.ts) || Date.now() - parsed.ts > CACHE_MS) return false;
    return parsed.active === true;
  } catch {
    return false;
  }
};
