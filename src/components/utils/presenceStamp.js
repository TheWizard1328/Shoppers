/**
 * Presence stamp — one AppUser write per GENUINE app open.
 *
 * OWNER RULE (Dec 20 2026): "minimize the log lines by only updating the last
 * seen, last active only if they were out of the app more then 5 min."
 *
 * WHY THIS EXISTS (root cause, Dec 20 2026). Until now last_seen_at was stamped
 * on the FIRST auth resolve of each BROWSER SESSION, guarded by a sessionStorage
 * key (see auth.jsx). A store tablet or a PWA that stays open all day keeps that
 * key for days, so the account was stamped once when the session began and never
 * again — a store owner could open the app twenty times and the app owner's
 * NonDriverSignInAlerts toast would stay silent, because nothing on the server
 * ever changed. The live data proved it: Kingsway's Surface Tablet had
 * UserDevice.last_active_at minutes old while its AppUser.last_seen_at was five
 * and a half hours old, and the 'Store Owner' account sat five days behind its
 * own device activity.
 *
 * So "out of the app" is now measured in TIME, not per browser session: a stamp
 * is written only when the account has been away for MORE than PRESENCE_GAP_MS
 * (5 minutes). A reopen, a refresh or a tab switch inside that window writes
 * nothing, which is what keeps the write volume and the future activity log
 * small. The gap lives in localStorage per account, so it survives a reload and
 * a full app restart.
 *
 * Drivers are deliberately not stamped here: their location tracker is already
 * their heartbeat (and writes last_seen_at constantly).
 */
import { base44 } from '@/api/base44Client';
import { getAppShellLabel, getUserAgentInfo } from '@/components/utils/deviceUtils';

export const PRESENCE_GAP_MS = 5 * 60 * 1000;

const STAMP_KEY_PREFIX = 'rx_presence_open_';

export const presenceStampKey = (appUserId) => `${STAMP_KEY_PREFIX}${appUserId || 'unknown'}`;

/**
 * True when this open deserves a write: never stamped on this device, or the
 * last stamp is MORE than `gapMs` old. Exactly 5 minutes is not "more than 5
 * minutes", so the boundary writes nothing.
 */
export function shouldStampPresence(lastStampMs, nowMs, gapMs = PRESENCE_GAP_MS) {
  if (!Number.isFinite(nowMs)) return false;
  if (!Number.isFinite(lastStampMs) || lastStampMs <= 0) return true;
  return nowMs - lastStampMs > gapMs;
}

export function readPresenceStamp(appUserId) {
  try {
    const raw = localStorage.getItem(presenceStampKey(appUserId));
    const ms = Number(raw);
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  } catch {
    return null;
  }
}

export function writePresenceStamp(appUserId, ms = Date.now()) {
  try { localStorage.setItem(presenceStampKey(appUserId), String(ms)); } catch { /* private mode */ }
}

/** A human label for last_seen_device, e.g. "Phone · APK". */
export function presenceDeviceLabel() {
  try {
    const stored = localStorage.getItem('rxdeliver_device_name');
    if (stored) return stored;
  } catch { /* no storage */ }
  let type = '';
  try { type = getUserAgentInfo()?.deviceType || ''; } catch { /* ignore */ }
  let shell = '';
  try { shell = getAppShellLabel(); } catch { /* ignore */ }
  const label = [type, shell].filter(Boolean).join(' · ');
  return label || 'Unknown device';
}

/**
 * Write one presence stamp if the 5-minute rule allows it.
 * Returns { stamped, reason, patch } so the caller can mirror the write into the
 * offline cache and the effective-user cache.
 */
export async function stampAppOpen({
  appUser,
  now = Date.now(),
  gapMs = PRESENCE_GAP_MS,
  force = false,
  extraPatch = null,
}) {
  if (!appUser?.id) return { stamped: false, reason: 'no-app-user', patch: null };
  if (!force && !shouldStampPresence(readPresenceStamp(appUser.id), now, gapMs)) {
    return { stamped: false, reason: 'within-gap', patch: null };
  }
  const patch = {
    last_seen_at: new Date(now).toISOString(),
    last_seen_device: presenceDeviceLabel(),
    ...(extraPatch || {}),
  };
  try {
    await base44.entities.AppUser.update(appUser.id, patch);
  } catch (err) {
    console.warn('⚠️ [presence] Failed to stamp app open:', err?.message || err);
    return { stamped: false, reason: 'write-failed', patch: null };
  }
  writePresenceStamp(appUser.id, now);
  return { stamped: true, reason: 'stamped', patch };
}
