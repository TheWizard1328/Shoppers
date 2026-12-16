import React, { createContext, useContext, useState, useEffect, useMemo } from 'react';
import { applyTestModeOverlay } from './testMode';
import { getEffectiveUser } from './auth';
import { setActiveUserCompanyScope } from './companyScope';
import { base44 } from '@/api/base44Client';
import { APP_OWNER_EMAILS } from './userRoles';

// Shared on globalThis for the same reason as AuthContext: a hot reload / stale
// chunk can load two copies of this module, and then useUser reads copy B's
// context while copy A renders the provider — which used to throw and take the
// route down. One context object per page makes that impossible.
const USER_CONTEXT_GLOBAL_KEY = '__rxdeliver_user_context_v1__';
const USER_CONTEXT_DEFAULT = {
  currentUser: null,
  isLoadingUser: true,
  refreshUser: async () => {}
};
const UserContext = (() => {
  if (typeof globalThis === 'undefined') return createContext(USER_CONTEXT_DEFAULT);
  if (!globalThis[USER_CONTEXT_GLOBAL_KEY]) {
    globalThis[USER_CONTEXT_GLOBAL_KEY] = createContext(USER_CONTEXT_DEFAULT);
  }
  return globalThis[USER_CONTEXT_GLOBAL_KEY];
})();

// Native APK dynamic environment routing — must match MainActivity.java's
// serverUrl values exactly (minus the trailing slash on preview).
const LIVE_HOST = 'rxdeliver.wizardworxx.com';
// OWNER RULE (Nov 30 2026): the APK must load the SAME preview deployment the
// PWA uses, https://preview--rx-deliver-2408a9d6.base44.app, NEVER the builder
// sandbox preview-sandbox--<appId>. The sandbox serves a different build (its
// version and build counts disagree with the PWA) and it is the host that shows
// the orange "Preview is starting up" page. This constant is the single source
// of truth for the hop target: Base44's mint hands back a preview-sandbox link,
// but the one-time ticket it carries is APP-scoped, not host-scoped, so it can
// be re-pointed here (verified Nov 30: 302 → preview_session cookie → 200, and
// /version.json served the real preview build).
const PREVIEW_HOST = 'preview--rx-deliver-2408a9d6.base44.app';

