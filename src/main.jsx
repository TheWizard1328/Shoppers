// Installed first so the ResizeObserver guard wraps the global before any
// component or third-party module creates an observer.
import '@/components/utils/suppressResizeObserverWarning'
// Installed next so every toast() call in the app goes through the repeat guard
// (owner report Dec 22 2026: too many toasts, the same one re-popping while the
// app worked). See src/lib/toastGuard.js.
import '@/lib/toastGuard'
import React from 'react'
import ReactDOM from 'react-dom/client'
import App from '@/App.jsx'
import '@/index.css'
import { startAuthTokenBridge } from '@/lib/authTokenBridge'
import { isEditorPreview } from '@/lib/utils'

// ── Global rate-limit flag broadcaster ──────────────────────────────────────
// The Base44 SDK logs "[Base44 SDK Error] ... Rate limit exceeded" via
// console.error on EVERY 429 it hits, from any code path (entity fetch,
// backend function invoke, etc.). ErrorFlagIndicator (the stats-card flag) and
// ConnectionRecoveryBanner both already listen for a 'rateLimitDetected' /
// 'connectionError' window event to turn red for 5s — but nothing in the app
// ever dispatched those events, so the flag has never actually gone red despite
// real rate-limit storms (confirmed Sep 10 2026). Sniffing console.error for the
// SDK's own uniform error signature is a single choke point that catches every
// 429 app-wide without touching dozens of individual catch blocks.
(function installRateLimitSniffer() {
  const origError = console.error;
  console.error = function (...args) {
    try {
      const text = args.map((a) => {
        if (typeof a === 'string') return a;
        try { return JSON.stringify(a); } catch { return String(a); }
      }).join(' ');
      if (/rate limit/i.test(text) || /\b429\b/.test(text)) {
        window.dispatchEvent(new CustomEvent('rateLimitDetected', { detail: { hasError: true, source: 'console' } }));
      }
    } catch (_) { /* never let the sniffer break logging */ }
    return origError.apply(console, args);
  };
})();
// ────────────────────────────────────────────────────────────────────────────

// ── Global chunk-load error handler ─────────────────────────────────────────
// When Vite rebuilds after a deploy, dynamic import() calls in open tabs reference
// old hashed chunk filenames that no longer exist on the server (404). This produces
// "Failed to fetch dynamically imported module" errors. Trigger ONE silent reload
// so the driver gets the new build, then stop — ChunkErrorBoundary (which also
// purges the stale service worker + caches) handles any further failure instead of
// looping. Without this guard, a persistently-stale SW serving an old index.html
// keeps 404-ing the same chunk and this handler reloads every 1.5s forever, which
// surfaces as the "dashboard refreshes every second until white screen" boot loop.
import { hardReload } from '@/components/utils/hardReload';
import { purgeStaleServiceWorkerAndCaches } from '@/components/utils/ChunkErrorBoundary';

const CHUNK_RELOAD_FLAG = 'rxdeliver_chunk_reload_attempted';
// OWNER REPORT (Dec 7 2026, hourly digest: "15 stale chunk errors" on his phone in
// one hour, every one just logged and never recovered): this guard allowed ONE
// reload per session, so after the first stale chunk the app sat on the old build
// for the rest of the session. It is now time based — at most one recovery every
// 45 s and six per session — so a fresh deploy heals every time while a genuinely
// broken deployment still cannot boot-loop.
// NOTE: these two keys deliberately avoid the word "chunk": the cache purge strips
// any storage key containing it, and clearing the counters would re-open the loop.
const CHUNK_ATTEMPT_AT = 'rxdeliver_staleasset_at';
const CHUNK_ATTEMPT_COUNT = 'rxdeliver_staleasset_count';
const CHUNK_RECOVERY_COOLDOWN_MS = 45000;
const CHUNK_RECOVERY_MAX = 6;
const readNum = (key) => {
  try { return Number(sessionStorage.getItem(key) || 0) || 0; } catch { return 0; }
};
const markChunkReloadTried = () => {
  try { sessionStorage.setItem(CHUNK_RELOAD_FLAG, '1'); } catch {}
};
// OFFLINE GUARD (owner report Nov 12 2026): with data off, a lazy route import
// fails with the SAME message as a stale chunk, so this handler reloaded the app
// mid-test. While the device is offline a failed dynamic import means "no
// network", not "new build" — never reload for it; ChunkErrorBoundary shows the
// offline panel and recovers when the link returns.
const isOffline = () => typeof navigator !== 'undefined' && navigator.onLine === false;

