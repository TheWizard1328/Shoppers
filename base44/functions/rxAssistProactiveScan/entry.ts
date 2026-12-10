import { createClientFromRequest } from 'npm:@base44/sdk@0.8.63';

// ── RxAssist proactive scan, SHADOW MODE ─────────────────────────────────────
// Owner decision (10 Dec 2026): proactive alerts start in shadow mode, and the
// working window is 9am to 9pm Edmonton (he moved it off 7am-7pm the same day). This
// function decides what WOULD be sent and records it in RxAssistAlertLog. It
// never sends a push, an in-app message or a WhatsApp line. Reading a week of
// these lines is how we judge whether a rule is worth turning on.
//
// Deliberately not new plumbing: MessageRule already carries enabled, cooldown,
// recipients and shadow_mode. A rule row keyed by the event name tunes this
// scan; with no row the built-in default applies, so the scan works before
// anyone opens the builder.
//
// Drivers only ever produce lines about their own stops, and the payload holds
// counts, stop numbers and status words. No patient name, address or phone is
// ever written.

const APP_TZ = 'America/Edmonton';
const RELAY_KEY = Deno.env.get('RX_RELAY_KEY') || '6adf4c8bea92bae7fc06851d220e2f93a9d9902d';

const TERMINAL = ['completed', 'failed', 'cancelled', 'returned'];

const unwrap = (r: any) => (r && typeof r === 'object' && r.data && typeof r.data === 'object')
  ? { ...r.data, id: r.data.id || r.id }
  : r;

const listRows = async (entity: any, query: any, sort?: string, limit = 500): Promise<any[]> => {
  const attempts: any[] = [
    () => entity.filter(query, sort ? { sort, limit } : { limit }),
    () => entity.filter(query),
  ];
  for (const attempt of attempts) {
    try {
      const res = await attempt();
      const rows = Array.isArray(res) ? res : (Array.isArray(res?.data) ? res.data : (Array.isArray(res?.items) ? res.items : []));
      if (rows.length) return rows.map(unwrap).filter(Boolean);
    } catch (_) { /* try the next shape */ }
  }
  return [];
};

const edmontonParts = () => {
  const p = new Intl.DateTimeFormat('en-US', {
    timeZone: APP_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date());
  const get = (t: string) => p.find((x) => x.type === t)?.value || '';
  const hour = Number(get('hour')) % 24;
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    hour,
    clock: `${String(hour).padStart(2, '0')}:${get('minute')}`,
  };
};

const minutesSince = (iso: any): number | null => {
  if (!iso) return null;
  const ms = new Date(iso).getTime();
  if (!Number.isFinite(ms)) return null;
  return Math.floor((Date.now() - ms) / 60000);
};

const nameOf = (u: any) => u?.user_name || u?.full_name || u?.email || 'Driver';

const roleOf = (u: any): string => {
  const roles = Array.isArray(u?.app_roles) ? u.app_roles : [];
  if (roles.includes('admin')) return 'admin';
  if (roles.includes('dispatcher')) return 'dispatcher';
  if (roles.includes('store_owner')) return 'store_owner';
  if (roles.includes('driver')) return 'driver';
  return '';
};

// ── Rule definitions ─────────────────────────────────────────────────────────
// Each returns zero or more hits for the data already loaded. Facts go into the
// payload so a shadow line can be judged later without re-reading anything.

interface Hit {
  fingerprint: string;
  severity: 'low' | 'medium' | 'high';
  body: string;
  driver_key: string;
  driver_name: string;
  delivery_id?: string;
  payload: Record<string, any>;
}

