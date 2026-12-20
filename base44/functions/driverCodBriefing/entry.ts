// driverCodBriefing — 9pm EVENING driver COD wrap-up (moved from 9am mornings).
// v3 owner wrap-up format (Oct 6 2026) — outstanding lines mirror collected lines:
// Cash/Cheque for finished in-hand payments, store abbreviation for future/unfinished.
// Audience: ONLY drivers who worked today (>=1 non-cancelled, non-cycling
// delivery today). Each such driver gets a push + in-app Message with the
// day's COD summary: COLLECTED today (cash/debit/cheque, per-item amounts)
// plus anything still outstanding (today's uncollected + older CODs from
// the SquareCatalogItems source of truth). Returns the full grouped JSON so
// the app-owner briefing can be composed and delivered (agent/WhatsApp).
// At 9pm MDT, UTC has already rolled over — the briefing date is computed in
// America/Edmonton, never from new Date().toISOString().
//
// Params: { dry_run?, owner_only?, test_driver_id? } — dry_run=true computes everything but does
// NOT send pushes (used for test runs).
// Params: { dry_run?, owner_only?, test_driver_id? } — dry_run=true computes everything but does
// NOT send pushes (used for test runs).
//
// Push delivery is INLINED (web-push VAPID + FCM v1 HTTP API) — this function
// must run unauthenticated from a scheduled workflow, so it cannot call
// sendPushNotification (which requires an authenticated user session), and
// cross-function base44.functions.invoke does not forward auth anyway.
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


class HttpError extends Error { constructor(s, m) { super(m); this.status = s; } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

  const userSettingsRecords = await base44.asServiceRole.entities.UserSettings.filter({ user_id: userId }).catch(() => []);
  const deviceProfiles = userSettingsRecords?.[0]?.device_settings_profiles || {};

  const subscriptions = await base44.asServiceRole.entities.PushSubscription.filter({ user_id: userId }).catch(() => []);
  console.log('[briefing] push target:', userId, '| subs:', subscriptions?.length || 0, '| fcm:', subscriptions?.filter((s) => s.endpoint?.startsWith('fcm://')).length || 0);
  if (!subscriptions || subscriptions.length === 0) return { sent: 0, skipped: 0, removed: 0, errors: [] };

  const notifData = { title, body, url: absUrl(url), tag: tag || undefined };

  const hasFcmSub = subscriptions.some((s) => s.endpoint?.startsWith('fcm://'));
  let fcmAccessToken = null;
  if (hasFcmSub && fcmServiceAccountJson && fcmProjectId) fcmAccessToken = await getFcmAccessToken(fcmServiceAccountJson);

  let sent = 0, removed = 0, skipped = 0;
  const errors = [];
  if (hasFcmSub) console.log('[briefing] FCM token acquired:', !!fcmAccessToken, '| vapid keys:', !!vapidPublicKey, !!vapidPrivateKey, !!vapidSubject);
  await Promise.all(subscriptions.map(async (sub) => {
    const isFCM = sub.endpoint?.startsWith('fcm://');
    // FCM (APK) subs always receive pushes; web subs honor device profiles.
    if (!isFCM) {
      const profile = sub.device_identifier ? deviceProfiles[sub.device_identifier] : null;
      if (profile && profile.notifications_enabled === false) { skipped++; return; }
    }
    if (isFCM) {
      const fcmToken = sub.endpoint.replace('fcm://', '');
      if (!fcmToken) { skipped++; return; }
      if (!fcmAccessToken || !fcmProjectId) { errors.push({ error: 'FCM not configured or token exchange failed' }); return; }
      try {
        // FCM v1 field placement: icon/color are ANDROID-only fields — they
        // must live in android.notification, NOT the generic notification
        // object. Putting them in the top-level notification causes
        // 400 INVALID_ARGUMENT ("Unknown name 'icon'/'color': Cannot find field")
        // which silently rejected every non-interactive push to the APKs.
        const fcmMessage = {
          token: fcmToken,
          data: { url: absUrl(url) },
          android: { priority: 'high', notification: { tag: tag || undefined, channel_id: 'default', icon: 'ic_stat_notify', color: '#22c55e' } },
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
const money = (v) => `$${(Number(v) || 0).toFixed(2)}`;
const extractPatientName = (itemName) => {
  const m = String(itemName || '').match(/\)[-\s]*(.+)$/);
  return m ? m[1].trim() : (String(itemName || '').trim() || 'Unknown');
};
// MM/DD from a YYYY-MM-DD date for compact display
// MONTH NAME + DAY (owner spec Nov 10 2026): the briefing's first line reads
// "Nov 10", not "11/10". Built from the ISO parts so no timezone can shift it.
const MONTH_ABBR = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const shortDate = (iso) => { const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})$/); return m ? `${MONTH_ABBR[Number(m[2]) - 1] || m[2]} ${Number(m[3])}` : (iso || ''); };
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthDay = (iso) => { const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})$/); return m ? `${MONTHS[Number(m[2]) - 1]} ${Number(m[3])}` : (iso || ''); };
// v2 wrap-up classification (owner spec, Sep 28 2026): cash collected is NOT
// yet processed through Square — it renders under Outstanding until processed.
// E-Transfer is CASH-LIKE (owner spec Nov 20 2026): it awaits the drawer /
// deposit exactly like cash, so it rides the same Outstanding bucket.
const CASH_LIKE_TYPES = ['cash', 'e-transfer', 'etransfer', 'e_transfer', 'e transfer'];
const isCashItem = (c) => (c.types || []).some((t) => CASH_LIKE_TYPES.includes(String(t).trim().toLowerCase()));
// Cash is only "awaiting Square processing" while it is NOT confirmed-collected.
// A sync-stamped cash COD (cod_confirmed_collected) has already been rung
// through the register — it counts as Collected like any Square tender.
const isUnrungCash = (c) => isCashItem(c) && c.confirmed !== true;
// v3 (owner spec, Oct 6 2026): cheques collected in-hand are ALSO not processed
// through Square until deposited/rung — they render under Outstanding as
// 'Cheque' alongside unrung cash, until confirmed-collected.
const isChequeItem = (c) => (c.types || []).some((t) => String(t).toLowerCase() === 'cheque');
const isUnrungManual = (c) => (isCashItem(c) || isChequeItem(c)) && c.confirmed !== true;
const manualType = (c) => (isChequeItem(c) ? 'Cheque' : 'Cash');
const firstNameUpper = (nm) => String(nm || '').trim().split(/\s+/)[0].toUpperCase();