// The purge is what actually fixes a stale chunk: a service worker answers the
// navigation with its PRECACHED index.html whatever cache-busting param the reload
// carries, so without dropping the caches first the reload lands on the same old
// shell and 404s the same hashed chunk again. Tile caches are preserved inside the
// helper, so a recovery costs no HERE tiles.
const recoverFromStaleChunk = async (tag) => {
  if (isOffline()) {
    console.warn('⚠️ [ChunkLoad] Dynamic import failed while offline — keeping the app running (no reload)');
    return;
  }
  const now = Date.now();
  const lastAt = readNum(CHUNK_ATTEMPT_AT);
  const count = readNum(CHUNK_ATTEMPT_COUNT);
  if (count >= CHUNK_RECOVERY_MAX || (lastAt > 0 && now - lastAt < CHUNK_RECOVERY_COOLDOWN_MS)) {
    console.warn(`⚠️ [ChunkLoad] Stale chunk (${tag}) persists — leaving recovery to ChunkErrorBoundary (no loop)`);
    return;
  }
  try {
    sessionStorage.setItem(CHUNK_ATTEMPT_AT, String(now));
    sessionStorage.setItem(CHUNK_ATTEMPT_COUNT, String(count + 1));
  } catch {}
  markChunkReloadTried();
  // OWNER REPORT (Dec 27 2026): purging on the FIRST attempt destroyed the offline
  // shell. The purge deletes every cache AND unregisters the service worker, so the
  // device was left with no shell and no chunks; the owner then turned the data off
  // and a restart gave Chrome's "web page not available", and the next lazy import
  // (handleSaveDelivery) could not be fetched either. A stale chunk only means THIS
  // page still holds old chunk names — the shell worker is network-first for
  // navigations, so a plain reload already fetches fresh HTML. Keep the caches and
  // just ask the worker to update; the full purge stays as the LAST-resort attempt
  // so a genuine loop still has a break-glass.
  const _isLastAttempt = count + 1 >= CHUNK_RECOVERY_MAX;
  if (_isLastAttempt) {
    console.warn(`⚠️ [ChunkLoad] Stale chunk (${tag}) — last attempt, purging caches and service worker`);
    try {
      await Promise.race([
        purgeStaleServiceWorkerAndCaches(),
        new Promise((resolve) => setTimeout(resolve, 2500)),
      ]);
    } catch (_) { /* best effort: reload anyway */ }
  } else {
    console.warn(`⚠️ [ChunkLoad] Stale chunk (${tag}) — updating the shell worker and reloading (offline caches kept)`);
    try {
      const regs = (await navigator.serviceWorker?.getRegistrations?.()) || [];
      await Promise.all(regs.map((r) => r.update().catch(() => {})));
    } catch (_) { /* reload regardless */ }
  }
  hardReload(0);
};

window.addEventListener('error', (event) => {
  const msg = event?.message || '';
  if (msg.includes('Failed to fetch dynamically imported module') || msg.includes('Importing a module script failed')) {
    recoverFromStaleChunk('error');
  }
});
window.addEventListener('unhandledrejection', (event) => {
  const msg = String(event?.reason?.message || event?.reason || '');
  if (msg.includes('Failed to fetch dynamically imported module') || msg.includes('Importing a module script failed')) {
    event.preventDefault();
    recoverFromStaleChunk('unhandledrejection');
  }
});

