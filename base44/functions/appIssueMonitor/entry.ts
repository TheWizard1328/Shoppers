// appIssueMonitor — scheduled app health watchdog (Oct 11 2026, owner spec).
//
// Scans RemoteLogEntry for the last N minutes and detects three issue classes
// per user:
//   1. app_restarts — frequent app starts (event_type 'app_start' rows written
//      by the client boot beacon in AppIssueSupport.jsx)
//   2. rate_limit   — repeated rate-limit hits (429 / "rate limit" in captured logs)
//   3. errors       — elevated error volume (level 'error', excluding rate-limit rows)
//
// On detection (thresholds in AppSettings 'app_issue_monitor', cooldowns in
// 'app_issue_monitor_state', per user+issue-type):
//   - In-app Message to the app owner from "App Issues" (sender_id 'app_issues')
//     describing the issue + affected user (skipped when the affected user IS
//     the owner — the owner copy is worded for that case).
//   - In-app Message to the affected user telling them the issue was detected
//     and the developer has been notified.
//   - ONE combined push to the owner for the whole run (owner request
//     Nov 3 2026 — previously one push PER ALERT, so four stores reporting the
//     same error meant four notifications in the same minute):
//       "App Issues — 4 devices" / "Callingwood Desktop: errors 18 ·
//        Meadows PC: rate limits 9 · …". Tapping opens the app to the App
//     Issues conversation (deep link /?app_issue_message=<ownerMessageId> —
//     handled by AppIssueSupport.jsx). Same notification tag every run, so a
//     new batch replaces the old one instead of stacking.
//
// Push delivery is INLINED (web-push VAPID + FCM v1 HTTP API) — this function
// runs unauthenticated from a scheduled workflow, so it cannot call
// sendPushNotification (which requires an authenticated user session), and
// cross-function base44.functions.invoke does not forward auth anyway (see
// driverCodBriefing for the same pattern).
//
// Params: { dry_run? } — dry_run=true computes everything but does NOT create
// messages, send pushes, or write state (used for testing).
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


const SETTINGS_KEY = 'app_issue_monitor';
const STATE_KEY = 'app_issue_monitor_state';
const APP_ISSUES_SENDER_ID = 'app_issues';
const APP_ISSUES_SENDER_NAME = 'App Issues';
const OWNER_PLATFORM_USER_ID = '68570f3cd01bfa2d2408a9d7';

class HttpError extends Error { constructor(s, m) { super(m); this.status = s; } }

// Proceeds when unauthenticated (scheduled workflow); requires admin if a user
// session is present.
const requireAdminIfAuthenticated = async (b44) => {
  const ok = await b44.auth.isAuthenticated().catch(() => false);
  if (!ok) return null;
  const u = await b44.auth.me().catch(() => null);
  if (u?.role !== 'admin') throw new HttpError(403, 'Forbidden: Admin access required');
  return u;
};

