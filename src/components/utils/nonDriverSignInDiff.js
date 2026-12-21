/**
 * Pure diff for the non-driver sign-in alert (see NonDriverSignInAlerts.jsx).
 *
 * Kept out of the component so the decision "is this a fresh app open by a
 * non-driver?" can be tested without React, sonner or the Base44 SDK.
 *
 * Rules:
 *  • a plain driver (driver and nothing else) is never announced;
 *  • an ADMIN who is also a driver IS announced (owner, Dec 20 2026: "I also need
 *    to see the toast notification when Admins, that are also drivers, login or
 *    open the app that are not me the App Owner"), because an admin opening the
 *    app is news even when that admin also drives;
 *  • dispatchers are never announced (owner, Dec 20 2026: "yes do not show the
 *    sign in toast for drivers or dispatchers"), and a dispatcher stays silent
 *    even when the account also holds admin or store_owner - that part of the
 *    earlier instruction was explicit and is unchanged;
 *  • the viewer's own account and the App Owner's account are never announced;
 *  • a row without last_seen_at is ignored;
 *  • the FIRST pass only records stamps (priming) so a reload never re-announces;
 *  • after priming, only a strictly NEWER last_seen_at is an announcement;
 *  • a row seen for the very first time after priming is recorded, not announced.
 *
 * HEARTBEAT FILTER for admin+driver accounts. last_seen_at is NOT a clean app-open
 * signal for anyone whose GPS tracker is running: locationTracker.jsx writes
 * last_seen_at on every heartbeat, so an on-duty admin+driver would announce
 * every poll. A genuine open is always at least PRESENCE_GAP_MS newer than the
 * previous stamp, because presenceStamp.js refuses to write a second stamp
 * inside that window, while a heartbeat only ever advances it by seconds. So for
 * an account that is both admin and driver, a jump shorter than the presence gap
 * is treated as a heartbeat and never announced. Non-drivers are unaffected:
 * their last_seen_at only moves on a real open.
 *
 * @param {Array<object>} rows AppUser rows
 * @param {Map<string,string>} seen previous userId -> last_seen_at
 * @param {string} selfUserId the viewer's user_id
 * @param {boolean} primed whether the first pass already happened
 * @param {Array<string>} excludeUserIds extra user_ids never to announce (the App Owner)
 * @returns {{next: Map<string,string>, announcements: Array<{user: object, roles: string[]}>}}
 */
export const PRESENCE_GAP_MS = 5 * 60 * 1000;

/**
 * The role half of the rule, shared by the in-app toast (below) and the push
 * notification that goes out from the device that opened the app
 * (presenceStamp.js). One implementation, so the two can never disagree about
 * who is announced:
 *  • a plain driver is silent;
 *  • an admin who also drives is announced;
 *  • any dispatcher is silent, even a dispatcher+admin or dispatcher+store_owner.
 * The App Owner's own account and the watching account are excluded by the
 * callers, which know those ids.
 */
export function isAnnounceableRoles(roles) {
  const r = Array.isArray(roles) ? roles : [];
  if (r.includes('dispatcher')) return false;
  if (r.includes('driver') && !r.includes('admin')) return false;
  return true;
}

export function pickNonDriverAnnouncements(rows, seen, selfUserId, primed, excludeUserIds = []) {
  const next = new Map();
  const announcements = [];
  const previous = seen instanceof Map ? seen : new Map();
  const excluded = new Set(
    [String(selfUserId || ''), ...(Array.isArray(excludeUserIds) ? excludeUserIds : [])]
      .map((id) => String(id || ''))
      .filter(Boolean)
  );

  if (!Array.isArray(rows)) return { next, announcements };

  for (const u of rows) {
    if (!u || !u.id) continue;
    const roles = Array.isArray(u.app_roles) ? u.app_roles : [];
    const isDriver = roles.includes('driver');
    const isAdmin = roles.includes('admin');
    // A plain driver never announces, an admin who also drives does, and any
    // dispatcher stays silent (shared with the push path).
    if (!isAnnounceableRoles(roles)) continue;
    const ownerUserId = String(u.user_id || '');
    if (ownerUserId && excluded.has(ownerUserId)) continue;
    const stamp = u.last_seen_at;
    if (!stamp) continue;

    const prev = previous.get(u.id);
    const nowMs = Date.parse(stamp);
    const prevMs = Date.parse(prev);
    // Remember the NEWEST stamp ever seen for this account. A stale copy (an IDB
    // cache or a clock-skewed device) must never rewind the watermark, or the next
    // correct stamp would look like a brand new sign-in and double-announce.
    next.set(u.id, Number.isFinite(prevMs) && Number.isFinite(nowMs) && prevMs > nowMs ? prev : stamp);
    if (!primed || !prev) continue;
    if (!Number.isFinite(nowMs) || !Number.isFinite(prevMs) || nowMs <= prevMs) continue;
    // Admin+driver: only a jump at least as large as the presence gap can be a
    // real open; anything smaller is the GPS heartbeat.
    if (isDriver && isAdmin && nowMs - prevMs < PRESENCE_GAP_MS) continue;
    announcements.push({ user: u, roles });
  }

  return { next, announcements };
}
