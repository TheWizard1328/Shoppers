/**
 * map-tile-sw.js — HERE map tile cache-first Service Worker + Web Push
 *
 * Tile caching strategy:
 *   1. Check active city cache → return if hit
 *   2. Check legacy/fallback caches → return if hit
 *   3. Fetch from network, cache it, broadcast TILE_NETWORK_FETCH to clients
 *
 * City namespacing: each city gets its own Cache Storage bucket so switching
 * cities doesn't invalidate the entire tile cache.
 *
 * Push notifications:
 *   'push' event      — shows a notification using the payload's title/body/icon/url
 *   'notificationclick' — focuses an existing app window or opens a new one,
 *                         navigating to `data.url` if provided (deep link)
 */

// Icons are declared before ANY function so no handler can hit a TDZ on them.
// OWNER SPEC (Dec 22 2026): one app icon everywhere. Same-origin bundle copies of the
// transparent globe mark, so notifications show the same icon and still work offline.
const ICON_192 = '/icons/icon-192-v2.png';
// Status-bar badge: the app icon itself as a monochrome stencil, borderless (owner report Dec 22 2026).
const BADGE = '/icons/notify-badge-v2.png';
const ICON_512 = '/icons/icon-512-v2.png';

const SW_VERSION = 'v20';
const CACHE_PREFIX = 'here-tiles';

// ─── Base44 auth-page self-healing (owner report Dec 9 2026) ─────────────────
// Base44's preview host answers a document request with a plain white page whose
// body reads "Unauthorized: Invalid or missing preview authentication" whenever
// the preview ticket/cookie is stale, and its proxy answers "Preview is starting
// up" while the container wakes. Neither page runs our bundle, so no app code can
// recover from it — only the native shell (4s poll, APK only) or this service
// worker can. The owner saw it on his phone AND tablet, in the APK AND the PWA,
// and only a full close and restart cleared it. This worker now intercepts the
// navigation itself: it never caches such a page as the app shell, retries once
// (the proxy is usually just waking), and then gets the device to a working app
// instead of leaving a white screen on screen.
const PREVIEW_HOST = 'preview--rx-deliver-2408a9d6.base44.app';
const LIVE_HOST = 'rxdeliver.wizardworxx.com';
const AUTH_PAGE_MARKERS = [
  'invalid or missing preview authentication',
  'preview authentication',
  'preview is starting',
  'starting up',
];
const DEFAULT_CACHE = `${CACHE_PREFIX}-default-${SW_VERSION}`;
const TILE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const STALE_CITY_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

// Active city — updated via SET_ACTIVE_CITY message
let activeCityId = null;

// ─── Helpers ──────────────────────────────────────────────────────────────────

function getCacheName(cityId) {
  return cityId ? `${CACHE_PREFIX}-${cityId}` : DEFAULT_CACHE;
}

/** Strip API key and other volatile params so the same tile always hits the same cache entry */
function normalizeTileUrl(url) {
  try {
    const u = new URL(url);
    u.searchParams.delete('apiKey');
    u.searchParams.delete('api_key');
    u.searchParams.delete('token');
    u.searchParams.delete('rxr'); // client watchdog retry-buster — not part of cache key
    return u.toString();
  } catch (_) {
    return url;
  }
}

function isTileRequest(url) {
  try {
    const u = new URL(url);
    return (
      u.hostname.includes('maps.hereapi.com') ||
      u.hostname.includes('tiles.maps.hereapi.com') ||
      u.hostname.includes('map.ls.hereapi.com') ||
      (u.hostname.includes('here.com') && (u.pathname.includes('/maptile') || u.pathname.includes('/tile')))
    );
  } catch (_) {
    return false;
  }
}

/**
 * Tag a cached response as a cache hit so the page can distinguish
 * SW-served tiles from genuine HERE network calls (usage counting).
 * Access-Control-Expose-Headers is required for the page to read the
 * custom header on a cross-origin (CORS-mode) fetch.
 */
function tagCacheHit(response) {
  try {
    const headers = new Headers(response.headers);
    headers.set('X-Tile-Cache', 'hit');
    headers.set('Access-Control-Expose-Headers', 'X-Tile-Cache');
    return new Response(response, {
      status: response.status,
      statusText: response.statusText,
      headers
    });
  } catch (_) {
    return response;
  }
}

/**
 * v17: A cached tile is only usable by a crossOrigin='anonymous' <img> if it
 * carries Access-Control-Allow-Origin. Opaque (no-cors) cached responses from
 * older SW versions have NO exposed headers, so the browser rejects them and
 * the tile renders blank. Detect and skip those stale entries so the network
 * fetch path re-fetches a proper CORS response instead.
 */
function isUsableCachedTile(response) {
  try {
    if (!response) return false;
    // Opaque responses (type 'opaque') never expose CORS headers
    if (response.type === 'opaque') return false;
    const acao = response.headers.get('Access-Control-Allow-Origin');
    return !!acao;
  } catch (_) {
    return false;
  }
}

/** Broadcast a message to all controlled clients */
async function broadcastToClients(msg) {
  try {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: false });
    clients.forEach((client) => client.postMessage(msg));
  } catch (_) {}
}

// ─── Lifecycle ────────────────────────────────────────────────────────────────