// ── FCM HTTP v1 access token (service account JWT → OAuth2 token) ──────
let _cachedFcmToken = null;
function base64UrlEncode(input) {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : new Uint8Array(input);
  let str = '';
  for (const b of bytes) str += String.fromCharCode(b);
  return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function pemToArrayBuffer(pem) {
  const b64 = pem.replace('-----BEGIN PRIVATE KEY-----', '').replace('-----END PRIVATE KEY-----', '').replace(/\s+/g, '');
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}
async function getFcmAccessToken(serviceAccountJson) {
  const now = Math.floor(Date.now() / 1000);
  if (_cachedFcmToken && _cachedFcmToken.expiresAt - 60 > now) return _cachedFcmToken.token;
  let creds;
  try { creds = JSON.parse(serviceAccountJson); } catch { return null; }
  const { client_email, private_key } = creds;
  if (!client_email || !private_key) return null;
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claimSet = base64UrlEncode(JSON.stringify({
    iss: client_email,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now, exp: now + 3600,
  }));
  const key = await crypto.subtle.importKey('pkcs8', pemToArrayBuffer(private_key), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const signature = base64UrlEncode(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(`${header}.${claimSet}`)));
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${header}.${claimSet}.${signature}` }),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json?.access_token) return null;
  _cachedFcmToken = { token: json.access_token, expiresAt: now + 3600 };
  return json.access_token;
}

// ── Push sending (inlined parity with sendPushNotification) ─────────────
async function sendPushToUser(base44, userId, title, body, url, tag) {
  const vapidPublicKey = Deno.env.get('VAPID_PUBLIC_KEY');
  const vapidPrivateKey = Deno.env.get('VAPID_PRIVATE_KEY');
  const vapidSubject = Deno.env.get('VAPID_SUBJECT');
  const fcmServiceAccountJson = Deno.env.get('FCM_SERVICE_ACCOUNT_JSON');
  let fcmProjectId = null;
  try { fcmProjectId = fcmServiceAccountJson ? JSON.parse(fcmServiceAccountJson).project_id : null; } catch { fcmProjectId = null; }

  const subscriptions = await base44.asServiceRole.entities.PushSubscription.filter({ user_id: userId }).catch(() => []);
  if (!subscriptions || subscriptions.length === 0) return { sent: 0, skipped: 0, removed: 0, errors: [] };

  const notifData = { title, body, url: absUrl(url), tag: tag || undefined };
  const hasFcmSub = subscriptions.some((s) => s.endpoint?.startsWith('fcm://'));
  let fcmAccessToken = null;
  if (hasFcmSub && fcmServiceAccountJson && fcmProjectId) fcmAccessToken = await getFcmAccessToken(fcmServiceAccountJson);

  let sent = 0, removed = 0, skipped = 0;
  const errors = [];
  await Promise.all(subscriptions.map(async (sub) => {
    const isFCM = sub.endpoint?.startsWith('fcm://');
    if (isFCM) {
      const fcmToken = sub.endpoint.replace('fcm://', '');
      if (!fcmToken) { skipped++; return; }
      if (!fcmAccessToken || !fcmProjectId) { errors.push({ error: 'FCM not configured or token exchange failed' }); return; }
      try {
        // FCM v1 field placement: icon/color are ANDROID-only fields — they
        // must live in android.notification, NOT the generic notification object.
        const fcmMessage = {
          token: fcmToken,
          data: { url: absUrl(url) },
          android: { priority: 'high', notification: { tag: tag || undefined, channel_id: 'default', icon: 'ic_stat_notify', color: '#ef4444' } },
        };
        fcmMessage.notification = { title, body };
        const fcmResponse = await fetch(`https://fcm.googleapis.com/v1/projects/${fcmProjectId}/messages:send`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${fcmAccessToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: fcmMessage }),
        });
        if (fcmResponse.ok) sent++;
        else {
          const errBody = await fcmResponse.json().catch(() => ({}));
          const errStatus = errBody?.error?.status;
          if (errStatus === 'NOT_FOUND' || errStatus === 'UNREGISTERED') {
            await base44.asServiceRole.entities.PushSubscription.delete(sub.id).catch(() => {});
            removed++;
          } else errors.push({ error: `FCM HTTP ${fcmResponse.status}: ${JSON.stringify(errBody).slice(0, 300)}` });
        }
      } catch (err) { errors.push({ error: err.message || String(err) }); }
    } else {
      if (!vapidPublicKey || !vapidPrivateKey || !vapidSubject) { errors.push({ error: 'VAPID keys not configured' }); return; }
      try {
        webpush.setVapidDetails(vapidSubject, vapidPublicKey, vapidPrivateKey);
        const pushSubscription = { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh_key, auth: sub.auth_key } };
        await webpush.sendNotification(pushSubscription, JSON.stringify(notifData));
        sent++;
      } catch (err) {
        if (err?.statusCode === 410 || err?.statusCode === 404) {
          await base44.asServiceRole.entities.PushSubscription.delete(sub.id).catch(() => {});
          removed++;
        } else errors.push({ error: err.message || String(err) });
      }
    }
  }));
  return { sent, skipped, removed, errors };
}

