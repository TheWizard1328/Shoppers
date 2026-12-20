// payrollConfirmRemind — twice-daily payroll confirmation reminders.
//
// OWNER SPEC (Dec 1 2026):
//   1. DRIVERS: once a pay cycle has ENDED, push at 9 AM and 6 PM Edmonton every
//      day until the driver confirms, the recorded paid amount reaches the amount
//      to be paid, or the payroll is finalized.
//   2. The driver push carries a Confirm action button where the device supports
//      it (Android web/PWA); elsewhere the tap opens the payroll page.
//   3. ADMINS of that city + company get their own push once every driver on the
//      cycle has confirmed, OR on day 3 after the cutoff if some never confirm —
//      whichever comes first. It repeats 9 AM / 6 PM until the payroll is
//      finalized or every driver is paid in full. Its Finalize button opens the
//      payroll page with the finalize flow armed; it never finalizes by itself.
//   4. Driver pushes stop the moment the payroll is finalized.
//
// FIELD RULE (critical, same as payrollArrearsRemind): Payroll stores gross and
// net SWAPPED. `gross_pay` is the TRUE NET owed (the UI's "Net"), `net_pay` is
// the gross. "Amount to be paid" here is gross_pay.
//
// SAFETY: dry_run DEFAULTS TO TRUE. Nothing is pushed unless the caller passes
// { dry_run: false }; the scheduled workflows pass that explicitly.
//
// Params: { dry_run?: boolean }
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


class HttpError extends Error { constructor(s: number, m: string) { super(m); (this as any).status = s; } }

const requireAdminIfAuthenticated = async (b44: any) => {
  const ok = await b44.auth.isAuthenticated().catch(() => false);
  if (!ok) return null; // scheduled / service runs are unauthenticated
  const u = await b44.auth.me().catch(() => null);
  if (u?.role !== 'admin') throw new HttpError(403, 'Forbidden: Admin access required');
  return u;
};