async function listAll(base44, entityName, sortField, limit = 2000) {
  const out = [];
  // NOTE (Sep 15 2026): list errors are NOT swallowed anymore. A transient
  // list failure used to look like an empty catalog — which produced a
  // FALSE "clean slate" briefing. Now the error propagates and the run
  // fails loudly with no pushes sent.
  const res = await base44.asServiceRole.entities[entityName].list(sortField, limit);
  const rows = Array.isArray(res) ? res : (Array.isArray(res?.data) ? res.data : []);
  rows.forEach((r) => { const u = unwrapEntityRecord(r); if (u) out.push(u); });
  return out;
}
async function fetchByIds(base44, entityName, ids) {
  const out = [];
  const unique = Array.from(new Set(ids.filter(Boolean)));
  for (let i = 0; i < unique.length; i += 50) {
    const chunk = unique.slice(i, i + 50);
    const res = await base44.asServiceRole.entities[entityName].filter({ id: { $in: chunk } }).catch(() => []);
    (Array.isArray(res) ? res : []).forEach((r) => { const u = unwrapEntityRecord(r); if (u) out.push(u); });
    if (i + 50 < unique.length) await sleep(100);
  }
  return out;
}

// Find the App Owner's platform user. The owner resolves through the
// PLATFORM user database (role === 'admin' — the same check the frontend
// isAppOwner() uses), NOT the AppUser entity. Fallbacks stay in the platform
// DB too: role filter, then the pinned platform user id (Robert T — several
// users carry the 'admin' app role in AppUser, so only the platform DB is
// authoritative).
const OWNER_PLATFORM_USER_ID = '68570f3cd01bfa2d2408a9d7';
async function listPlatformUsers(base44) {
  const usersRes = await base44.asServiceRole.entities.User.list({ limit: 500 }).catch((e) => {
    console.log('[briefing] User.list error:', e?.message || String(e));
    return [];
  });
  const users = (Array.isArray(usersRes) ? usersRes : (Array.isArray(usersRes?.data) ? usersRes.data : []))
    .map((r) => unwrapEntityRecord(r)).filter(Boolean);
  console.log('[briefing] platform users listed:', users.length, '| admins:', users.filter((u) => u?.role === 'admin').length, '| roles sample:', users.slice(0, 5).map((u) => u?.role).join(','));
  return users;
}
async function findOwner(base44) {
  try {
    const users = await listPlatformUsers(base44);
    const admins = users.filter((u) => u?.role === 'admin');
    if (admins.length === 1) return admins[0];
    if (admins.length > 1) {
      // Multiple platform users carry role=admin (e.g. the workspace's
      // Superagent platform user shares the owner's name). The REAL app
      // owner is the one with registered push devices in this app.
      for (const a of admins) {
        const subs = await base44.asServiceRole.entities.PushSubscription.filter({ user_id: a.id }).catch(() => []);
        if (Array.isArray(subs) && subs.length) {
          console.log('[briefing] owner disambiguated by push subscriptions:', a.id, `(${(subs || []).length} subs)`);
          return a;
        }
      }
      // No admin has subs — prefer the pinned platform id.
      const pinnedAdmin = admins.find((a) => a.id === OWNER_PLATFORM_USER_ID);
      if (pinnedAdmin) return pinnedAdmin;
    }
  } catch (err) {
    console.log('[briefing] User.list path failed:', err?.message || String(err));
  }
  try {
    const adminRes = await base44.asServiceRole.entities.User.filter({ role: 'admin' }).catch((e) => {
      console.log('[briefing] User.filter(role=admin) error:', e?.message || String(e));
      return [];
    });
    const admins = (Array.isArray(adminRes) ? adminRes : []).map((r) => unwrapEntityRecord(r)).filter(Boolean);
    console.log('[briefing] User.filter(role=admin):', admins.length);
    if (admins.length) return admins[0];
  } catch (err) {
    console.log('[briefing] User.filter path failed:', err?.message || String(err));
  }
  try {
    const byIdRes = await base44.asServiceRole.entities.User.filter({ id: OWNER_PLATFORM_USER_ID }).catch((e) => {
      console.log('[briefing] User.filter(id) error:', e?.message || String(e));
      return [];
    });
    const byId = (Array.isArray(byIdRes) ? byIdRes : []).map((r) => unwrapEntityRecord(r)).filter(Boolean);
    console.log('[briefing] User.filter(pinned id):', byId.length, byId.map((u) => u?.role).join(','));
    if (byId.length) return byId[0];
  } catch (err) {
    console.log('[briefing] User.filter by-id path failed:', err?.message || String(err));
  }
  // Final fallback: the pinned platform user id. NOTE — the service role
  // CANNOT read the platform User collection (User.list/filter return 0
  // records from unauthenticated scheduled functions), so the role=admin
  // lookup above can never resolve here. The pinned id IS the platform
  // user with role=admin (Robert T) — a platform-DB identity, not an
  // AppUser one — verified by his devices' push subscriptions.
  console.log('[briefing] platform DB lookups unavailable — using pinned platform owner id');
  return { id: OWNER_PLATFORM_USER_ID, full_name: 'App Owner' };
}

// Edmonton-local date — the briefing runs at 9pm MDT, when UTC has already
// rolled to the next day, so new Date().toISOString() would give tomorrow.
function edmontonToday() {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Edmonton', year: 'numeric', month: '2-digit', day: '2-digit' });
  return fmt.format(new Date());
}

// ── LINE FORMATTING (owner spec Nov 19 2026) ────────────────────────────────
// Every tender / store abbreviation is capitalised and centred in a 4-character
// field so the columns line up: 'Cash', ' LD ', ' BD ', ' SC '. Debit and Credit
// are no longer shown.
function pad4(label) {
  let s = String(label || '').trim();
  if (!s) return '    ';
  if (s === s.toLowerCase()) s = s.length <= 2 ? s.toUpperCase() : s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
  if (s.length >= 4) return s.slice(0, 4);
  const left = Math.floor((4 - s.length) / 2);
  return ' '.repeat(left) + s + ' '.repeat(4 - s.length - left);
}

// '7 Collected:   $ 259.31' / '5 Outstanding: $  67.41' — count first, label
// padded to the width of 'Outstanding:', amount right-aligned. A zero count
// renders 'Collected: None' / 'Outstanding: None' instead.
function countLine(count, label, amount, money) {
  const head = String(count).padStart(1);
  if (!count) return `${label}: None`;
  return `${head} ${`${label}:`.padEnd(12)} ${money(amount)}`;
}