// ── Helpers ─────────────────────────────────────────────────────────────
const unwrapEntityRecord = (r) => {
  if (!r || typeof r !== 'object') return null;
  if (r.data && typeof r.data === 'object') return { ...r.data, id: r.data.id || r.id };
  return r;
};

async function listAll(base44, entityName, sortField, limit = 2000) {
  const out = [];
  const res = await base44.asServiceRole.entities[entityName].list(sortField, limit);
  const rows = Array.isArray(res) ? res : (Array.isArray(res?.data) ? res.data : []);
  rows.forEach((r) => { const u = unwrapEntityRecord(r); if (u) out.push(u); });
  return out;
}

// Edmonton-time HH:MM for message contents (never UTC — sandbox runs UTC).
const edmTime = (iso) => {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Edmonton', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(iso));
  } catch (_) { return String(iso || ''); }
};

const DEFAULT_CONFIG = {
  enabled: true,
  window_minutes: 30,
  restarts_threshold: 4,     // app_start rows per user in window
  rate_limit_threshold: 5,   // rate-limit-matching rows per user in window
  errors_threshold: 12,      // level 'error' rows per user in window (rate-limit excluded)
  cooldown_minutes: 120,     // per user + issue type
  max_alerts_per_run: 5,
  log_fetch_limit: 3000,
};

const ISSUE_META = {
  app_restarts: {
    label: 'frequent app restarts',
    push_body: 'Frequent app restarts detected',
  },
  rate_limit: {
    label: 'repeated rate limit issues',
    push_body: 'Repeated rate limit issues detected',
  },
  errors: {
    label: 'repeated app errors',
    push_body: 'Repeated app errors detected',
  },
};

const RATE_LIMIT_RX = /\b429\b|rate.?limit/i;

// FALLBACK WARNINGS (owner spec Oct 13 2026): "server compute unavailable,
// using local compute" lines are graceful-degradation notices — the local
// compute handled the failure, the badge kept working. They mention 429/rate
// limit when the compute was rate-limited, which used to trip the rate_limit
// alert threshold over and over. A fallback line is neither a rate-limit hit
// nor an error; only REAL failures (the follow-up "reload attempt N failed"
// line, SDK 429s, level-error rows) count toward the thresholds.
const FALLBACK_WARN_RX = /server compute unavailable, using local compute/;

const classifyRow = (row) => {
  const msg = String(row.message || '');
  const isAppStart = row.event_type === 'app_start' || /\[DEVICE_HEALTH\] app_start/.test(msg);
  if (FALLBACK_WARN_RX.test(msg)) return { isAppStart: false, isRateLimit: false, isError: false };
  const isRateLimit = !isAppStart && RATE_LIMIT_RX.test(msg);
  const isError = row.level === 'error' && !isRateLimit && !isAppStart;
  return { isAppStart, isRateLimit, isError };
};

