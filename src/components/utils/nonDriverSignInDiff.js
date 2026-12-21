/**
 * Pure diff for the non-driver sign-in alert (see NonDriverSignInAlerts.jsx).
 *
 * Kept out of the component so the decision "is this a fresh app open by a
 * non-driver?" can be tested without React, sonner or the Base44 SDK.
 *
 * Rules:
 *  • drivers are never announced (owner asked for non-drivers only);
 *  • dispatchers are never announced either (owner, Dec 20 2026: "yes do not show
 *    the sign in toast for drivers or dispatchers"), so the toast is now store
 *    owners, admins and any other staff account - not the store floor staff who
 *    work in the app all day;
 *  • the viewer's own account is never announced;
 *  • a row without last_seen_at is ignored;
 *  • the FIRST pass only records stamps (priming) so a reload never re-announces;
 *  • after priming, only a strictly NEWER last_seen_at is an announcement;
 *  • a row seen for the very first time after priming is recorded, not announced.
 *
 * @param {Array<object>} rows AppUser rows
 * @param {Map<string,string>} seen previous userId -> last_seen_at
 * @param {string} selfUserId the viewer's user_id
 * @param {boolean} primed whether the first pass already happened
 * @returns {{next: Map<string,string>, announcements: Array<{user: object, roles: string[]}>}}
 */
export function pickNonDriverAnnouncements(rows, seen, selfUserId, primed) {
  const next = new Map();
  const announcements = [];
  const previous = seen instanceof Map ? seen : new Map();
  const selfId = String(selfUserId || '');

  if (!Array.isArray(rows)) return { next, announcements };

  for (const u of rows) {
    if (!u || !u.id) continue;
    const roles = Array.isArray(u.app_roles) ? u.app_roles : [];
    if (roles.includes('driver')) continue;
    // Dispatchers are in the app constantly during a shift, so their opens are
    // noise rather than news. Owner, Dec 20 2026: no toast for drivers or
    // dispatchers. An account holding both dispatcher and admin/store_owner is
    // still silenced by this line, which is the literal reading of the request.
    if (roles.includes('dispatcher')) continue;
    const ownerUserId = String(u.user_id || '');
    if (ownerUserId && ownerUserId === selfId) continue;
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
    if (Number.isFinite(nowMs) && Number.isFinite(prevMs) && nowMs > prevMs) {
      announcements.push({ user: u, roles });
    }
  }

  return { next, announcements };
}
