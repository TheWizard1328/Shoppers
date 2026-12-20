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


/**
 * patientPush — patient portal messaging support (push + service-role writes).
 *
 * Patients are NOT Base44 users, so:
 *   • their device subscriptions live in PushSubscription under
 *     user_id = `patient:<patientId>`
 *   • their Message writes and read receipts run service-role here, because the
 *     portal is a public page with no Base44 user session
 *
 * THREAD SHAPES (see src/components/messaging/patientThreads.jsx)
 *   store thread  : conversation_id `patient:<patientId>`, driver_id empty.
 *                   Every dispatcher of that store shares it.
 *   driver thread : conversation_id `driver:<driverId>:patient:<patientId>`,
 *                   patient_id + driver_id set.
 *   patient rows use sender_id `patient:<patientId>`.
 *
 * Actions (body.action):
 *   vapid            → VAPID public key (public by design, no auth needed)
 *   register         → save/refresh this device's subscription for a patient
 *   unregister       → drop this device's subscription
 *   driverDirectory  → drivers this patient may message (current + past), with
 *                      their live duty status (on_duty / on_break / off_duty)
 *   patientSend      → patient writes a message (store thread or driver thread)
 *                      and the right people are pushed in the same call
 *   patientMarkRead  → service-role read receipts for one thread
 *   notifyStaff      → portal-triggered alert to the store's staff phones
 *   send             → AUTHENTICATED staff/driver push to the patient's devices
 */

// ── Driver identity (owner report Nov 3 2026) ────────────────────────────
// Delivery.driver_id and DriverDailyActivity.driver_id store the AUTH user id,
// which lives on AppUser.user_id — AppUser.id is a DIFFERENT record id. Keying
// the old lookup by AppUser.id therefore never matched a real driver, so the
// portal always read duty_status 'off_duty' AND patient→driver sends silently
// fell back to the store thread (the driver profile resolved to null).
// This map indexes every AppUser by BOTH keys.
async function loadAppUsersByDriverId(base44: any): Promise<Map<string, any>> {
  const map = new Map<string, any>();
  const users = await base44.asServiceRole.entities.AppUser.filter({}, '-created_date', 500).catch(() => []);
  for (const u of users || []) {
    if (u?.user_id) map.set(String(u.user_id), u);
    if (u?.id) map.set(String(u.id), u);
  }
  return map;
}

// ── FCM (APK devices) — OAuth2 access token from the service account ────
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
  if (_cachedFcmToken && _cachedFcmToken.expiresAt - 60 > now) return _cachedFcmToken.token;

  let creds: any;
  try {
    creds = JSON.parse(serviceAccountJson);
  } catch {
    return null;
  }
  const { client_email, private_key } = creds || {};
  if (!client_email || !private_key) return null;

  const signingInput = `${base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${base64UrlEncode(JSON.stringify({
    iss: client_email,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token',
    exp: now + 3600,
    iat: now,
  }))}`;

  const cryptoKey = await crypto.subtle.importKey(
    'pkcs8',
    pemToArrayBuffer(private_key),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', cryptoKey, new TextEncoder().encode(signingInput));
  const jwt = `${signingInput}.${base64UrlEncode(signature)}`;

  const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }),
  });
  if (!tokenResponse.ok) return null;
  const tokenData = await tokenResponse.json();
  _cachedFcmToken = { token: tokenData.access_token, expiresAt: now + (tokenData.expires_in || 3600) };
  return tokenData.access_token;
}

