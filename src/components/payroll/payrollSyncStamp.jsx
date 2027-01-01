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

// ── a finished stop publishes the stamp too ────────────────────────────────
// OWNER (Jan 1 2027): "Yes that is a good idea to do." Payroll numbers move when
// a stop finishes, so the completing device publishes a new token and every
// payroll page showing that city pulls once. No store lookup: a driver's own
// AppUser carries the city they deliver in, which is the scope the payroll page
// uses. The write is throttled with a trailing edge so an Accept All burst of
// nine completions costs one stamp, and the last completion always lands.
const STOP_BUMP_THROTTLE_MS = 60 * 1000;
const _stopBumpAt = new Map();
const _stopBumpTimer = new Map();

const readCachedCityId = () => {
  try {
    for (const store of [window.sessionStorage, window.localStorage]) {
      const raw = store?.getItem('effectiveUserCache');
      if (!raw) continue;
      const parsed = JSON.parse(raw);
      const user = parsed?.appUser || parsed?.user;
      const city = user?.city_id || (Array.isArray(user?.city_ids) ? user.city_ids[0] : null);
      if (city) return String(city);
    }
  } catch (_) { /* no cached user yet */ }
  return null;
};

const scheduleStopBump = (year, cityId) => {
  const scope = stampScope(year, cityId);
  const since = Date.now() - Number(_stopBumpAt.get(scope) || 0);
  if (since >= STOP_BUMP_THROTTLE_MS) {
    _stopBumpAt.set(scope, Date.now());
    bumpOnlineStamp(year, cityId, 'stop-finished').catch(() => {});
    return;
  }
  if (_stopBumpTimer.has(scope)) return; // one trailing bump per scope is enough
  const wait = Math.max(1000, STOP_BUMP_THROTTLE_MS - since);
  const timer = setTimeout(() => {
    _stopBumpTimer.delete(scope);
    _stopBumpAt.set(scope, Date.now());
    bumpOnlineStamp(year, cityId, 'stop-finished').catch(() => {});
  }, wait);
  _stopBumpTimer.set(scope, timer);
};

/** Call from the one gateway every delivery write passes through, on a terminal status. */
export const bumpPayrollStampForStop = (cityId = null, at = null) => {
  const city = cityId || readCachedCityId();
  if (!city) return;
  const now = new Date();
  const years = new Set();
  const stampDate = at ? new Date(at) : now;
  if (!Number.isNaN(stampDate.getTime())) years.add(stampDate.getFullYear());
  years.add(now.getFullYear());
  // In January a stop can finish after midnight for last year's payroll, so both
  // years are published (one extra write only in January).
  if (now.getMonth() === 0) years.add(now.getFullYear() - 1);
  years.forEach((year) => scheduleStopBump(year, city));
};
