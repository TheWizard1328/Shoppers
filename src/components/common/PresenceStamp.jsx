/**
 * PresenceStamp — stamps AppUser.last_seen_at when a non-driver comes back to
 * the app after more than 5 minutes away.
 *
 * OWNER RULE (Dec 20 2026): "only updating the last seen, last active only if
 * they were out of the app more then 5 min."
 *
 * Why a visibility listener and not just auth.jsx: a store tablet or PWA keeps
 * its browser session (and therefore its auth resolve) for days, so opening the
 * app from the tablet never re-ran the stamp and the app owner's sign-in toast
 * stayed silent. auth.jsx covers a cold boot; this covers the ordinary case of
 * an already-open app being brought back to the foreground. Both share
 * stampAppOpen's 5-minute gap, so the two paths can never double-write.
 *
 * Drivers are skipped: their location tracker already stamps last_seen_at, and
 * the sign-in toast deliberately ignores them.
 */
import React, { useCallback, useEffect, useRef } from 'react';
import { stampAppOpen } from '@/components/utils/presenceStamp';
import { patchEffectiveUserCacheFields } from '@/components/utils/auth';

export default function PresenceStamp({ currentUser, appUsers }) {
  const uid = currentUser?.id || currentUser?.user_id || null;

  // The merged currentUser carries the AUTH user id (createMergedUser overwrites
  // AppUser.id), so the AppUser row has to be found by user_id to get the record
  // id that AppUser.update needs.
  const appUser = React.useMemo(() => {
    if (!uid || !Array.isArray(appUsers)) return null;
    return appUsers.find((u) => u && (u.user_id === uid || u.id === uid)) || null;
  }, [uid, appUsers]);

  const isDriver = Array.isArray(currentUser?.app_roles) && currentUser.app_roles.includes('driver');
  const appUserRef = useRef(null);
  appUserRef.current = appUser;

  const stamp = useCallback(async () => {
    const row = appUserRef.current;
    if (!row || isDriver) return;
    // A non-driver coming back should read as online, exactly like the cold-boot
    // path in auth.jsx. That flip is a real state change, so it always writes.
    const needsOnline = !row.driver_status || row.driver_status === 'off_duty';
    const res = await stampAppOpen({
      appUser: row,
      extraPatch: needsOnline ? { driver_status: 'online' } : null,
      force: needsOnline,
    });
    if (!res.stamped) return;
    try { patchEffectiveUserCacheFields(res.patch); } catch { /* cache only */ }
  }, [isDriver]);

  useEffect(() => {
    if (!appUser || isDriver) return undefined;
    const onWake = () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      stamp();
    };
    document.addEventListener('visibilitychange', onWake);
    window.addEventListener('focus', onWake);
    return () => {
      document.removeEventListener('visibilitychange', onWake);
      window.removeEventListener('focus', onWake);
    };
  }, [appUser, isDriver, stamp]);

  return null;
}