export const UserProvider = ({ children, initialUser = null }) => {
  const [currentUser, setCurrentUser] = useState(initialUser);
  const [isLoadingUser, setIsLoadingUser] = useState(!initialUser);

  const refreshUser = async () => {
    try {
      setIsLoadingUser(true);
      const user = await getEffectiveUser();
      setCurrentUser(user);
      return user;
    } catch (error) {
      console.error('❌ [UserContext] Failed to refresh user:', error);
      setCurrentUser(null);
      return null;
    } finally {
      setIsLoadingUser(false);
    }
  };

  useEffect(() => {
    // Only load user if not provided initially
    if (!initialUser) {
      refreshUser();
    } else {
      setIsLoadingUser(false);
    }
  }, [initialUser]);

  // Store environment preference for native APK routing
  // AppOwner ONLY → preview; everyone else (incl. regular admins) → live
  // OWNER DIRECTIVE (Oct 25 2026): only Robert (AppOwner) routes to the
  // preview domain on the native APK — regular admins work live production
  // data, so they stay on the LIVE domain like every other user.
  useEffect(() => {
    if (!currentUser) return;
    const setEnvPreferenceAndRedirect = async () => {
      try {
        const isNative = typeof window !== 'undefined' &&
          window.Capacitor?.isNativePlatform?.();
        if (!isNative) return;

        const { Preferences } = await import('@capacitor/preferences');
        const _email = String(currentUser?.email || '').toLowerCase();
        // OWNER DIRECTIVE (Dec 14 2026): the store owner test account
        // (wizardworxx@gmail.com, AppUser 'Store Owners') gets the same preview
        // path privileges as the app owner, so it is in this list too.
        const _isAppOwner = APP_OWNER_EMAILS.includes(_email);
        // OWNER RULE (restored Nov 29 2026): the AppOwner ALWAYS boots the preview
        // host in the APK so fixes and additions can be tested in the same form
        // other users see, before publishing. Everyone else stays on LIVE.
        //
        // Base44's preview host now answers 401 "Unauthorized: Invalid or missing
        // preview authentication" without an editor session, and a WebView has
        // none, so a preview boot can come up blank. MainActivity's self-healing
        // guard covers that: this line clears the "boot pending" flag once the app
        // really boots, so a blank preview launch makes the next launch fall back
        // to LIVE instead of stranding the owner.
        const env = _isAppOwner ? 'preview' : 'live';
        const targetHost = env === 'preview' ? PREVIEW_HOST : LIVE_HOST;

        // OWNER RULE (Nov 30 2026, latest): in the APK the owner must NEVER see
        // the live path. The old preview-blocked flag parked him on LIVE after a
        // failed launch (that is why a restart came back on live), so the flag is
        // cleared here and the hop below always runs. MainActivity now boots the
        // preview host unconditionally for the owner, so this is a second line of
        // defence rather than the main route.
        await Preferences.set({ key: 'rxdeliver_preview_blocked', value: 'false' }).catch(() => {});
        await Preferences.set({ key: 'rxdeliver_env', value: env });
        await Preferences.set({ key: 'rxdeliver_preview_boot_pending', value: 'false' });
        console.log(`📱 [Capacitor] Stored env preference: ${env}`);

        // Hand the access token to the native layer so MainActivity can mint a
        // preview ticket itself on a cold start with no preview_session cookie
        // (that mint is what keeps the owner off the live path entirely).
        try {
          const _tok = localStorage.getItem('base44_access_token') || localStorage.getItem('token');
          if (_tok) await Preferences.set({ key: 'rxdeliver_token', value: _tok });
        } catch (_) {}

        // PREVIEW BOOT DIAGNOSTICS (Dec 6 2026): MainActivity's mint and cookie
        // decisions only reach logcat, which the owner cannot read. It now leaves
        // the last decision in rxdeliver_preview_diag, and console.warn survives
        // the prod minifier, so the next preview failure shows up in the remote
        // logs instead of being invisible.
        try {
          const _diag = await Preferences.get({ key: 'rxdeliver_preview_diag' });
          if (_diag?.value) {
            console.warn('[PreviewBoot] native boot diag:', _diag.value);
            await Preferences.remove({ key: 'rxdeliver_preview_diag' });
          }
        } catch (_) {}

        const currentHost = window.location.hostname;
        if (currentHost === targetHost) return; // Already on the correct domain

        // Avoid redirect loops — only attempt once per env value per app session
        const redirectFlagKey = 'rxdeliver_env_redirect_done';
        if (sessionStorage.getItem(redirectFlagKey) === env) return;
        sessionStorage.setItem(redirectFlagKey, env);

        const accessToken = localStorage.getItem('base44_access_token') || localStorage.getItem('token');
        if (!accessToken) return; // Nothing to carry over — skip rather than redirect unauthenticated

        // PREVIEW HOP (owner fix Nov 29 2026): never navigate to the preview host
        // bare — it 401s without a preview_session cookie, and that 401 page is
        // served by Base44's proxy, so no app code runs and the device is stuck.
        // Mint a fresh embed link instead; loading it sets the cookie and the
        // preview app comes up signed in as the owner. If the mint fails for any
        // reason the app stays on LIVE (full GPS, every feature) rather than
        // showing a blank page.
        if (env === 'preview') {
          console.log(`📱 [Capacitor] Minting preview link (${currentHost} → ${targetHost})`);
          try {
            const res = await base44.functions.invoke('previewEmbedUrl', {});
            const embedUrl = res?.data?.embed_url;
            if (!embedUrl) throw new Error(res?.data?.error || 'no embed_url returned');
            // OWNER RULE (Nov 30 2026): the APK and the PWA must load the SAME
            // preview deployment, preview--rx-deliver-…, never the builder
            // sandbox. Base44's mint hands back a preview-sandbox link, but the
            // one-time ticket it carries is app-scoped, not host-scoped: pointed
            // at the preview host it 302s, sets preview_session THERE and serves
            // the real preview build (verified Nov 30: /version.json b118.w6,
            // pushCount 6744, while the sandbox answered 503 asleep). So keep the
            // ticket and swap the origin.
            let hopUrl = embedUrl;
            try {
              const _u = new URL(embedUrl);
              if (_u.hostname !== PREVIEW_HOST) {
                const _from = _u.hostname;
                _u.protocol = 'https:';
                _u.hostname = PREVIEW_HOST;
                hopUrl = _u.toString();
                console.log(`📱 [Capacitor] Preview hop ${_from} → ${PREVIEW_HOST} (minted ticket preserved)`);
              }
            } catch (_) {}
            await Preferences.set({ key: 'rxdeliver_preview_blocked', value: 'false' });
            window.location.replace(hopUrl);
            return;
          } catch (mintErr) {
            // OWNER RULE (Nov 30 2026): the owner never lands on live, so a failed
            // mint retries instead of falling back. rxdeliver_env stays 'preview'
            // so the next cold start boots the preview host too.
            console.warn('[Capacitor] Preview mint failed — will retry (never falling back to live):', mintErr?.message);
            await Preferences.set({ key: 'rxdeliver_env', value: 'preview' }).catch(() => {});
            let tries = Number(sessionStorage.getItem('rxdeliver_mint_tries') || '0');
            if (tries < 6) {
              sessionStorage.setItem('rxdeliver_mint_tries', String(tries + 1));
              sessionStorage.removeItem('rxdeliver_env_redirect_done');
              setTimeout(() => { window.location.reload(); }, 8000);
            }
            return;
          }
        }

        console.log(`📱 [Capacitor] Env mismatch — redirecting ${currentHost} → ${targetHost} (${env})`);
        const params = new URLSearchParams({ access_token: accessToken });
        window.location.href = `https://${targetHost}/?${params.toString()}`;
      } catch (e) {
        // Not on native or Preferences not available — silently skip
      }
    };
    setEnvPreferenceAndRedirect();
  }, [currentUser?.id, currentUser?.role]);

  // Test Mode ("Test as Dispatcher"): overlay the PROVIDED user only. The raw
  // `currentUser` state stays the real Owner — the native env-redirect effect
  // above still sees role 'admin' (keeps the APK pinned to preview), and
  // refreshUser() keeps resolving the real account.
  const providedUser = useMemo(() => applyTestModeOverlay(currentUser), [currentUser]);

  // COMPANY SCOPE (owner directive Dec 15 2026): the app must respect the active
  // user's own company assignment unless the app owner has picked one in the menu.
  // Registered here so the filter sync, the dashboard/map gates and every page
  // that reads companyScope see the same scope for this user.
  useEffect(() => {
    setActiveUserCompanyScope(providedUser);
  }, [providedUser?.id, providedUser?.company_id, JSON.stringify(providedUser?.company_ids || [])]);


  return (
    <UserContext.Provider value={{ currentUser: providedUser, isLoadingUser, refreshUser }}>
      {children}
    </UserContext.Provider>
  );
};

let _warnedMissingUserProvider = false;

export const useUser = () => {
  const context = useContext(UserContext);
  if (context) return context;
  // Same fallback rule as useAuth: never crash the route on a mount-order race.
  if (!_warnedMissingUserProvider) {
    _warnedMissingUserProvider = true;
    console.error(
      '[UserContext] useUser() rendered outside UserProvider — serving a loading fallback instead of crashing.'
    );
  }
  return USER_CONTEXT_DEFAULT;
};