self.addEventListener('install', (event) => {
  console.log(`[TileSW ${SW_VERSION}] Installing`);
  event.waitUntil((async () => {
    await precacheShell();
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  console.log(`[TileSW ${SW_VERSION}] Activating — purging all legacy tile caches`);
  event.waitUntil((async () => {
    // v17: Purge ALL here-tiles-* caches (city + default) from previous SW versions.
    // Older versions cached opaque (no-cors) tile responses that lack
    // Access-Control-Allow-Origin headers. When the client uses
    // crossOrigin='anonymous' (required for canvas/Leaflet), the browser
    // rejects those opaque cached responses → img.onerror fires → blank tiles.
    // Wiping everything forces re-fetch with proper CORS-mode requests.
    try {
      const names = await caches.keys();
      await Promise.all(names
        .filter((n) => n.startsWith(CACHE_PREFIX) && n !== SHELL_CACHE)
        .map((n) => {
          console.log(`[TileSW ${SW_VERSION}] Purging cache: ${n}`);
          return caches.delete(n);
        }));
      // v18: drop every older app-shell cache — it holds stale dev/preview
      // module JS that must never be served again.
      await Promise.all(names
        .filter((n) => n.startsWith('rxdeliver-shell') && n !== SHELL_CACHE)
        .map((n) => {
          console.log(`[TileSW ${SW_VERSION}] Purging stale shell cache: ${n}`);
          return caches.delete(n);
        }));
    } catch (_) {}
    await self.clients.claim();
  })());
});

// ─── Fetch interception ───────────────────────────────────────────────────────

// ─── APP SHELL (offline cold start) ───────────────────────────
// OWNER REPORT (Nov 16 2026): "if the app is being loaded while there is weak
// to no signal it just refuses to load and only shows a blank white page."
// The app had NO shell cache: only tiles and push lived in a service worker, so
// index.html and the hashed JS chunks came from the browser HTTP cache. After a
// deploy the new chunk names are not cached, the module script fetch fails, and
// React never mounts - a white page with no error. The shell cache below makes
// a cold start work with no network at all.
// v18: new cache name so the entries the old worker stored are never read again.
// v19 (owner report Dec 27 2026): v2 held only the HTML entry, so a cold offline
// start had no JS chunks. The whole build is precached from the manifest now.
const SHELL_CACHE = 'rxdeliver-shell-v3';
const SHELL_URLS = ['/', '/index.html', '/manifest.json', '/favicon-32.png'];
// v18 (owner report Nov 21 2026): cache-first on DEV/preview module requests
// served two React copies into one page ("Cannot read properties of null
// (reading 'useEffect')" — the dispatcher was null because useEffect came from
// a stale chunk and the renderer from a fresh one). Vite serves source and
// optimized deps from /src, /node_modules/.vite/deps, /@vite, /@react-refresh,
// /@fs with ?v=/?t= cache-busters; a cached copy of those must never be handed
// back. Only real hashed production build output (/assets/*) is shell-cached.
const isShellAsset = (url) => {
  try {
    const u = new URL(url);
    if (u.origin !== self.location.origin) return false;
    if (/^\/(src|node_modules|@vite|@react-refresh|@fs)\//.test(u.pathname)) return false;
    if (u.searchParams.has('v') || u.searchParams.has('t')) return false;
    if (/\.(jsx?|tsx?)$/i.test(u.pathname) && !u.pathname.startsWith('/assets/')) return false;
    return /^\/assets\/.+\.(js|mjs|css|woff2?|ttf|svg|png|jpe?g|webp)$/i.test(u.pathname);
  } catch (_) { return false; }
};

async function precacheShell() {
  try {
    const cache = await caches.open(SHELL_CACHE);
    await Promise.all(SHELL_URLS.map(async (u) => {
      try {
        const res = await fetch(u, { cache: 'reload' });
        if (res && res.ok) await cache.put(u, res.clone());
      } catch (_) { /* one missing file must not fail the install */ }
    }));
    // v19: precache EVERY built asset from the manifest so a cold start with no
    // signal has the whole build, not just the HTML that references it.
    try {
      const res = await fetch('/precache-manifest.json', { cache: 'reload' });
      if (res && res.ok) {
        const manifest = await res.json().catch(() => null);
        const files = Array.isArray(manifest && manifest.files) ? manifest.files : [];
        await Promise.all(files.map(async (u) => {
          try {
            if (await cache.match(u)) return;
            const r = await fetch(u, { cache: 'reload' });
            if (r && r.ok) await cache.put(u, r.clone());
          } catch (_) { /* one bad asset must not fail the install */ }
        }));
        console.log(`[TileSW ${SW_VERSION}] shell precached (${files.length} manifest file(s))`);
      } else {
        console.log(`[TileSW ${SW_VERSION}] shell precached (no manifest)`);
      }
    } catch (_) {
      console.log(`[TileSW ${SW_VERSION}] shell precached (manifest read failed)`);
    }
  } catch (_) {}
}

/** Does this response look like Base44's auth/wake page rather than our app? */
async function looksLikeAuthPage(res) {
  if (!res) return false;
  if (res.status === 401 || res.status === 403) return true;
  const type = String(res.headers.get('content-type') || '').toLowerCase();
  if (!type.includes('html')) return false;
  try {
    const text = (await res.clone().text()).slice(0, 4000).toLowerCase();
    return AUTH_PAGE_MARKERS.some((m) => text.includes(m));
  } catch (_) {
    return false;
  }
}

/**
 * The page shown instead of a white screen when the host will not authenticate.
 * It retries a few times (a waking preview container usually answers within a
 * couple of seconds) and then stops and waits for a tap, so it can never loop
 * forever — the try count survives reloads in sessionStorage.
 */
function authRetryPage(reason, target) {
  const body = '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<body style="margin:0;font:16px/1.5 system-ui;background:#0b1220;color:#e5e7eb;display:flex;min-height:100vh;align-items:center;justify-content:center;text-align:center">' +
    '<div style="padding:24px;max-width:420px">' +
    '<h1 style="font-size:20px;margin:0 0 8px">RxDeliver</h1>' +
    '<p id="m" style="margin:0 0 16px;opacity:.85">' + reason + '</p>' +
    '<button id="go" style="padding:10px 16px;border:0;border-radius:10px;background:#2563eb;color:#fff;font:inherit">Continue</button>' +
    '</div>' +
    '<script>(function(){' +
    'var target=' + JSON.stringify(target) + ';' +
    'var key="rxsw_auth_tries";var n=0;try{n=parseInt(sessionStorage.getItem(key)||"0",10)||0;}catch(e){}' +
    'function go(){try{sessionStorage.removeItem(key);}catch(e){}try{location.replace(target);}catch(e){location.reload();}}' +
    'document.getElementById("go").onclick=go;' +
    'if(n<5){try{sessionStorage.setItem(key,String(n+1));}catch(e){}setTimeout(go,2500);}' +
    'else{document.getElementById("m").textContent="Still signing in. Tap Continue to try again.";try{sessionStorage.removeItem(key);}catch(e){}}' +
    '})();</script>' +
    '</body>';
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

async function handleShellRequest(event, request) {
  const url = request.url;
  // Navigations: try the network, fall back to the cached shell when offline.
  if (request.mode === 'navigate') {
    try {
      let fresh = await fetch(request);
      // A stale preview ticket / waking preview container must never become the
      // app shell, and must never be left on screen as a white page.
      if (await looksLikeAuthPage(fresh)) {
        const host = (() => { try { return new URL(url).hostname; } catch (_) { return ''; } })();
        console.warn(`[TileSW ${SW_VERSION}] auth page on ${host} (status ${fresh.status}) — retrying`);
        await new Promise((r) => setTimeout(r, 1200));
        try {
          fresh = await fetch(new Request(request, { cache: 'reload' }));
        } catch (_) { /* keep the first response */ }
        if (await looksLikeAuthPage(fresh)) {
          // Still dead. Never cache it, and get the device to a working app.
          try {
            const cache = await caches.open(SHELL_CACHE);
            await cache.delete('/index.html');
          } catch (_) {}
          if (host === PREVIEW_HOST) {
            let target = `https://${LIVE_HOST}/`;
            try {
              const u = new URL(url);
              target = `https://${LIVE_HOST}${u.pathname === '/' ? '/' : u.pathname}${u.search || ''}`;
            } catch (_) {}
            console.warn(`[TileSW ${SW_VERSION}] preview auth still failing — handing this navigation to live`);
            return Response.redirect(target, 302);
          }
          console.warn(`[TileSW ${SW_VERSION}] auth still failing on ${host} — showing the retry page`);
          let fallback = url;
          try { fallback = new URL('/login', url).toString(); } catch (_) {}
          return authRetryPage('Signing you back in…', fallback);
        }
      }
      if (fresh && fresh.ok) {
        try {
          const cache = await caches.open(SHELL_CACHE);
          await cache.put('/index.html', fresh.clone());
        } catch (_) {}
      }
      return fresh;
    } catch (_) {
      const cache = await caches.open(SHELL_CACHE);
      const cached = (await cache.match('/index.html')) || (await cache.match('/'));
      // A cached shell is only useful if it is OUR app — a stale auth page must
      // never be served offline (that is a permanent white screen).
      if (cached && !(await looksLikeAuthPage(cached))) return cached;
      if (cached) { try { await cache.delete('/index.html'); } catch (_) {} }
      return new Response(
        '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<body style="margin:0;font:16px/1.5 system-ui;background:#0b1220;color:#e5e7eb;display:flex;min-height:100vh;align-items:center;justify-content:center;text-align:center">' +
        '<div><h1 style="font-size:20px;margin:0 0 8px">RxDeliver</h1>' +
        '<p style="margin:0;opacity:.8">No connection yet. Reopen the app once you have signal at least once.</p></div></body>',
        { headers: { 'Content-Type': 'text/html; charset=utf-8' } }
      );
    }
  }
  // Same-origin build assets: cache-first (hashed names never change content).
  try {
    const cache = await caches.open(SHELL_CACHE);
    const cached = await cache.match(request);
    if (cached) return cached;
    const fresh = await fetch(request);
    if (fresh && (fresh.ok || fresh.type === 'opaque')) {
      try { await cache.put(request, fresh.clone()); } catch (_) {}
    }
    return fresh;
  } catch (_) {
    const cache = await caches.open(SHELL_CACHE);
    const cached = await cache.match(request);
    if (cached) return cached;
    throw _;
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;

  // Only intercept HERE tile requests
  if (isTileRequest(request.url)) {
    event.respondWith(handleTileRequest(event, request));
    return;
  }
  // App shell: navigations + our own build assets (owner fix Nov 16 2026).
  if (request.method === 'GET' && (request.mode === 'navigate' || isShellAsset(request.url))) {
    event.respondWith(handleShellRequest(event, request));
  }
});

async function handleTileRequest(event, request) {
  const cacheKey = normalizeTileUrl(request.url);
  const cacheRequest = new Request(cacheKey);

  // ── 1. Try active city cache first ────────────────────────────────────────
  if (activeCityId) {
    try {
      const cityCache = await caches.open(getCacheName(activeCityId));
      const cityHit = await cityCache.match(cacheRequest);
      if (cityHit && isUsableCachedTile(cityHit)) {
        return tagCacheHit(cityHit);
      }
    } catch (_) {}
  }

  // ── 2. Try default/fallback cache ─────────────────────────────────────────
  try {
    const defaultCache = await caches.open(DEFAULT_CACHE);
    const defaultHit = await defaultCache.match(cacheRequest);
    if (defaultHit && isUsableCachedTile(defaultHit)) {
      // Promote to active city cache for future hits
      if (activeCityId) {
        defaultHit.clone().blob().then((blob) => {
          caches.open(getCacheName(activeCityId)).then((c) =>
            c.put(cacheRequest, new Response(blob, {
              status: defaultHit.status,
              statusText: defaultHit.statusText,
              headers: defaultHit.headers
            }))
          ).catch(() => {});
        }).catch(() => {});
      }
      return tagCacheHit(defaultHit);
    }
  } catch (_) {}

  // ── 3. Try any other existing city caches ─────────────────────────────────
  try {
    const allCacheNames = await caches.keys();
    const otherTileCaches = allCacheNames.filter(
      (name) => name.startsWith(CACHE_PREFIX) && !name.includes('-default-') && name !== getCacheName(activeCityId)
    );
    for (const cacheName of otherTileCaches) {
      const cache = await caches.open(cacheName);
      const hit = await cache.match(cacheRequest);
      if (hit && isUsableCachedTile(hit)) {
        return tagCacheHit(hit);
      }
    }
  } catch (_) {}

  // ── 4. Network fetch (cache miss) ─────────────────────────────────────────
  let networkResponse;
  try {
    networkResponse = await fetch(request);
  } catch (networkError) {
    // Offline and no cache — return a transparent 1x1 PNG tile placeholder
    console.warn(`[TileSW] Network error for tile: ${networkError.message}`);
    return new Response(null, { status: 503, statusText: 'Service Unavailable' });
  }

  // v17: Opaque (no-cors) responses have status 0 and expose NO headers, so a
  // crossOrigin='anonymous' <img> rejects them (blank tile). Don't cache them —
  // only proper CORS-mode responses (networkResponse.ok) are cacheable. Return
  // the opaque response anyway as a last-resort fallback.
  const isOpaque = networkResponse.type === 'opaque';

  if (!networkResponse.ok && !isOpaque) {
    return networkResponse;
  }

  // Broadcast cache miss so the usage tracker can log it
  broadcastToClients({ type: 'TILE_NETWORK_FETCH', count: 1 });

  // Cache the response in the BACKGROUND — return it to the page immediately
  // so tile rendering starts the moment HERE responds, not after storage I/O.
  // clone() must happen synchronously before the response body is consumed.
  // CRITICAL: the put must be tracked with event.waitUntil() — an untracked
  // promise lets the SW be terminated mid-write, which cancels the teed
  // response stream the page is still reading (tiles hang forever).
  // v17: Only cache proper CORS responses (networkResponse.ok). Opaque responses
  // lack Access-Control-Allow-Origin and would be rejected by crossOrigin='anonymous'
  // <img> tags on every subsequent load — storing them guarantees permanent blank tiles.
  if (networkResponse.ok) {
    try {
      const targetCacheName = getCacheName(activeCityId);
      const responseToCache = networkResponse.clone();
      event.waitUntil(
        caches.open(targetCacheName)
          .then((cache) => cache.put(cacheRequest, responseToCache))
          .catch((cacheError) => console.warn(`[TileSW] Failed to cache tile: ${cacheError.message}`))
      );
    } catch (_) {}
  }

  return networkResponse;
}

// ─── Message handling ─────────────────────────────────────────────────────────

self.addEventListener('message', (event) => {
  const { type, cityId } = event.data || {};

  switch (type) {
    case 'SET_ACTIVE_CITY':
      if (cityId && cityId !== activeCityId) {
        console.log(`[TileSW] Active city → ${cityId}`);
        activeCityId = cityId;
      }
      break;

    case 'CLEAR_CITY_CACHE':
      if (cityId) {
        caches.delete(getCacheName(cityId))
          .then(() => console.log(`[TileSW] Cleared cache for city: ${cityId}`))
          .catch(() => {});
      }
      break;

    case 'CLEAR_STALE_CITIES':
      pruneStaleCarches();
      break;

    case 'GET_CACHE_STATS':
      getCacheStats().then((stats) => {
        event.source?.postMessage({ type: 'CACHE_STATS', ...stats });
      }).catch(() => {});
      break;

    case 'SHOW_TRACKING_NOTIFICATION':
      showTrackingNotification(event.data);
      break;

    case 'HIDE_TRACKING_NOTIFICATION':
      hideTrackingNotification();
      break;

    case 'UPDATE_TRACKING_NOTIFICATION':
      updateTrackingNotification(event.data);
      break;

    default:
      break;
  }
});

// ─── Stale cache pruning ──────────────────────────────────────────────────────

async function pruneStaleCarches() {
  try {
    const allCaches = await caches.keys();
    const tileCaches = allCaches.filter((name) => name.startsWith(CACHE_PREFIX));
    const now = Date.now();

    for (const cacheName of tileCaches) {
      const cache = await caches.open(cacheName);
      const requests = await cache.keys();
      let deletedCount = 0;

      for (const req of requests) {
        const response = await cache.match(req);
        if (!response) continue;

        const dateHeader = response.headers.get('date');
        if (dateHeader) {
          const cacheAge = now - new Date(dateHeader).getTime();
          if (cacheAge > STALE_CITY_TTL_MS) {
            await cache.delete(req);
            deletedCount++;
          }
        }
      }

      // Delete the whole cache bucket if it's now empty
      const remaining = await cache.keys();
      if (remaining.length === 0) {
        await caches.delete(cacheName);
        console.log(`[TileSW] Pruned empty cache: ${cacheName}`);
      } else if (deletedCount > 0) {
        console.log(`[TileSW] Pruned ${deletedCount} stale tiles from ${cacheName}`);
      }
    }
  } catch (err) {
    console.warn(`[TileSW] Stale cache pruning failed: ${err.message}`);
  }
}

// ─── Cache stats ──────────────────────────────────────────────────────────────

async function getCacheStats() {
  try {
    const allCaches = await caches.keys();
    const tileCaches = allCaches.filter((name) => name.startsWith(CACHE_PREFIX));
    let totalTiles = 0;
    const perCity = {};

    for (const cacheName of tileCaches) {
      const cache = await caches.open(cacheName);
      const keys = await cache.keys();
      totalTiles += keys.length;
      perCity[cacheName] = keys.length;
    }

    return { totalTiles, perCity, activeCityId };
  } catch (_) {
    return { totalTiles: 0, perCity: {}, activeCityId };
  }
}


// ─── Persistent Tracking Notification ──────────────────────────────────────────
// On Android, a visible notification makes the OS less aggressive about killing the
// PWA's background process. While this doesn't give us a true Android Foreground
// Service, it significantly improves the survival rate of watchPosition callbacks
// and setInterval heartbeats when the app is backgrounded.
//
// The notification is shown when the driver goes on_duty and removed when they go
// off_duty. It uses `requireInteraction: true` so it doesn't auto-dismiss, and a
// unique `tag: 'rxdeliver-tracking'` so it replaces itself on updates.
//
// IMPORTANT: This notification is LOCAL (not a push notification). It's triggered
// by the client page via postMessage to the service worker. No server involvement.

const TRACKING_TAG = 'rxdeliver-tracking';

async function showTrackingNotification(data = {}) {
  const status = data.status || 'on_duty';
  const driverName = data.driverName || 'Driver';
  const stopCount = data.stopCount;
  const nextStop = data.nextStop;

  let body = 'Location tracking active';
  if (data.paused) {
    body = 'GPS paused — app minimized. Open to resume tracking.';
  } else {
    if (stopCount != null) body = `${stopCount} stop${stopCount !== 1 ? 's' : ''} remaining`;
    if (nextStop) body += ` — Next: ${nextStop}`;
  }

  const options = {
    body,
    icon: ICON_192,
    badge: BADGE,
    tag: TRACKING_TAG,
    requireInteraction: true, // Persistent — won't auto-dismiss
    silent: true, // No sound — this is a status indicator, not an alert
    data: {
      url: '/',
      isTrackingNotification: true,
      status,
    },
  };

  // Add a "Go Off Duty" action button (Android Chrome supports max 2)
  if (data.canStopTracking) {
    options.actions = [{
      action: 'stop_tracking',
      title: 'Go Off Duty',
    }];
  }

  try {
    await self.registration.showNotification(`RxDeliver — ${status === 'on_duty' ? 'On Duty' : 'Tracking'}`, options);
    console.log('[TileSW] Tracking notification shown');
  } catch (err) {
    console.warn('[TileSW] Failed to show tracking notification:', err.message);
  }
}

async function updateTrackingNotification(data = {}) {
  // showNotification with the same tag replaces the existing notification
  await showTrackingNotification(data);
}

async function hideTrackingNotification() {
  try {
    const notifications = await self.registration.getNotifications({ tag: TRACKING_TAG });
    for (const n of notifications) {
      n.close();
    }
    console.log('[TileSW] Tracking notification hidden');
  } catch (err) {
    console.warn('[TileSW] Failed to hide tracking notification:', err.message);
  }
}

// Handle the "Go Off Duty" action button on the tracking notification
// (notificationclick for this action is handled in the main notificationclick listener above)

// ─── Web Push ─────────────────────────────────────────────────────────────────
// This is the SINGLE source of push handling for the PWA. The separate push-sw.js
// has been removed — having two SWs competing at the same scope caused Android
// Chrome to deliver background push events to whichever SW won the controller
// race (usually map-tile-sw.js since it registers first), but the push
// subscription might have been created on the OTHER SW's registration. When the
// app is backgrounded, the push event fires on the SW that owns the subscription
// — if that SW is not the controlling SW, showNotification() may silently fail
// or the event may not fire at all. Consolidating into one SW eliminates this
// race entirely.


// OWNER REPORT (Dec 19 2026): notifications were opening "wizardworxx.com"
// instead of rxdeliver.wizardworxx.com. The bare and www hosts still serve the
// app during the migration, so a browser that subscribed there keeps a worker
// whose scope is https://wizardworxx.com/ — and every click target below was
// built from that scope. Any target on a retired host is now re-homed onto the
// live app host, so even an already-installed old-origin worker lands the user
// on the right site the first time it updates.
const RETIRED_HOSTS = ['wizardworxx.com', 'www.wizardworxx.com'];
const APP_HOST = 'rxdeliver.wizardworxx.com';
function rehomeRetiredHost(href) {
  try {
    const u = new URL(href);
    if (RETIRED_HOSTS.includes(u.hostname)) {
      u.protocol = 'https:';
      u.hostname = APP_HOST;
      u.port = '';
      return u.href;
    }
  } catch (_) { /* leave it alone */ }
  return href;
}

// The server now sends ABSOLUTE urls on the live host. A worker that is NOT on the
// live host (the owner's preview boot) must keep the click on ITS OWN origin, or
// every notification would yank him off the preview he is testing and onto live.
// Only the app's own hosts are localised; an unrelated absolute url is untouched.
const APP_OWN_HOSTS = [APP_HOST, ...RETIRED_HOSTS,
  'preview--rx-deliver-2408a9d6.base44.app',
  'preview-sandbox--68570f3cd01bfa2d2408a9d6.base44.app'];
function localiseToScope(href) {
  try {
    const u = new URL(href);
    const scopeUrl = new URL(self.registration.scope);
    if (u.origin !== scopeUrl.origin && APP_OWN_HOSTS.includes(u.hostname) && APP_OWN_HOSTS.includes(scopeUrl.hostname)
        && !RETIRED_HOSTS.includes(scopeUrl.hostname)) {
      return scopeUrl.origin + u.pathname + u.search + u.hash;
    }
  } catch (_) { /* leave it alone */ }
  return href;
}

function resolvePwaUrl(targetUrl) {
  return rehomeRetiredHost(localiseToScope(resolvePwaUrlRaw(targetUrl)));
}

function resolvePwaUrlRaw(targetUrl) {
  const scope = self.registration.scope;
  if (!targetUrl || targetUrl === '/') {
    return scope;
  }
  if (targetUrl.startsWith('http://') || targetUrl.startsWith('https://')) {
    return targetUrl;
  }
  // BUG FIX: the old '/?' branch stripped BOTH the leading '/' AND the '?'
  // (via query.slice(1) when scope ends with '/', which is virtually always),
  // then concatenated with no separator at all — turning
  // '/?availability_request=X&openChat=Y' into
  // 'https://domain.com/availability_request=X&openChat=Y' (no '?'), which
  // the router then treated as a literal page PATH ("Page Not Found:
  // availability_request=X&openChat=Y") instead of a query string. Fixed by
  // always normalizing to base-without-trailing-slash + the original path,
  // which naturally preserves the '?' since we never strip it from targetUrl.
  const base = scope.endsWith('/') ? scope.slice(0, -1) : scope;
  if (targetUrl.startsWith('/')) {
    return `${base}${targetUrl}`;
  }
  return new URL(targetUrl, scope).href;
}

// ─── Push: update last_used_at on THIS device only ─────────────────────────────
// The server's sendPushNotification function no longer stamps last_used_at on
// every subscription (it would stamp all of the user's devices with the same
// time). Instead, each device's SW reads the updatePushLastUsed function URL
// from the push-config cache and calls it here, so only the subscription for
// THIS device gets its own timestamp reflecting when push arrived here.
const PUSH_CONFIG_CACHE = 'push-config';
const PUSH_CONFIG_KEY = 'push-config.js';

async function updatePushLastUsed() {
  try {
    const cache = await caches.open(PUSH_CONFIG_CACHE);
    const keyUrl = new URL(PUSH_CONFIG_KEY, self.registration.scope).href;
    const response = await cache.match(keyUrl);
    if (!response) return;
    const config = await response.json();
    if (!config?.functionUrl) return;
    const sub = await self.registration.pushManager.getSubscription();
    if (!sub) return;
    await fetch(config.functionUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint: sub.endpoint })
    });
  } catch (_) {}
}

// ─── Auth token bridge for background actions ─────────────────────────────────
// The SW has no access to localStorage. The app mirrors the Base44 access token
// into IndexedDB (rxdeliver_auth_bridge) so background notification actions can
// make authenticated API calls while the app is closed.
async function getBridgeToken() {
  try {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('rxdeliver_auth_bridge', 1);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const token = await new Promise((resolve, reject) => {
      const tx = db.transaction('tokens', 'readonly');
      const req = tx.objectStore('tokens').get('current');
      req.onsuccess = () => resolve(req.result?.token || null);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return token;
  } catch (_) {
    return null;
  }
}

// ─── Push config cache reader (shared by updatePushLastUsed + callBackendFunction) ─
async function getPushConfig() {
  try {
    const cache = await caches.open(PUSH_CONFIG_CACHE);
    const keyUrl = new URL(PUSH_CONFIG_KEY, self.registration.scope).href;
    const response = await cache.match(keyUrl);
    if (!response) return null;
    return await response.json();
  } catch (_) {
    return null;
  }
}

// ─── Backend API call helper ─────────────────────────────────────────────────
async function callBackendFunction(functionName, body) {
  try {
    const token = await getBridgeToken();
    if (!token) {
      console.warn('[SW] No auth token in bridge — cannot call backend function');
      return null;
    }
    // Read appId + serverUrl from the cached push-config (written by the client
    // via app-params, which resolves correctly on ANY domain — editor preview,
    // custom preview subdomain, or the production custom domain). We deliberately
    // do NOT try to parse these out of self.registration.scope — that only works
    // for the `/apps/{appId}/...` editor URL shape and silently fails (no `/apps/`
    // segment at all) on custom domains like wizardworxx.com or
    // preview--rx-deliver-2408a9d6.base44.app, which is why action-button backend
    // calls (mark_read, acknowledge, reply, update_now, availability_yes/no) were
    // previously silent no-ops on those domains.
    const config = await getPushConfig();
    let apiUrl = null;
    if (config?.serverUrl && config?.appId) {
      apiUrl = `${config.serverUrl}/api/apps/${config.appId}/functions/${functionName}`;
    } else {
      // Fallback: try the old scope-parsing approach in case the cache hasn't
      // been populated yet (e.g. very first push before any page load wrote it).
      const scope = self.registration.scope;
      const scopeUrl = new URL(scope);
      const pathParts = scopeUrl.pathname.split('/').filter(Boolean);
      let appId = null;
      for (let i = 0; i < pathParts.length - 1; i++) {
        if (pathParts[i] === 'apps') { appId = pathParts[i + 1]; break; }
      }
      if (!appId) {
        console.warn('[SW] callBackendFunction: no push-config cached and no /apps/{appId}/ in scope — cannot resolve API URL');
        return null;
      }
      apiUrl = `${scopeUrl.origin}/api/apps/${appId}/functions/${functionName}`;
    }
    const resp = await fetch(apiUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`
      },
      body: JSON.stringify(body)
    });
    if (!resp.ok) {
      console.warn('[SW] callBackendFunction: non-OK response', functionName, resp.status);
    }
    return resp.ok;
  } catch (e) {
    console.warn('[SW] Backend function call failed:', e?.message || e);
    return false;
  }
}

self.addEventListener('push', (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch (_) {
    payload = { body: event.data ? event.data.text() : '' };
  }

  const title = payload.title || 'RxDeliver';
  const options = {
    body: payload.body || '',
    icon: payload.icon || ICON_192,
    badge: BADGE,
    tag: payload.tag || undefined,
    renotify: !!payload.tag,
    requireInteraction: payload.requireInteraction != null ? !!payload.requireInteraction : true,
    data: {
      url: payload.url || '/',
      tag: payload.tag || undefined,
      requireInteraction: payload.requireInteraction != null ? !!payload.requireInteraction : true,
      ...payload.data
    }
  };

  // Add action buttons if the payload includes them.
  // Chrome on Android supports max 2 action buttons on persistent notifications.
  if (payload.actions && Array.isArray(payload.actions)) {
    options.actions = payload.actions.slice(0, 2).map(a => ({
      action: a.action,
      title: a.title,
      icon: a.icon || undefined
    }));
    // Store action metadata in data for the click handler
    options.data._actions = payload.actions.slice(0, 2);
  }

  event.waitUntil(Promise.all([
    self.registration.showNotification(title, options),
    updatePushLastUsed(),
    // IN-APP PRECEDENCE (owner request Dec 22 2026): tell every open window that
    // this push was actually displayed, so the matching in-app pop-up can stay
    // silent. Without this report the pop-up has no way to know a push landed
    // and would draw on top of the notification the driver already has.
    announcePushToClients({
      messageId: (payload.data && payload.data.message_id) || null,
      tag: payload.tag || null,
      body: payload.body || ''
    })
  ]));
});

/** Post "a push was displayed" to every open window of this app. */
async function announcePushToClients(info) {
  try {
    const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of list) {
      try { client.postMessage({ type: 'rx-push-shown', ...info }); } catch (_) { /* gone */ }
    }
  } catch (_) { /* no clients, nothing to suppress */ }
}



self.addEventListener('notificationclick', (event) => {
  const action = event.action; // '' when the notification body is clicked (not a button)

  // ─── Action button clicks ─────────────────────────────────────────────────
  // ─── Tracking notification "Go Off Duty" action ─────────────────────────────
  if (action === 'stop_tracking') {
    event.notification.close();
    // Post message to any open client to trigger the off-duty transition
    event.waitUntil((async () => {
      const clientList = await clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of clientList) {
        if (client.url.startsWith(self.registration.scope)) {
          client.postMessage({ type: 'stop_tracking_from_notification' });
          if ('focus' in client) client.focus();
        }
      }
    })());
    return;
  }

  // Don't close the notification on body click if it's the tracking indicator
  if (event.notification.data?.isTrackingNotification && !action) {
    // Just focus the app — don't close the notification
    event.waitUntil(
      clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
        for (const client of clientList) {
          if (client.url.startsWith(self.registration.scope) && 'focus' in client) {
            return client.focus();
          }
        }
        if (clients.openWindow) return clients.openWindow('/');
      })
    );
    return;
  }

  // ─── Auto break / off-duty answers (owner spec Nov 6 2026) ────────────────
  // Pure client-side: the detector owns the state machine, so just hand the
  // answer back to any open window and focus nothing (the driver tapped a button,
  // they don't want the app yanked open).
  if (action === 'auto_idle_yes' || action === 'auto_idle_no') {
    event.notification.close();
    event.waitUntil((async () => {
      const clientList = await clients.matchAll({ type: 'window', includeUncontrolled: true });
      const data = event.notification.data || {};
      for (const client of clientList) {
        if (client.url.startsWith(self.registration.scope)) {
          client.postMessage({
            type: 'notification_action',
            action,
            auto_idle_kind: data.auto_idle_kind,
            request_id: data.request_id,
          });
        }
      }
    })());
    return;
  }

  // ─── Payroll confirm / finalize from the push (owner spec Dec 1 2026) ─────
  // confirm_payroll confirms the driver's own payroll straight from the button;
  // finalize_payroll opens the payroll page with the finalize flow armed (the
  // admin still confirms in the dialog — a push never finalizes by itself).
  if (action === 'confirm_payroll' || action === 'finalize_payroll') {
    event.notification.close();
    const notifData = event.notification.data || {};
    event.waitUntil((async () => {
      if (action === 'finalize_payroll') {
        const fullUrl = resolvePwaUrl(notifData.url || '/DriverPayroll?finalize=1');
        const list = await clients.matchAll({ type: 'window', includeUncontrolled: true });
        for (const client of list) {
          if (client.url.startsWith(self.registration.scope) && 'focus' in client) {
            if ('navigate' in client) client.navigate(fullUrl).catch(() => {});
            return client.focus();
          }
        }
        if (clients.openWindow) return clients.openWindow(fullUrl);
        return;
      }

      const ok = await callBackendFunction('handleNotificationAction', {
        action: 'confirm_payroll',
        payroll_id: notifData.payroll_id
      });
      const periodEnd = notifData.period_end || '';
      await self.registration.showNotification(
        ok ? 'Payroll confirmed' : 'Could not confirm payroll',
        {
          body: ok
            ? `Thanks. Your payroll${periodEnd ? ` for the period ending ${periodEnd}` : ''} is confirmed.`
            : 'Open RxDeliver and confirm from the payroll page.',
          icon: ICON_192,
          badge: BADGE,
          tag: 'payroll-confirm-result',
          data: { url: '/DriverPayroll' }
        }
      ).catch(() => {});
      const list = await clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of list) {
        if (client.url.startsWith(self.registration.scope)) {
          client.postMessage({ type: 'notification_action', action, result: ok, payroll_id: notifData.payroll_id });
        }
      }
    })());
    return;
  }

  if (action === 'mark_read' || action === 'acknowledge' || action === 'reply' || action === 'update_now' || action === 'availability_yes' || action === 'availability_no') {
    event.notification.close();

    const notifData = event.notification.data || {};
    event.waitUntil((async () => {
      let result = false;

      // mark_read + acknowledge + update_now(message_id) hit the backend
      // handleNotificationAction; reply is pure client-side navigation.
      if (action === 'mark_read' && notifData.message_id) {
        result = await callBackendFunction('handleNotificationAction', {
          action: 'mark_read',
          message_id: notifData.message_id
        });
      } else if (action === 'acknowledge' && notifData.delivery_ids) {
        result = await callBackendFunction('handleNotificationAction', {
          action: 'acknowledge',
          delivery_ids: notifData.delivery_ids
        });
      } else if (action === 'update_now' && notifData.message_id) {
        // Mark the update broadcast message as read, then reload client-side
        result = await callBackendFunction('handleNotificationAction', {
          action: 'mark_read',
          message_id: notifData.message_id
        });
      } else if ((action === 'availability_yes' || action === 'availability_no') && notifData.request_id) {
        // Driver responds to availability request
        result = await callBackendFunction('driverAvailabilityManager', {
          action: 'driver_response',
          request_id: notifData.request_id,
          response: action === 'availability_yes' ? 'yes' : 'no'
        });
      }

      // Post a message to any open client so the UI can update in real-time
      const clientList = await clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of clientList) {
        if (client.url.startsWith(self.registration.scope)) {
          client.postMessage({
            type: 'notification_action',
            action,
            result,
            message_id: notifData.message_id,
            delivery_ids: notifData.delivery_ids,
            reply_to: notifData.reply_to,
            reply_to_name: notifData.reply_to_name,
            request_id: notifData.request_id,
            availability_response: action === 'availability_yes' ? 'yes' : (action === 'availability_no' ? 'no' : undefined)
          });
        }
      }

      // reply + update_now focus/navigate the app so the user lands on the
      // right screen (conversation / reload) even when the app was closed.
      // availability_yes/no are intentionally silent — the driver just wants
      // to submit their response without the app popping open or reloading.
      if (action === 'reply' || action === 'update_now') {
        let rawUrl = notifData.url || '/';
        if (action === 'reply' && notifData.reply_to) {
          const sep = rawUrl.includes('?') ? '&' : '?';
          rawUrl = rawUrl + sep + 'openChat=' + encodeURIComponent(notifData.reply_to) +
            (notifData.reply_to_name ? '&openChatName=' + encodeURIComponent(notifData.reply_to_name) : '');
        }
        const fullUrl = resolvePwaUrl(rawUrl);
        const clientsList = await clients.matchAll({ type: 'window', includeUncontrolled: true });
        for (const client of clientsList) {
          if (client.url.startsWith(self.registration.scope) && 'focus' in client) {
            if ('navigate' in client) client.navigate(fullUrl).catch(() => {});
            return client.focus();
          }
        }
        if (clients.openWindow) return clients.openWindow(fullUrl);
      }
    })());
    return;
  }

  // ─── Default: body click — open/focus the app ──────────────────────────────
  event.notification.close();
  const rawUrl = event.notification.data?.url || '/';
  const fullUrl = resolvePwaUrl(rawUrl);

  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if (client.url === fullUrl && 'focus' in client) {
          return client.focus();
        }
      }
      for (const client of clientList) {
        if (client.url.startsWith(self.registration.scope) && 'focus' in client) {
          if ('navigate' in client) {
            client.navigate(fullUrl).catch(() => {});
          }
          return client.focus();
        }
      }
      if (clients.openWindow) {
        return clients.openWindow(fullUrl);
      }
    })
  );
});
