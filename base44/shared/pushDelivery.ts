/**
 * pushDelivery — one push fan-out shared by backend functions that must reach a
 * single user's registered devices (web push + APK FCM tokens).
 *
 * Subscriptions live in PushSubscription keyed by user_id: staff/driver devices
 * register under their AppUser id, patient portal devices under `patient:<id>`.
 */
import webpush from 'npm:web-push@3.6.7';

let _cachedFcmToken: { token: string; expiresAt: number } | null = null;

function base64UrlEncode(input: ArrayBuffer | string): string {
  let bytes: Uint8Array;
  if (typeof input === 'string') bytes = new TextEncoder().encode(input);
  else bytes = new Uint8Array(input);
  let str = '';
  for (const b of bytes) str += String.fromCharCode(b);
  return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function pemToArrayBuffer(pem: string): ArrayBuffer {
  const b64 = pem.replace(/-----BEGIN PRIVATE KEY-----/, '').replace(/-----END PRIVATE KEY-----/, '').replace(/\s+/g, '');
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

async function getFcmAccessToken(serviceAccountJson: string): Promise<string | null> {
  const now = Math.floor(Date.now() / 1000);
  if (_cachedFcmToken && _cachedFcmToken.expiresAt - 60 > now) return _cachedFcmToken.token;

  let creds: any;
  try { creds = JSON.parse(serviceAccountJson); } catch { return null; }
  const { client_email, private_key } = creds || {};
  if (!client_email || !private_key) return null;

  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = base64UrlEncode(JSON.stringify({
    iss: client_email,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  }));
  const key = await crypto.subtle.importKey('pkcs8', pemToArrayBuffer(private_key), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const signature = base64UrlEncode(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(`${header}.${claim}`)));
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${header}.${claim}.${signature}` }),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json?.access_token) return null;
  _cachedFcmToken = { token: json.access_token, expiresAt: now + 3600 };
  return json.access_token;
}

/** Push one notification to every device registered for a user key. */
export async function sendPushToUser(
  base44: any,
  userId: string,
  notification: { title: string; body?: string; url?: string; tag?: string; data?: Record<string, string> }
) {
  const vapidPub = Deno.env.get('VAPID_PUBLIC_KEY');
  const vapidPriv = Deno.env.get('VAPID_PRIVATE_KEY');
  const vapidSubj = Deno.env.get('VAPID_SUBJECT');
  const serviceAccountJson = Deno.env.get('FCM_SERVICE_ACCOUNT_JSON');

  let projectId: string | null = null;
  try { projectId = serviceAccountJson ? JSON.parse(serviceAccountJson).project_id : null; } catch { projectId = null; }

  const subs = await base44.asServiceRole.entities.PushSubscription.filter({ user_id: userId }).catch(() => []);
  if (!subs || subs.length === 0) return { sent: 0, removed: 0, reason: 'no_devices' };

  const payload = {
    title: notification.title,
    body: notification.body || '',
    url: notification.url || '/',
    tag: notification.tag || 'rxdeliver',
    timestamp: Date.now(),
    data: notification.data || {},
  };

  let fcmToken: string | null = null;
  if ((subs || []).some((s: any) => String(s.endpoint || '').startsWith('fcm://')) && serviceAccountJson && projectId) {
    fcmToken = await getFcmAccessToken(serviceAccountJson);
  }

  let sent = 0, removed = 0;
  for (const sub of subs) {
    if (String(sub.endpoint || '').startsWith('fcm://')) {
      const deviceToken = String(sub.endpoint).slice('fcm://'.length);
      if (!deviceToken || !fcmToken || !projectId) continue;
      const res = await fetch(`https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${fcmToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: {
            token: deviceToken,
            notification: { title: payload.title, body: payload.body },
            data: { ...payload.data, url: payload.url, tag: payload.tag },
            android: { priority: 'high', notification: { tag: payload.tag, channel_id: 'stops_assigned', icon: 'ic_stat_notify', color: '#22c55e' } },
          },
        }),
      }).catch(() => null);
      if (res?.ok) { sent++; continue; }
      const errBody = res ? await res.json().catch(() => ({})) : {};
      const status = errBody?.error?.status;
      if (status === 'NOT_FOUND' || status === 'UNREGISTERED') {
        await base44.asServiceRole.entities.PushSubscription.delete(sub.id).catch(() => {});
        removed++;
      }
      continue;
    }

    if (!vapidPub || !vapidPriv || !vapidSubj) continue;
    try {
      webpush.setVapidDetails(vapidSubj, vapidPub, vapidPriv);
      await webpush.sendNotification(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh_key, auth: sub.auth_key } },
        JSON.stringify(payload)
      );
      sent++;
      await base44.asServiceRole.entities.PushSubscription.update(sub.id, { last_used_at: new Date().toISOString() }).catch(() => {});
    } catch (err: any) {
      if (err?.statusCode === 404 || err?.statusCode === 410) {
        await base44.asServiceRole.entities.PushSubscription.delete(sub.id).catch(() => {});
        removed++;
      }
    }
  }

  return { sent, removed, reason: sent > 0 ? null : 'not_delivered' };
}