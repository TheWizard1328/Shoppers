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
 * their heartbeat (and writes last_seen_at constantly). An admin who also drives
 * IS stamped by the callers, and a successful stamp is what sends the App Owner
 * the "<User Name> has just signed in." push.
 */
import { base44 } from '@/api/base44Client';
import { getAppShellLabel, getUserAgentInfo } from '@/components/utils/deviceUtils';
import { isAnnounceableRoles } from '@/components/utils/nonDriverSignInDiff';
import { APP_OWNER_PLATFORM_USER_ID } from '@/components/utils/userRoles';

export const PRESENCE_GAP_MS = 5 * 60 * 1000;

// OWNER REQUEST (Dec 20 2026): "can i also get a push notification for these non
// driver only notifications???" The in-app toast can only be drawn by a viewer
// who has the app open, so it can never reach the owner's phone when nobody is
// watching. This pushes from the device that ACTUALLY OPENED the app instead,
// which is online by definition at that moment, so the phone buzzes whether or
// not any admin has the app open.
//
// One push per genuine open: this only runs after stampAppOpen has passed the
// 5-minute presence gap. The short in-memory window below is a second guard for
// the cold-boot and foreground paths racing each other on the same device (the
// appUsers row can still read off_duty right after the cold-boot write, which
// forces a second stamp a moment later).
const PUSH_DEDUPE_MS = 90 * 1000;
const lastSignInPushAt = new Map();

/**
 * Same audience as the in-app toast (one shared role rule), minus the App Owner
 * himself: store owners, admins - INCLUDING an admin who also drives - and other
 * staff accounts. A plain driver and any dispatcher never alert, and the owner's
 * own sign-in is never announced back to him.
 */
export function isOwnerAlertSignIn(appUser) {
  if (!appUser?.id) return false;
  if (!isAnnounceableRoles(appUser.app_roles)) return false;
  if (String(appUser.user_id || '') === String(APP_OWNER_PLATFORM_USER_ID)) return false;
  return true;
}

/**
 * Push "<User Name> has just signed in." to the App Owner's devices. Fire and
 * forget: a failed push must never affect the stamp or the app open.
 */
export async function notifyOwnerOfSignIn({ appUser, deviceLabel, now = Date.now() }) {
  if (!isOwnerAlertSignIn(appUser)) return { sent: false, reason: 'not-announceable' };
  const last = lastSignInPushAt.get(appUser.id) || 0;
  if (now - last < PUSH_DEDUPE_MS) return { sent: false, reason: 'duplicate-window' };
  lastSignInPushAt.set(appUser.id, now);
  const name = appUser.user_name || appUser.full_name || 'A staff account';
  try {
    // No `force`: the owner's per-device notification settings are respected, so
    // a device where he muted notifications stays quiet. No `exclude_device`
    // either - this fires from the OPENER's device, never from his own.
    await base44.functions.invoke('sendPushNotification', {
      user_id: APP_OWNER_PLATFORM_USER_ID,
      title: `${name} has just signed in.`,
      body: deviceLabel || 'Opened the app',
      url: '/AppUsers',
      // PER-EVENT TAG (owner report Dec 20 2026: "only my tablet is receiving
      // the push notifications for the user just signed in messages"). The tag
      // was the constant 'rx-signin-watch', and on Android a notification with
      // the same tag REPLACES the existing card WITHOUT re-alerting: if an
      // earlier sign-in card was still sitting in that device's shade, every
      // later push updated it silently - no sound, no heads-up, nothing that
      // reads as "received". A device whose card had been tapped or swiped away
      // (the tablet) popped fresh every time, which is exactly the asymmetry the
      // owner saw. The tag now carries the account and a two-minute bucket, so
      // separate sign-ins are separate alerts while the cold-boot and foreground
      // paths racing on the same open (bounded by the 90s window above) still
      // collapse into one card.
      tag: `rx-signin-watch-${appUser.id}-${Math.floor(now / 120000)}`,
      data: {
        type: 'signin_watch',
        app_user_id: appUser.id,
        signed_in_at: new Date(now).toISOString(),
      },
    });
    return { sent: true, reason: 'sent' };
  } catch (err) {
    console.warn('⚠️ [presence] Sign-in push failed:', err?.message || err);
    return { sent: false, reason: 'invoke-failed' };
  }
}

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
  // Fire and forget so the push never delays a cold boot or a foreground return.
  notifyOwnerOfSignIn({ appUser, deviceLabel: patch.last_seen_device, now }).catch(() => {});
  return { stamped: true, reason: 'stamped', patch };
}
