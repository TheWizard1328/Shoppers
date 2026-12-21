/**
 * Non-driver sign-in alerts
 *
 * OWNER REQUEST (Dec 19 2026): "I am looking to have some kind of visual or app
 * notification whenever a non driver has opened the app or signed in."
 *
 * What this does: while the App Owner or an app admin has the app open, a small
 * toast announces every store owner, admin or other staff account that opens the
 * app or signs in: "<User Name> has just signed in." with the device type right
 * justified on the same row (owner's wording, Dec 20 2026). It is an in-app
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
 * Who is announced: store owners, admins (INCLUDING an admin who also drives -
 * owner, Dec 20 2026: "I also need to see the toast notification when Admins,
 * that are also drivers, login or open the app that are not me the App Owner")
 * and other staff accounts. A plain driver and any dispatcher stay silent: their
 * opens are constant, so the toast would be noise rather than news (owner Dec 19
 * 2026 asked for non-drivers only, then Dec 20 2026: "yes do not show the sign in
 * toast for drivers or dispatchers"). The App Owner's own account is never
 * announced, and neither is whichever account is doing the watching.
 *
 * Nothing is announced on mount: the first pass only records the current stamps,
 * so a reload never re-announces an earlier sign-in.
 */
import React, { useCallback, useEffect, useRef } from 'react';
import { toast } from 'sonner';
import { base44 } from '@/api/base44Client';
import { useAppData } from '@/components/utils/AppDataContext';
import { isAppOwner, userHasRole, APP_OWNER_PLATFORM_USER_ID } from '@/components/utils/userRoles';
import { pickNonDriverAnnouncements } from '@/components/utils/nonDriverSignInDiff';

const POLL_MS = 60000;
const TOAST_MS = 8000;

// OWNER REPORT (Dec 20 2026): "I got maybe 4 when Store Owner logged in, after
// 30+ sec 2 are still visible and i can not clear them." Two separate problems.
//
// (1) DUPLICATES. Every genuine open writes a new last_seen_at, so several test
// opens of the same account legitimately produce several alerts - but the same
// open must never announce twice. This set is module level, so it survives the
// component remounting on a route change, and it is keyed on account + stamp:
// one toast per stamped open, ever, for the life of the page.
//
// (2) THEY WOULD NOT GO AWAY. Sonner pauses a toast's own timer while the
// pointer is anywhere over the stack (which is exactly where a top-centre toast
// lands on a desktop), so a toast could sit there indefinitely with no close
// button to click. Each alert is now also dismissed by our own timer, which
// sonner cannot pause.
const announcedOpens = new Set();

// An alert is only worth showing while the open is still news. The first check
// after a mount primes from the live appUsers array, which can be a stale IDB
// copy, so the poll that follows can see several accounts whose server stamp is
// newer than that copy and announce them all at once - a backlog, not news. Any
// stamp older than this at announcement time is dropped, which also means a
// device with a badly skewed clock cannot produce a burst later.
const STALE_MS = 10 * 60 * 1000;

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
      primedRef.current,
      // Owner, Dec 20 2026: announce admins who also drive, "that are not me the
      // App Owner". The pinned App Owner account is never announced, whichever
      // device is watching. Only the pinned id is excluded - the owner-test
      // 'Store Owner' account is deliberately left announcing, since it is the
      // account the owner uses to test this toast.
      [APP_OWNER_PLATFORM_USER_ID]
    );
    seenRef.current = next;
    if (!primedRef.current) {
      primedRef.current = true;
      return;
    }
    announcements.forEach(({ user }) => {
      const stampMs = Date.parse(user.last_seen_at);
      if (!Number.isFinite(stampMs) || Date.now() - stampMs > STALE_MS) return;
      const key = `${user.id}|${user.last_seen_at}`;
      if (announcedOpens.has(key)) return;
      announcedOpens.add(key);
      if (announcedOpens.size > 200) announcedOpens.clear();
      // OWNER REQUEST (Dec 20 2026): the wording is now "<User Name> has just
      // signed in." on the left with the device type right justified on the same
      // row, replacing the old "opened the app" line plus a role/elapsed
      // description underneath. Passing JSX makes sonner render the toast
      // UNSTYLED (its card look is gated on data-styled), so the card's own
      // padding, border, radius, background, width and row layout are supplied
      // by className here, using the app's theme tokens so dark mode follows.
      const device = user.last_seen_device || '';
      toast(
        <>
          <span className="truncate">{`${user.user_name || 'A staff account'} has just signed in.`}</span>
          {device ? (
            <span className="shrink-0 pl-3 text-xs opacity-60">{device}</span>
          ) : null}
        </>,
        {
          // The id doubles as the toast's data-testid, which is how a tap finds it
          // (see src/components/ui/sonner.jsx). Passing an id also makes sonner
          // collapse a repeat of the same open instead of stacking another toast.
          id: key,
          testId: key,
          duration: TOAST_MS,
          className:
            'pointer-events-auto flex w-[var(--width)] items-center justify-between gap-2 rounded-lg border border-border bg-background px-4 py-3 text-sm text-foreground shadow-lg',
        }
      );
      // Hard backstop: dismiss on our own clock so hovering the stack cannot
      // keep an alert on screen. Dismissing an already-gone toast is a no-op.
      setTimeout(() => toast.dismiss(key), TOAST_MS);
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