async function sendFcmPush(token: string, notification: any): Promise<{ ok: boolean; status?: string }> {
  const serviceAccountJson = Deno.env.get('FCM_SERVICE_ACCOUNT_JSON');
  if (!serviceAccountJson) return { ok: false, status: 'NO_CONFIG' };
  let projectId: string | null = null;
  try { projectId = JSON.parse(serviceAccountJson).project_id; } catch { return { ok: false, status: 'BAD_CONFIG' }; }
  const accessToken = await getFcmAccessToken(serviceAccountJson);
  if (!accessToken || !projectId) return { ok: false, status: 'NO_TOKEN' };

  const body = JSON.stringify({
    message: {
      token,
      notification: { title: notification.title, body: notification.body || '' },
      data: Object.fromEntries(Object.entries({
        url: absUrl(notification.url),
        tag: notification.tag || 'rxdeliver-patient',
        timestamp: String(Date.now()),
        patient_id: notification.patient_id || '',
      }).map(([k, v]) => [k, String(v)])),
      android: {
        priority: 'high',
        // The APK creates these channels itself; 'default' does not exist there, so
        // Android 8+ could drop the patient's delivery notice silently.
        notification: { tag: notification.tag || 'rxdeliver-patient', channel_id: 'stops_assigned', icon: 'ic_stat_notify', color: '#22c55e' },
      },
    },
  });

  const res = await fetch(`https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body,
  });
  if (res.ok) return { ok: true };
  const errBody = await res.json().catch(() => ({}));
  return { ok: false, status: errBody?.error?.status || `HTTP_${res.status}` };
}

/** Push to every device registered for a Base44 user (web push + FCM). */
async function pushToUser(base44: any, userId: string, notification: any) {
  const vapidPub = Deno.env.get('VAPID_PUBLIC_KEY');
  const vapidPriv = Deno.env.get('VAPID_PRIVATE_KEY');
  const vapidSubj = Deno.env.get('VAPID_SUBJECT');

  const subs = await base44.asServiceRole.entities.PushSubscription
    .filter({ user_id: userId })
    .catch(() => []);
  if (!subs || subs.length === 0) return { sent: 0, removed: 0, reason: 'no_devices' };

  const payload = {
    title: notification.title || 'RxDeliver',
    body: notification.body || '',
    url: absUrl(notification.url),
    tag: notification.tag || 'rxdeliver-patient',
    timestamp: Date.now(),
    requireInteraction: false,
    data: { patient_id: notification.patient_id || '' },
  };

  let sent = 0, removed = 0;
  for (const sub of subs) {
    if (sub.endpoint?.startsWith('fcm://')) {
      const token = sub.endpoint.replace('fcm://', '');
      if (!token) continue;
      const result = await sendFcmPush(token, { ...payload, patient_id: notification.patient_id });
      if (result.ok) sent++;
      else if (result.status === 'NOT_FOUND' || result.status === 'UNREGISTERED') {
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
    } catch (err: any) {
      if (err?.statusCode === 404 || err?.statusCode === 410) {
        await base44.asServiceRole.entities.PushSubscription.delete(sub.id).catch(() => {});
        removed++;
      }
    }
  }
  return { sent, removed };
}

/** Alberta (permanent UTC-6) calendar date, used for "today's driver". */
function albertaTodayKey() {
  return new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/** Alert the store's staff phones (dispatchers of that store + admins). */
async function notifyStoreStaff(base44: any, { patient_id, store_id, title, body, url }: any) {
  const users = await base44.asServiceRole.entities.AppUser.filter({}, '-created_date', 200).catch(() => []);
  const recipients = (users || []).filter((u: any) => {
    if (!u?.id) return false;
    const roles = Array.isArray(u.app_roles) ? u.app_roles : [];
    const isAdmin = roles.includes('admin') || roles.includes('app_owner') || u.role === 'admin';
    const stores = Array.isArray(u.store_ids) ? u.store_ids : (u.store_id ? [u.store_id] : []);
    if (store_id) return isAdmin || stores.includes(store_id);
    return isAdmin;
  }).slice(0, 15);

  let sent = 0, removed = 0;
  for (const staffUser of recipients) {
    const result = await pushToUser(base44, staffUser.id, {
      title: title || 'New patient message',
      body: body || '',
      url: url || '/',
      tag: `patient-thread-${patient_id || 'x'}`,
      patient_id,
    });
    sent += result.sent || 0;
    removed += result.removed || 0;
  }
  return { sent, removed, recipients: recipients.length };
}

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const payload = await req.json().catch(() => ({}));
    const action = String(payload.action || 'send');
    const ownerKey = (patientId: string) => `patient:${patientId}`;

    if (action === 'vapid') {
      return Response.json({ publicKey: Deno.env.get('VAPID_PUBLIC_KEY') || null });
    }

    // ── Device registration (no auth: the portal is a public page) ──────────
    if (action === 'register' || action === 'unregister') {
      const { patient_id, subscription, device_identifier, user_agent } = payload;
      if (!patient_id) return Response.json({ ok: false, error: 'patient_id is required' }, { status: 400 });

      let patient = null;
      try {
        patient = await base44.asServiceRole.entities.Patient.get(patient_id);
      } catch (_) {
        return Response.json({ ok: false, error: 'Patient not found' }, { status: 404 });
      }
      if (!patient || patient.status === 'inactive') {
        return Response.json({ ok: false, error: 'Patient not found' }, { status: 404 });
      }

      const userKey = ownerKey(patient_id);
      const endpoint = subscription?.endpoint || '';
      const existing = await base44.asServiceRole.entities.PushSubscription
        .filter({ user_id: userKey })
        .catch(() => []);

      if (action === 'unregister') {
        const doomed = (existing || []).filter((s: any) => !endpoint || s.endpoint === endpoint);
        for (const sub of doomed) {
          await base44.asServiceRole.entities.PushSubscription.delete(sub.id).catch(() => {});
        }
        return Response.json({ ok: true, removed: doomed.length });
      }

      // APK devices register a native FCM token (endpoint fcm://<token>) and carry
      // no Web Push keys — those are only used by the VAPID send path below.
      const isFcm = String(endpoint || '').startsWith('fcm://');
      if (!endpoint || (!isFcm && (!subscription?.keys?.p256dh || !subscription?.keys?.auth))) {
        return Response.json({ ok: false, error: 'A valid push subscription is required' }, { status: 400 });
      }

      const record = {
        user_id: userKey,
        user_name: patient.full_name || 'Patient',
        endpoint,
        p256dh_key: subscription?.keys?.p256dh || '',
        auth_key: subscription?.keys?.auth || '',
        device_identifier: device_identifier || '',
        user_agent: user_agent || '',
        last_used_at: new Date().toISOString(),
      };

      const match = (existing || []).find((s: any) => s.endpoint === endpoint);
      if (match) await base44.asServiceRole.entities.PushSubscription.update(match.id, record);
      else await base44.asServiceRole.entities.PushSubscription.create(record);

      // ── ONE PATIENT PER DEVICE (owner report Nov 25 2026) ─────────────────
      // His phone was signed out of Katelyn's portal and still received her
      // delay push: the row lived on. Registering an endpoint for a patient now
      // retires any OTHER patient's row that holds the same endpoint, so a device
      // can only ever be subscribed to the patient currently signed in on it.
      try {
        const sameEndpoint = await base44.asServiceRole.entities.PushSubscription
          .filter({ endpoint })
          .catch(() => []);
        for (const other of sameEndpoint || []) {
          if (!other?.id) continue;
          if (String(other.user_id || '') === userKey) continue;
          if (!String(other.user_id || '').startsWith('patient:')) continue;
          await base44.asServiceRole.entities.PushSubscription.delete(other.id).catch(() => {});
        }
      } catch { /* best effort */ }

      const all = await base44.asServiceRole.entities.PushSubscription
        .filter({ user_id: userKey }, '-last_used_at', 20)
        .catch(() => []);
      for (const sub of (all || []).slice(4)) {
        await base44.asServiceRole.entities.PushSubscription.delete(sub.id).catch(() => {});
      }

      return Response.json({ ok: true, devices: Math.min((all || []).length, 4) });
    }

    // ── Which drivers may this patient message, and are they on duty? ───────
    if (action === 'driverDirectory') {
      const { patient_id } = payload;
      if (!patient_id) return Response.json({ ok: false, error: 'patient_id is required' }, { status: 400 });

      const today = albertaTodayKey();
      const deliveries = await base44.asServiceRole.entities.Delivery
        .filter({ patient_id }, '-delivery_date', 200)
        .catch(() => []);
      const userByDriverId = await loadAppUsersByDriverId(base44);

      const byDriver = new Map<string, any>();
      for (const d of deliveries || []) {
        if (!d?.driver_id) continue;
        const entry = byDriver.get(d.driver_id) || {
          driver_id: d.driver_id,
          driver_name: d.driver_name || userByDriverId.get(String(d.driver_id))?.user_name || userByDriverId.get(String(d.driver_id))?.full_name || 'Driver',
          last_delivery_date: '',
          is_current: false,
          is_past: false,
        };
        const date = String(d.delivery_date || '').slice(0, 10);
        if (date === today) { entry.is_current = true; entry.driver_name = d.driver_name || entry.driver_name; }
        if (['completed', 'delivered'].includes(String(d.status))) entry.is_past = true;
        if (date > entry.last_delivery_date) entry.last_delivery_date = date;
        byDriver.set(d.driver_id, entry);
      }

      const drivers = Array.from(byDriver.values())
        .filter((d) => d.is_current || d.is_past)
        .map((d) => {
          const user = userByDriverId.get(String(d.driver_id));
          const status = String(user?.driver_status || 'off_duty');
          return {
            ...d,
            duty_status: ['on_duty', 'on_break', 'off_duty'].includes(status) ? status : 'off_duty',
            phone: '',
            resolved_profile: !!user,
          };
        })
        .sort((a: any, b: any) => {
          if (a.is_current !== b.is_current) return a.is_current ? -1 : 1;
          return String(b.last_delivery_date).localeCompare(String(a.last_delivery_date));
        });

      // Last-resort duty signal: a driver with an OPEN activity segment today is
      // working, even when no AppUser profile row resolves for them.
      const unresolvedIds = drivers.filter((d: any) => !d.resolved_profile).map((d: any) => String(d.driver_id));
      if (unresolvedIds.length) {
        const activityRows = await base44.asServiceRole.entities.DriverDailyActivity
          .filter({ activity_date: today }, '-activity_date', 300)
          .catch(() => []);
        const openIds = new Set(
          (activityRows || [])
            .filter((r: any) => unresolvedIds.includes(String(r.driver_id))
              && (Array.isArray(r.activity_segments) ? r.activity_segments : [])
                .some((seg: any) => seg && seg.start_time && !seg.end_time))
            .map((r: any) => String(r.driver_id))
        );
        drivers.forEach((d: any) => { if (openIds.has(String(d.driver_id))) d.duty_status = 'on_duty'; });
      }
      drivers.forEach((d: any) => { delete d.resolved_profile; });

      return Response.json({ ok: true, today, drivers, v: 132 });
    }

    // ── Patient side writes (no auth: the portal is a public page) ──────────
    if (action === 'patientSend' || action === 'patientMarkRead') {
      const { patient_id, driver_id } = payload;
      if (!patient_id) return Response.json({ ok: false, error: 'patient_id is required' }, { status: 400 });

      let patient = null;
      try {
        patient = await base44.asServiceRole.entities.Patient.get(patient_id);
      } catch (_) {
        return Response.json({ ok: false, error: 'Patient not found' }, { status: 404 });
      }
      if (!patient || patient.status === 'inactive') {
        return Response.json({ ok: false, error: 'Patient not found' }, { status: 404 });
      }

      const patientSenderId = `patient:${patient_id}`;
      const threadFilter: any = { patient_id, read: false };
      if (driver_id) threadFilter.driver_id = driver_id;

      if (action === 'patientMarkRead') {
        // SINGLE MESSAGE (owner request Nov 25 2026): the portal's unread-message
        // boxes each carry a Read button, so the patient can clear one message
        // without opening the thread. message_id narrows the receipt to that row.
        const messageId = payload.message_id ? String(payload.message_id) : '';
        const rows = await base44.asServiceRole.entities.Message
          .filter(threadFilter, '-created_date', 100)
          .catch(() => []);
        const unread = (rows || [])
          .filter((m: any) => m.sender_id !== patientSenderId)
          .filter((m: any) => !messageId || String(m.id) === messageId);
        for (const m of unread) {
          await base44.asServiceRole.entities.Message.update(m.id, { read: true }).catch(() => {});
        }
        return Response.json({ ok: true, marked: unread.length });
      }

      const text = String(payload.content || '').trim().slice(0, 2000);
      if (!text) return Response.json({ ok: false, error: 'Message text is required' }, { status: 400 });

      // Driver thread: only drivers who have delivered to this patient (today
      // or in the past) may be messaged.
      let driver: any = null;
      if (driver_id) {
        const prior = await base44.asServiceRole.entities.Delivery
          .filter({ patient_id, driver_id }, '-delivery_date', 5)
          .catch(() => []);
        if (!prior || prior.length === 0) {
          return Response.json({ ok: false, error: 'That driver has no delivery with this patient' }, { status: 403 });
        }
        const userByDriverId = await loadAppUsersByDriverId(base44);
        driver = userByDriverId.get(String(driver_id)) || null;
        if (!driver) {
          try { driver = await base44.asServiceRole.entities.AppUser.get(driver_id); } catch (_) { driver = null; }
        }
        if (!driver) {
          // No profile row resolved: keep the DRIVER thread (never the store one)
          // and use the name stamped on their delivery.
          const priorName = (prior || []).map((d: any) => d.driver_name).find(Boolean);
          driver = { id: driver_id, user_name: priorName || 'Driver' };
        }
      }

      const created = await base44.asServiceRole.entities.Message.create({
        sender_id: patientSenderId,
        sender_name: patient.full_name || 'Patient',
        receiver_id: driver ? driver_id : '',
        receiver_name: driver ? (driver.user_name || driver.full_name || 'Driver') : 'Pharmacy',
        conversation_id: driver ? `driver:${driver_id}:patient:${patient_id}` : `patient:${patient_id}`,
        content: text,
        message_type: 'text',
        read: false,
        patient_id,
        store_id: patient.store_id || '',
        driver_id: driver ? driver_id : '',
      });

      let alerted = { sent: 0 };
      if (driver) {
        alerted = await pushToUser(base44, driver_id, {
          title: `Message from ${patient.full_name || 'a patient'}`,
          body: text.length > 140 ? `${text.slice(0, 137)}...` : text,
          url: '/',
          tag: `driver-thread-${patient_id}`,
          patient_id,
        }).catch(() => ({ sent: 0 }));
      } else {
        alerted = await notifyStoreStaff(base44, {
          patient_id,
          store_id: patient.store_id || '',
          title: `New message from ${patient.full_name || 'a patient'}`,
          body: text.length > 140 ? `${text.slice(0, 137)}...` : text,
          url: '/',
        }).catch(() => ({ sent: 0 }));
      }

      return Response.json({ ok: true, message: created, alerted });
    }

    // ── Patient → staff alert (portal-triggered) ────────────────────────────
    if (action === 'notifyStaff') {
      const { patient_id, store_id, title, body, url } = payload;
      if (!patient_id) return Response.json({ ok: false, error: 'patient_id is required' }, { status: 400 });
      const result = await notifyStoreStaff(base44, { patient_id, store_id, title, body, url });
      return Response.json({ ok: true, ...result });
    }

    // ── Patient self-test (public, like register/notifyStaff) ──────────────
    // OWNER REPORT (Nov 25 2026): the test button 500'd with "Authentication
    // required to view users" because this action sat BELOW the auth.me() gate and
    // patients are not Base44 users. It only ever pushes a fixed test message to
    // the patient's OWN registered devices, so it needs no staff login.
    if (action === 'test') {
      const tpid = payload.patient_id;
      if (!tpid) return Response.json({ ok: false, error: 'patient_id is required' }, { status: 400 });
      const tsubs = await base44.asServiceRole.entities.PushSubscription
        .filter({ user_id: ownerKey(tpid) })
        .catch(() => []);
      if (!tsubs || tsubs.length === 0) {
        return Response.json({ ok: true, sent: 0, removed: 0, errors: [], reason: 'no_devices' });
      }
      const note = {
        title: 'RxDeliver test',
        body: 'Test notification from your pharmacy',
        url: '/patient-portal',
        tag: 'rxdeliver-test',
        timestamp: Date.now(),
        requireInteraction: false,
        patient_id: tpid,
      };
      const vPub = Deno.env.get('VAPID_PUBLIC_KEY');
      const vPriv = Deno.env.get('VAPID_PRIVATE_KEY');
      const vSub = Deno.env.get('VAPID_SUBJECT');
      const tHasVapid = !!(vPub && vPriv && vSub);
      if (tHasVapid) webpush.setVapidDetails(vSub, vPub, vPriv);
      let tSent = 0, tRemoved = 0;
      const tErrors: string[] = [];
      await Promise.all(tsubs.map(async (sub: any) => {
        try {
          if (String(sub.endpoint || '').startsWith('fcm://')) {
            const token = String(sub.endpoint).slice('fcm://'.length);
            const r = token ? await sendFcmPush(token, note) : { ok: false, status: 'NO_TOKEN' } as { ok: boolean; status?: string };
            if (r.ok) tSent++;
            else if (r.status === 'NOT_FOUND' || r.status === 'UNREGISTERED') {
              await base44.asServiceRole.entities.PushSubscription.delete(sub.id).catch(() => {});
              tRemoved++;
            } else tErrors.push(`fcm:${r.status || 'error'}`);
            return;
          }
          if (!tHasVapid) { tErrors.push('VAPID keys not configured'); return; }
          await webpush.sendNotification(
            { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh_key, auth: sub.auth_key } },
            JSON.stringify(note)
          );
          tSent++;
        } catch (err: any) {
          if (err?.statusCode === 404 || err?.statusCode === 410) {
            await base44.asServiceRole.entities.PushSubscription.delete(sub.id).catch(() => {});
            tRemoved++;
          } else {
            tErrors.push(err?.message || String(err));
          }
        }
      }));
      return Response.json({ ok: true, sent: tSent, removed: tRemoved, errors: tErrors, reason: null });
    }

    // ── Send to a patient's devices (authenticated staff OR driver) ─────────
    const user = await base44.auth.me();
    if (!user) return Response.json({ ok: false, error: 'Unauthorized' }, { status: 401 });

    // Staff reply inside a patient↔driver thread → alert that DRIVER's devices.
    // (Patients are pushed separately by the client through action: 'send'.)
    if (action === 'notifyDriver') {
      const { driver_id, patient_id: pid, title: dTitle, body: dBody, url: dUrl, tag: dTag } = payload;
      if (!driver_id || !dTitle) {
        return Response.json({ ok: false, error: 'driver_id and title are required' }, { status: 400 });
      }
      const result = await pushToUser(base44, driver_id, {
        title: dTitle,
        body: dBody || '',
        url: dUrl || '/',
        tag: dTag || `driver-thread-${pid || ''}`,
        patient_id: pid || '',
      }).catch(() => ({ sent: 0 }));
      return Response.json({ ok: true, ...result });
    }

    const { patient_id, title, body, url, tag, store_id, store_name } = payload;
    if (!patient_id || !title) {
      return Response.json({ ok: false, error: 'patient_id and title are required' }, { status: 400 });
    }

    // ── Push fan-out (shared by 'send' and 'notify') ────────────────────────
    // Returns how many devices the push service ACCEPTED. Web push has no
    // receipt, so `sent` means "at least one device was reachable", not "the
    // patient saw it". Dead endpoints (404/410) are pruned here.
    const deliverPush = async (notification: any, opts: any = {}) => {
      const allSubs = await base44.asServiceRole.entities.PushSubscription
        .filter({ user_id: ownerKey(patient_id) })
        .catch(() => []);
      if (!allSubs || allSubs.length === 0) return { sent: 0, removed: 0, errors: [] as string[], reason: 'no_devices' };

      // ── PATIENT-ONLY NOTICES (owner report Nov 25 2026) ────────────────────
      // A delivery notice is the PATIENT's business. One physical phone holds a
      // single FCM token, so a device that also signs in as staff/driver can be
      // registered BOTH as `patient:<id>` (portal test session) and as that
      // staff user. Sending the notice to that endpoint showed the patient's
      // delay message to the driver. Any endpoint that also carries a non-patient
      // registration is dropped for automated delivery notices.
      let subs = allSubs;
      if (opts.patientOnly) {
        const kept: any[] = [];
        for (const sub of allSubs) {
          if (!sub?.endpoint) continue;
          const sameEndpoint = await base44.asServiceRole.entities.PushSubscription
            .filter({ endpoint: sub.endpoint })
            .catch(() => []);
          const staffOwned = (sameEndpoint || []).some(
            (r: any) => r?.user_id && !String(r.user_id).startsWith('patient:')
          );
          if (staffOwned) continue;
          kept.push(sub);
        }
        subs = kept;
        if (subs.length === 0) return { sent: 0, removed: 0, errors: [] as string[], reason: 'staff_device_only' };
      }

      const vapidPublicKey = Deno.env.get('VAPID_PUBLIC_KEY');
      const vapidPrivateKey = Deno.env.get('VAPID_PRIVATE_KEY');
      const vapidSubject = Deno.env.get('VAPID_SUBJECT');
      const hasVapid = !!(vapidPublicKey && vapidPrivateKey && vapidSubject);
      if (hasVapid) webpush.setVapidDetails(vapidSubject, vapidPublicKey, vapidPrivateKey);

      let sent = 0, removed = 0;
      const errors: string[] = [];
      await Promise.all(subs.map(async (sub: any) => {
        // OWNER REPORT (Nov 25 2026): the delivery notices never reached the
        // Android app because every endpoint was handed to web-push, including the
        // APK's fcm:// token. FCM tokens now go through FCM.
        if (String(sub.endpoint || '').startsWith('fcm://')) {
          const token = String(sub.endpoint).slice('fcm://'.length);
          // An FCM failure must never bubble out as a 500: the portal shows the
          // reason, and the other devices still get their push.
          let r: { ok: boolean; status?: string } = { ok: false, status: 'NO_TOKEN' };
          if (token) {
            try {
              r = await sendFcmPush(token, { ...notification, patient_id });
            } catch (err: any) {
              r = { ok: false, status: `EXC:${err?.message || String(err)}` };
            }
          }
          if (r.ok) {
            sent++;
            await base44.asServiceRole.entities.PushSubscription
              .update(sub.id, { last_used_at: new Date().toISOString() })
              .catch(() => {});
          } else if (r.status === 'NOT_FOUND' || r.status === 'UNREGISTERED') {
            await base44.asServiceRole.entities.PushSubscription.delete(sub.id).catch(() => {});
            removed++;
          } else {
            errors.push(`fcm:${r.status || 'error'}`);
          }
          return;
        }
        if (!hasVapid) { errors.push('VAPID keys not configured'); return; }
        try {
          await webpush.sendNotification(
            { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh_key, auth: sub.auth_key } },
            JSON.stringify(notification)
          );
          sent++;
          await base44.asServiceRole.entities.PushSubscription
            .update(sub.id, { last_used_at: new Date().toISOString() })
            .catch(() => {});
        } catch (err: any) {
          if (err?.statusCode === 404 || err?.statusCode === 410) {
            await base44.asServiceRole.entities.PushSubscription.delete(sub.id).catch(() => {});
            removed++;
          } else {
            errors.push(err?.message || String(err));
          }
        }
      }));
      return { sent, removed, errors, reason: null as string | null };
    };

    const notification = {
      title,
      body: body || '',
      url: url || '/patient-portal',
      tag: tag || `patient-msg-${patient_id}`,
      timestamp: Date.now(),
      requireInteraction: false,
    };

    // 'notify' dedupes BEFORE pushing, so the same state can never buzz a patient
    // twice just because two devices noticed it (owner report Nov 25 2026).
    const noticeTag = String(tag || '');
    const tagLocked = /^rx-(pickup|pending|moved|handoff)-/.test(noticeTag);
    if (action === 'notify') {
      const earlyText = String(body || '').trim();
      const earlySince = new Date(Date.now() - 12 * 60 * 60 * 1000).toISOString();
      // OWNER REPORT (Nov 26 2026, Marianne Samchuck): she was told her Rx "has
      // been picked up" three times — twice in one minute with different ETAs
      // and again 75 minutes later — because the dedupe compared the exact body
      // text, and every ETA change made a new body. A once-per-delivery state
      // must dedupe on its TAG (delivery + state), never on the wording, so the
      // tag is stored on the row and checked here. Delayed notices are exempt:
      // they are meant to repeat when the window really slips.
      if (tagLocked) {
        const tagRecent = await base44.asServiceRole.entities.Message
          .filter({ conversation_id: `patient:${patient_id}`, group_name: noticeTag }, '-created_date', 5)
          .catch(() => []);
        if ((tagRecent || []).some((m: any) => String(m.created_date || '') >= earlySince)) {
          return Response.json({ ok: true, sent: 0, removed: 0, errors: [], in_app: false, deduped: true, push_version: 2 });
        }
        // SECOND NET (owner report Nov 26 2026, MaryAnn Samchuk: four "has been
        // picked up" notices in one day). Rows written before the tag was stored
        // carry no group_name, so a tag-only check cannot see them. The state's
        // fixed phrase is matched instead, which ignores the ETA wording.
        const statePhrase = noticeTag.startsWith('rx-pickup-') ? 'has been picked up by the driver'
          : noticeTag.startsWith('rx-pending-') ? 'is ready and awaiting pickup'
            : noticeTag.startsWith('rx-moved-') ? 'has moved your Rx'
              : noticeTag.startsWith('rx-handoff-') ? 'is now with'
                : '';
        if (statePhrase) {
          const phraseRecent = await base44.asServiceRole.entities.Message
            .filter({ conversation_id: `patient:${patient_id}` }, '-created_date', 20)
            .catch(() => []);
          if ((phraseRecent || []).some((m: any) => String(m.created_date || '') >= earlySince
            && String(m.content || '').includes(statePhrase))) {
            return Response.json({ ok: true, sent: 0, removed: 0, errors: [], in_app: false, deduped: true, push_version: 2 });
          }
        }
      }
      if (earlyText) {
        const earlyRecent = await base44.asServiceRole.entities.Message
          .filter({ conversation_id: `patient:${patient_id}`, content: earlyText }, '-created_date', 5)
          .catch(() => []);
        if ((earlyRecent || []).some((m: any) => String(m.created_date || '') >= earlySince)) {
          return Response.json({ ok: true, sent: 0, removed: 0, errors: [], in_app: false, deduped: true });
        }
      }
    }

    const result = await deliverPush(notification, { patientOnly: action === 'notify' });
    const PUSH_VERSION = 2;

    // ── 'notify': the one outbound path for delivery state messages ─────────
    // OWNER RULES (Nov 24 2026):
    //   1. the in-app message is written ONLY when at least one device accepted
    //      the push, so patients without the app installed never accumulate
    //      in-app noise;
    //   2. there is exactly ONE push per state. The in-app row is created
    //      directly here with no push of its own, so an app that pushes on new
    //      messages cannot fire a second notification for the same event;
    //   3. repeat calls are no-ops: an identical body already in this patient's
    //      store thread within the last 12h is treated as sent.
    if (action === 'notify') {
      if (!result.sent) return Response.json({ ok: true, ...result, in_app: false, push_version: PUSH_VERSION });
      const text = String(body || '').trim();
      if (!text) return Response.json({ ok: true, ...result, in_app: false, push_version: PUSH_VERSION });

      const patient = await base44.asServiceRole.entities.Patient.get(patient_id).catch(() => null);
      const conversationId = `patient:${patient_id}`;
      const since = new Date(Date.now() - 12 * 60 * 60 * 1000).toISOString();
      const recent = await base44.asServiceRole.entities.Message
        .filter({ conversation_id: conversationId, content: text }, '-created_date', 5)
        .catch(() => []);
      const already = (recent || []).some((m: any) => String(m.created_date || '') >= since);
      if (already) return Response.json({ ok: true, ...result, in_app: false, deduped: true, push_version: PUSH_VERSION });

      const created = await base44.asServiceRole.entities.Message.create({
        sender_id: `store:${store_id || patient?.store_id || ''}`,
        sender_name: payload.sender_name || store_name || 'Your pharmacy',
        receiver_id: conversationId,
        conversation_id: conversationId,
        content: text,
        message_type: 'text',
        read: false,
        patient_id,
        store_id: store_id || patient?.store_id || '',
        // Hidden marker: the delivery+state tag, so a repeat of the same state
        // for the same delivery is recognised even when the ETA wording changes.
        // Non-group rows never render this (group_id is null).
        group_name: tagLocked ? noticeTag : '',
      }).catch(() => null);

      return Response.json({ ok: true, ...result, in_app: !!created, message_id: created?.id || null, push_version: PUSH_VERSION });
    }

    return Response.json({ ok: true, ...result, push_version: PUSH_VERSION });
  } catch (error: any) {
    return Response.json({ ok: false, error: error?.message || 'Unknown error' }, { status: 500 });
  }
});
