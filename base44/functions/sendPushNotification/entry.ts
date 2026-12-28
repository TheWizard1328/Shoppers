import { createClientFromRequest } from 'npm:@base44/sdk@0.8.31';
import webpush from 'npm:web-push@3.6.7';

// OWNER REPORT (Dec 19 2026): pushes were opening "wizardworxx.com" instead of
// rxdeliver.wizardworxx.com. A relative url ('/', '/DriverPayroll') is resolved by
// the RECEIVING browser against whatever origin its push subscription was created
// on, so a desktop Chrome that subscribed back on the bare wizardworxx.com keeps
// opening that host forever. Every click target is now pinned to the app's real
// host here, server side, so the destination no longer depends on the device.
const APP_ORIGIN = 'https://rxdeliver.wizardworxx.com';
function absUrl(u: any): string {
  const raw = String(u == null || u === '' ? '/' : u).trim();
  if (/^https?:\/\//i.test(raw)) {
    // An absolute link to the retired bare / www host is re-homed; any other
    // absolute link (preview, external) is left exactly as given.
    try {
      const parsed = new URL(raw);
      if (parsed.hostname === 'wizardworxx.com' || parsed.hostname === 'www.wizardworxx.com') {
        return APP_ORIGIN + parsed.pathname + parsed.search + parsed.hash;
      }
    } catch (_) { /* fall through */ }
    return raw;
  }
  return APP_ORIGIN + (raw.startsWith('/') ? raw : '/' + raw);
}


// ── FCM HTTP v1 API — OAuth2 access token via service account JWT ──────
// Google deprecated the legacy FCM server-key API (June 2024). The v1 API
// requires a short-lived OAuth2 access token, obtained by signing a JWT
// with the service account's private key (RS256) and exchanging it at
// Google's token endpoint. Token is cached in-memory for ~50 minutes
// (tokens are valid 1hr) to avoid re-signing on every request within the
// same function instance.
let _cachedFcmToken: { token: string; expiresAt: number } | null = null;

function base64UrlEncode(input: ArrayBuffer | string): string {
  let bytes: Uint8Array;
  if (typeof input === 'string') {
    bytes = new TextEncoder().encode(input);
  } else {
    bytes = new Uint8Array(input);
  }
  let str = '';
  for (const b of bytes) str += String.fromCharCode(b);
  return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function pemToArrayBuffer(pem: string): ArrayBuffer {
  const b64 = pem
    .replace(/-----BEGIN PRIVATE KEY-----/, '')
    .replace(/-----END PRIVATE KEY-----/, '')
    .replace(/\s+/g, '');
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

async function getFcmAccessToken(serviceAccountJson: string): Promise<string | null> {
  const now = Math.floor(Date.now() / 1000);

  // Return cached token if still valid (with 60s buffer)
  if (_cachedFcmToken && _cachedFcmToken.expiresAt - 60 > now) {
    return _cachedFcmToken.token;
  }

  let creds;
  try {
    creds = JSON.parse(serviceAccountJson);
  } catch {
    console.error('[sendPush] FCM_SERVICE_ACCOUNT_JSON is not valid JSON');
    return null;
  }

  const { client_email, private_key } = creds;
  if (!client_email || !private_key) {
    console.error('[sendPush] Service account JSON missing client_email or private_key');
    return null;
  }

  const header = { alg: 'RS256', typ: 'JWT' };
  const claimSet = {
    iss: client_email,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token',
    exp: now + 3600,
    iat: now,
  };

  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedClaimSet = base64UrlEncode(JSON.stringify(claimSet));
  const signingInput = `${encodedHeader}.${encodedClaimSet}`;

  const keyData = pemToArrayBuffer(private_key);
  const cryptoKey = await crypto.subtle.importKey(
    'pkcs8',
    keyData,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );

  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    cryptoKey,
    new TextEncoder().encode(signingInput)
  );

  const jwt = `${signingInput}.${base64UrlEncode(signature)}`;

  const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
    }),
  });

  if (!tokenResponse.ok) {
    const errText = await tokenResponse.text();
    console.error('[sendPush] FCM token exchange failed:', tokenResponse.status, errText);
    return null;
  }

  const tokenData = await tokenResponse.json();
  _cachedFcmToken = { token: tokenData.access_token, expiresAt: now + (tokenData.expires_in || 3600) };
  return tokenData.access_token;
}