// ── Main ─────────────────────────────────────────────────────────────────
Deno.serve(async (req) => {
  const startedAt = Date.now();
  let payload = {};
  try { payload = await req.json(); } catch (_) {}
  const dryRun = !!payload?.dry_run;

  try {
    const base44 = createClientFromRequest(req);
    await requireAdminIfAuthenticated(base44);

    // ── Config (AppSettings 'app_issue_monitor') — abort on read failure
    // (weather-bar lesson: never blind-create on a transient read failure).
    const cfgRows = await base44.asServiceRole.entities.AppSettings.filter({ setting_key: SETTINGS_KEY }, '-updated_date', 50, 0).catch(() => null);
    if (!cfgRows) {
      return Response.json({ success: false, skipped_reason: 'config read failed — aborting instead of risking duplicate alerts' });
    }
    const cfg = { ...DEFAULT_CONFIG, ...(cfgRows[0]?.setting_value || {}) };
    if (cfg.enabled === false) {
      return Response.json({ success: true, skipped_reason: 'monitor_disabled' });
    }

    // ── Cooldown state (AppSettings 'app_issue_monitor_state').
    // Also abort on read failure — without state we cannot enforce cooldowns.
    const stateRows = await base44.asServiceRole.entities.AppSettings.filter({ setting_key: STATE_KEY }, '-updated_date', 50, 0).catch(() => null);
    if (!stateRows) {
      return Response.json({ success: false, skipped_reason: 'state read failed — aborting to avoid alert spam' });
    }
    // Duplicate same-key rows: converge on the freshest, delete the rest.
    if (stateRows.length > 1) {
      for (const extra of stateRows.slice(1)) {
        await base44.asServiceRole.entities.AppSettings.delete(extra.id).catch(() => {});
      }
    }
    const state = { lastAlertAt: {}, ...(stateRows[0]?.setting_value || {}) };
    const cooldownMs = (Number(cfg.cooldown_minutes) || 120) * 60 * 1000;
    const now = Date.now();

    // ── Names come from AppUser, NOT the platform login (owner request
    // Nov 4 2026: "replace the platform user names, kingsway.shoppers, with the
    // AppData user names, Kingsway"). RemoteLogEntry.user_name carries the
    // Base44 platform login, so every id is resolved through AppUser.user_id.
    const prettyUserName = (raw: string) => {
      const base = String(raw || '').split('@')[0].split('.')[0].replace(/[_-]+/g, ' ').trim();
      if (!base) return 'User';
      return base.charAt(0).toUpperCase() + base.slice(1);
    };
    const userNameById = new Map<string, string>();
    let ownerName = 'App Owner';
    try {
      const appUsers = await listAll(base44, 'AppUser', '-updated_date', 2000);
      for (const a of appUsers || []) {
        if (a?.user_id && a?.user_name) userNameById.set(String(a.user_id), String(a.user_name));
      }
      if (userNameById.get(OWNER_PLATFORM_USER_ID)) ownerName = userNameById.get(OWNER_PLATFORM_USER_ID) as string;
    } catch (err) {
      console.log('[appIssueMonitor] AppUser lookup failed (non-fatal):', err?.message || String(err));
    }

    // ── Scan the log window.
    const cutoff = now - (Number(cfg.window_minutes) || 30) * 60 * 1000;
    let rows = [];
    try {
      rows = await listAll(base44, 'RemoteLogEntry', '-created_date', Number(cfg.log_fetch_limit) || 3000);
    } catch (err) {
      return Response.json({ success: false, skipped_reason: 'RemoteLogEntry read failed', error: err?.message || String(err) });
    }

    const perUser = new Map();
    let inWindow = 0;
    for (const row of rows) {
      if (!row?.user_id) continue;
      const tsRaw = row.created_date || row.timestamp;
      const ts = tsRaw ? new Date(tsRaw).getTime() : 0;
      if (!ts || ts < cutoff) continue; // rows are newest-first; timestamps can jitter from buffered flushes
      inWindow++;
      const { isAppStart, isRateLimit, isError } = classifyRow(row);
      if (!isAppStart && !isRateLimit && !isError) continue;

      const uid = row.user_id;
      if (!perUser.has(uid)) {
        const resolvedName = userNameById.get(String(uid)) || prettyUserName(row.user_name);
        perUser.set(uid, { user_id: uid, user_name: resolvedName, appStarts: 0, rateLimits: 0, errors: 0, samples: [], deviceCounts: new Map() });
      }
      const u = perUser.get(uid);
      if (row.device_identifier) u.deviceCounts.set(row.device_identifier, (u.deviceCounts.get(row.device_identifier) || 0) + 1);
      if (isAppStart) {
        u.appStarts++;
        if (u.samples.length < 4) u.samples.push(`${edmTime(tsRaw)} · app started`);
      } else if (isRateLimit) {
        u.rateLimits++;
        if (u.samples.length < 4) u.samples.push(`${edmTime(tsRaw)} · ${String(row.message || '').slice(0, 140)}`);
      } else if (isError) {
        u.errors++;
        if (u.samples.length < 4) u.samples.push(`${edmTime(tsRaw)} · ${String(row.message || '').slice(0, 140)}`);
      }
    }

    // ── Resolve registered device names (owner request Oct 13 2026: pushes
    // must say WHICH registered device — desktop, laptop, tablet, phone —
    // so e.g. the two Callingwood computers can be told apart).
    let deviceNameById = new Map(); // device_identifier -> device_name
    try {
      const userDevices = await listAll(base44, 'UserDevice', '-updated_date', 500);
      for (const ud of userDevices) {
        if (ud?.device_identifier && ud?.device_name) {
          const existing = deviceNameById.get(ud.device_identifier);
          // Keep the most recently updated record's name if duplicates exist.
          if (!existing) deviceNameById.set(ud.device_identifier, String(ud.device_name));
        }
      }
    } catch (err) {
      console.log('[appIssueMonitor] UserDevice read failed — falling back to raw identifiers:', err?.message || String(err));
    }
    const deviceLabelFor = (u) => {
      if (!u || !u.deviceCounts || u.deviceCounts.size === 0) return null;
      const entries = Array.from(u.deviceCounts.entries())
        .sort((a, b) => b[1] - a[1]) // most hits first
        .slice(0, 3)
        .map(([ident, hits]) => {
          const name = deviceNameById.get(ident);
          return name ? (u.deviceCounts.size > 1 ? `${name} (${hits})` : name) : (ident || 'unregistered');
        });
      const extra = u.deviceCounts.size > 3 ? `, +${u.deviceCounts.size - 3} more` : '';
      return entries.join(', ') + extra;
    };

    // ── Detect issues per user.
    const alerts = [];
    for (const u of perUser.values()) {
      const candidates = [];
      if (u.appStarts >= (Number(cfg.restarts_threshold) || 4)) candidates.push('app_restarts');
      if (u.rateLimits >= (Number(cfg.rate_limit_threshold) || 5)) candidates.push('rate_limit');
      if (u.errors >= (Number(cfg.errors_threshold) || 12)) candidates.push('errors');
      for (const type of candidates) {
        // Owner request (Oct 13 2026): the owner's primary phone restarts on
        // every preview-update reload — expected behavior, not an issue. Never
        // alert (in-app or push) on the owner's own app restarts. Rate-limit and
        // error alerts for the owner are unaffected.
        if (type === 'app_restarts' && u.user_id === OWNER_PLATFORM_USER_ID) continue;
        const key = `${u.user_id}:${type}`;
        const last = state.lastAlertAt[key] ? new Date(state.lastAlertAt[key]).getTime() : 0;
        if (last && now - last < cooldownMs) continue; // cooldown active
        alerts.push({ type, user: u });
      }
    }
    alerts.sort((a, b) => (b.user.appStarts + b.user.rateLimits + b.user.errors) - (a.user.appStarts + a.user.rateLimits + a.user.errors));
    const capped = alerts.slice(0, Number(cfg.max_alerts_per_run) || 5);

    const results = [];
    // ── COMBINED OWNER PUSH (owner request Nov 3 2026) ─────────────────────
    // "can I just get one single push notification for all of them" — one push
    // PER ALERT meant four stores with the same oversize-broadcast error woke
    // the phone four times in the same minute. Every alert still gets its own
    // in-app App Issues message (the detail lives there), but the phone now
    // gets exactly ONE push per run, listing every affected device.
    const pushItems = [];
    let pushUrlBest = null;
    for (const alert of capped) {
      const meta = ISSUE_META[alert.type];
      const u = alert.user;
      const isOwner = u.user_id === OWNER_PLATFORM_USER_ID;
      const deviceLabel = deviceLabelFor(u);
      const deviceNote = deviceLabel ? ` (device: ${deviceLabel})` : '';

      // Owner message — description + affected user.
      const countLine =
        alert.type === 'app_restarts' ? `${u.appStarts} app starts within the last ${cfg.window_minutes} minutes.`
        : alert.type === 'rate_limit' ? `${u.rateLimits} rate limit hits within the last ${cfg.window_minutes} minutes.`
        : `${u.errors} app errors within the last ${cfg.window_minutes} minutes.`;
      // ONE LINE PER ITEM (owner request Nov 4 2026): no inline runs and no
      // dash bullets — the user, the device, the count and every recorded event
      // each stand on their own message line.
      // ── LINE-PER-ITEM LAYOUT (owner request Nov 5 2026) ──────────────────
      //   Issue detected:
      //   Repeated app errors on:
      //   THE-DESKTOP(Editor) (30).
      //   The-Laptop (6).
      //   THE-DESKTOP(PWA) (2).
      //   24 app errors within the last 30 minutes.
      //   Recent activity @ 02:01: Realtime broadcast for AdminMetricsSummary ... 
      // Every device gets its own line with its own hit count and a full stop,
      // and every recorded event gets its own "Recent activity @ time:" line
      // instead of a header plus a bullet run.
      const labelLine = `${String(meta.label || '').charAt(0).toUpperCase()}${String(meta.label || '').slice(1)} on:`;
      const deviceLines = Array.from(u.deviceCounts.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([ident, hits]) => {
          const name = deviceNameById.get(ident) || (ident || 'unregistered');
          return `${name} (${hits}).`;
        });
      const lines = ['Issue detected:'];
      if (!isOwner) lines.push(`User: ${u.user_name}`);
      lines.push(labelLine);
      if (deviceLines.length > 0) lines.push(...deviceLines);
      lines.push(countLine);
      for (const sample of u.samples) {
        const raw = String(sample || '');
        const m = raw.match(/^(\d{1,2}:\d{2}(?:\s*[AaPp][Mm])?)\s*[·:]\s*(.*)$/);
        lines.push(m ? `Recent activity @ ${m[1]}: ${m[2]}` : `Recent activity: ${raw}`);
      }
      if (!isOwner) lines.push('The user has been notified in-app.');
      const ownerContent = lines.join('\n');

      // Affected-user message — the issue was detected and the developer notified.
      const userContent =
        `We automatically detected a problem with the app on this device: ${meta.label}.\n` +
        `${isOwner ? 'You are the developer, so no one else was notified.' : 'The developer has been notified and is looking into it.'}\n` +
        `No action is needed from you right now.`;

      if (dryRun) {
        results.push({ type: alert.type, user_id: u.user_id, user_name: u.user_name, dry_run: true, devices: deviceLabelFor(u), counts: { appStarts: u.appStarts, rateLimits: u.rateLimits, errors: u.errors } });
        continue;
      }

      // Owner in-app message (from "App Issues").
      const ownerMessage = await base44.asServiceRole.entities.Message.create({
        sender_id: APP_ISSUES_SENDER_ID,
        sender_name: APP_ISSUES_SENDER_NAME,
        receiver_id: OWNER_PLATFORM_USER_ID,
        receiver_name: ownerName,
        conversation_id: [APP_ISSUES_SENDER_ID, OWNER_PLATFORM_USER_ID].sort().join('_'),
        content: ownerContent,
        read: false,
      }).catch((err) => { console.error('[appIssueMonitor] owner Message create failed:', err?.message || String(err)); return null; });

      // Affected-user in-app message (skipped for the owner).
      if (!isOwner) {
        await base44.asServiceRole.entities.Message.create({
          sender_id: APP_ISSUES_SENDER_ID,
          sender_name: APP_ISSUES_SENDER_NAME,
          receiver_id: u.user_id,
          receiver_name: u.user_name,
          conversation_id: [APP_ISSUES_SENDER_ID, u.user_id].sort().join('_'),
          content: userContent,
          read: false,
        }).catch((err) => { console.error('[appIssueMonitor] user Message create failed:', err?.message || String(err)); });
      }

      // Queue for the SINGLE combined owner push sent after the loop. Each line
      // keeps the pieces the owner asked for on Oct 13 2026: WHICH registered
      // device (so the two Callingwood computers differ) and WHAT the issue was.
      const firstName = String(u.user_name || 'User').trim().split(/\s+/)[0];
      const primaryDevice = deviceLabel ? deviceLabel.split(' (')[0].split(',')[0].trim() : null;
      const countForType = alert.type === 'app_restarts' ? u.appStarts : alert.type === 'rate_limit' ? u.rateLimits : u.errors;
      // OWNER SPEC (Nov 19 2026): issue labels are capitalised in the push.
      const shortType = alert.type === 'app_restarts' ? 'Restarts' : alert.type === 'rate_limit' ? 'Rate limits' : 'Errors';
      const who = primaryDevice ? `${isOwner ? 'Your Device' : firstName} (${primaryDevice})` : (isOwner ? 'Your Device' : firstName);
      pushItems.push(`${who}: ${shortType} ${countForType}`);
      if (!pushUrlBest && ownerMessage?.id) pushUrlBest = `/?app_issue_message=${ownerMessage.id}`;
      const push = null;

      state.lastAlertAt[`${u.user_id}:${alert.type}`] = new Date(now).toISOString();
      results.push({
        type: alert.type,
        user_id: u.user_id,
        user_name: u.user_name,
        counts: { appStarts: u.appStarts, rateLimits: u.rateLimits, errors: u.errors },
        devices: deviceLabel,
        owner_message_id: ownerMessage?.id || null,
        push,
      });
    }

    // ── ONE push for the whole run (owner request Nov 3 2026).
    let combinedPush = null;
    if (!dryRun && pushItems.length > 0) {
      const shown = pushItems.slice(0, 4);
      const extra = pushItems.length > shown.length ? ` +${pushItems.length - shown.length} more` : '';
      // OWNER SPEC (Nov 19 2026): the header is ALWAYS just "App Issue" — the
      // device name already appears in each body line, so repeating it in the
      // title was duplicated information. Body lists device + issue per line:
      //   App Issue
      //   Sharuk (Android Mobile): Restarts 4
      //   Your Device (The-Desktop(Editor)): Errors 22
      const title = 'App Issue';
      // One device/issue per line so the notification reads as a list.
      const body = shown.join('\n') + extra;
      // Same tag on every run: a new batch REPLACES the previous batch on the
      // device instead of stacking another notification on the lock screen.
      combinedPush = await sendPushToUser(base44, OWNER_PLATFORM_USER_ID, title, body, pushUrlBest || '/', 'app_issues');
    }

    // ── Persist cooldown state.
    if (!dryRun) {
      state.lastRunAt = new Date(now).toISOString();
      const stateRec = stateRows[0];
      if (stateRec?.id) {
        await base44.asServiceRole.entities.AppSettings.update(stateRec.id, { setting_value: state }).catch((err) => {
          console.error('[appIssueMonitor] state update failed:', err?.message || String(err));
        });
      } else {
        await base44.asServiceRole.entities.AppSettings.create({ setting_key: STATE_KEY, setting_value: state }).catch((err) => {
          console.error('[appIssueMonitor] state create failed:', err?.message || String(err));
        });
      }
    }

    return Response.json({
      success: true,
      dry_run: dryRun,
      window_minutes: cfg.window_minutes,
      logs_in_window: inWindow,
      users_with_activity: perUser.size,
      alerts_detected: alerts.length,
      alerts_sent: results.length,
      alerts: results,
      combined_push: combinedPush,
      cooldowns_active: Object.keys(state.lastAlertAt).length,
      duration_ms: Date.now() - startedAt,
    });
  } catch (error) {
    console.error('[appIssueMonitor] failed:', error);
    return Response.json({ error: error?.message || String(error), duration_ms: Date.now() - startedAt }, { status: error instanceof HttpError ? error.status : 500 });
  }
});