// Leaflet's SVG path patch now lives in @/components/utils/leafletPatch, imported by the
// map modules, so the map library is no longer part of the entry bundle (Dec 8 2026).



// ─── EARLY OWNER HOP (Dec 8 2026, boot-speed work) ──────────────────────────
// The owner's APK boots live and only then hops to preview, which cost him TWO full
// app boots: the whole live dashboard mounted (map, IDB, data layer) before the hop
// fired from useLayoutInit. The hop only needs a token and an email, and the last
// good user is already in localStorage, so it can be decided HERE, before React
// mounts anything. If it starts, the live dashboard is never built at all and the
// inline splash covers the mint. If it cannot decide (not native, not the live host,
// no cached user, not an owner) it returns immediately and the app renders normally;
// a failed mint falls through to the existing path in useLayoutInit, which retries.
async function tryEarlyOwnerHop() {
  try {
    if (!window.Capacitor?.isNativePlatform?.()) return false;
    if (window.location.hostname !== 'rxdeliver.wizardworxx.com') return false;
    const raw = localStorage.getItem('rxdeliver_auth_snapshot_v1');
    if (!raw) return false;
    const cachedUser = JSON.parse(raw)?.user;
    if (!cachedUser?.email) return false;
    const { hopOwnerToPreviewIfNeeded, isOwnerEmail } = await import('@/components/utils/ownerPreviewHop');
    if (!isOwnerEmail(cachedUser)) return false;
    return await hopOwnerToPreviewIfNeeded(cachedUser);
  } catch (_) {
    return false;
  }
}

const bootReact = () => {
  ReactDOM.createRoot(document.getElementById('root')).render(
    // <React.StrictMode>
    <App />
    // </React.StrictMode>,
  );
};

// Cap the wait so a hung mint can never hold the app on the splash: after 5 s the app
// renders and the hop (if it is still running) replaces the page when it lands.
(async () => {
  const hopStarted = await Promise.race([
    tryEarlyOwnerHop(),
    new Promise((resolve) => setTimeout(() => resolve(false), 5000)),
  ]);
  if (!hopStarted) bootReact();
})();

// The inline boot splash (index.html) is cleared by createRoot on its first commit.
// Remove it here too once React has actually put something in #root, so a slow first
// commit never leaves the splash on top of the app, and drop it unconditionally after
// 15 s so a hard failure can still show the app's own error screen instead of a
// spinner that never ends.
requestAnimationFrame(() => {
  const rootEl = document.getElementById('root');
  const splash = document.getElementById('rx-boot-splash');
  if (splash && rootEl && rootEl.contains(splash) && rootEl.children.length > 1) splash.remove();
});
setTimeout(() => {
  document.getElementById('rx-boot-splash')?.remove();
}, 15000);

// Editor-preview guard (owner report, Oct 29 2026): never register the app's
// service worker on a Base44 preview/sandbox host. The preview rebuilds on every
// push and prunes the old hashed chunks, so a preview SW plus a stale index is a
// guaranteed 404 on the next lazy import. Push notifications and tile caching are
// production/native concerns only.
// PREVIEW / DEV GUARD (Nov 21 2026): a service worker on a host that rebuilds
// on every push cache-serves the app's own module JS. A cached module plus a
// fresh one put two React copies in one page, which crashed with "Cannot read
// properties of null (reading 'useEffect')" (hooks read a null dispatcher).
// Registering is production-only; on preview/dev we unregister whatever an
// earlier build left behind and drop its app-shell cache so the host heals.
// OWNER REPORT (Dec 9 2026): the preview host is exactly where Base44 serves its
// "Unauthorized: Invalid or missing preview authentication" white page, and
// swDisabled was true there, so no web code could ever heal it (only the native
// shell could, and only in the APK — the PWA was stranded until a full restart).
// Keep the worker off in dev and inside the builder editor's preview iframe, but
// allow it for a TOP-LEVEL preview load (the owner's APK and a preview PWA): that
// is the surface whose navigation needs the self-healing guard in map-tile-sw.js.
const _swTopLevel = (() => { try { return window.top === window.self; } catch (_) { return false; } })();
const _swPreviewTopLevel = _swTopLevel && String(window.location.hostname || '').toLowerCase().startsWith('preview--');
const swDisabled = (isEditorPreview && !_swPreviewTopLevel) || import.meta.env.DEV;

