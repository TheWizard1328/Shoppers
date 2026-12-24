/**
 * ── APP FEES BELONG IN THE PAYROLL SNAPSHOT ─────────────────────────────────
 * Owner report (Dec 24 2026): "on the payroll page the App Fees are taking about
 * 10-30 sec to finally calculate and show up. Shouldn't they be part of the
 * payroll snapshot that loads right away and then sync with the rest of the
 * payroll background sync???"
 *
 * The fee numbers depend on two slow inputs: the AppSettings fee percentages and
 * the store fee pool from the getAdminMetricsAndPayrollData backend call. Until
 * that call returned, the page painted $0.00 of fees for 10-30 seconds even
 * though the payroll rows themselves came straight from the offline snapshot.
 *
 * This keeps the last known fee inputs and pool per scope in localStorage, which
 * reads synchronously, so the first paint already shows the real numbers and the
 * background sync corrects them when the backend answers. Nothing here computes
 * money: it only remembers what the app last displayed.
 */
const STORAGE_KEY = 'rxdeliver_payroll_fee_snapshot_v1';
const MAX_SCOPES = 12;

function readAll() {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_KEY) : null;
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (_) {
    return {};
  }
}

function writeAll(all) {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(all));
  } catch (_) { /* private mode or quota: the page still works, just not instantly */ }
}

/** Last known fee snapshot for a scope, or an empty object. Synchronous. */
export function readFeeSnapshot(scopeKey) {
  if (!scopeKey) return {};
  const entry = readAll()[scopeKey];
  return entry && typeof entry === 'object' ? entry : {};
}

/** Merge a partial snapshot into the stored one for this scope. */
export function writeFeeSnapshot(scopeKey, patch) {
  if (!scopeKey || !patch) return;
  const all = readAll();
  const prev = all[scopeKey] && typeof all[scopeKey] === 'object' ? all[scopeKey] : {};
  all[scopeKey] = { ...prev, ...patch, savedAt: Date.now() };
  // keep the cache small: drop the oldest scopes beyond MAX_SCOPES
  const keys = Object.keys(all);
  if (keys.length > MAX_SCOPES) {
    keys.sort((a, b) => (all[b]?.savedAt || 0) - (all[a]?.savedAt || 0));
    for (const stale of keys.slice(MAX_SCOPES)) delete all[stale];
  }
  writeAll(all);
}

/** Stable key for the company + city + year the fee pool was computed for. */
export function feeSnapshotKey({ companyId, cityId, year }) {
  return `${companyId || 'all'}|${cityId || 'all'}|${year || 'all'}`;
}