// ── BALANCES (est) lines — shared with the Square Balances page ─────────────
// Owner report Nov 3 2026: "the Balances are way too high. Not sure where the
// high amounts are coming from." The old inline tally added every CARD sale
// since the true-up and subtracted only pending + cash-awaiting, so COD money
// that never actually sat on the card accumulated (~$486 / $526 / $522 per
// store in a week). squareBalancesCompute (the page's own math) deducts the
// FULL outstanding COD set, so the briefing renders THAT payload verbatim:
// card = cardEstimate, loan = loanRemaining, folder = folder_start + the
// per-sale folder cents. Falls back to the newest stored snapshot if the
// cross-function invoke is unavailable, and says so when neither works.
async function buildBalanceLines(base44, opts = {}) {
  const cmoney = (amt) => `$${(Number(amt) || 0).toFixed(2).padStart(7)}`;
  const lmoney = (amt) => `$ ${(Number(amt) || 0).toFixed(2).padStart(7)}`;
  const cfgRows = (await base44.asServiceRole.entities.AppSettings.filter({ setting_key: 'square_balances' }).catch(() => [])) || [];
  const cfg = cfgRows?.[0]?.setting_value;
  if (!cfg?.locations?.length || !cfg.trued_up_at) return { lines: [], source: 'none', note: 'no config' };

  if (opts.freshen !== false) {
    await base44.functions.invoke('squareLedgerSync', { startDate: cfg.trued_up_at })
      .catch((e) => { console.log('[briefing] ledger freshen skipped:', e?.message || e); return null; });
  }

  let payload = null;
  let source = 'compute';
  try {
    const res = await base44.functions.invoke('squareBalancesCompute', { force: true });
    payload = res?.data?.payload || res?.payload || null;
  } catch (e) { console.log('[briefing] balances compute failed:', e?.message || e); }
  if (!payload?.byLocId?.length) {
    try {
      const rows = (await base44.asServiceRole.entities.SquareBalancesSnapshot.list('-version', 5, 0)) || [];
      const latestRaw = (rows || []).filter(Boolean).sort((a, b) => Number(b?.version || 0) - Number(a?.version || 0))[0];
      // Payload shards (owner spec Nov 3 2026): the record stores the summary as
      // p1..pN slices so no field trips the 10 KB realtime transport limit.
      let latest = latestRaw;
      if (latestRaw && !latestRaw.payload && Number(latestRaw.parts_count || 0) > 0) {
        let json = '';
        for (let i = 1; i <= Number(latestRaw.parts_count); i++) json += String(latestRaw[`p${i}`] ?? '');
        try { latest = { ...latestRaw, payload: JSON.parse(json) }; } catch { latest = latestRaw; }
      }
      if (latest?.payload?.byLocId?.length) { payload = latest.payload; source = `snapshot ${latest.computed_at || ''}`.trim(); }
    } catch (e) { console.log('[briefing] snapshot fallback failed:', e?.message || e); }
  }
  if (!payload?.byLocId?.length) return { lines: ['BALANCES (est): unavailable (open the Square Balances page)', ''], source: 'none', note: 'no payload' };

  const byLoc = new Map((payload.byLocId || []).map(([id, v]) => [String(id), v]));
  const nameById = new Map(((payload?.config?.locations) || cfg.locations || []).map((l) => [String(l.location_id), String(l.name || l.location_id)]));
  // Owner spec (Nov 19 2026): the BALANCES block labels each card line with the
  // STORE ABBREVIATION (BD / CW / LD), not the long Square location name.
  const abbrByLocId = new Map();
  try {
    const [storesRaw, cfgRows2] = await Promise.all([
      base44.asServiceRole.entities.Store.list().catch(() => []),
      base44.asServiceRole.entities.SquareLocationConfig.list().catch(() => []),
    ]);
    const locByCfg = new Map((cfgRows2 || []).map((c) => [String(c?.id || ''), String(c?.square_location_id || '')]));
    for (const st of (storesRaw || [])) {
      const loc = st?.square_location_config_id ? locByCfg.get(String(st.square_location_config_id)) : '';
      if (loc && st?.abbreviation) abbrByLocId.set(loc, String(st.abbreviation).trim());
    }
  } catch (e) { console.log('[briefing] store abbr map failed:', e?.message || e); }
  let folderTotalC = Math.round(Number(cfg.folder_start || 0) * 100);
  for (const [, dc] of (payload?.deliveryCredits || [])) folderTotalC += Math.round(Number(dc?.folder || 0) * 100);
  let codOutC = 0;
  for (const [, v] of (payload?.byLocId || [])) codOutC += Math.round(Number(v?.pendingDeducted || 0) * 100);

  // Owner format (Nov 3 2026): "<Store>: $  53.90 Loan $ 2732.17" — "$" then the
  // amount right-aligned in 7 columns (widest case $9999.99), so small balances
  // carry only the padding they need; loans keep one space after the "$".
  const lines = ['BALANCES (est):'];
  for (const loc of (cfg.locations || [])) {
    const v = byLoc.get(String(loc.location_id));
    if (!v) continue;
    const name = abbrByLocId.get(String(loc.location_id))
      || String(loc.abbreviation || '').trim()
      || nameById.get(String(loc.location_id))
      || String(loc.name || loc.location_id);
    lines.push(`${name}: ${cmoney(v.cardEstimate)} Loan ${lmoney(v.loanRemaining)}`);
  }
  lines.push(`Folder ${cmoney(folderTotalC / 100)}`);
  lines.push(`CODs out ${cmoney(codOutC / 100)} (not yet on the card)`);
  lines.push('');
  return { lines, source, note: '' };
}