// ── APNs (native iOS) ──────────────────────────────────────────────────────
// The iOS build carries no Firebase SDK, so its subscription endpoint is the raw
// APNs device token ("apns://<hex>"). Sending needs an Apple push key: the .p8
// contents plus its key id and the team id, all held as function secrets.
// Nothing here runs until those secrets exist, and a failure only ever costs the
// iOS card - every other platform keeps sending.
const APNS_TOPIC = 'com.rxdeliver.driver';

// Bumped on every behaviour change so a stale deployment instance is provable.
const PUSH_FN_VERSION = 'w490-apns-actions';
let apnsJwtCache = { jwt: '', at: 0, keyId: '' };

function b64urlBytes(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlJson(obj: any): string {
  return b64urlBytes(new TextEncoder().encode(JSON.stringify(obj)));
}
function pemToDer(pem: string): Uint8Array {
  // OWNER REPORT Dec 21 2026: Test Push listed the iPhone as "apns request failed"
  // while a direct send from outside the app was ACCEPTED by Apple (HTTP 200 on
  // api.push.apple.com for the very same token, key and topic), so the device and
  // the key are fine and the failure is in this function. The old parser only
  // stripped the BEGIN/END lines and whitespace: a .p8 pasted into a dashboard
  // field usually arrives with LITERAL backslash-n escapes or wrapped in quotes,
  // and atob() throws InvalidCharacterError on either, which surfaced as the
  // generic "apns_request_failed". The body is now rebuilt from the base64
  // characters only, so proper PEM, escaped PEM, quoted PEM, CRLF and headerless
  // base64 all parse to the same DER.
  let s = String(pem || '');
  s = s.replace(/\\r/g, '').replace(/\\n/g, '\n');
  s = s.trim().replace(/^["']/, '').replace(/["']$/, '');
  // ORDER MATTERS: the marker lines must go BEFORE the base64 filter, because
  // "BEGIN"/"END" are letters and the filter would otherwise glue them into the
  // key body ("...BEGINPRIVATEKEY...") and hand crypto.subtle a corrupt DER.
  // Checked against openssl pkey -outform DER for this key: 150 bytes starting
  // 3081930201003013, identical for proper PEM, escaped-newline PEM and quoted
  // PEM once the markers are removed first.
  const body = s
    .replace(/-----BEGIN[^-]+-----/g, '')
    .replace(/-----END[^-]+-----/g, '')
    .replace(/[^A-Za-z0-9+/=]/g, '');
  if (!body) throw new Error('APNS_KEY_P8 is empty after stripping non-base64 characters');
  const raw = atob(body);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

async function getApnsJwt(p8: string, keyId: string, teamId: string): Promise<string> {
  const now = Date.now();
  if (apnsJwtCache.jwt && apnsJwtCache.keyId === keyId && now - apnsJwtCache.at < 40 * 60 * 1000) {
    return apnsJwtCache.jwt;
  }
  const signingInput = `${b64urlJson({ alg: 'ES256', kid: keyId })}.${b64urlJson({ iss: teamId, iat: Math.floor(now / 1000) })}`;
  const key = await crypto.subtle.importKey(
    'pkcs8',
    pemToDer(p8),
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    key,
    new TextEncoder().encode(signingInput),
  );
  const jwt = `${signingInput}.${b64urlBytes(new Uint8Array(sig))}`;
  apnsJwtCache = { jwt, at: now, keyId };
  return jwt;
}

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    const { user_id, title, body, url, tag, requireInteraction, force, actions, data, channel, exclude_device, live_path_only } = await req.json();
    if (!user_id || !title || !body) return Response.json({ error: 'user_id, title, and body are required' }, { status: 400 });

    const vapidPublicKey = Deno.env.get('VAPID_PUBLIC_KEY');
    const vapidPrivateKey = Deno.env.get('VAPID_PRIVATE_KEY');
    const vapidSubject = Deno.env.get('VAPID_SUBJECT');

    // FCM v1 config
    const fcmServiceAccountJson = Deno.env.get('FCM_SERVICE_ACCOUNT_JSON');
    const fcmProjectId = (() => {
      try {
        return fcmServiceAccountJson ? JSON.parse(fcmServiceAccountJson).project_id : null;
      } catch {
        return null;
      }
    })();

    console.log('[sendPush] === FCM DIAGNOSTIC ===');
    console.log('[sendPush] FCM_SERVICE_ACCOUNT_JSON set:', !!fcmServiceAccountJson);
    console.log('[sendPush] FCM_SERVICE_ACCOUNT_JSON length:', fcmServiceAccountJson?.length || 0);
    console.log('[sendPush] FCM project_id:', fcmProjectId);
    console.log('[sendPush] user_id:', user_id);

    let deviceProfiles = {};
    let hasAnyExplicitFalse = false;
    if (!force) {
      const userSettingsRecords = await base44.asServiceRole.entities.UserSettings.filter({ user_id }).catch(() => []);
      deviceProfiles = userSettingsRecords?.[0]?.device_settings_profiles || {};
      hasAnyExplicitFalse = Object.values(deviceProfiles).some(
        (p: any) => p?.notifications_enabled === false
      );
    }

    // OPTIONAL DEVICE EXCLUSION (owner request Nov 14 2026): the device that
    // RAISED an emergency alert must not also receive its own fan-out push.
    const _allSubs = await base44.asServiceRole.entities.PushSubscription.filter({ user_id });
    let subscriptions = exclude_device
      ? (_allSubs || []).filter((s: any) => s.device_identifier !== exclude_device)
      : _allSubs;

    // LIVE-PATH ONLY (owner report Dec 28 2026): a published-build announcement is
    // only meaningful to a device running the live app. It was pushing to EVERY
    // subscription, including the owner's laptop sitting on the preview path, so he
    // kept getting "update available" for a build he was not running. A subscription
    // records app_host when it registers; anything on a preview/base44 host is
    // skipped. Subscriptions with no app_host (registered before this existed) are
    // treated as live so a real driver is never missed.
    if (live_path_only) {
      const _isPreviewHost = (h: any) => {
        const host = String(h || '').toLowerCase();
        if (!host) return false;
        return host.startsWith('preview--') || host.startsWith('preview-sandbox--') ||
          host.includes('base44.app') || host.startsWith('localhost') || host.startsWith('127.0.0.1');
      };
      const _before = subscriptions?.length || 0;
      subscriptions = (subscriptions || []).filter((s: any) => !_isPreviewHost(s.app_host));
      const _skipped = _before - (subscriptions?.length || 0);
      if (_skipped > 0) console.log('[sendPush] live_path_only skipped', _skipped, 'preview subscription(s)');
      if (!subscriptions || subscriptions.length === 0) {
        return Response.json({ sent: 0, skipped_preview: _skipped, message: 'No live-path push subscriptions for this user' });
      }
    }
    console.log('[sendPush] total subscriptions:', subscriptions?.length || 0);
    console.log('[sendPush] FCM subscriptions:', subscriptions?.filter(s => s.endpoint?.startsWith('fcm://')).length || 0);
    console.log('[sendPush] Web Push subscriptions:', subscriptions?.filter(s => !s.endpoint?.startsWith('fcm://')).length || 0);
    if (!subscriptions || subscriptions.length === 0) return Response.json({ sent: 0, message: 'No push subscriptions for this user' });

    // STALE-PUSH GATE: every push carries its send time. The web push-sw.js drops
    // notifications older than 10 minutes — when an offline device (laptop) comes
    // back online, FCM delivers the whole queued backlog at once; other devices
    // already showed/cleared those, so the device must not re-flood. The default
    // tag also makes same-age pushes collapse to the newest one on screen.
    // HANDLER-SCOPE flag. The per-subscription callback had its own copy, and the
    // summary line below referenced that inner name, so EVERY invocation threw
    // "actionsPresent is not defined" AFTER the sends had already gone out: the client
    // saw HTTP 500 (owner's log 07:54:30 "[deliveryMessaging] Push notification
    // failed: Request failed with status code 500") even though Apple and FCM had
    // accepted the push. Declared once here, used by both the callback and the summary.
    const actionsPresent = Array.isArray(actions) && actions.length > 0;
    const notifData = { title, body, url: absUrl(url), tag: tag || 'rxdeliver', timestamp: Date.now(), requireInteraction: !!requireInteraction };
    if (actions) notifData.actions = actions;
    if (data) notifData.data = data;
    if (channel) notifData.channel = channel;

    // Pre-fetch FCM access token ONCE if we have any FCM subscriptions
    const hasFcmSub = subscriptions.some((s: any) => s.endpoint?.startsWith('fcm://'));
    // APNs (iOS) secrets — optional; without them only iOS is affected.
    const apnsKeyP8 = Deno.env.get('APNS_KEY_P8') || '';
    const apnsKeyId = Deno.env.get('APNS_KEY_ID') || '';
    const apnsTeamId = Deno.env.get('APNS_TEAM_ID') || '';
    const hasApnsSub = subscriptions.some((s: any) => s.endpoint?.startsWith('apns://'));
    // APNs DIAGNOSTIC (owner set the secrets Dec 21 2026): one line per send so
    // "the key is in Secrets" can be proven from the function log instead of
    // assumed, and a missing keyId/teamId shows up as a failed send with a reason.
    console.log('[sendPush] APNs key set:', !!apnsKeyP8, '| keyId:', apnsKeyId || '(none)', '| teamId:', apnsTeamId || '(none)', '| apns subscriptions:', subscriptions.filter((s: any) => s.endpoint?.startsWith('apns://')).length);
    let fcmAccessToken: string | null = null;
    if (hasFcmSub && fcmServiceAccountJson && fcmProjectId) {
      fcmAccessToken = await getFcmAccessToken(fcmServiceAccountJson);
      console.log('[sendPush] FCM access token acquired:', !!fcmAccessToken);
    } else {
      console.log('[sendPush] FCM access token NOT acquired — hasFcmSub:', hasFcmSub, 'jsonSet:', !!fcmServiceAccountJson, 'projectId:', fcmProjectId);
    }

    let sent = 0, removed = 0, skipped = 0, fcmSent = 0, webSent = 0;
    const errors = [];
    // PER-DEVICE RESULT (owner report Dec 20 2026: "only my tablet is receiving
    // the push notifications for the user just signed in messages"). The summary
    // counts alone cannot answer WHICH device took the push, so every send now
    // records one row per subscription. This is what the Settings "Send test
    // push" button prints, so a phone that is silent can be proven to be either
    // not reached by FCM (a row with an error) or reached and then hidden by the
    // OS (a row with ok:true and still no card on screen).
    const devices: any[] = [];
    const deviceLabelFor = (sub: any) => String(sub?.device_identifier || sub?.user_agent || 'unknown').slice(0, 60);

    // DURABLE APNs TRACE (owner report Dec 21 2026: "a test push works but not the
    // stop added pushes, or the in app messages"). The function log endpoint only
    // returns the last ~40 lines, so a real event can scroll out of view before it
    // can be read, and Test Push and a stop push look identical there. Every send
    // now writes ONE RemoteLogEntry row with the per-transport outcome, so the
    // question "did this event reach the function at all, and what did Apple say"
    // is answered from the database instead of guessed.
    const tracePush = async (level: string, message: string, sub: any, extra: any = {}) => {
      try {
        await base44.asServiceRole.entities.RemoteLogEntry.create({
          level,
          message: String(message).slice(0, 900),
          event_type: 'APNS_SEND',
          timestamp: new Date().toISOString(),
          user_id: sub?.user_id,
          user_name: sub?.user_name,
          device_identifier: sub?.device_identifier,
          device_type: sub?.endpoint?.startsWith('apns://') ? 'ios' : 'other',
          os: sub?.endpoint?.startsWith('apns://') ? 'ios' : 'other',
          page: 'sendPushNotification',
          metadata: extra,
        });
      } catch { /* tracing must never break a send */ }
    };

    // allSettled, not all: with Promise.all one rejecting device rejected the whole
    // response, so the client got a 500 and any device still in flight (the iPhone
    // APNs send among them) could be abandoned. Each subscription now settles
    // independently and a rejection is recorded as that device's failure.
    const settled = await Promise.allSettled(subscriptions.map(async (sub) => {
      const isFCM = sub.endpoint?.startsWith('fcm://');

      // FCM (APK) subscriptions ALWAYS receive pushes — device profile
      // filtering only applies to web push subscriptions. This ensures
      // WEB-to-APK notifications always go through regardless of any
      // stale device settings profiles from other devices.
      const isApns = sub.endpoint?.startsWith('apns://');
      if (!force && !isFCM && !isApns) {
        let deviceEnabled = true;
        if (sub.device_identifier && deviceProfiles[sub.device_identifier]) {
          deviceEnabled = deviceProfiles[sub.device_identifier].notifications_enabled ?? true;
        } else if (hasAnyExplicitFalse) {
          deviceEnabled = false;
        }
        if (!deviceEnabled) { skipped++; devices.push({ device: deviceLabelFor(sub), kind: 'web', ok: false, reason: 'disabled_on_device' }); return; }
      }

      if (isFCM) {
        const fcmToken = sub.endpoint.replace('fcm://', '');
        console.log('[sendPush] FCM send attempt — token prefix:', fcmToken?.substring(0, 20), 'hasAccessToken:', !!fcmAccessToken, 'projectId:', fcmProjectId);
        if (!fcmToken) { skipped++; devices.push({ device: deviceLabelFor(sub), kind: 'fcm', ok: false, reason: 'empty_token' }); console.log('[sendPush] FCM skipped: empty token'); return; }
        if (!fcmAccessToken || !fcmProjectId) {
          errors.push({ endpoint: sub.endpoint, error: 'FCM_SERVICE_ACCOUNT_JSON not configured or token exchange failed' });
          devices.push({ device: deviceLabelFor(sub), kind: 'fcm', ok: false, reason: 'no_fcm_access_token' });
          console.log('[sendPush] FCM FAILED: no access token or project ID');
          return;
        }
        try {
          // ── Non-interactive FCM messages carry a `notification` payload
          // (title + body) so the OS itself displays them even with the app
          // fully killed. INTERACTIVE sends (with action buttons — driver
          // availability requests) go DATA-ONLY instead: Android never draws
          // action buttons on OS-displayed FCM notifications, so a
          // `notification` payload made the Acknowledge/Unavailable options
          // disappear in every background state (the "push is missing the 2
          // options" bug, Oct 1 2026). Data-only messages reach the app's JS
          // layer whenever the process is alive (foreground OR backgrounded),
          // and the nativePushNotifications listener re-displays them as a
          // LocalNotification WITH the registered action-type buttons.
          // Trade-off: with the app fully killed the data-only message draws
          // nothing; the driver still gets the request via the in-app
          // DriverAvailabilityPrompt on the next app open and via chat.
          const isInteractive = Array.isArray(actions) && actions.length > 0;

          const fcmDataPayload = Object.fromEntries(
            Object.entries({
              url: absUrl(url),
              ...(data || {}),
              ...(channel ? { channel } : {}),
              timestamp: String(Date.now()),
              ...(isInteractive ? { title, body, actions: JSON.stringify(actions), __interactive: 'true' } : {}),
            }).map(([k, v]) => [k, String(v)])
          );

          const fcmMessage: any = {
            token: fcmToken,
            data: fcmDataPayload,
            android: { priority: 'high' },
          };

          // Notification payload (title/body) + the android.notification
          // style stub (tag/channel/icon/color) are ONLY attached together,
          // for non-interactive sends — it lets the OS display the message
          // when the app process is dead. For interactive sends everything
          // notification-shaped is deliberately OMITTED (true data-only):
          // an OS-drawn notification can never carry the Acknowledge/
          // Unavailable action buttons (the "push is missing the 2 options"
          // bug, Oct 1 2026) — AND it draws a card regardless of whether
          // android.notification carries a title/body.
          //
          // BLANK-PUSH BUG (Oct 5 2026, owner report "no text, just
          // timestamp and the app logo"): android.notification was
          // previously set UNCONDITIONALLY (icon/color/tag/channel_id, no
          // title/body) even for interactive sends. FCM/Android treats ANY
          // android.notification object as "this is a displayable
          // notification" and auto-draws a system tray card for it — with
          // nothing in the title/body fields since none were given. That
          // card showed up independently of (and sometimes instead of) the
          // JS-built LocalNotification, especially while the WebView was
          // backgrounded and slow to run the pushNotificationReceived
          // listener. Interactive sends must carry NO android.notification
          // key at all so Android never auto-displays anything — the JS
          // listener (nativePushNotifications.js) is the ONLY place that
          // creates a visible card, with real title/body, every time.
          const isInteractiveFcm = isInteractive && !channel;
          if (!isInteractiveFcm) {
            fcmMessage.notification = { title, body };
            fcmMessage.android.notification = {
              tag: tag || 'rxdeliver',
              // CHANNEL ROUTING (owner request Oct 26 2026): event-specific
              // channels get their own Android sound/vibration settings.
              // DEFAULT CHANNEL MOVED (owner report Dec 21 2026): every push
              // with no explicit channel used to land on Android's 'default',
              // which the app creates at IMPORTANCE_DEFAULT — no heads-up, no
              // sound of its own. The app now creates 'rx_general' at HIGH
              // importance with sound and vibration at start-up, so an OS-drawn
              // card is loud instead of quietly filing itself away.
              channel_id: channel || 'rx_general',
              icon: 'ic_stat_notify',
              color: '#22c55e',
            };
          }

          const fcmPayload = { message: fcmMessage };

          const fcmResponse = await fetch(
            `https://fcm.googleapis.com/v1/projects/${fcmProjectId}/messages:send`,
            {
              method: 'POST',
              headers: {
                'Authorization': `Bearer ${fcmAccessToken}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify(fcmPayload),
            }
          );

          if (fcmResponse.ok) {
            sent++; fcmSent++;
            devices.push({ device: deviceLabelFor(sub), kind: 'fcm', ok: true });
            // DELIVERY STAMP: last_used_at used to be written only when the
            // device re-registered, so a device that silently stopped showing
            // notifications still looked fresh. FCM accepting the message is the
            // last thing the server can prove, so that is what gets stamped.
            await base44.asServiceRole.entities.PushSubscription
              .update(sub.id, { last_used_at: new Date().toISOString() })
              .catch(() => {});
            console.log('[sendPush] FCM SUCCESS for token prefix:', fcmToken.substring(0, 20));
          } else {
            const errBody = await fcmResponse.json().catch(() => ({}));
            const errStatus = errBody?.error?.status;
            console.log('[sendPush] FCM FAILED:', fcmResponse.status, '| status:', errStatus, '| code:', errBody?.error?.code, '| detail:', String(errBody?.error?.message || JSON.stringify(errBody?.error?.details || '')).slice(0, 300), '| token:', fcmToken?.substring(0, 25));
            // Only delete when FCM confirms the TOKEN itself is dead
            // (NOT_FOUND / UNREGISTERED). INVALID_ARGUMENT (400) is usually a
            // payload problem on our side — deleting the sub silently destroys
            // perfectly good fresh device registrations (phone/tablet APKs were
            // losing their native subs this way).
            if (errStatus === 'NOT_FOUND' || errStatus === 'UNREGISTERED') {
              await base44.asServiceRole.entities.PushSubscription.delete(sub.id).catch(() => {});
              removed++;
              devices.push({ device: deviceLabelFor(sub), kind: 'fcm', ok: false, reason: 'token_dead' });
            } else {
              errors.push({ endpoint: sub.endpoint, error: `FCM v1 HTTP ${fcmResponse.status}: ${JSON.stringify(errBody).slice(0, 300)}` });
              devices.push({ device: deviceLabelFor(sub), kind: 'fcm', ok: false, reason: `fcm_${errStatus || fcmResponse.status}` });
            }
          }
        } catch (err) {
          errors.push({ endpoint: sub.endpoint, error: err.message || String(err) });
          devices.push({ device: deviceLabelFor(sub), kind: 'fcm', ok: false, reason: 'fcm_request_failed' });
        }
      } else if (sub.endpoint?.startsWith('apns://')) {
        // ── NATIVE iOS ────────────────────────────────────────────────────────
        const apnsToken = sub.endpoint.replace('apns://', '');
        if (!apnsToken) {
          skipped++;
          devices.push({ device: deviceLabelFor(sub), kind: 'apns', ok: false, reason: 'empty_token' });
          return;
        }
        if (!apnsKeyP8 || !apnsKeyId || !apnsTeamId) {
          errors.push({ endpoint: sub.endpoint, error: 'APNs key not configured (APNS_KEY_P8 / APNS_KEY_ID / APNS_TEAM_ID)' });
          devices.push({ device: deviceLabelFor(sub), kind: 'apns', ok: false, reason: 'no_apns_key' });
          return;
        }
        // Shape only, never the key: enough to tell a mangled paste from a wrong key.
        console.log('[sendPush] APNs key shape:', JSON.stringify({
          p8Len: String(apnsKeyP8).length,
          hasBegin: String(apnsKeyP8).includes('BEGIN'),
          hasLiteralBackslashN: String(apnsKeyP8).includes('\\n'),
          keyIdLen: String(apnsKeyId).length,
          teamIdLen: String(apnsTeamId).length,
          topic: APNS_TOPIC,
        }));
        try {
          await tracePush('info', `[APNS] ATTEMPT token=${apnsToken.slice(0, 8)} title="${String(title).slice(0, 40)}" interactive=${actionsPresent} channel=${channel || '-'}`, sub, { title, interactive: actionsPresent, channel: channel || null });
          const jwt = await getApnsJwt(apnsKeyP8, apnsKeyId, apnsTeamId);
          // Splits the two possible failures apart in the log: a JWT that never
          // builds (key/secret problem) versus a request that never leaves
          // (transport problem). Only one of them can appear per send.
          console.log('[sendPush] APNs JWT ok, len', jwt.length, '| sending to token', apnsToken.slice(0, 8) + '…');
          const aps: any = { alert: { title, body }, sound: 'default' };
          // Interactive pushes keep their buttons through the category the app
          // registers; the data block below carries the same payload Android gets.
          // iOS only draws buttons for a category whose action ids match the
          // registered ones, so the category is chosen from the action ids we are
          // actually sending. The probe push arrived with no Acknowledge button
          // (owner report Dec 21 2026) because it carried action 'acknowledge'
          // under AVAILABILITY_ACTIONS, which registers availability_yes/no.
          if (actionsPresent) {
            const actionIds = actions.map((a: any) => a?.action).filter(Boolean);
            if (actionIds.includes('acknowledge')) aps.category = 'STOPS_ACTIONS';
            else if (actionIds.includes('mark_read')) aps.category = 'MESSAGE_ACTIONS';
            else aps.category = 'AVAILABILITY_ACTIONS';
          }
          const apnsPayload: any = { aps };
          for (const [k, v] of Object.entries(notifData || {})) {
            if (k === 'title' || k === 'body') continue;
            apnsPayload[k] = v;
          }
          const apnsResponse = await fetch(`https://api.push.apple.com/3/device/${apnsToken}`, {
            method: 'POST',
            headers: {
              'authorization': `bearer ${jwt}`,
              'apns-topic': APNS_TOPIC,
              'apns-push-type': 'alert',
              'apns-priority': '10',
              'content-type': 'application/json',
            },
            body: JSON.stringify(apnsPayload),
          });
          if (apnsResponse.ok) {
            sent++;
            devices.push({ device: deviceLabelFor(sub), kind: 'apns', ok: true });
            await tracePush('warn', `[APNS] SENT 200 token=${apnsToken.slice(0, 8)} title="${String(title).slice(0, 40)}" interactive=${actionsPresent}`, sub, { status: 200, title, interactive: actionsPresent });
            await base44.asServiceRole.entities.PushSubscription
              .update(sub.id, { last_used_at: new Date().toISOString() })
              .catch(() => {});
          } else {
            const detail = await apnsResponse.text().catch(() => '');
            const reason = /BadDeviceToken|Unregistered|DeviceTokenNotForTopic/.test(detail)
              ? 'token_dead'
              : `apns_${apnsResponse.status}`;
            console.log('[sendPush] APNs FAILED:', apnsResponse.status, String(detail).slice(0, 200));
            await tracePush('error', `[APNS] FAILED ${apnsResponse.status} ${String(detail).slice(0, 120)} token=${apnsToken.slice(0, 8)} title="${String(title).slice(0, 40)}"`, sub, { status: apnsResponse.status, detail: String(detail).slice(0, 400), title });
            if (reason === 'token_dead') {
              await base44.asServiceRole.entities.PushSubscription.delete(sub.id).catch(() => {});
              removed++;
              devices.push({ device: deviceLabelFor(sub), kind: 'apns', ok: false, reason: 'token_dead' });
            } else {
              errors.push({ endpoint: sub.endpoint, error: `APNs HTTP ${apnsResponse.status}: ${String(detail).slice(0, 200)}` });
              devices.push({ device: deviceLabelFor(sub), kind: 'apns', ok: false, reason });
            }
          }
        } catch (err) {
          // Name the real cause in the log AND on the device row, so the panel
          // shows why instead of the useless "apns request failed".
          const msg = (err && (err.message || String(err))) || 'unknown';
          console.log('[sendPush] APNs THREW:', msg.slice(0, 300));
          await tracePush('error', `[APNS] THREW ${msg.slice(0, 160)} token=${apnsToken.slice(0, 8)} title="${String(title).slice(0, 40)}"`, sub, { error: msg.slice(0, 400), title });
          errors.push({ endpoint: sub.endpoint, error: msg });
          devices.push({ device: deviceLabelFor(sub), kind: 'apns', ok: false, reason: `apns_failed:${msg.slice(0, 80)}` });
        }
      } else {
        if (!vapidPublicKey || !vapidPrivateKey || !vapidSubject) {
          errors.push({ endpoint: sub.endpoint, error: 'VAPID keys not configured' });
          return;
        }
        try {
          webpush.setVapidDetails(vapidSubject, vapidPublicKey, vapidPrivateKey);
          const pushSubscription = { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh_key, auth: sub.auth_key } };
          await webpush.sendNotification(pushSubscription, JSON.stringify(notifData));
          sent++; webSent++;
          devices.push({ device: deviceLabelFor(sub), kind: 'web', ok: true });
        } catch (err) {
          if (err?.statusCode === 410 || err?.statusCode === 404) {
            await base44.asServiceRole.entities.PushSubscription.delete(sub.id).catch(() => {});
            removed++;
            devices.push({ device: deviceLabelFor(sub), kind: 'web', ok: false, reason: 'subscription_gone' });
          } else {
            errors.push({ endpoint: sub.endpoint, error: err.message || String(err) });
            devices.push({ device: deviceLabelFor(sub), kind: 'web', ok: false, reason: `web_${err?.statusCode || 'failed'}` });
          }
        }
      }
    }));

    settled.forEach((r: any, i: number) => {
      if (r?.status === 'rejected') {
        const sub = subscriptions[i];
        const msg = r.reason?.message || String(r.reason);
        console.log('[sendPush] SUBSCRIPTION REJECTED:', deviceLabelFor(sub), msg.slice(0, 200));
        errors.push({ endpoint: sub?.endpoint, error: msg });
        devices.push({ device: deviceLabelFor(sub), kind: 'unknown', ok: false, reason: `rejected:${msg.slice(0, 60)}` });
      }
    });

    console.log('[sendPush] === SUMMARY === sent:', sent, 'fcmSent:', fcmSent, 'webSent:', webSent, 'skipped:', skipped, 'removed:', removed, 'errors:', errors.length);
    const apnsTried = devices.filter((d: any) => d.kind === 'apns').length;
    await tracePush(
      errors.length ? 'warn' : 'info',
      `[APNS] SEND user=${user_id} title="${String(title).slice(0, 40)}" subs=${subscriptions.length} apnsRows=${apnsTried} sent=${sent} fcm=${fcmSent} errors=${errors.length} interactive=${actionsPresent} channel=${channel || '-'}`,
      null,
      { user_id, title, subs: subscriptions.length, apnsRows: apnsTried, sent, fcmSent, webSent, errors: errors.slice(0, 3), devices },
    );
    // VERSION STAMP: the owner's desktop keeps receiving a {sent:3} body with no
    // devices[] while a direct call to the same function name returns sent:4 with
    // four device rows and writes trace rows, so more than one code version is
    // answering under this name. 'ver' makes that visible in the client trace.
    return Response.json({ ver: PUSH_FN_VERSION, sent, removed, skipped, fcmSent, webSent, errors, devices });
  } catch (error) {
    return Response.json({ error: error.message || 'Unknown error' }, { status: 500 });
  }
});