// ── FCM HTTP v1 access token ────────────────────────────────────────────────
let _cachedFcmToken: any = null;
function base64UrlEncode(input: any) {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : new Uint8Array(input);
  let str = '';
  for (const b of bytes) str += String.fromCharCode(b);
  return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function pemToArrayBuffer(pem: string) {
  const b64 = pem.replace('-----BEGIN PRIVATE KEY-----', '').replace('-----END PRIVATE KEY-----', '').replace(/\s+/g, '');
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}
async function getFcmAccessToken(serviceAccountJson: string) {
  const now = Math.floor(Date.now() / 1000);
  if (_cachedFcmToken && _cachedFcmToken.expiresAt - 60 > now) return _cachedFcmToken.token;
  let creds: any;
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
  const json: any = await res.json().catch(() => null);
  if (!res.ok || !json?.access_token) return null;
  _cachedFcmToken = { token: json.access_token, expiresAt: now + 3600 };
  return json.access_token;
}

// ── Push sending (inlined parity with payrollArrearsRemind) ────────────────
async function sendPushToUser(b44: any, userId: string, title: string, body: string, url: string, tag: string, extra: any = {}) {
  const vapidPublicKey = Deno.env.get('VAPID_PUBLIC_KEY');
  const vapidPrivateKey = Deno.env.get('VAPID_PRIVATE_KEY');
  const vapidSubject = Deno.env.get('VAPID_SUBJECT');
  const fcmServiceAccountJson = Deno.env.get('FCM_SERVICE_ACCOUNT_JSON');
  let fcmProjectId = null;
  try { fcmProjectId = fcmServiceAccountJson ? JSON.parse(fcmServiceAccountJson).project_id : null; } catch { fcmProjectId = null; }

  const userSettingsRecords = await b44.asServiceRole.entities.UserSettings.filter({ user_id: userId }).catch(() => []);
  const deviceProfiles = userSettingsRecords?.[0]?.device_settings_profiles || {};
  const subscriptions = await b44.asServiceRole.entities.PushSubscription.filter({ user_id: userId }).catch(() => []);
  if (!subscriptions || subscriptions.length === 0) return { sent: 0, skipped: 0, removed: 0, errors: [], subscribed: false };

  const notifData: any = {
    title,
    body,
    url: absUrl(url),
    tag: tag || undefined,
    timestamp: Date.now(),
    // action buttons (Android Chrome/PWA only — iOS ignores them)
    actions: Array.isArray(extra.actions) && extra.actions.length ? extra.actions : undefined,
    data: extra.data || undefined,
  };
  const hasFcmSub = subscriptions.some((s: any) => s.endpoint?.startsWith('fcm://'));
  let fcmAccessToken = null;
  if (hasFcmSub && fcmServiceAccountJson && fcmProjectId) fcmAccessToken = await getFcmAccessToken(fcmServiceAccountJson);

  let sent = 0, removed = 0, skipped = 0;
  const errors: any[] = [];
  await Promise.all(subscriptions.map(async (sub: any) => {
    const isFCM = sub.endpoint?.startsWith('fcm://');
    if (!isFCM) {
      const profile = sub.device_identifier ? deviceProfiles[sub.device_identifier] : null;
      if (profile && profile.notifications_enabled === false) { skipped++; return; }
    }
    if (isFCM) {
      const fcmToken = sub.endpoint.replace('fcm://', '');
      if (!fcmToken) { skipped++; return; }
      if (!fcmAccessToken || !fcmProjectId) { errors.push({ error: 'FCM not configured or token exchange failed' }); return; }
      try {
        // The APK renders FCM notifications natively, which cannot show action
        // buttons without a native change — the tap opens the payroll page.
        const fcmMessage: any = {
          token: fcmToken,
          data: { url: absUrl(url), ...(extra.data || {}) },
          android: { priority: 'high', notification: { tag: tag || undefined, channel_id: 'default', icon: 'ic_stat_notify', color: '#22c55e' } },
          notification: { title, body },
        };
        const fcmResponse = await fetch(`https://fcm.googleapis.com/v1/projects/${fcmProjectId}/messages:send`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${fcmAccessToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: fcmMessage }),
        });
        if (fcmResponse.ok) sent++;
        else {
          const errBody: any = await fcmResponse.json().catch(() => ({}));
          const errStatus = errBody?.error?.status;
          if (errStatus === 'NOT_FOUND' || errStatus === 'UNREGISTERED') {
            await b44.asServiceRole.entities.PushSubscription.delete(sub.id).catch(() => {});
            removed++;
          } else errors.push({ error: `FCM HTTP ${fcmResponse.status}` });
        }
      } catch (err: any) { errors.push({ error: err.message || String(err) }); }
    } else {
      if (!vapidPublicKey || !vapidPrivateKey || !vapidSubject) { errors.push({ error: 'VAPID keys not configured' }); return; }
      try {
        webpush.setVapidDetails(vapidSubject, vapidPublicKey, vapidPrivateKey);
        const pushSubscription = { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh_key, auth: sub.auth_key } };
        await webpush.sendNotification(pushSubscription, JSON.stringify(notifData));
        sent++;
      } catch (err: any) {
        if (err?.statusCode === 410 || err?.statusCode === 404) {
          await b44.asServiceRole.entities.PushSubscription.delete(sub.id).catch(() => {});
          removed++;
        } else errors.push({ error: err.message || String(err) });
      }
    }
  }));
  return { sent, skipped, removed, errors, subscribed: true };
}

// ── Helpers ────────────────────────────────────────────────────────────────
const EDMONTON = 'America/Edmonton';

const edmontonParts = (d = new Date()) => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: EDMONTON, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hour12: false,
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value || '';
  return { y: get('year'), mo: get('month'), d: get('day'), hour: Number(get('hour')) };
};
const edmontonTodayKey = (d = new Date()) => { const p = edmontonParts(d); return `${p.y}-${p.mo}-${p.d}`; };

const round2 = (n: any) => Math.round((Number(n) || 0) * 100) / 100;
const dayOnly = (v: any) => String(v || '').slice(0, 10);
const isBlank = (v: any) => v === null || v === undefined || (typeof v === 'string' && v.trim() === '');
const money = (n: any) => `$${(Number(n) || 0).toFixed(2)}`;

/** Whole days from a YYYY-MM-DD day key to today's Edmonton day key. */
function daysSince(dayKey: string, todayKey: string) {
  const a = new Date(`${dayKey}T00:00:00Z`).getTime();
  const b = new Date(`${todayKey}T00:00:00Z`).getTime();
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.round((b - a) / 86400000);
}

async function listAll(entity: any, sort = '-created_date') {
  const out: any[] = [];
  const PAGE = 500;
  for (let skip = 0; skip < 5000; skip += PAGE) {
    const page = await entity.list(sort, PAGE, skip).catch(() => null);
    if (!Array.isArray(page) || page.length === 0) break;
    out.push(...page);
    if (page.length < PAGE) break;
  }
  return out;
}