if ('serviceWorker' in navigator && swDisabled) {
  window.addEventListener('load', async () => {
    try {
      const regs = await navigator.serviceWorker.getRegistrations();
      // OWNER REPORT (Nov 25 2026): a patient's push subscription died on every
      // preview reload because this block unregistered the worker that owns it, so
      // the phone showed the toggle green and received nothing. A registration that
      // holds a live push subscription is kept.
      await Promise.all(regs.map(async (r) => {
        const sub = await r.pushManager?.getSubscription?.().catch(() => null);
        if (sub) return;
        await r.unregister().catch(() => {});
      }));
      const names = await caches.keys();
      await Promise.all(
        names.filter((n) => n.startsWith('rxdeliver-shell')).map((n) => caches.delete(n))
      );
    } catch (_) { /* non-critical */ }
  });
}

if ('serviceWorker' in navigator && !swDisabled) {
  window.__hereTileSwMessageQueue = window.__hereTileSwMessageQueue || [];

  navigator.serviceWorker.addEventListener('message', (event) => {
    window.__hereTileSwMessageQueue.push(event?.data);
    window.dispatchEvent(new CustomEvent('hereTileSwMessage'));
  });

  window.addEventListener('load', async () => {
    // Single combined SW: map-tile-sw.js handles BOTH tile caching AND push
    // notifications. The separate push-sw.js was removed to eliminate the
    // two-SW controller race that broke background push delivery on Android.
    //
    // CRITICAL: unregister any lingering push-sw.js registrations from earlier
    // builds. When two SWs are registered at the same scope, Android Chrome
    // sometimes fires the push event on the NON-controlling SW (push-sw.js),
    // which has no handler — so push notifications only arrive when the app
    // is foregrounded and map-tile-sw.js happens to be active. Removing the
    // stale registration forces map-tile-sw.js to be the sole controller.
    try {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map(async (r) => {
        const scriptUrl = r.active?.scriptURL || r.installing?.scriptURL || r.waiting?.scriptURL || '';
        if (scriptUrl.includes('push-sw.js')) {
          await r.unregister().catch(() => {});
        }
      }));
    } catch (_) { /* non-critical */ }

    navigator.serviceWorker.register('/map-tile-sw.js').then((registration) => {
      registration.update().catch(() => {});
    }).catch(() => {});
  });

  // Listen for notification action button clicks from the service worker
  // (e.g. "Mark as Read", "Acknowledge") so the UI can update in real-time
  // when the user taps a button on a push notification while the app is open.
  navigator.serviceWorker.addEventListener('message', (event) => {
    if (event?.data?.type === 'notification_action') {
      window.dispatchEvent(new CustomEvent('notification_action', { detail: event.data }));
    }
  });

  // Mirror the auth token into IndexedDB so the SW can make authenticated
  // API calls for background notification actions.
  startAuthTokenBridge();
}

if (import.meta.hot) {
  import.meta.hot.on('vite:beforeUpdate', () => {
    window.parent?.postMessage({ type: 'sandbox:beforeUpdate' }, '*');
  });
  import.meta.hot.on('vite:afterUpdate', async () => {
    window.parent?.postMessage({ type: 'sandbox:afterUpdate' }, '*');
    // A hot update can drop the theme classes or leave a stale OS listener
    // behind — re-apply the cached preference so the theme survives the reload.
    // Imported lazily so the boot module graph is unchanged.
    try {
      const { applyThemePreference } = await import('@/components/utils/userSettingsManager');
      applyThemePreference(localStorage.getItem('rxdeliver_theme_preference') || undefined);
    } catch (_) { /* non-fatal */ }
  });
}