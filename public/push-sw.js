// OWNER SPEC (Dec 22 2026): one app icon everywhere. Same-origin bundle copies of the
// transparent globe mark, so notifications show the same icon and still work offline.
const ICON_192 = '/icons/icon-192-v2.png';
const ICON_512 = '/icons/icon-512-v2.png';
// OWNER REPORT (Dec 22 2026): the status-bar mini icon was 'a white box with a black
// border and a black itty bitty image of our app icon'. Chrome draws that slot as a
// MONOCHROME mask of the badge, and the badge used to be the full colour app icon whose
// mark only fills 49% of its canvas - so the mark came out tiny inside Chrome's chip.
// OWNER REPORT (Dec 22 2026, later the same day): the interim hand-drawn badge ('cross
// inside of a circle') did not read as this app - "I would prefer it to be the actual app
// icon even if it's in black and white". notify-badge-v2.png is the app mark itself as a
// single-colour stencil (globe with widened meridians, swoosh, RxDeliver wordmark),
// filling the canvas edge to edge: no border, no padding, no box. Same file as the APK.
const BADGE = '/icons/notify-badge-v2.png';

/**
 * Resolve a notification URL relative to the service worker's scope (the PWA root),
 * NOT the origin root. On Base44 preview, the SW scope is something like:
 *   https://app.base44.com/preview/<app-id>/
 * If we call clients.openWindow('/'), it resolves to https://app.base44.com/ (the
 * editor landing page), which opens Chrome — not the installed PWA. By resolving
 * against self.registration.scope, we ensure the URL stays within the PWA's manifest
 * scope, so Android opens the installed PWA in standalone mode.
 */
function resolvePwaUrl(targetUrl) {
  const scope = self.registration.scope; // e.g. https://app.base44.com/preview/<app-id>/
  if (!targetUrl || targetUrl === '/') {
    return scope;
  }
  // Full URL — use as-is
  if (targetUrl.startsWith('http://') || targetUrl.startsWith('https://')) {
    return targetUrl;
  }
  // Query-string-only URLs like "/?openChat=..." — we need to preserve the query
  // but anchor it to the PWA scope instead of the origin root.
  if (targetUrl.startsWith('/?')) {
    const query = targetUrl.slice(1); // "?openChat=..."
    return scope + (scope.endsWith('/') ? query.slice(1) : query);
  }
  // Absolute path like "/chat/123" — strip leading / and append to scope
  if (targetUrl.startsWith('/')) {
    return scope + (scope.endsWith('/') ? targetUrl.slice(1) : targetUrl);
  }
  // Relative path — resolve against scope
  return new URL(targetUrl, scope).href;
}

// Pushes older than this are dropped on arrival. FCM queues messages for
// offline devices and delivers the ENTIRE backlog the moment the device
// reconnects (laptop powered on in the morning) — hours-old notifications the
// user already saw and cleared on their phone flood the desktop. The backend
// stamps every push with `timestamp`; if it is older than the cutoff, another
// device already handled it and we skip showing it entirely. Pushes without a
// timestamp (pre-upgrade) always show.
const STALE_PUSH_MS = 10 * 60 * 1000; // 10 minutes

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { title: 'RxDeliver', body: event.data ? event.data.text() : '' };
  }

  // STALE-PUSH GATE — queued-while-offline backlog suppression
  const sentAt = Number(data.timestamp);
  if (Number.isFinite(sentAt) && sentAt > 0 && (Date.now() - sentAt) > STALE_PUSH_MS) {
    console.log('[push-sw] dropping stale push (sent ' + Math.round((Date.now() - sentAt) / 60000) + ' min ago):', data.title);
    event.waitUntil(Promise.resolve());
    return;
  }

  const title = data.title || 'RxDeliver';
  const options = {
    body: data.body || '',
    icon: ICON_192,
    badge: BADGE,
    image: data.image || undefined,
    data: { url: data.url || '/', tag: data.tag || 'rxdeliver', requireInteraction: !!data.requireInteraction },
    // Default tag collapses RxDeliver pushes into the newest one instead of
    // stacking a wall of notifications (backlog or busy periods).
    tag: data.tag || 'rxdeliver',
    // renotify:false — a replacement for the same tag must never re-alert. TalkBack
    // was reading every replacement aloud while the shade still showed one card
    // (owner report Dec 1 2026).
    renotify: false,
    requireInteraction: !!data.requireInteraction,
  };

  // OWNER REQUEST Nov 17 2026: a published build must reach minimized and
  // backgrounded web clients without waiting for someone to tap anything.
  // A suspended page cannot run its own timers, but Chrome/Edge allow the
  // service worker to navigate its own window clients from a push event, which
  // reloads that client onto the new bundle. iOS ignores this silently — there
  // the notification stays and the tap path below applies the update.
  const shouldAutoApply = data.type === 'update_available' || data.autoApply === true;
  const autoApply = shouldAutoApply
    ? (async () => {
        try {
          const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
          await Promise.all(all.map(async (client) => {
            if (!('navigate' in client)) return;
            try {
              await client.navigate(resolvePwaUrl('/?rx_auto_update=' + Date.now()));
              await client.focus().catch(() => {});
            } catch (_) { /* ignore — notification tap still applies it */ }
          }));
        } catch (_) { /* ignore */ }
      })()
    : Promise.resolve();

  event.waitUntil(Promise.all([self.registration.showNotification(title, options), autoApply]));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const rawUrl = event.notification.data?.url || '/';
  const fullUrl = resolvePwaUrl(rawUrl);

  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      // 1. Try exact URL match
      for (const client of clientList) {
        if (client.url === fullUrl && 'focus' in client) {
          return client.focus();
        }
      }
      // 2. Try any client within the SW scope (the PWA window) — navigate it to the target
      for (const client of clientList) {
        if (client.url.startsWith(self.registration.scope) && 'focus' in client) {
          if ('navigate' in client) {
            client.navigate(fullUrl).catch(() => {});
          }
          return client.focus();
        }
      }
      // 3. No existing PWA window — open a new one at the scope-resolved URL.
      //    Because the URL is within the manifest scope, Android opens the installed
      //    PWA in standalone mode, not Chrome.
      if (clients.openWindow) {
        return clients.openWindow(fullUrl);
      }
    })
  );
});