const RULES: Record<string, {
  label: string;
  defaultCooldown: number;
  audience: string[];
  evaluate: (ctx: any) => Hit[];
}> = {
  // A driver sitting on a live route with stops left and no movement on the next
  // stop. The most valuable one: it catches a stuck phone, a stuck driver and a
  // stop that was never accepted.
  proactive_route_stalled: {
    label: 'Route stalled',
    defaultCooldown: 2700,
    audience: ['admin', 'dispatcher'],
    evaluate: ({ drivers, stopsByDriver, hour, thresholds }) => {
      const hits: Hit[] = [];
      if (hour < 9 || hour > 21) return hits;
      for (const d of drivers) {
        if (d.driver_status !== 'on_duty') continue;
        const stops = stopsByDriver[d.user_id] || [];
        const remaining = stops.filter((s: any) => !TERMINAL.includes(String(s.status)));
        if (!remaining.length) continue;
        const next = remaining.find((s: any) => s.isNextDelivery === true)
          || [...remaining].sort((a: any, b: any) => (a.stop_order ?? 999) - (b.stop_order ?? 999))[0];
        const idle = minutesSince(next?.updated_date);
        const live = minutesSince(d.location_updated_at);
        // Only call it stalled when the device is actually reporting position,
        // otherwise a closed app looks identical to a stalled route.
        if (idle === null || idle < thresholds.stalled_minutes) continue;
        if (live === null || live > thresholds.gps_fresh_minutes) continue;
        hits.push({
          fingerprint: `proactive_route_stalled:${d.user_id}:${next.id}`,
          severity: 'high',
          body: `${nameOf(d)}'s next stop (stop ${next.stop_order ?? '?'}) has not been touched for ${idle} minute${idle === 1 ? '' : 's'} while the phone is still reporting position.`,
          driver_key: d.user_id,
          driver_name: nameOf(d),
          delivery_id: next.id,
          payload: { minutes_untouched: idle, stop_order: next.stop_order, status: next.status, gps_seconds_ago: live * 60, stops_left: remaining.length },
        });
      }
      return hits;
    },
  },

  // Off duty or on break with work left. Catches the driver who ended a shift by
  // accident and the route that will not finish.
  proactive_duty_with_stops: {
    label: 'Off duty with stops left',
    defaultCooldown: 3600,
    audience: ['admin', 'dispatcher'],
    evaluate: ({ drivers, stopsByDriver, hour }) => {
      const hits: Hit[] = [];
      if (hour < 9 || hour > 21) return hits;
      for (const d of drivers) {
        const status = String(d.driver_status || '');
        if (status !== 'off_duty' && status !== 'on_break') continue;
        const stops = stopsByDriver[d.user_id] || [];
        const remaining = stops.filter((s: any) => !TERMINAL.includes(String(s.status)));
        if (!remaining.length) continue;
        hits.push({
          fingerprint: `proactive_duty_with_stops:${d.user_id}`,
          severity: status === 'off_duty' ? 'high' : 'medium',
          body: `${nameOf(d)} is ${status === 'off_duty' ? 'off duty' : 'on a break'} with ${remaining.length} stop${remaining.length === 1 ? '' : 's'} left today.`,
          driver_key: d.user_id,
          driver_name: nameOf(d),
          payload: { driver_status: status, stops_left: remaining.length },
        });
      }
      return hits;
    },
  },

  // On duty, stops on the board, nothing started. The quiet failure: the driver
  // tapped on duty and then never accepted the route.
  proactive_route_not_started: {
    label: 'On duty, route not started',
    defaultCooldown: 3600,
    audience: ['admin', 'dispatcher'],
    evaluate: ({ drivers, stopsByDriver, hour, thresholds }) => {
      const hits: Hit[] = [];
      if (hour < thresholds.not_started_hour || hour > 21) return hits;
      for (const d of drivers) {
        if (d.driver_status !== 'on_duty') continue;
        const stops = stopsByDriver[d.user_id] || [];
        if (!stops.length) continue;
        const remaining = stops.filter((s: any) => !TERMINAL.includes(String(s.status)));
        const started = stops.filter((s: any) => ['in_transit', 'en_route'].includes(String(s.status)));
        const finished = stops.filter((s: any) => TERMINAL.includes(String(s.status)));
        if (!remaining.length || started.length || finished.length) continue;
        hits.push({
          fingerprint: `proactive_route_not_started:${d.user_id}`,
          severity: 'medium',
          body: `${nameOf(d)} is on duty with ${remaining.length} stop${remaining.length === 1 ? '' : 's'} and nothing started.`,
          driver_key: d.user_id,
          driver_name: nameOf(d),
          payload: { stops: remaining.length },
        });
      }
      return hits;
    },
  },
};

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const relayKey = req.headers.get('x-rx-relay-key') || '';
    let user: any = null;
    try { user = await base44.auth.me(); } catch (_) { user = null; }
    const viaRelay = !!relayKey && relayKey === RELAY_KEY;
    if (!viaRelay) {
      if (!user) return Response.json({ error: 'unauthorized' }, { status: 401 });
      if (user.role !== 'admin') return Response.json({ error: 'forbidden' }, { status: 403 });
    }

    const db: any = (base44 as any).asServiceRole || base44;
    const { date, hour, clock } = edmontonParts();

    // Calibration only. Thresholds can be lowered from the request body so a
    // rule can be proved to fire on live data without waiting for a real stall.
    // Nothing here can send anything; the scan is shadow-only regardless.
    let body: any = {};
    try { body = await req.json(); } catch (_) { body = {}; }
    const t = body?.thresholds || {};
    const thresholds = {
      stalled_minutes: Number.isFinite(Number(t.stalled_minutes)) ? Math.max(0, Number(t.stalled_minutes)) : 40,
      gps_fresh_minutes: Number.isFinite(Number(t.gps_fresh_minutes)) ? Math.max(1, Number(t.gps_fresh_minutes)) : 10,
      not_started_hour: Number.isFinite(Number(t.not_started_hour)) ? Number(t.not_started_hour) : 9,
    };

    // ── Data ──
    const appUsers = await listRows(db.entities.AppUser, {}, '-updated_date', 400);
    // Anyone who drives, not just people whose PRIMARY role is driver. The owner
    // is admin + driver and runs the biggest route of the day; the primary-role
    // test silently dropped him and every dispatcher who also drives.
    const drivers = appUsers.filter((u: any) => {
      const roles = Array.isArray(u?.app_roles) ? u.app_roles : [];
      return roles.includes('driver') && u?.user_id && u?.status !== 'inactive';
    });
    const deliveries = await listRows(db.entities.Delivery, { delivery_date: date }, 'stop_order', 800);

    // Delivery.driver_id holds the AUTH user id (AppUser.user_id), never the
    // record id. Grouping by the record id silently produced zero stops per
    // driver the last time this was got wrong.
    const stopsByDriver: Record<string, any[]> = {};
    for (const s of deliveries) {
      const key = String(s.driver_id || '');
      if (!key) continue;
      (stopsByDriver[key] = stopsByDriver[key] || []).push(s);
    }

    // ── Rules: a MessageRule row tunes a rule; defaults keep the scan working ──
    const ruleRows = await listRows(db.entities.MessageRule, {}, undefined, 200);
    const ruleByKey: Record<string, any> = {};
    for (const r of ruleRows) if (r?.event_name) ruleByKey[r.event_name] = r;

    const ctx = { drivers, stopsByDriver, hour, clock, date, thresholds };
    const evaluatedAt = new Date().toISOString();
    const written: any[] = [];
    const skippedCooldown: any[] = [];
    const disabled: string[] = [];

    // Resolve audience once per role set, for the audit trail only.
    const audienceNames = (roles: string[]) => {
      const names: string[] = [];
      for (const u of appUsers) {
        if (!roles.includes(roleOf(u))) continue;
        names.push(nameOf(u));
        if (names.length >= 8) break;
      }
      return names;
    };

    for (const [key, rule] of Object.entries(RULES)) {
      const row = ruleByKey[key];
      if (row && row.enabled === false) { disabled.push(key); continue; }
      const cooldown = Number(row?.cooldown_seconds || rule.defaultCooldown);
      const audience = Array.isArray(row?.recipients) && row.recipients.length
        ? row.recipients.map((r: string) => String(r).replace('role:', '')).filter((r: string) => r && !r.includes(':'))
        : rule.audience;

      let hits: Hit[] = [];
      try { hits = rule.evaluate(ctx) || []; } catch (err: any) {
        console.warn(`[rxAssistProactiveScan] ${key} evaluate failed:`, err?.message || err);
      }

      for (const hit of hits) {
        // Cooldown: has this exact situation already logged inside its window?
        let recent: any[] = [];
        try {
          recent = await listRows(db.entities.RxAssistAlertLog, { fingerprint: hit.fingerprint }, '-evaluated_at', 5);
        } catch (_) { recent = []; }
        const insideCooldown = recent.some((r: any) => {
          const mins = minutesSince(r?.evaluated_at);
          return mins !== null && mins * 60 < cooldown;
        });
        if (insideCooldown) { skippedCooldown.push({ key, fingerprint: hit.fingerprint }); continue; }

        // SHADOW: record, never send. Status stays 'shadow' until the owner turns
        // a rule on after reading the week.
        try {
          const saved = await db.entities.RxAssistAlertLog.create({
            rule_key: key,
            rule_label: row?.rule_label || rule.label,
            fingerprint: hit.fingerprint,
            severity: hit.severity,
            title: rule.label,
            body: hit.body,
            audience_roles: audience,
            would_send_to: audienceNames(audience),
            driver_key: hit.driver_key,
            driver_name: hit.driver_name,
            delivery_id: hit.delivery_id,
            payload: { ...hit.payload, shadow: true, rule_source: row ? 'message_rule' : 'default', clock },
            status: 'shadow',
            evaluated_at: evaluatedAt,
          });
          written.push({ key, body: hit.body, id: unwrap(saved)?.id });
        } catch (err: any) {
          console.warn('[rxAssistProactiveScan] log create failed:', err?.message || err);
        }
      }
    }

    return Response.json({
      ok: true,
      shadow_only: true,
      evaluated_at: evaluatedAt,
      date,
      clock,
      drivers_seen: drivers.length,
      stops_seen: deliveries.length,
      rules: Object.keys(RULES).length,
      written: written.length,
      skipped_cooldown: skippedCooldown.length,
      disabled_rules: disabled,
      lines: written.map((w) => w.body),
    });
  } catch (error: any) {
    console.error('[rxAssistProactiveScan] fatal:', error?.message || error);
    return Response.json({ error: 'scan_failed', message: error?.message || 'unexpected error' }, { status: 500 });
  }
});
