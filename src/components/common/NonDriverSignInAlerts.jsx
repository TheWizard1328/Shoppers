/**
 * Non-driver sign-in alerts
 *
 * OWNER REQUEST (Dec 19 2026): "I am looking to have some kind of visual or app
 * notification whenever a non driver has opened the app or signed in."
 *
 * What this does: while the App Owner or an app admin has the app open, a small
 * toast announces every store owner, admin or other staff account that opens the
 * app or signs in, naming the account, its role and how long ago. It is an in-app
 * notification only — no push, no sound, nothing stored.
 *
 * How it learns about an open:
 *   1. auth.jsx now stamps `last_seen_at` on EVERY app open / sign-in by a
 *      non-driver (it used to stamp only on the off_duty -> online transition).
 *   2. The live `appUsers` array is the fast path: a non-driver coming back from
 *      off_duty rewrites driver_status, which realtime applies to React state, so
 *      the alert fires within a second.
 *   3. A 60-second server poll is the backstop for a non-driver who was ALREADY
 *      marked online: that upsert only touches last_seen_at, which the realtime
 *      layer deliberately treats as a location-only change and never rewrites
 *      appUsers state with (see AppDataContext), so the live array would miss it.
 *
 * Why drivers and dispatchers are excluded: their opens are constant - drivers
 * already show on the dashboard, and a dispatcher lives in the app all shift - so
 * the toast would be noise rather than news. Owner Dec 19 2026 asked for
 * non-drivers only, then Dec 20 2026: "yes do not show the sign in toast for
 * drivers or dispatchers." The toast now covers store owners, admins and other
 * staff accounts.
 *
 * Nothing is announced on mount: the first pass only records the current stamps,
 * so a reload never re-announces an earlier sign-in.
 */
import React, { useCallback, useEffect, useRef } from 'react';
import { toast } from 'sonner';
import { base44 } from '@/api/base44Client';
import { useAppData } from '@/components/utils/AppDataContext';
import { isAppOwner, userHasRole } from '@/components/utils/userRoles';
import { pickNonDriverAnnouncements } from '@/components/utils/nonDriverSignInDiff';

const POLL_MS = 60000;

// Drivers and dispatchers never reach the toast (see nonDriverSignInDiff.js), so
// the only roles that can appear here are admin, store owner and plain staff.
const roleLabel = (roles) => {
  if (roles.includes('admin')) return 'Admin';
  if (roles.includes('store_owner')) return 'Store account';
  return 'Staff account';
};

const timeLabel = (iso) => {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return 'just now';
  const mins = Math.floor((Date.now() - ms) / 60000);
  if (mins < 1) return 'just now';
  if (mins === 1) return '1 min ago';
  return `${mins} min ago`;
};

export default function NonDriverSignInAlerts({ currentUser }) {
  const { appUsers } = useAppData() || {};
  const seenRef = useRef(new Map());
  const primedRef = useRef(false);
  const selfIdRef = useRef(null);
  selfIdRef.current = currentUser?.user_id || currentUser?.id || null;

  const allowed = !!currentUser && (isAppOwner(currentUser) || userHasRole(currentUser, 'admin'));

  const check = useCallback((rows) => {
    if (!allowed || !Array.isArray(rows) || rows.length === 0) return;
    const { next, announcements } = pickNonDriverAnnouncements(
      rows,
      seenRef.current,
      selfIdRef.current,
      primedRef.current
    );
    seenRef.current = next;
    if (!primedRef.current) {
      primedRef.current = true;
      return;
    }
    announcements.forEach(({ user, roles }) => {
      toast(`${user.user_name || 'A staff account'} opened the app`, {
        description: `${roleLabel(roles)} · ${timeLabel(user.last_seen_at)}`,
        duration: 8000,
      });
    });
  }, [allowed]);

  // Fast path — the live array (a non-driver flipping back to online lands here).
  useEffect(() => {
    if (!allowed) return;
    check(appUsers);
  }, [allowed, appUsers, check]);

  // Backstop — a non-driver who was already online only changes last_seen_at,
  // which never reaches the live array, so read the server on a slow timer.
  useEffect(() => {
    if (!allowed) return undefined;
    let cancelled = false;
    const poll = async () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      try {
        const res = await base44.entities.AppUser.list();
        // SDK 0.8.49+ can return a page object instead of a bare array, and an
        // object here would silently skip every announcement. Accept both shapes.
        const rows = Array.isArray(res) ? res : (res?.items || []);
        if (!cancelled) check(rows);
      } catch { /* silent — an alert is not worth a console error */ }
    };
    // First read also primes the seen map when the live array was empty.
    poll();
    const id = setInterval(poll, POLL_MS);
    return () => { cancelled = true; clearInterval(id); };
  }, [allowed, check]);

  return null;
}