/** Derive the real cycle from the period span (same rule as the arrears job). */
function deriveCycle(cycle: any, startStr: string, endStr: string) {
  const key = String(cycle || '').toLowerCase().replace(/[-\s_]/g, '');
  const s = new Date(`${startStr}T00:00:00Z`);
  const e = new Date(`${endStr}T00:00:00Z`);
  const span = Math.round((e.getTime() - s.getTime()) / 86400000) + 1;
  if (!Number.isFinite(span) || span <= 0) return key || 'semimonthly';
  if (span >= 26) return 'monthly';
  if (span <= 8) return 'weekly';
  const startDay = Number(String(startStr).slice(8, 10));
  if (startDay === 1 || startDay === 16) return 'semimonthly';
  if (span <= 15) return 'biweekly';
  return key || 'semimonthly';
}

const CONFIRMED_STATUSES = ['driver_finalized', 'admin_finalized', 'paid'];
const FINALIZED_STATUSES = ['admin_finalized', 'paid'];

/** Everything this job needs to know about one payroll row. */
function describe(r: any, todayKey: string) {
  const end = dayOnly(r?.pay_period_end);
  const start = dayOnly(r?.pay_period_start);
  const net = round2(r?.gross_pay);          // SWAPPED: gross_pay IS the true net
  const blankPaid = isBlank(r?.paid_amount);
  const paid = blankPaid ? 0 : round2(r?.paid_amount);
  const owed = round2(net - paid);
  const status = String(r?.status || 'draft');
  const confirmed = CONFIRMED_STATUSES.includes(status);
  const finalized = FINALIZED_STATUSES.includes(status);
  // "Paid in full" = the recorded paid amount has reached the amount to be paid.
  const paidInFull = !blankPaid && net > 0 && paid >= net - 0.005;
  return {
    id: r?.id, driver_id: String(r?.driver_id || ''),
    city_id: r?.city_id || null, company_id: r?.company_id || null,
    start, end, cycle: deriveCycle(r?.pay_period_type, start, end),
    net, paid, owed, blank_paid: blankPaid,
    status, confirmed, finalized, paid_in_full: paidInFull,
    deliveries: Number(r?.total_deliveries) || 0,
    days_since_end: end ? daysSince(end, todayKey) : 0,
    needs_confirm: !confirmed && !finalized && !paidInFull,
  };
}

