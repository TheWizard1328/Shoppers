import { base44 } from '@/api/base44Client';

/**
 * ownerPreviewHop — send the App Owner to the preview host the moment we know
 * who they are, not after the layout has finished booting.
 *
 * OWNER REPORT (Dec 7 2026, with video): after a data clear or on a new device the
 * app loads the LIVE path, then sits on the Device Registration chooser, where taps
 * do nothing and the panel cannot be closed. Only the back arrow, which reboots the
 * app, finally lands on preview. It should hop the instant it detects the App Owner,
 * before any overlay.
 *
 * WHY IT WAITED: the hop lived in an effect inside UserProvider, and Layout mounts
 * UserProvider only after isLoadingLayout is false. On a device with no registered
 * UserDevice the boot pauses on the chooser, so the owner was shown every overlay
 * (location, install, push, device chooser) on the LIVE host first, and the hop
 * competed with them. This runs from useLayoutInit right after the user is fetched,
 * before the chooser or any other first-boot surface can open, and it is idempotent.
 *
 * Native APK only. Everyone except the two owner emails stays on live.
 */

const LIVE_HOST = 'rxdeliver.wizardworxx.com';
const PREVIEW_HOST = 'preview--rx-deliver-2408a9d6.base44.app';
const OWNER_EMAILS = new Set(['tauberr1328@gmail.com', 'the.wizard@live.ca']);
const REDIRECT_FLAG = 'rxdeliver_env_redirect_done';

let inFlight = false;

export function isOwnerEmail(user) {
  return OWNER_EMAILS.has(String(user?.email || '').toLowerCase());
}

/**
 * Returns true when a hop to preview has been started (the page is about to be
 * replaced), so the caller can stop booting and avoid opening any overlay.
 */
export async function hopOwnerToPreviewIfNeeded(user) {
  try {
    if (inFlight) return true;
    if (!user || !isOwnerEmail(user)) return false;
    if (typeof window === 'undefined') return false;
    if (!window.Capacitor?.isNativePlatform?.()) return false;

    const currentHost = window.location.hostname;
    if (currentHost === PREVIEW_HOST) return false;
    if (currentHost !== LIVE_HOST) return false; // never hop from an unknown host

    const accessToken = localStorage.getItem('base44_access_token') || localStorage.getItem('token');
    if (!accessToken) return false;

    // Loop guard, same key the UserProvider effect uses so the two never both fire.
    if (sessionStorage.getItem(REDIRECT_FLAG) === 'preview') return false;

    inFlight = true;
    sessionStorage.setItem(REDIRECT_FLAG, 'preview');

    const { Preferences } = await import('@capacitor/preferences');
    await Preferences.set({ key: 'rxdeliver_env', value: 'preview' }).catch(() => {});
    await Preferences.set({ key: 'rxdeliver_preview_blocked', value: 'false' }).catch(() => {});
    await Preferences.set({ key: 'rxdeliver_token', value: accessToken }).catch(() => {});

    console.log(`📱 [OwnerHop] App Owner detected on ${currentHost}, minting preview link before any overlay`);
    const res = await base44.functions.invoke('previewEmbedUrl', {});
    const embedUrl = res?.data?.embed_url;
    if (!embedUrl) throw new Error(res?.data?.error || 'no embed_url returned');

    // The ticket is app-scoped, not host-scoped: keep it and swap the origin so the
    // APK and the PWA load the same preview deployment (never the builder sandbox).
    let hopUrl = embedUrl;
    try {
      const u = new URL(embedUrl);
      if (u.hostname !== PREVIEW_HOST) {
        u.protocol = 'https:';
        u.hostname = PREVIEW_HOST;
        hopUrl = u.toString();
      }
    } catch (_) { /* keep the minted URL */ }

    window.location.replace(hopUrl);
    return true;
  } catch (err) {
    // A failed mint must not strand the owner on a half-booted live page: release the
    // guard so the UserProvider fallback (which retries) and the next boot can try.
    console.warn('[OwnerHop] preview mint failed:', err?.message || err);
    inFlight = false;
    try { sessionStorage.removeItem(REDIRECT_FLAG); } catch (_) { /* ignore */ }
    return false;
  }
}
