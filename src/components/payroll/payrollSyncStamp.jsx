// PAYROLL SYNC STAMP (owner design, Jan 1 2027)
//
// "we should be stamping both the IDB and online DB's with a last synced stamp so
// that if the stamps match then no sync is done. But the online stamp needs to be
// updated by which ever device sends an update so that when ever another device
// views the payroll they will see a changed stamp and pull the new update and
// stamp. Same with the Manual sync this will also set a new time stamp and any
// device that recieves a WS update for the payroll should also recieve that same
// stamp."
//
// Rules this module keeps:
//   * The stamp is an OPAQUE TOKEN, never a clock time. Devices are compared for
//     EQUALITY only, so an unseeded phone clock cannot produce a false match.
//   * One scope per year + city. A device showing Jan 2027 never claims the
//     Dec 2026 rows are current.
//   * The local token lives in the same IndexedDB cache record as the payload, so
//     a device can never hold "current" while holding stale rows.
//   * The online token lives in AppSettings under one key, one row per scope,
//     written by whichever device changed payroll (a Payroll write, a manual
//     sync, or a fee rewrite).
import { base44 } from '@/api/base44Client';

export const PAYROLL_STAMP_SETTING_KEY = 'payroll_sync_stamp';
export const PAYROLL_SYNC_FRESH_MS = 5 * 60 * 1000;
const LOCAL_KEY_PREFIX = 'rxdeliver_payroll_stamp:';

export const stampScope = (year, cityId) => `${year}:${cityId || 'all'}`;

export const makeStampToken = () => {
  try {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  } catch (_) { /* fall through */ }
  return `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
};

// ── local (this device) ────────────────────────────────────────────────────
export const readLocalStamp = (year, cityId) => {
  if (!year || !cityId) return null;
  try {
    const raw = localStorage.getItem(LOCAL_KEY_PREFIX + stampScope(year, cityId));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && parsed.token ? parsed : null;
  } catch (_) {
    return null;
  }
};

export const writeLocalStamp = (year, cityId, token) => {
  if (!year || !cityId || !token) return;
  try {
    localStorage.setItem(LOCAL_KEY_PREFIX + stampScope(year, cityId), JSON.stringify({ token, at: Date.now() }));
  } catch (_) { /* private mode: the IDB copy still carries it */ }
};

export const clearLocalStamp = (year, cityId) => {
  if (!year || !cityId) return;
  try { localStorage.removeItem(LOCAL_KEY_PREFIX + stampScope(year, cityId)); } catch (_) { /* ignore */ }
};

export const localStampIsFresh = (year, cityId) => {
  const stamp = readLocalStamp(year, cityId);
  return !!stamp && (Date.now() - Number(stamp.at || 0)) < PAYROLL_SYNC_FRESH_MS;
};

// ── online (the shared stamp every device compares against) ────────────────
const findStampRow = async (year, cityId) => {
  const scope = stampScope(year, cityId);
  const rows = await base44.entities.AppSettings.filter(
    { setting_key: PAYROLL_STAMP_SETTING_KEY },
    '-updated_date',
    50
  );
  return (rows || []).find((row) => row?.setting_value?.scope === scope) || null;
};

/** The shared token for this year+city, or null when nobody has stamped it yet. */
export const readOnlineStamp = async (year, cityId) => {
  if (!year || !cityId) return null;
  try {
    const row = await findStampRow(year, cityId);
    return row?.setting_value?.token || null;
  } catch (e) {
    console.warn('[payrollSyncStamp] online stamp read failed:', e?.message || e);
    return null;
  }
};

/**
 * Publish a NEW token for this year+city. Call it from whatever changed payroll:
 * a Payroll write, a manual sync, a fee rewrite. Other devices see a different
 * token and pull once.
 */
export const bumpOnlineStamp = async (year, cityId, by = '') => {
  if (!year || !cityId) return null;
  const scope = stampScope(year, cityId);
  const token = makeStampToken();
  const settingValue = { scope, token, stamped_at: new Date().toISOString(), stamped_by: String(by || '') };
  try {
    const row = await findStampRow(year, cityId);
    if (row?.id) {
      await base44.entities.AppSettings.update(row.id, { setting_value: settingValue });
    } else {
      await base44.entities.AppSettings.create({ setting_key: PAYROLL_STAMP_SETTING_KEY, setting_value: settingValue });
    }
  } catch (e) {
    console.warn('[payrollSyncStamp] online stamp write failed:', e?.message || e);
    return null;
  }
  writeLocalStamp(year, cityId, token);
  // Tell this device's own listeners (badge, confirm strip, grid) at once.
  try {
    window.dispatchEvent(new CustomEvent('payrollSyncStampChanged', { detail: { year, cityId, token } }));
  } catch (_) { /* non-browser */ }
  return token;
};

/**
 * After a successful gather: adopt the shared token. When the scope has never
 * been stamped we create it, so the next device can compare instead of gathering.
 */
export const adoptOnlineStamp = async (year, cityId, by = '') => {
  if (!year || !cityId) return null;
  const online = await readOnlineStamp(year, cityId);
  if (online) {
    writeLocalStamp(year, cityId, online);
    return online;
  }
  return bumpOnlineStamp(year, cityId, by);
};

/** True when this device already holds the state the shared stamp points at. */
export const deviceMatchesOnlineStamp = async (year, cityId) => {
  const local = readLocalStamp(year, cityId);
  if (!local?.token) return false;
  const online = await readOnlineStamp(year, cityId);
  return !!online && online === local.token;
};
