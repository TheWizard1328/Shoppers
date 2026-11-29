import React, { createContext, useContext, useState, useEffect, useMemo } from 'react';
import { applyTestModeOverlay } from './testMode';
import { getEffectiveUser } from './auth';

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
        const _isAppOwner = _email === 'tauberr1328@gmail.com' || _email === 'the.wizard@live.ca';
        // OWNER REPORT (Nov 29 2026): "the preview path won't load in the APK but
        // it does load in the PWA and the editor." Cause: this branch deliberately
        // pinned the AppOwner's APK to the preview host, and Base44's preview
        // hosts now require PREVIEW AUTHENTICATION (an editor session). A native
        // WebView has no editor session, so the APK got "Unauthorized: Invalid or
        // missing preview authentication" while the editor (session present) and
        // the PWA (live domain) both worked. The APK now runs the LIVE domain for
        // everyone; preview testing happens in the editor or a browser tab.
        const env = 'live';
        const targetHost = LIVE_HOST;
        void _isAppOwner;

        await Preferences.set({ key: 'rxdeliver_env', value: env });
        console.log(`📱 [Capacitor] Stored env preference: ${env}`);

        // CRITICAL: The stored preference only takes effect on the NEXT cold
        // start — MainActivity.java reads it BEFORE the WebView loads. Without
        // this check, an AppOwner who logs in while the WebView happens to be
        // pinned to the LIVE domain (e.g. first install, or after a role
        // change) stays on LIVE until they fully kill and reopen the app.
        // Instead, if the current domain doesn't match the target env,
        // redirect immediately by carrying the access token across origins —
        // the same hand-off mechanism the OAuth deep-link callback uses.
        // capacitor.config.json's allowNavigation explicitly permits this
        // cross-origin navigation inside the WebView.
        const currentHost = window.location.hostname;
        if (currentHost === targetHost) return; // Already on the correct domain

        // Avoid redirect loops — only attempt once per env value per app session
        const redirectFlagKey = 'rxdeliver_env_redirect_done';
        if (sessionStorage.getItem(redirectFlagKey) === env) return;
        sessionStorage.setItem(redirectFlagKey, env);

        const accessToken = localStorage.getItem('base44_access_token') || localStorage.getItem('token');
        if (!accessToken) return; // Nothing to carry over — skip rather than redirect unauthenticated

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
