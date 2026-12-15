import { base44 } from '@/api/base44Client';
import { APP_OWNER_EMAILS } from '@/components/utils/userRoles';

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
// OWNER DIRECTIVE (Dec 14 2026): "I also need to make sure that my store owners
// test user has the same preview path privileges as the app owner." The store
// owner test account is AppUser 'Store Owners' (user_id 6858c6e23c5db36f32c5f278)
// whose login is wizardworxx@gmail.com, so it is treated exactly like the owner
// emails here: live-first boot, then the preview hop.
// Single source of truth lives in userRoles.jsx (APP_OWNER_EMAILS) so an
// owner-test login is added once, not in four files.
const OWNER_EMAILS = new Set(APP_OWNER_EMAILS);
const REDIRECT_FLAG = 'rxdeliver_env_redirect_done';

let inFlight = false;

/**
 * OWNER REPORT (Dec 8 2026): "it went to this screen of course showing the live badge
 * and then about 5 to 10 seconds in it was still spinning and then froze ... I've pulled
 * down on the screen several times and I think the app is truly stuck."
 *
 * WHAT IS ACTUALLY HAPPENING: the freeze is the hop itself. window.location.replace()
 * tears the live page down, and while the preview document and its 470 KB of JS are
 * fetched and parsed, the OLD page stays painted but is completely dead: no JS runs, so
 * the spinner stops animating and the pull-to-restart gesture cannot fire (its touch
 * handlers belong to the page being destroyed). It is not a hung app, but it looks
 * exactly like one.
 *
 * Two changes make the handoff honest and shorter:
 *   1. Paint "Switching to preview" BEFORE navigating, so the last frame on screen
 *      explains itself instead of showing a spinner that suddenly stops.
 *   2. Warm the preview origin and document with a no-cors fetch first, so the real
 *      navigation has DNS, TLS and the HTML already in hand and the dead window is
 *      as short as it can be.
 */
function showPreviewHandoff() {
  // OWNER REPORT (Dec 8 2026, video): "that black loading screen right in the middle of
  // the two white loading screens ... is just interrupting the actual path of what's
  // happening." The first version of this painted its own full-screen DARK panel, so a
  // boot read as white -> black -> white. The handoff must not be a screen of its own:
  // it re-labels the loading screen that is ALREADY on display (same white page, same
  // spinner, same layout) and flips its badge to Preview, so the owner sees one
  // continuous loader whose badge changes from Live to Preview as the swap starts.
  try {
    // 1. The inline HTML splash from index.html, if it is still up.
    const splash = document.getElementById('rx-boot-splash');
    if (splash) {
      const mark = splash.querySelector('.rx-boot-mark');
      if (mark) mark.textContent = 'Loading RxDeliver....';
    }
    // 2. The React loading screen: flip its Live badge to Preview in place. It is
    //    matched by its exact structure (uppercase pill beside "Loading RxDeliver").
    const pills = document.querySelectorAll('p.uppercase');
    pills.forEach((el) => {
      const txt = (el.textContent || '').trim().toLowerCase();
      if (txt !== 'live') return;
      el.className = el.className
        .replace(/bg-emerald-100/g, 'bg-amber-100')
        .replace(/text-emerald-700/g, 'text-amber-700')
        .replace(/dark:bg-emerald-900\/40/g, 'dark:bg-amber-900/40')
        .replace(/dark:text-emerald-300/g, 'dark:text-amber-300');
      const dot = el.querySelector('span');
      if (dot) dot.className = dot.className.replace('bg-emerald-500', 'bg-amber-500');
      // keep the dot span, swap only the text node after it
      Array.from(el.childNodes).forEach((n) => {
        if (n.nodeType === 3 && /live/i.test(n.textContent)) n.textContent = 'Preview';
      });
    });
  } catch (_) { /* a missing relabel must never block the hop */ }
}

/**
 * Warm the preview origin so the navigation is short: DNS, TLS and the document land in
 * the HTTP cache before we replace the page. no-cors is required cross-origin and returns
 * an opaque response, which is fine, we only want the connection and document warmed.
 */
async function warmPreviewDocument(url) {
  // Returns true only when the preview host actually answered within the limit.
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    try {
      await fetch(url, { credentials: 'include', mode: 'no-cors', signal: controller.signal });
      return true;
    } finally {
      clearTimeout(timer);
    }
  } catch (_) {
    return false;
  }
}

/** Give the browser one painted frame so the handoff text is on screen before we leave. */
const nextPaint = () => new Promise((resolve) => {
  try { requestAnimationFrame(() => requestAnimationFrame(resolve)); } catch (_) { resolve(); }
});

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

    // Show what is about to happen, warm the preview, then leave. The order matters:
    // the handoff must be painted before the navigation kills this page's JS.
    showPreviewHandoff();
    await nextPaint();
    // Probe the preview BEFORE leaving. location.replace() kills this page's JS the
    // instant it runs, so if the preview host is slow or down the owner is left on a
    // frozen frame that nothing can recover (the pull-to-restart handlers die with
    // the page). warmPreviewDocument now reports whether the host answered in time;
    // if it did not, stay alive on live and let the next launch retry instead of
    // navigating into a hang.
    const reachable = await warmPreviewDocument(hopUrl);
    if (!reachable) {
      console.warn('[OwnerHop] preview host did not answer in time - staying on live, retry next launch');
      inFlight = false;
      try { sessionStorage.removeItem(REDIRECT_FLAG); } catch (_) { /* ignore */ }
      return false;
    }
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