Deno.serve(async (req) => {
  try {
    const b44 = createClientFromRequest(req);
    await requireAdminIfAuthenticated(b44);
    const body = await req.json().catch(() => ({}));
    const dryRun = body?.dry_run !== false; // SAFE DEFAULT: no sends

    const db = b44.asServiceRole.entities;
    const [payrolls, appUsers] = await Promise.all([
      listAll(db.Payroll, '-pay_period_end'),
      listAll(db.AppUser),
    ]);

    const today = edmontonTodayKey();
    const hour = edmontonParts().hour;
    const slot = hour < 12 ? 'am' : 'pm';

    const userByUserId = new Map<string, any>();
    for (const u of appUsers) if (u?.user_id) userByUserId.set(String(u.user_id), u);

    // ── SCOPE: the newest finished cycle per driver ────────────────────────
    // Same guard as the arrears job: only cycles that have ENDED, and only those
    // ending within 7 days of the newest finished end across the table, so this
    // can never resurrect May/June rows or chase former drivers.
    const finishedEnds = payrolls
      .map((r: any) => dayOnly(r?.pay_period_end))
      .filter((e: string) => !!e && e < today)
      .sort();
    const maxEnd = finishedEnds.length ? finishedEnds[finishedEnds.length - 1] : null;
    const windowStart = maxEnd
      ? new Date(new Date(`${maxEnd}T00:00:00Z`).getTime() - 7 * 86400000).toISOString().slice(0, 10)
      : null;

    const latest = new Map<string, any>();
    for (const r of payrolls) {
      const driverId = r?.driver_id;
      const end = dayOnly(r?.pay_period_end);
      if (!driverId || !end || end >= today) continue;
      if (windowStart && end < windowStart) continue;
      const cur = latest.get(driverId);
      if (!cur || end > dayOnly(cur.pay_period_end)) latest.set(driverId, r);
    }

    const rows = [...latest.values()].map((r) => describe(r, today));

    // ── DRIVERS WITH NO ROW YET ────────────────────────────────────────────
    // The payroll page only creates a draft Payroll row for a driver when
    // somebody opens that period. A driver whose cycle has ended but who has no
    // row yet is by definition unconfirmed, so they still get the reminder — it
    // just has no amount and no Confirm button (the tap opens payroll, where
    // confirming creates the row). Deliveries in the newest finished period are
    // the source of truth for who worked it.
    const coveredDrivers = new Set(rows.map((d) => d.driver_id));
    const newestRows = [...latest.values()].filter((r) => dayOnly(r?.pay_period_end) === maxEnd);
    if (maxEnd && newestRows.length) {
      const starts = newestRows.map((r) => dayOnly(r?.pay_period_start)).filter(Boolean).sort();
      const periodStart = starts[0] || windowStart;
      const periodEnd = maxEnd;
      // Date-scoped read (the deliveries table is far too big to scan twice a day).
      const del = await db.Delivery
        .filter({ delivery_date: { $gte: periodStart, $lte: periodEnd } }, '-delivery_date', 2000)
        .catch(() => []);
      const workedInPeriod = new Map<string, { count: number; city_id: any; company_id: any }>();
      for (const dv of del) {
        const dk = dayOnly(dv?.delivery_date);
        const driverId = dv?.driver_id;
        if (!driverId || !dk || dk < periodStart || dk > periodEnd) continue;
        const cur = workedInPeriod.get(String(driverId)) || { count: 0, city_id: null, company_id: null };
        cur.count += 1;
        workedInPeriod.set(String(driverId), cur);
      }
      for (const [driverId, info] of workedInPeriod) {
        if (coveredDrivers.has(driverId)) continue;
        const u = userByUserId.get(driverId);
        if (!u || u.status !== 'active') continue;
        const cycle = deriveCycle(u.pay_cycle_type, periodStart, periodEnd);
        rows.push({
          id: null, driver_id: driverId,
          city_id: u.city_id || null, company_id: u.company_id || null,
          start: periodStart, end: periodEnd, cycle,
          net: 0, paid: 0, owed: 0, blank_paid: true,
          status: 'draft', confirmed: false, finalized: false, paid_in_full: false,
          deliveries: info.count, days_since_end: daysSince(periodEnd, today),
          needs_confirm: true, no_record: true,
        } as any);
      }
    }

    // ── DRIVER PUSHES ──────────────────────────────────────────────────────
    const driverMessages = rows.filter((d) => d.needs_confirm).map((d) => {
      const name = userByUserId.get(d.driver_id)?.user_name || 'Driver';
      const span = `${d.start} to ${d.end}`;
      const hasAmount = !d.no_record && d.net > 0;
      return {
        driver_id: d.driver_id,
        driver_name: name,
        payroll_id: d.id,
        period_end: d.end,
        net: d.net,
        paid: d.paid,
        title: slot === 'am' ? 'Payroll ready to confirm' : 'Payroll still not confirmed',
        body: slot === 'am'
          ? (hasAmount
            ? `${span}: ${money(d.net)} is ready to check. Confirm it in the app.`
            : `${span} payroll is ready to check. Confirm it in the app.`)
          : (hasAmount
            ? `${span}: we still do not have your confirmation. Confirm it in the app.`
            : `${span}: we still do not have your confirmation. Confirm it in the app.`),
        url: '/DriverPayroll',
        tag: `payroll-confirm-${d.end}`,
      };
    });

    // ── ADMIN PUSHES (per city + company) ─────────────────────────────────
    const groups = new Map<string, any>();
    for (const d of rows) {
      if (d.deliveries <= 0) continue;                 // empty placeholder rows never block "all confirmed"
      const key = `${d.city_id || 'none'}|${d.company_id || 'none'}`;
      if (!groups.has(key)) groups.set(key, { city_id: d.city_id, company_id: d.company_id, rows: [] });
      groups.get(key).rows.push(d);
    }

    // A driver with no company_id must not become his own one-man admin group:
    // fold him into the city's company group when that city has exactly one.
    const companiesByCity = new Map<string, Set<string>>();
    for (const d of rows) {
      if (!d.city_id || !d.company_id || d.deliveries <= 0) continue;
      const set = companiesByCity.get(String(d.city_id)) || new Set<string>();
      set.add(String(d.company_id));
      companiesByCity.set(String(d.city_id), set);
    }
    for (const d of rows) {
      if (!d.city_id || d.company_id || d.deliveries <= 0) continue;
      const only = companiesByCity.get(String(d.city_id));
      if (!only || only.size !== 1) continue;
      const companyId = [...only][0];
      const fromKey = `${d.city_id}|none`;
      const toKey = `${d.city_id}|${companyId}`;
      const from = groups.get(fromKey);
      if (!from) continue;
      if (!groups.has(toKey)) groups.set(toKey, { city_id: d.city_id, company_id: companyId, rows: [] });
      groups.get(toKey).rows.push(d);
      from.rows = from.rows.filter((x: any) => x !== d);
      if (!from.rows.length) groups.delete(fromKey);
    }

    const adminMessages: any[] = [];
    for (const [key, g] of groups) {
      const gRows = g.rows;
      if (!gRows.length) continue;
      const finalizedAll = gRows.every((d: any) => d.finalized);
      const paidAll = gRows.every((d: any) => d.paid_in_full);
      if (finalizedAll || paidAll) continue;           // nothing left to finalize
      const confirmedCount = gRows.filter((d: any) => d.confirmed || d.paid_in_full).length;
      const allConfirmed = confirmedCount === gRows.length;
      // Owner rule (Dec 1 2026): start when every driver has confirmed, OR on
      // day 3 after the cutoff even if some never confirmed.
      const oldest = gRows.reduce((a: any, d: any) => (d.days_since_end > a ? d.days_since_end : a), 0);
      const day3 = oldest >= 3;
      if (!allConfirmed && !day3) continue;

      const anyRow = gRows[0];
      const span = `${anyRow.start} to ${anyRow.end}`;
      adminMessages.push({
        group: key,
        city_id: g.city_id,
        company_id: g.company_id,
        period_end: anyRow.end,
        title: allConfirmed ? 'Payroll ready to finalize' : 'Payroll can be finalized',
        body: allConfirmed
          ? `All ${gRows.length} driver${gRows.length === 1 ? '' : 's'} confirmed ${span}. Finalize when you are ready.`
          : `${confirmedCount} of ${gRows.length} drivers confirmed ${span}. Finalize to close the cycle.`,
        url: '/DriverPayroll?finalize=1',
        tag: `payroll-finalize-${anyRow.end}-${key}`,
      });
    }

    // Admin recipients: active admins of that city + company. An admin with no
    // city assigned is treated as global for the company.
    const adminTargets = (cityId: string | null, companyId: string | null) => {
      return appUsers.filter((u: any) => {
        if (!u || u.status !== 'active') return false;
        const roles = Array.isArray(u.app_roles) ? u.app_roles : [];
        if (!roles.includes('admin')) return false;
        if (companyId && u.company_id && String(u.company_id) !== String(companyId)) return false;
        if (companyId && !u.company_id) return false;
        if (!cityId) return true;
        if (!u.city_id && !(Array.isArray(u.city_ids) && u.city_ids.length)) return true;
        if (String(u.city_id) === String(cityId)) return true;
        return Array.isArray(u.city_ids) && u.city_ids.some((c: any) => String(c) === String(cityId));
      });
    };

    const plan: any = {
      checked_at: new Date().toISOString(),
      code_version: 'confirm-remind-1',
      today,
      slot,
      dry_run: dryRun,
      cycle_rows: rows,
      driver_messages: driverMessages,
      admin_messages: adminMessages,
      sends: [],
    };

    if (dryRun) return Response.json(plan);

    // ── Live sends ─────────────────────────────────────────────────────────
    for (const msg of driverMessages) {
      const res = await sendPushToUser(b44, msg.driver_id, msg.title, msg.body, msg.url, msg.tag, {
        actions: msg.payroll_id ? [{ action: 'confirm_payroll', title: 'Confirm' }] : undefined,
        data: msg.payroll_id ? { payroll_id: msg.payroll_id, period_end: msg.period_end } : { period_end: msg.period_end },
      });
      plan.sends.push({ kind: 'driver', to: msg.driver_name, user_id: msg.driver_id, ...res });
    }

    for (const msg of adminMessages) {
      const targets = adminTargets(msg.city_id, msg.company_id);
      for (const admin of targets) {
        const res = await sendPushToUser(b44, admin.user_id, msg.title, msg.body, msg.url, msg.tag, {
          actions: [{ action: 'finalize_payroll', title: 'Finalize' }],
          data: { city_id: msg.city_id, company_id: msg.company_id, period_end: msg.period_end },
        });
        plan.sends.push({ kind: 'admin', group: msg.group, to: admin.user_name, user_id: admin.user_id, ...res });
      }
    }

    return Response.json(plan);
  } catch (err: any) {
    return Response.json({ error: err?.message || String(err) }, { status: err?.status || 500 });
  }
});
