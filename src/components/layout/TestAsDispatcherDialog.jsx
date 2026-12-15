import React, { useMemo } from 'react';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { FlaskConical, DoorOpen, UserRound } from 'lucide-react';
import { isTestModeActive, getTestModeConfig, activateTestMode, exitTestMode } from '@/components/utils/testMode';
import { APP_OWNER_EMAILS, APP_OWNER_PLATFORM_USER_IDS, APP_OWNER_PLATFORM_USER_ID } from '@/components/utils/userRoles';
import { getUserAvatarGradient } from '@/components/layout/sidebarUserUtils';
import { formatPhoneNumber } from '@/components/utils/phoneFormatter';

/**
 * App Owner "Test as Dispatcher" dialog (Sep 15, 2026).
 * Opened by tapping the avatar / name in the sidebar footer.
 * Simulates a dispatcher view on ANY device — APK, browser PWA, desktop —
 * with a hard write guard so test clicks can't change real data.
 */
export default function TestAsDispatcherDialog({ open, onOpenChange, appUsers, stores, onSelect }) {
  const active = isTestModeActive();
  const cfg = active ? getTestModeConfig() : null;

  const storeNameById = useMemo(() => {
    const m = new Map();
    (stores || []).forEach((s) => { if (s?.id) m.set(s.id, s.name || s.id); });
    return m;
  }, [stores]);

  // Store sort_order lookup — same field used everywhere else in the app to
  // order stores (dashboard filters, stats cards, etc.)
  const storeSortOrderById = useMemo(() => {
    const m = new Map();
    (stores || []).forEach((s) => { if (s?.id) m.set(s.id, typeof s.sort_order === 'number' ? s.sort_order : Infinity); });
    return m;
  }, [stores]);

  // Active dispatchers (no admin hybrids) to mirror store/city assignments
  // from — ordered by their FIRST assigned store's sort_order (matching the
  // store order used elsewhere in the app), then alphabetically as a
  // tiebreak / fallback for dispatchers with no store assigned.
  const dispatchers = useMemo(() => {
    return (appUsers || [])
      .filter((u) => u && Array.isArray(u.app_roles)
        && u.app_roles.includes('dispatcher')
        && !u.app_roles.includes('admin')
        && u.status !== 'inactive'
        && u.user_name)
      .sort((a, b) => {
        const aOrder = storeSortOrderById.get(a.store_ids?.[0]) ?? Infinity;
        const bOrder = storeSortOrderById.get(b.store_ids?.[0]) ?? Infinity;
        if (aOrder !== bOrder) return aOrder - bOrder;
        return (a.user_name || '').localeCompare(b.user_name || '');
      });
  }, [appUsers, storeSortOrderById]);

  // OWNER REQUEST (Dec 15 2026): the same dialog must also let the app owner
  // test AS an app owner, using the owner-TEST account (wizardworxx@gmail.com).
  // Those accounts are listed in userRoles APP_OWNER_PLATFORM_USER_IDS /
  // APP_OWNER_EMAILS; the pinned owner's own record is skipped because testing
  // as himself changes nothing.
  const ownerTestAccounts = useMemo(() => {
    return (appUsers || [])
      .filter((u) => {
        if (!u) return false;
        const ids = [u.user_id, u.id].filter(Boolean).map(String);
        if (ids.includes(APP_OWNER_PLATFORM_USER_ID)) return false;
        if (ids.some((v) => APP_OWNER_PLATFORM_USER_IDS.includes(v))) return true;
        const names = [u.email, u.user_name].filter(Boolean).map((v) => String(v).toLowerCase().trim());
        return names.some((v) => APP_OWNER_EMAILS.includes(v));
      })
      .sort((a, b) => (a.user_name || '').localeCompare(b.user_name || ''));
  }, [appUsers]);

  // OWNER SPEC (Nov 24 2026): picking a dispatcher (and so a store) must close
  // this dialog AND the sidebar behind it. activateTestMode reloads the page, but
  // closing first means the drawer never lingers over a half-reloaded app.
  const closeAll = () => {
    onOpenChange?.(false);
    try { onSelect?.(); } catch { /* sidebar close is best effort */ }
  };

  const mirrorFrom = (au) => {
    closeAll();
    activateTestMode({
      store_ids: Array.isArray(au?.store_ids) ? au.store_ids : [],
      city_ids: Array.isArray(au?.city_ids) ? au.city_ids : (au?.city_id ? [au.city_id] : []),
      mirrored_from: au?.user_name || null,
    });
  };

  // Test AS an app owner: keep the owner designation, wear that account's roles
  // and stores, so the app behaves exactly as it does for that login.
  const activateAsAppOwner = (au) => {
    closeAll();
    activateTestMode({
      mode: 'app_owner',
      app_roles: Array.isArray(au?.app_roles) && au.app_roles.length ? au.app_roles : ['store_owner'],
      store_ids: Array.isArray(au?.store_ids) ? au.store_ids : [],
      city_ids: Array.isArray(au?.city_ids) ? au.city_ids : (au?.city_id ? [au.city_id] : []),
      mirrored_from: au?.user_name || null,
      as_owner_name: au?.user_name || null,
    });
  };

  const activateGeneric = () => {
    closeAll();
    activateTestMode({ store_ids: [], city_ids: [], mirrored_from: null });
  };

  const storeLabel = (au) => {
    const ids = Array.isArray(au?.store_ids) ? au.store_ids : [];
    if (!ids.length) return 'No stores assigned';
    const first = storeNameById.get(ids[0]) || 'Store';
    return ids.length === 1 ? first : `${first} +${ids.length - 1} more`;
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md max-h-[80vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <FlaskConical className="w-5 h-5 text-red-600" />
            {active && cfg?.mode === 'app_owner' ? 'Acting as App Owner' : 'Test as Dispatcher or App Owner'}
          </DialogTitle>
          <DialogDescription>
            {active
              ? (cfg?.mode === 'app_owner'
                ? `You're acting as an App Owner using ${cfg?.as_owner_name || cfg?.mirrored_from || 'the owner-test account'} \u2014 owner-level pages and the preview path are live, and the data views are scoped to that account's stores. Every action you take is real. Exit to return to your own App Owner account.`
                : `You're currently acting as a dispatcher${cfg?.mirrored_from ? ` (mirroring ${cfg.mirrored_from})` : ''}. You have full dispatcher privileges and every action you take is real. Exit to return to App Owner.`)
              : 'Test this device as an App Owner (the owner-test account) or as a real dispatcher. Owner mode keeps owner-level pages and the preview path while the data views follow that account\u2019s stores; dispatcher mode mirrors a real dispatcher\u2019s stores and cities. Exit anytime.'}
          </DialogDescription>
        </DialogHeader>

        {active ? (
          <div className="py-2 space-y-3">
            <div className="rounded-lg border border-slate-300 dark:border-slate-600 bg-slate-100 dark:bg-slate-800 p-3 text-sm">
              <p className="font-semibold">{cfg?.mode === 'app_owner' ? 'ACTING AS APP OWNER' : 'ACTING AS DISPATCHER'}</p>
              <p className="text-xs text-slate-600 dark:text-slate-400 mt-1">
                {cfg?.mode === 'app_owner'
                  ? `Testing as ${cfg?.as_owner_name || cfg?.mirrored_from || 'the owner-test account'} — owner-level pages and the preview path are live, data is scoped to that account's stores. Auto-expires after 2 hours.`
                  : `${cfg?.mirrored_from ? `Mirroring store/city assignments from ${cfg.mirrored_from}.` : 'Generic dispatcher (no store filter).'} Full dispatcher privileges are live. Auto-expires after 2 hours.`}
              </p>
            </div>
            <Button
              type="button"
              className="w-full bg-slate-800 hover:bg-slate-900 text-white h-11"
              onClick={() => { onOpenChange(false); exitTestMode(); }}
            >
              <DoorOpen className="w-4 h-4 mr-2" />
              Exit — Back to App Owner
            </Button>
          </div>
        ) : (
          <div className="py-2 space-y-2">
            {ownerTestAccounts.length > 0 && (
              <>
                <p className="text-xs font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wide">Test as an App Owner</p>
                {ownerTestAccounts.map((au) => (
                  <button
                    key={au.id || au.user_id}
                    type="button"
                    className="w-full flex items-center gap-3 rounded-lg border border-purple-300 dark:border-purple-700 bg-purple-50 dark:bg-purple-950/30 p-2.5 text-left hover:bg-purple-100 dark:hover:bg-purple-900/40 transition-colors"
                    onClick={() => activateAsAppOwner(au)}
                  >
                    <div className="w-9 h-9 rounded-full flex items-center justify-center flex-shrink-0" style={{ background: getUserAvatarGradient(au) }}>
                      <span className="text-white font-bold text-sm">{(au.user_name || 'O')?.charAt(0)}</span>
                    </div>
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-semibold truncate">{au.user_name}</p>
                      <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                        App Owner UI · {storeLabel(au)}
                      </p>
                    </div>
                    <UserRound className="w-4 h-4 text-purple-400 flex-shrink-0" />
                  </button>
                ))}
                <p className="text-xs font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wide pt-2">Or mirror a dispatcher's store &amp; city assignments</p>
              </>
            )}
            {ownerTestAccounts.length === 0 && (
              <p className="text-xs font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wide">Mirror a dispatcher's store &amp; city assignments</p>
            )}
            {dispatchers.length === 0 && (
              <p className="text-sm text-slate-500">No active dispatcher accounts found.</p>
            )}
            {dispatchers.map((au) => (
              <button
                key={au.id || au.user_id}
                type="button"
                className="w-full flex items-center gap-3 rounded-lg border border-slate-200 dark:border-slate-700 p-2.5 text-left hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
                onClick={() => mirrorFrom(au)}
              >
                <div className="w-9 h-9 rounded-full flex items-center justify-center flex-shrink-0" style={{ background: getUserAvatarGradient(au) }}>
                  <span className="text-white font-bold text-sm">{(au.user_name || 'D')?.charAt(0)}</span>
                </div>
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-semibold truncate">{au.user_name}</p>
                  <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                    {storeLabel(au)}{au.phone ? ` · ${formatPhoneNumber(au.phone)}` : ''}
                  </p>
                </div>
                <UserRound className="w-4 h-4 text-slate-400 flex-shrink-0" />
              </button>
            ))}

            <p className="text-xs font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wide pt-2">Or</p>
            <button
              type="button"
              className="w-full flex items-center gap-3 rounded-lg border border-dashed border-slate-300 dark:border-slate-600 p-2.5 text-left hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
              onClick={activateGeneric}
            >
              <div className="w-9 h-9 rounded-full bg-slate-200 dark:bg-slate-700 flex items-center justify-center flex-shrink-0">
                <UserRound className="w-4 h-4 text-slate-500" />
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-sm font-semibold">Generic dispatcher</p>
                <p className="text-xs text-slate-500 dark:text-slate-400">No store filter — sees everything a dispatcher with no assigned stores sees</p>
              </div>
            </button>

            <p className="text-[11px] text-slate-400 dark:text-slate-500 pt-1">
              Note: you keep your own sign-in — actions run under your account with dispatcher privileges. Auto-expires after 2 hours.
            </p>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
