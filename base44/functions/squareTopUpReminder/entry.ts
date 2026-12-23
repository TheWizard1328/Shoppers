import { createClientFromRequest } from 'npm:@base44/sdk@0.8.31';

/**
 * squareTopUpReminder — the server half of the persistent top-up alerts
 * (owner request, Dec 23 2026).
 *
 * The dispatcher's app records a request and sends the first persistent push.
 * This function is what makes it REPEAT while the owner's app is closed or
 * minimised: a scheduled workflow calls it, it finds every request still
 * 'pending', and re-pushes each one until the owner taps it (the tap marks it
 * acknowledged, which is what stops this) or 12 hours pass.
 *
 * Push contract: same tag per request so repeats replace the notification
 * instead of stacking, requireInteraction so it stays on screen, and the URL
 * carries the request id so the tap opens Square Balances with the Funds
 * Transfer panel already pointed at that store and amount.
 *
 * Workflow-only: it must be called by the scheduled workflow, which runs as its
 * creator (an app admin). All reads/writes use asServiceRole.
 */

const SETTING_KEY = 'square_topup_requests';
const PUSH_EVERY_MS = 10 * 60 * 1000;   // one reminder per request per 10 min
const MAX_PUSHES = 18;                  // ~3 hours of reminders, then stop
const FRESH_MS = 12 * 60 * 60 * 1000;   // older than this: expire, never push

const ms = (v: any) => {
  const t = v ? new Date(v).getTime() : NaN;
  return Number.isFinite(t) ? t : null;
};

Deno.serve(async (req) => {
  let body: any = {};
  try { body = await req.json(); } catch (_) { /* empty body is fine */ }
  const dryRun = body?.dry_run === true;

  let base44: any = null;
  try { base44 = createClientFromRequest(req); } catch (_) { /* no auth context */ }
  try {
    const user = await base44.auth.me();
    if (!user) return Response.json({ ok: false, error: 'unauthorized' }, { status: 401 });
    const roles = Array.isArray(user?.app_roles) ? user.app_roles : [];
    if (user?.role !== 'admin' && !roles.includes('admin')) {
      return Response.json({ ok: false, error: 'forbidden' }, { status: 403 });
    }
  } catch (_) {
    return Response.json({ ok: false, error: 'unauthorized' }, { status: 401 });
  }

  const rows = await base44.asServiceRole.entities.AppSettings
    .filter({ setting_key: SETTING_KEY }, '-updated_date', 1)
    .catch(() => []);
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row?.id) return Response.json({ ok: true, requests: 0, pending: 0, pushed: 0, expired: 0 });

  const requests: any[] = Array.isArray(row?.setting_value?.requests) ? row.setting_value.requests : [];
  const now = Date.now();

  // Safety net: a request recorded before this build (or with no targets) still
  // needs an audience. Admins are the people the old path messaged.
  let fallbackIds: string[] = [];
  const needsFallback = requests.some((r) => r?.status === 'pending' && !(r?.notify_user_ids || []).length);
  if (needsFallback) {
    const admins = await base44.asServiceRole.entities.AppUser.filter({ status: 'active' }, '-created_date', 500).catch(() => []);
    fallbackIds = (admins || [])
      .filter((u: any) => u?.role === 'admin' || (Array.isArray(u?.app_roles) && u.app_roles.includes('admin')))
      .map((u: any) => String(u?.user_id || u?.id || ''))
      .filter(Boolean);
  }

  let pushed = 0; let expired = 0; let changed = false;
  const next: any[] = [];

  for (const r of requests) {
    if (!r || !r.id) continue;
    const age = ms(r.requested_at) == null ? null : now - (ms(r.requested_at) as number);

    // Expire stale requests so they never banner or push again.
    if (r.status === 'pending' && age != null && age > FRESH_MS) {
      next.push({ ...r, status: 'expired', expired_at: new Date().toISOString() });
      changed = true; expired++;
      continue;
    }
    if (r.status !== 'pending') { next.push(r); continue; }

    const count = Number(r.push_count || 0);
    const last = ms(r.last_push_at) ?? ms(r.requested_at) ?? now;
    const due = count < MAX_PUSHES && (now - last) >= PUSH_EVERY_MS;
    if (!due) { next.push(r); continue; }

    const targets = ((r.notify_user_ids || []).map(String).filter(Boolean).length
      ? r.notify_user_ids.map(String).filter(Boolean)
      : fallbackIds);
    if (!targets.length) { next.push(r); continue; }

    const amount = Math.round(Number(r.amount) || 0);
    const store = r.store_name || 'A store';
    const title = 'Square Card Top-Up Request';
    const pushBody = `${store} is asking for $${amount} on their Square card`;
    const url = `/squarebalances?topup=${encodeURIComponent(r.id)}`;

    let sent = 0;
    if (!dryRun) {
      for (const uid of targets) {
        try {
          await base44.asServiceRole.functions.invoke('sendPushNotification', {
            user_id: uid,
            title,
            body: pushBody,
            url,
            // Same tag: repeats replace the previous notification rather than
            // stacking; requireInteraction keeps it on screen until tapped.
            tag: `square-topup-${r.id}`,
            requireInteraction: true,
            force: true,
            channel: 'square_topup',
          });
          sent++;
        } catch (e: any) {
          console.warn(`[squareTopUpReminder] push failed for ${uid}: ${e?.message || e}`);
        }
      }
    }

    pushed += sent;
    changed = true;
    next.push({
      ...r,
      push_count: count + 1,
      last_push_at: new Date().toISOString(),
      last_push_targets: targets.length,
      last_push_sent: sent,
    });
  }

  if (changed && !dryRun) {
    await base44.asServiceRole.entities.AppSettings
      .update(row.id, { setting_value: { requests: next } })
      .catch((e: any) => console.warn(`[squareTopUpReminder] write failed: ${e?.message || e}`));
  }

  return Response.json({
    ok: true,
    requests: next.length,
    pending: next.filter((r) => r?.status === 'pending').length,
    pushed,
    expired,
    dry_run: dryRun,
  });
});