async function handleBriefing(base44, params = {}) {
  const dryRun = !!params?.dry_run;
  // PREVIEW ONLY (owner request Nov 19 2026): build exactly what each driver's
  // individual in-app message would say and return it, without creating any
  // Message rows and without sending a single push.
  const previewOnly = !!params?.preview_only;
  // OWNER REQUEST (Nov 19 2026): "resend me the full COD briefing in the new
  // format as an in-app message". Builds the owner copy, writes it to the COD
  // Briefing thread, and sends NO push and NO driver messages.
  const ownerInAppOnly = !!params?.owner_in_app_only;
  // OWNER REQUEST (Nov 19 2026): deliver each driver's own copy to the owner as
  // an in-app message too, so he can see exactly what every driver received.
  const driverCopiesToOwner = !!params?.driver_copies_to_owner;
  const testDriverId = params?.test_driver_id || null;
  const ownerOnly = !!params?.owner_only;
  const correctionTag = params?.correction_tag || ''; // e.g. 'CORRECTION — ' prepended to every push title
  const startedAt = Date.now();

  const today = edmontonToday();

  // ZERO-NOISE diagnostic (Nov 3 2026): render the BALANCES lines only — no
  // driver pass, no pushes — so the balance source and format can be verified
  // without sending a briefing to anyone.
  if (params?.balances_preview) {
    const bal = await buildBalanceLines(base44, { freshen: params?.freshen !== false });
    // Plain object — Deno.serve wraps handleBriefing's return in Response.json.
    return { balances_preview: true, source: bal.source, note: bal.note || null, lines: bal.lines };
  }

  console.log('[briefing] invoked. dry_run:', dryRun, '| test_driver_id:', testDriverId || 'none', '| date:', today);

  // 1. Today's deliveries — define who WORKED today and the day's COD activity.
  const todaysDeliveriesRaw = await base44.asServiceRole.entities.Delivery.filter({ delivery_date: today }).catch((e) => {
    console.log('[briefing] FATAL: today Delivery.filter failed:', e?.message || String(e));
    return null;
  });
  if (todaysDeliveriesRaw === null) {
    return { success: false, error: 'Today Delivery.filter failed — no briefing sent (cannot distinguish clean from broken).', duration_ms: Date.now() - startedAt };
  }
  const todaysDeliveries = (Array.isArray(todaysDeliveriesRaw) ? todaysDeliveriesRaw : []).map(unwrapEntityRecord).filter(Boolean);
  console.log('[briefing] today\'s deliveries:', todaysDeliveries.length);

  // Worked today = ≥1 non-cancelled, non-cycling-marker delivery today.
  const worked = new Map(); // driverId -> { driver_id, driver_name, deliveries }
  for (const d of todaysDeliveries) {
    if (!d?.driver_id || d.status === 'cancelled' || d.is_cycling_marker) continue;
    if (!worked.has(d.driver_id)) worked.set(d.driver_id, { driver_id: d.driver_id, driver_name: d.driver_name || 'Unknown driver', deliveries: 0 });
    worked.get(d.driver_id).deliveries += 1;
  }
  if (testDriverId) {
    if (!worked.has(testDriverId)) {
      return { success: false, error: `Test driver ${testDriverId} did not work today (${today}) — no briefing data.`, duration_ms: Date.now() - startedAt };
    }
    for (const k of Array.from(worked.keys())) if (k !== testDriverId) worked.delete(k);
  }
  console.log('[briefing] worked-today drivers:', Array.from(worked.values()).map((w) => w.driver_name).join(', ') || 'none');

  // 2. Day COD activity per worked driver (from today's deliveries).
  const patientIds = new Set(); const storeIdsNeeded = new Set();
  const codTodayByDriver = new Map(); // driverId -> [{ amount, collected, types, patient_id, store_id, delivery_id }]
  for (const d of todaysDeliveries) {
    if (!d?.driver_id || d.status === 'cancelled' || d.is_cycling_marker) continue;
    const codAmt = Number(d.cod_total_amount_required) || 0;
    if (codAmt <= 0) continue;
    const pays = (Array.isArray(d.cod_payments) ? d.cod_payments : []).filter((p) => Number(p?.amount || 0) > 0);
    const types = Array.from(new Set(pays.map((p) => String(p?.type || 'Unknown'))));
    if (!codTodayByDriver.has(d.driver_id)) codTodayByDriver.set(d.driver_id, []);
    // `confirmed` = the sync stamped cod_confirmed_collected (a real Square order
    // matched this delivery — the store HAS rung it). A confirmed CASH COD is
    // fully processed through Square and belongs under Collected, NOT Outstanding
    // (owner report, Sep 30 2026: the briefing kept listing ring-through cash
    // CODs as outstanding all evening = the "stale data" complaint).
    codTodayByDriver.get(d.driver_id).push({ delivery_id: d.id, amount: codAmt, collected: pays.length > 0, confirmed: d.cod_confirmed_collected === true, types, patient_id: d.patient_id || null, store_id: d.store_id || null });
    if (d.patient_id) patientIds.add(d.patient_id);
    if (d.store_id) storeIdsNeeded.add(d.store_id);
  }

  // 3. OLDER outstanding CODs (SquareCatalogItems — source of truth, pruned daily).
  let catalogItems = [];
  try {
    catalogItems = await listAll(base44, 'SquareCatalogItems', '-updated_date');
  } catch (err) {
    console.log('[briefing] FATAL: SquareCatalogItems list failed:', err?.message || String(err));
    return { success: false, error: `SquareCatalogItems list failed: ${err?.message || String(err)}`, duration_ms: Date.now() - startedAt };
  }
  const seenCodKeys = new Set();
  catalogItems = catalogItems.filter((x) => {
    // Include item_name + amount even when delivery_id is present — a single
    // delivery can legitimately carry TWO distinct catalog line items (a
    // multi-item Square order). Keying on delivery_id alone collapsed those
    // into one, silently dropping the second item from the briefing.
    const key = `${x.delivery_id || 'nodel'}|${x.item_name}|${x.amount}|${x.store_id}`;
    if (seenCodKeys.has(key)) return false;
    seenCodKeys.add(key);
    return true;
  });
  console.log('[briefing] catalog items (deduped):', catalogItems.length);

  // Map catalog items → deliveries (driver + date)
  const deliveryIds = catalogItems.map((x) => x.delivery_id).filter(Boolean);
  const olderDeliveries = await fetchByIds(base44, 'Delivery', deliveryIds);
  const olderDeliveryById = new Map(olderDeliveries.map((d) => [d?.id, d]));
  const olderByDriver = new Map(); // driverId -> [{ amount, patient_name, delivery_date, store_id }]
  const driverNameById = new Map(); // driverId -> driver_name (for non-worked driver sections)
  const unassigned = [];
  for (const item of catalogItems) {
    const del = item.delivery_id ? olderDeliveryById.get(item.delivery_id) : null;
    const entry = {
      item_name: item.item_name,
      amount: Number(item.amount) || 0,
      delivery_date: item.delivery_date || del?.delivery_date || null,
      patient_name: extractPatientName(item.item_name),
      delivery_status: del?.status || null,
      store_id: del?.store_id || null,
    };
    if (!del?.driver_id) { unassigned.push(entry); continue; }
    // Track driver names for the owner copy (non-worked drivers too).
    if (del.driver_name) driverNameById.set(del.driver_id, del.driver_name);
    // For drivers who WORKED today, only pre-today items belong here (today's
    // items are covered by the day section). For non-worked drivers, keep
    // every item — the owner copy reports ALL uncollected CODs across the
    // fleet, not just today's drivers.
    if (worked.has(del.driver_id) && String(entry.delivery_date || '') >= today) continue;
    if (entry.store_id) storeIdsNeeded.add(entry.store_id);
    if (!olderByDriver.has(del.driver_id)) olderByDriver.set(del.driver_id, []);
    olderByDriver.get(del.driver_id).push(entry);
  }

  // 4. Patient + store lookups for compact line rendering.
  const patients = await fetchByIds(base44, 'Patient', Array.from(patientIds));
  const patientNameById = new Map(patients.map((p) => [p.id, p.full_name || p.name || 'Unknown']));
  const stores = await fetchByIds(base44, 'Store', Array.from(storeIdsNeeded));
  const storeAbbrById = new Map(stores.map((s) => [s.id, s.abbreviation || (s.name || '').slice(0, 2)]));

  // 5. Per-driver briefing objects (worked-today drivers only).
  const driverBriefings = [];
  for (const w of worked.values()) {
    const cods = (codTodayByDriver.get(w.driver_id) || []).map((c) => ({
      amount: c.amount,
      collected: c.collected,
      confirmed: c.confirmed,
      types: c.types,
      patient_name: (c.patient_id && patientNameById.get(c.patient_id)) || 'Unknown',
      store_abbreviation: c.store_id ? (storeAbbrById.get(c.store_id) || '—') : '—',
    }));
    const collected = cods.filter((c) => c.collected);
    const uncollectedToday = cods.filter((c) => !c.collected);
    const older = olderByDriver.get(w.driver_id) || [];
    const outstandingTotal = uncollectedToday.reduce((s, c) => s + c.amount, 0) + older.reduce((s, c) => s + c.amount, 0);
    driverBriefings.push({
      driver_id: w.driver_id,
      driver_name: w.driver_name,
      deliveries_today: w.deliveries,
      collected_today: { count: collected.length, amount: Math.round(collected.reduce((s, c) => s + c.amount, 0) * 100) / 100, items: collected },
      uncollected_today: { count: uncollectedToday.length, amount: Math.round(uncollectedToday.reduce((s, c) => s + c.amount, 0) * 100) / 100, items: uncollectedToday },
      older_outstanding: {
        count: older.length,
        amount: Math.round(older.reduce((s, c) => s + c.amount, 0) * 100) / 100,
        items: older
          .map((c) => ({ ...c, store_abbreviation: c.store_id ? (storeAbbrById.get(c.store_id) || '—') : '—' }))
          .sort((a, b) => String(a.delivery_date || '').localeCompare(String(b.delivery_date || ''))),
      },
      outstanding_total: Math.round(outstandingTotal * 100) / 100,
    });
  }
  // OWNER SPEC (Oct 9 2026 night): drivers must appear in the SAME order the
  // app shows them — AppUser.sort_order first, then name (parity with the
  // client's sortUsers in src/components/utils/sorting.jsx). Replaces the old
  // amount-descending order. Keyed on BOTH AppUser.user_id and AppUser.id
  // (delivery driver_id is the platform user id).
  const appUserOrder = new Map();
  try {
    const appUsers = await listAll(base44, 'AppUser', '-updated_date').catch(() => []);
    for (const au of appUsers || []) {
      const so = Number.isFinite(au?.sort_order) ? Number(au.sort_order) : null;
      if (so == null) continue;
      if (au?.id) appUserOrder.set(String(au.id), so);
      if (au?.user_id) appUserOrder.set(String(au.user_id), so);
    }
  } catch (_) { /* ordering falls back to name sort */ }
  const orderOf = (b) => {
    const o = appUserOrder.get(String(b.driver_id));
    return o != null ? o : Infinity;
  };
  driverBriefings.sort((a, b) => {
    const oa = orderOf(a), ob = orderOf(b);
    if (oa !== ob) return oa - ob;
    return String(a.driver_name || '').localeCompare(String(b.driver_name || ''));
  });

  // Resolve the App Owner once — used both to skip his individual driver
  // briefing (he gets the All Drivers copy instead) and to deliver it.
  let ownerUser = null;
  if (!dryRun || ownerInAppOnly) ownerUser = await findOwner(base44);

  // ── DUPLICATE-RUN GUARD (owner report Dec 16 2026) ──────────────────────
  // "We also got 2 COD WRAP-UP sent in app everyday lately." The 9pm workflow
  // ran its agent step twice (the run log shows step 1 completed and step 2
  // started), so the function was invoked twice and every driver and the owner
  // got two copies about 30 seconds apart — Dec 15 and Dec 16 both show two
  // owner copies and two Sharuk copies, written by two different service
  // identities. The workflow is now a single plain function call, and this
  // guard makes a second run on the same day a no-op: if today's owner copy is
  // already in the COD Briefing thread, nothing is sent; a driver whose copy is
  // already there is skipped individually. A deliberate re-send passes
  // force:true (or correction_tag / test_driver_id / owner_in_app_only), and a
  // dry run / preview / balances preview is never blocked.
  const force = !!params?.force;
  const guardApplies = !force && !dryRun && !previewOnly && !ownerInAppOnly && !ownerOnly
    && !testDriverId && !correctionTag && !driverCopiesToOwner;
  let alreadySentDrivers = [];
  if (guardApplies) {
    try {
      const recent = await base44.asServiceRole.entities.Message
        .filter({ sender_id: 'cod_briefing' }, '-created_date', 200)
        .catch(() => []);
      const cutoff = Date.now() - 12 * 60 * 60 * 1000;
      const fresh = (Array.isArray(recent) ? recent : [])
        .map(unwrapEntityRecord)
        .filter((m) => m && m.created_date && new Date(m.created_date).getTime() >= cutoff);
      const ownerHeader = `COD WRAP-UP: ${monthDay(today)}`;
      const driverHeader = `COD Wrap-Up: ${shortDate(today)}`;
      const ownerDone = fresh.find((m) => String(m.content || '').startsWith(ownerHeader)
        && (!ownerUser?.id || String(m.receiver_id || '') === String(ownerUser.id)));
      alreadySentDrivers = fresh
        .filter((m) => String(m.content || '').startsWith(driverHeader))
        .map((m) => String(m.receiver_id || ''));
      if (ownerDone) {
        console.log('[briefing] DUPLICATE RUN — today\'s wrap-up is already in the thread (message', ownerDone.id, '); nothing sent.');
        return {
          success: true,
          skipped: 'already_sent_today',
          date: today,
          existing_owner_message_id: ownerDone.id,
          drivers_already_sent: alreadySentDrivers.length,
          duration_ms: Date.now() - startedAt,
        };
      }
    } catch (err) {
      console.log('[briefing] duplicate-run guard failed (sending anyway):', err?.message || String(err));
      alreadySentDrivers = [];
    }
  }

  // 6. Driver pushes (skip in dry-run / owner_only) — only drivers with
  // something to report (collected, uncollected, or older outstanding).
  const pushes = [];
  const driverPreviews = [];
  const driverCopies = [];
  if (previewOnly || (ownerInAppOnly && driverCopiesToOwner) || (!ownerInAppOnly && !dryRun && !ownerOnly)) {
    for (const g of driverBriefings) {
      // The App Owner does NOT get an individual driver briefing on days he
      // drives — the All Drivers owner copy already covers him.
      if (ownerUser?.id && g.driver_id === ownerUser.id) continue;
      // Duplicate-run guard: this driver already has today's copy in the thread.
      if (alreadySentDrivers.includes(String(g.driver_id || ''))) {
        console.log('[briefing] duplicate run — skipped driver', g.driver_name, '(already sent today)');
        continue;
      }
      const hasCollected = g.collected_today.count > 0;
      // v3 (Oct 6 2026): outstanding lines formatted like collected lines —
      // $ amount-<store abbr>-<patient name> for future/unfinished deliveries.
      // Older-than-today items keep the date as a suffix on the name.
      const outstandingItems = [
        ...g.uncollected_today.items.map((c) => ({ amount: c.amount, type_label: c.store_abbreviation || g.store_abbreviation, label: c.patient_name })),
        ...g.older_outstanding.items.map((c) => ({ amount: c.amount, type_label: c.store_abbreviation || g.store_abbreviation, label: `${c.patient_name}${String(c.delivery_date || '') === today ? '' : ` (${shortDate(c.delivery_date || '')})`}` })),
      ];
      const outstandingCount = g.uncollected_today.count + g.older_outstanding.count;
      if (!hasCollected && outstandingCount === 0) {
        if (previewOnly) driverPreviews.push({ driver_id: g.driver_id, driver_name: g.driver_name, skipped: true, body: '(no message — no COD activity today)' });
        continue; // worked today, zero COD activity — no push
      }
      // OWNER SPEC (Nov 19 2026) — driver copy:
      //   2 Collected: $ 45.09
      //   Nothing outstanding — clean slate.
      // or
      //   1 Outstanding: $ 17.48
      //   $ 17.48- KW -Rhonda Courtoreille (Nov 14)
      // Collected rows are counted only (no per-item lines); each outstanding row
      // gets its own line with the tender/store code padded to 4 characters.
      const driverMoney = (amt) => `$ ${(Number(amt) || 0).toFixed(2)}`;
      const lines = [];
      lines.push(countLine(g.collected_today.count, 'Collected', g.collected_today.amount, driverMoney));
      if (outstandingCount > 0) {
        lines.push(countLine(outstandingCount, 'Outstanding', g.outstanding_total, driverMoney));
        for (const c of outstandingItems) lines.push(`${driverMoney(c.amount)}-${pad4(c.type_label)}-${c.label}`);
      } else {
        lines.push('Nothing outstanding — clean slate.');
      }
      const body = [
        `${testDriverId ? 'TEST — ' : ''}COD Wrap-Up: ${shortDate(today)}`,
        '',
        ...lines,
      ].join('\n');
      // OWNER REQUEST (Dec 2 2026): the notification title already reads
      // 'COD Wrap-Up: <date>', so the push body must not repeat it as its first
      // line. The in-app copy above keeps the header.
      const pushBody = lines.join('\n');
      const title = `${testDriverId ? 'TEST — ' : ''}${correctionTag}COD Wrap-Up: ${shortDate(today)}`;
      if (previewOnly) {
        // body = in-app copy (keeps the header), push_body = what the tray shows.
        driverPreviews.push({ driver_id: g.driver_id, driver_name: g.driver_name, skipped: false, body, push_body: pushBody });
        continue; // preview only — nothing is written or sent
      }
      if (ownerInAppOnly && driverCopiesToOwner) {
        driverCopies.push({ driver_id: g.driver_id, driver_name: g.driver_name, body });
        continue; // owner gets a copy below — the driver is not messaged
      }
      // In-app Message copy in the same system 'COD Briefing' thread shape.
      let inAppMessageId = null;
      try {
        const created = await base44.asServiceRole.entities.Message.create({
          sender_id: 'cod_briefing',
          sender_name: 'COD Briefing',
          receiver_id: g.driver_id,
          receiver_name: g.driver_name,
          conversation_id: ['cod_briefing', g.driver_id].sort().join('_'),
          content: body,
          read: false,
          message_type: 'text',
        });
        inAppMessageId = created?.id || null;
      } catch (err) {
        console.log('[briefing] Message.create failed:', err?.message || String(err));
      }
      const chatUrl = `/?openChat=cod_briefing&openChatName=${encodeURIComponent('COD Briefing')}`;
      const result = await sendPushToUser(base44, g.driver_id, title, pushBody, chatUrl, `cod-briefing-${today}`);
      pushes.push({ driver_id: g.driver_id, driver_name: g.driver_name, in_app_message_id: inAppMessageId, ...result });
      console.log('[briefing] push result:', JSON.stringify({ driver: g.driver_name, ...result }));
      await sleep(150);
    }
  }

  // ── App Owner copy: full per-driver breakdown of the day's COD wrap-up ──
  let ownerPush = null;
  let ownerBodyOut = null;
  if ((!dryRun && !previewOnly) || ownerInAppOnly) {
    try {
      const owner = ownerUser;
      if (owner?.id) {
        const ownerName = owner.full_name || owner.name || 'App Owner';
        // ── v2 owner wrap-up format (Sep 28 2026) ──
        // TOTAL block up top, blank-line-separated driver blocks (first-name
        // headers), cash-collected CODs reclassified into Outstanding (they
        // are collected but not yet processed through Square), Pushes footer.
        const sections = [];
        for (const g of driverBriefings) {
          const hadCods = g.collected_today.count + g.uncollected_today.count + g.older_outstanding.count > 0;
          if (!hadCods) { sections.push({ name: firstNameUpper(g.driver_name), noActivity: true, deliveries: g.deliveries_today }); continue; }
          const sq = g.collected_today.items.filter((c) => !isUnrungManual(c));
          const cash = g.collected_today.items.filter(isUnrungManual);
          // v3 (owner spec, Oct 6 2026): outstanding lines formatted like
          // collected lines — 'Cash'/'Cheque' for finished (in-hand, not yet
          // processed through Square) deliveries, store abbreviation for
          // future/unfinished ones. Older-than-today items keep the date as a
          // suffix on the name so aging info isn't lost.
          const out = [
            ...cash.map((c) => ({ amount: c.amount, type_label: manualType(c), label: c.patient_name })),
            ...g.uncollected_today.items.filter((c) => c.confirmed !== true).map((c) => ({ amount: c.amount, type_label: c.store_abbreviation, label: c.patient_name })),
            ...g.older_outstanding.items.map((c) => ({ amount: c.amount, type_label: c.store_abbreviation, label: `${c.patient_name}${String(c.delivery_date || '') === today ? '' : ` (${shortDate(c.delivery_date)})`}` })),
          ];
          sections.push({
            name: firstNameUpper(g.driver_name),
            sq,
            sqAmt: Math.round(sq.reduce((acc, c) => acc + c.amount, 0) * 100) / 100,
            out,
            outAmt: Math.round(out.reduce((acc, c) => acc + c.amount, 0) * 100) / 100,
          });
        }
        // Non-worked drivers with outstanding CODs — fleet-wide completeness.
        const workedIds2 = new Set(driverBriefings.map((g) => g.driver_id));
        const noStopSections = [];
        for (const [driverId, items] of olderByDriver.entries()) {
          if (workedIds2.has(driverId) || !items.length) continue;
          const drvName = driverNameById.get(driverId) || 'Unknown driver';
          const out = items.map((c) => ({ amount: c.amount, type_label: c.store_id ? (storeAbbrById.get(c.store_id) || '—') : '—', label: `${c.patient_name}${String(c.delivery_date || '') === today ? '' : ` (${shortDate(c.delivery_date || '')})`}` }));
          noStopSections.push({ name: `${firstNameUpper(drvName)} (NO STOPS TODAY)`, out, outAmt: Math.round(out.reduce((acc, c) => acc + c.amount, 0) * 100) / 100 });
        }
        // Fleet totals across everything rendered.
        let cTotal = 0, cCount = 0, oTotal = 0, oCount = 0;
        const amtStrs = [];
        for (const sec of sections) {
          if (sec.noActivity) continue;
          cTotal += sec.sqAmt; cCount += sec.sq.length; oTotal += sec.outAmt; oCount += sec.out.length;
          amtStrs.push(sec.sqAmt.toFixed(2), ...sec.sq.map((c) => c.amount.toFixed(2)), sec.outAmt.toFixed(2), ...sec.out.map((c) => c.amount.toFixed(2)));
        }
        for (const sec of noStopSections) { oTotal += sec.outAmt; oCount += sec.out.length; amtStrs.push(sec.outAmt.toFixed(2), ...sec.out.map((c) => c.amount.toFixed(2))); }
        cTotal = Math.round(cTotal * 100) / 100; oTotal = Math.round(oTotal * 100) / 100;
        amtStrs.push(cTotal.toFixed(2), oTotal.toFixed(2));
        const mw = Math.max(...amtStrs.map((x) => x.length), 5);
        const money = (amt) => `$ ${amt.toFixed(2).padStart(mw)}`;
        // OWNER SPEC (Nov 19 2026): counts come first, and a zero count reads
        // 'Collected: None' / 'Outstanding: None' rather than $0.00.
        const lines = [];
        lines.push('TOTAL:');
        lines.push(countLine(cCount, 'Collected', cTotal, money));
        lines.push(countLine(oCount, 'Outstanding', oTotal, money));
        lines.push('');
        for (const sec of sections) {
          if (sec.noActivity) { lines.push(`${sec.name} - No COD today.`); lines.push(''); continue; }
          lines.push(`${sec.name}:`);
          lines.push(countLine(sec.sq.length, 'Collected', sec.sqAmt, money));
          lines.push(countLine(sec.out.length, 'Outstanding', sec.outAmt, money));
          for (const c of sec.out) lines.push(`${money(c.amount)} · ${pad4(c.type_label)} · ${c.label}`);
          lines.push('');
        }
        for (const sec of noStopSections) {
          lines.push(`${sec.name}:`);
          lines.push(countLine(sec.out.length, 'Outstanding', sec.outAmt, money));
          for (const c of sec.out) lines.push(`${money(c.amount)} · ${pad4(c.type_label)} · ${c.label}`);
          lines.push('');
        }
        // ── Card / Loan / Folder balance estimates (owner-only section) ──
        // SINGLE SOURCE OF TRUTH (owner report Nov 3 2026: "the Balances are way
        // too high. Not sure where the high amounts are coming from"): this used
        // to tally the ledger itself — it added every card sale since the true-up
        // and subtracted only the small pending + cash-awaiting figure, so COD
        // money that never sat on the card piled up (~$500 per store a week:
        // Bonnie Doon read $539.90 instead of $53.90). buildBalanceLines reuses
        // the Square Balances page compute, so the two can never drift again.
        try {
          const bal = await buildBalanceLines(base44);
          if (bal.lines.length) lines.push(...bal.lines);
          console.log('[briefing] balances source:', bal.source, bal.note || '');
        } catch (e) {
          console.log('[briefing] balance estimates failed:', e?.message || e);
        }
        if (unassigned.length) lines.push(`Unassigned: ${unassigned.length} COD${unassigned.length === 1 ? '' : 's'} (no driver on delivery)`, '');
        lines.push('Pushes:');
        lines.push(ownerInAppOnly ? 'not sent (in-app only).' : pushes.map((pr) => {
          const nm = firstNameUpper(pr.driver_name);
          if (pr.sent > 0) return `${nm} ${pr.sent} sent`;
          const why = pr.errors && pr.errors.length ? String(pr.errors[0]).slice(0, 40) : 'no active subscription';
          return `${nm} 0 (${why})`;
        }).join(', ') + '.');
        const title = `${ownerOnly ? 'TEST — ' : ''}${correctionTag}COD WRAP-UP: ${monthDay(today)}`;
        const ownerBody = [title, '', ...lines].join('\n');
        ownerBodyOut = ownerBody;
        // OWNER REQUEST (Dec 2 2026): the push title already reads
        // 'COD WRAP-UP: <date>' and the tray showed it twice. The push body now
        // starts at TOTAL:; the in-app copy keeps the header line.
        const ownerPushBody = lines.join('\n');
        let ownerMessageId = null;
        try {
          const created = await base44.asServiceRole.entities.Message.create({
            sender_id: 'cod_briefing',
            sender_name: 'COD Briefing',
            receiver_id: owner.id,
            receiver_name: ownerName,
            conversation_id: ['cod_briefing', owner.id].sort().join('_'),
            content: ownerBody,
            read: false,
            message_type: 'text',
          });
          ownerMessageId = created?.id || null;
        } catch (err) {
          console.log('[briefing] owner Message.create failed:', err?.message || String(err));
        }
        // OWNER REQUEST (Nov 19 2026): each driver's own copy is posted into the
        // owner's COD Briefing thread too, headed by the driver's name, so the
        // owner sees exactly what that driver was sent. No driver is messaged
        // and no push is sent in this mode.
        const driverCopyIds = [];
        if (ownerInAppOnly && driverCopies.length) {
          for (const dc of driverCopies) {
            try {
              const created = await base44.asServiceRole.entities.Message.create({
                sender_id: 'cod_briefing',
                sender_name: 'COD Briefing',
                receiver_id: owner.id,
                receiver_name: ownerName,
                conversation_id: ['cod_briefing', owner.id].sort().join('_'),
                content: `Driver copy — ${firstNameUpper(dc.driver_name)}\n\n${dc.body}`,
                read: false,
                message_type: 'text',
              });
              if (created?.id) driverCopyIds.push({ driver_name: dc.driver_name, message_id: created.id });
            } catch (err) {
              console.log('[briefing] driver copy message failed:', dc.driver_name, err?.message || String(err));
            }
            await sleep(150);
          }
        }
        if (ownerInAppOnly) {
          ownerPush = { owner_id: owner.id, owner_name: ownerName, in_app_message_id: ownerMessageId, driver_copies: driverCopyIds, push: 'skipped (in-app only)' };
          console.log('[briefing] owner in-app only — message', ownerMessageId, '— no push sent');
        } else {
          const chatUrl = `/?openChat=cod_briefing&openChatName=${encodeURIComponent('COD Briefing')}`;
          const result = await sendPushToUser(base44, owner.id, title, ownerPushBody, chatUrl, `cod-briefing-owner-${today}`);
          ownerPush = { owner_id: owner.id, owner_name: ownerName, in_app_message_id: ownerMessageId, ...result };
          console.log('[briefing] owner push result:', JSON.stringify(result));
        }
      } else {
        console.log('[briefing] No App Owner found (platform role admin) — owner push skipped.');
        ownerPush = { skipped: true, reason: 'No platform user with role=admin found' };
      }
    } catch (err) {
      console.log('[briefing] owner briefing failed:', err?.message || String(err));
      ownerPush = { error: err?.message || String(err) };
    }
  }

  // v2 semantics: Collected = Square-processed tenders only; Outstanding
  // includes reclassified cash (not yet processed through Square).
  let tcCount = 0, tcAmt = 0, toCount = 0, toAmt = 0;
  for (const g of driverBriefings) {
    const sq = g.collected_today.items.filter((c) => !isUnrungManual(c));
    const cash = g.collected_today.items.filter(isUnrungManual);
    const uncollectedUnconfirmed = g.uncollected_today.items.filter((c) => c.confirmed !== true);
    tcCount += sq.length;
    tcAmt += sq.reduce((acc, c) => acc + c.amount, 0);
    toCount += uncollectedUnconfirmed.length + g.older_outstanding.count + cash.length;
    toAmt += uncollectedUnconfirmed.reduce((acc, c) => acc + c.amount, 0) + g.older_outstanding.amount + cash.reduce((acc, c) => acc + c.amount, 0);
  }
  const totals = {
    worked_drivers: driverBriefings.length,
    collected_count: tcCount,
    collected_amount: Math.round(tcAmt * 100) / 100,
    outstanding_count: toCount,
    outstanding_amount: Math.round(toAmt * 100) / 100,
  };

  return {
    success: true,
    dry_run: dryRun,
    preview_only: previewOnly,
    owner_in_app_only: ownerInAppOnly,
    owner_body: ownerBodyOut,
    driver_copies: driverCopies.map((dc) => ({ driver_name: dc.driver_name, body: dc.body })),
    owner_only: ownerOnly,
    driver_previews: driverPreviews,
    briefing_date: today,
    generated_at: new Date().toISOString(),
    totals,
    drivers: driverBriefings,
    unassigned_items: unassigned,
    pushes,
    owner_push: ownerPush,
    duration_ms: Date.now() - startedAt,
  };
}


Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    await requireAdminIfAuthenticated(base44);
    let params = {};
    try { params = await req.json(); } catch { params = {}; }
    if (params?.diagnostic_users) {
      const users = await listPlatformUsers(base44);
      return Response.json({
        count: users.length,
        admins: users.filter((u) => u?.role === 'admin').map((u) => ({ id: u.id, role: u.role, full_name: u.full_name })),
        sample: users.slice(0, 10).map((u) => ({ id: u.id, role: u.role, full_name: u?.full_name, keys: Object.keys(u).slice(0, 20) })),
      });
    }
    if (params?.diagnostic_fcm_project) {
      const fcmServiceAccountJson = Deno.env.get('FCM_SERVICE_ACCOUNT_JSON');
      let projectId = null, clientEmail = null;
      try { const c = JSON.parse(fcmServiceAccountJson || '{}'); projectId = c.project_id; clientEmail = c.client_email; } catch {}
      return Response.json({ fcm_service_account_configured: !!fcmServiceAccountJson, project_id: projectId, client_email: clientEmail });
    }
    return Response.json(await handleBriefing(base44, params));
  } catch (error) {
    const status = error?.status || 500;
    return Response.json({ error: error?.message || 'Internal Server Error' }, { status });
  }
});