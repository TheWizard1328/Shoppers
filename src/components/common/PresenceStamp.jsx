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
 * A plain driver is skipped: their location tracker already stamps last_seen_at,
 * and the sign-in toast ignores them. An ADMIN who also drives is stamped like
 * staff (owner, Dec 20 2026: "I also need to see the toast notification when
 * Admins, that are also drivers, login or open the app that are not me the App
 * Owner"), because nothing else ever wrote his last_seen_at while off duty, so
 * no alert could fire for him. He still never has his duty status flipped -
 * going online is the driver tracker's job, not a foreground event.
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

  const roles = Array.isArray(currentUser?.app_roles) ? currentUser.app_roles : [];
  const isDriver = roles.includes('driver');
  const isAdmin = roles.includes('admin');
  // An admin who also drives is stamped like staff (see the header), but may
  // never have his duty status flipped by coming back to the app.
  const stampsPresence = !isDriver || isAdmin;
  const mayFlipDuty = !isDriver;
  const appUserRef = useRef(null);
  appUserRef.current = appUser;

  const stamp = useCallback(async () => {
    const row = appUserRef.current;
    if (!row || !stampsPresence) return;
    // A non-driver coming back should read as online, exactly like the cold-boot
    // path in auth.jsx. That flip is a real state change, so it always writes.
    const needsOnline = !row.driver_status || row.driver_status === 'off_duty';
    const res = await stampAppOpen({
      appUser: row,
      extraPatch: mayFlipDuty && needsOnline ? { driver_status: 'online' } : null,
      force: mayFlipDuty && needsOnline,
    });
    if (!res.stamped) return;
    try { patchEffectiveUserCacheFields(res.patch); } catch { /* cache only */ }
  }, [stampsPresence, mayFlipDuty]);

  useEffect(() => {
    if (!appUser || !stampsPresence) return undefined;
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
  }, [appUser, stampsPresence, stamp]);

  return null;
}
