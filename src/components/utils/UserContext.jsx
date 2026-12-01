import React, { createContext, useContext, useState, useEffect, useMemo } from 'react';
import { applyTestModeOverlay } from './testMode';
import { getEffectiveUser } from './auth';
import { base44 } from '@/api/base44Client';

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
// OWNER FIX (Nov 29 2026): Base44's preview host MOVED. The old
// preview--rx-deliver-2408a9d6.base44.app now answers every request with
// "Unauthorized: Invalid or missing preview authentication", while the real
// preview sandbox is preview-sandbox--<appId>.base44.app. That sandbox is
// credentialed too, but loading a freshly minted embed link on it once sets a
// preview_session cookie, and cookies DO persist in the Android WebView — so the
// APK can reach the preview after all. The link is minted server-side by the
// owner-only previewEmbedUrl function (the Apps API key never reaches the client).
const PREVIEW_HOST = 'preview-sandbox--68570f3cd01bfa2d2408a9d6.base44.app';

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

        // OWNER REPORT (Nov 30 2026): the phone looped Base44's "Preview is
        // starting up" page. MainActivity now probes the sandbox at boot and
        // records rxdeliver_preview_blocked when it is not usable; while that
        // flag is set this effect must NOT hop back to preview — the app stays
        // on LIVE (fully working) and the next cold start re-probes. Landing on
        // the sandbox successfully clears the flag so preview testing resumes.
        let _previewBlocked = false;
        try {
          const _pb = await Preferences.get({ key: 'rxdeliver_preview_blocked' });
          _previewBlocked = String(_pb?.value || '') === 'true';
        } catch (_) {}
        if (window.location.hostname === PREVIEW_HOST && _previewBlocked) {
          await Preferences.set({ key: 'rxdeliver_preview_blocked', value: 'false' }).catch(() => {});
          _previewBlocked = false;
          console.log('📱 [Capacitor] Preview sandbox is up — cleared the preview block flag');
        }

        await Preferences.set({ key: 'rxdeliver_env', value: env });
        // App really booted on this env — release MainActivity's preview guard.
        await Preferences.set({ key: 'rxdeliver_preview_boot_pending', value: 'false' });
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

        // OWNER RULE (Nov 30 2026): "the app owner should always load to
        // preview." A sign-in on a fresh install (or after a role change) boots
        // LIVE because no env preference was saved yet, and a leftover
        // preview-blocked flag from an earlier failed launch kept it there until
        // a full close. So on an owner sign-in, clear that flag and retry the
        // preview hop ONCE per app session: the mint decides the outcome (it
        // hops on success, re-sets the flag and stays on live when preview is
        // really down), and the once-per-session guard makes a loop impossible.
        if (_previewBlocked && env === 'preview') {
          const _retryKey = 'rxdeliver_preview_retry_once';
          if (sessionStorage.getItem(_retryKey) !== '1') {
            sessionStorage.setItem(_retryKey, '1');
            _previewBlocked = false;
            await Preferences.set({ key: 'rxdeliver_preview_blocked', value: 'false' }).catch(() => {});
            console.log('📱 [Capacitor] Owner sign-in — cleared the preview block, retrying the preview hop once this session');
          }
        }

        if (env === 'preview' && _previewBlocked) {
          console.warn('📱 [Capacitor] Preview sandbox unreachable at boot — staying on LIVE (no hop, no loop)');
          return;
        }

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
            console.warn('[Capacitor] Preview mint failed — staying on LIVE:', mintErr?.message);
            await Preferences.set({ key: 'rxdeliver_preview_blocked', value: 'true' }).catch(() => {});
            await Preferences.set({ key: 'rxdeliver_env', value: 'live' }).catch(() => {});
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
