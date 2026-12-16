import { createClientFromRequest } from 'npm:@base44/sdk@0.8.63';

// ── Hourly digest data collector (owner spec, Dec 2 2026) ────────────────────
// WHY THIS EXISTS: the Hourly App Error Diagnosis workflow used to do its data
// collection inside the agent step (bash for the Edmonton clock, read_entities
// for RemoteLogEntry / AppUser / DriverDailyActivity). Base44 paused that
// workflow after five identical failures, every one of them:
//   Task 'diagnose_and_send' failed: Workflow tool call failed: bash, read_entities
// The data collection is deterministic, so it belongs in code. This function
// returns ONE compact JSON payload with everything the digest needs, including
// the Edmonton window labels (so no bash arithmetic is ever needed) and the
// next-flag churn total. The agent step then only composes and sends the
// WhatsApp message.

const APP_TZ = 'America/Edmonton';
// Shared with relayRxFunction in the Superagent app (agent app id 69f0c698...).
const RELAY_KEY = Deno.env.get('RX_RELAY_KEY') || '6adf4c8bea92bae7fc06851d220e2f93a9d9902d';

const unwrap = (r: any) => {
  if (!r || typeof r !== 'object') return null;
  if (r.data && typeof r.data === 'object') return { ...r.data, id: r.data.id || r.id };
  return r;
};

const DEBUG: any[] = [];

// Two client shapes are possible (service role vs request client) and the list
// call can silently return a page object, so try the positional form first and
// fall back to the options form. Every failure is recorded in DEBUG so a silent
// empty read can never masquerade as a quiet hour again.
const listAll = async (entity: any, sort: string, limit: number, label = '') => {
  const attempts: any[] = [
    () => entity.list(sort, limit),
    () => entity.list({ sort, limit }),
    () => entity.filter({}, { sort, limit }),
  ];
  for (const attempt of attempts) {
    try {
      const res = await attempt();
      const rows = Array.isArray(res) ? res : (Array.isArray(res?.data) ? res.data : (Array.isArray(res?.items) ? res.items : []));
      if (rows.length) {
        DEBUG.push({ label, ok: rows.length });
        return rows.map(unwrap).filter(Boolean);
      }
    } catch (e: any) {
      DEBUG.push({ label, error: e?.message || String(e) });
    }
  }
  return [];
};

// ── Edmonton time helpers ───────────────────────────────────────────────────
const offsetMsAt = (ms: number) => {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: APP_TZ, hour12: false,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(new Date(ms));
    const g = (t: string) => Number(parts.find((p) => p.type === t)?.value || 0);
    const asUTC = Date.UTC(g('year'), g('month') - 1, g('day'), g('hour') % 24, g('minute'), g('second'));
    return asUTC - ms;
  } catch (_) {
    return -6 * 3600 * 1000;
  }
};

// Naive wall-clock strings are Edmonton local (the actual_delivery_time
// convention); anything with a Z or an offset is already absolute.
const parseAnyTs = (v: any): number | null => {
  if (v == null || v === '') return null;
  const s = String(v).trim();
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(s)) {
    const t = Date.parse(s);
    return isNaN(t) ? null : t;
  }
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!m) {
    const t = Date.parse(s);
    return isNaN(t) ? null : t;
  }
  const guess = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
  let ms = guess - offsetMsAt(guess);
  ms = guess - offsetMsAt(ms);
  return ms;
};

// Server timestamps (created_date / updated_date) arrive as NAIVE ISO strings
// with no zone marker, but they are UTC. Parsing them as Edmonton wall time
// shifted every row six hours and the whole hour came back empty.
const parseServerTs = (v: any): number | null => {
  if (v == null || v === '') return null;
  if (v instanceof Date) return v.getTime();
  const s = String(v).trim();
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(s)) {
    const t = Date.parse(s);
    return isNaN(t) ? null : t;
  }
  const t = Date.parse(`${s}Z`);
  if (!isNaN(t)) return t;
  const t2 = Date.parse(s);
  return isNaN(t2) ? null : t2;
};

const clockLabel = (ms: number) => {
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: APP_TZ, hour: 'numeric', minute: '2-digit', hour12: true,
    }).format(new Date(ms)).replace(/\s/g, ' ');
  } catch (_) {
    return '';
  }
};

const zoneLabel = (ms: number) => {
  try {
    const name = new Intl.DateTimeFormat('en-US', { timeZone: APP_TZ, timeZoneName: 'short' })
      .formatToParts(new Date(ms)).find((p) => p.type === 'timeZoneName')?.value || '';
    // Edmonton is never on CST; some tzdata builds mislabel the -6 offset.
    if (/^C[SD]T$/i.test(name)) return offsetMsAt(ms) === -6 * 3600 * 1000 ? 'MDT' : 'MST';
    return name || 'MST';
  } catch (_) {
    return 'MST';
  }
};

const ymdInAppTz = (ms: number) => {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: APP_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(new Date(ms));
    const g = (t: string) => parts.find((p) => p.type === t)?.value || '';
    return `${g('year')}-${g('month')}-${g('day')}`;
  } catch (_) {
    return new Date(ms).toISOString().slice(0, 10);
  }
};

// ── Log classification ──────────────────────────────────────────────────────
// Pure noise: never diagnosed, never counted as an error.
const NOISE_PREFIXES = [
  '[RouteDeviation] ok',
  '[Breadcrumb Gap]',
  '[BuilderBridge]',
  '[DEVICE_HEALTH]',
  '[TileCacheMgr]',
  'connect_error',
  '[HeyDoc] native speech bridge unavailable', // handled fallback (w37)
  '[MapUnhide]',
  '[HeadsUp]',
];

// Momentary weak-signal chatter: counted, reported only when sustained.
const WEAK_PATTERNS = [/weak gps/i, /weak network/i, /low accuracy/i, /weak data/i, /poor accuracy/i];

// Next-flag churn. OWNER RULE (Dec 3 2026): one total for the hour again. The
// half-hour split was a one-off so a mid-hour publish could be bracketed; the
// owner no longer wants it: "we don't need to do that anymore that was the
// one-time thing due to a app publish halfway through the hour the other day".
const CHURN_PATTERNS = [
  /blocked stale next-stop clear/i,
  /had NO next stop/i,
  /durable mutation/i,
];

// GPS no-lock (owner instruction: always report the count, per device).
const NOLOCK_PATTERNS = [/GPS_LOST/, /no gps lock/i];

// Real faults: uncaught exceptions, chunk-boundary catches, native bridge
// faults, entity/schema errors, auth failures, function crashes, data loss.
const REAL_FAULT_PATTERNS = [
  /Uncaught/i,
  /ChunkErrorBoundary/i,
  /Error invoking \w+/i,          // Java/Capacitor bridge method throw
  /Java bridge method invocation/i,
  /Entity .* not found/i,
  /schema/i,
  /401|403/,
  /Unauthorized/i,
  /data ?loss/i,
  /failed to save/i,
];

const collapse = (s: string) =>
  String(s || '')
    .split('\n')[0]
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>')
    .replace(/\b[0-9a-f]{24}\b/gi, '<id>')
    .replace(/\d+\.\d+/g, '<n>')
    .replace(/\b\d{4,}\b/g, '<n>')
    .slice(0, 110);

const deviceOf = (r: any) =>
  (r?.metadata && (r.metadata.device_name || r.metadata.device)) ||
  String(r?.device_identifier || r?.user_name || 'unknown').slice(0, 24);

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    // Workflow-called function: creator is an app admin.
    //
    // OWNER REPORT (Dec 2 2026): the Hourly App Error Diagnosis workflow lives in
    // the Superagent app, and an invoke_backend_function step can only reach a
    // function deployed in that SAME app. The agent app has no RemoteLogEntry, so
    // the digest has to run here in RxDeliver and be reached through
    // relayRxFunction, which arrives without a user session. A relay key header is
    // therefore accepted in place of the admin session; direct calls still need an
    // admin. Payload stays aggregate-only (counts, sanitized signatures, device
    // names), never patient data.
    const relayKey = req.headers.get('x-rx-relay-key') || '';
    let user: any = null;
    try { user = await base44.auth.me(); } catch (_) { user = null; }
    const viaRelay = !!relayKey && relayKey === RELAY_KEY;
    if (!viaRelay) {
      if (!user) return Response.json({ error: 'unauthorized' }, { status: 401 });
      if (user.role !== 'admin') return Response.json({ error: 'forbidden' }, { status: 403 });
    }

    const db: any = (base44 as any).asServiceRole || base44;
    const nowMs = Date.now();
    const hourAgoMs = nowMs - 60 * 60 * 1000;
    const halfMs = nowMs - 30 * 60 * 1000;

    // ── Duty gate ───────────────────────────────────────────────────────────
    const users = await listAll(db.entities.AppUser, 'user_name', 500, 'AppUser');
    const onDutyNow = users
      .filter((u: any) => ['on_duty', 'on_break'].includes(String(u?.driver_status || '')))
      .map((u: any) => u.full_name || u.user_name || u.email || 'driver');

    let dutyByActivity: string[] = [];
    try {
      const acts = await listAll(db.entities.DriverDailyActivity, '-updated_date', 200, 'DriverDailyActivity');
      const today = ymdInAppTz(nowMs);
      for (const rec of acts) {
        // activity_date may be a plain date or a datetime string.
        if (!String(rec?.activity_date || '').startsWith(today)) continue;
        const segs = Array.isArray(rec?.activity_segments) ? rec.activity_segments : [];
        if (!segs.length) continue;
        const starts = segs.map((s: any) => parseAnyTs(s?.start_time)).filter((v: any) => v != null) as number[];
        const ends = segs.map((s: any) => (s?.end_time ? parseAnyTs(s.end_time) : nowMs)).filter((v: any) => v != null) as number[];
        if (!starts.length) continue;
        const spanStart = Math.min(...starts);
        const spanEnd = Math.max(...ends, nowMs);
        if (spanEnd >= hourAgoMs && spanStart <= nowMs) {
          dutyByActivity.push(rec.driver_name || rec.driver_id || 'driver');
        }
      }
    } catch (_) { /* activity is the fallback signal only */ }

    const dutyDrivers = Array.from(new Set([...onDutyNow, ...dutyByActivity]));
    const dutyFound = dutyDrivers.length > 0;

    // ── Last hour of logs ───────────────────────────────────────────────────
    const allRows = await listAll(db.entities.RemoteLogEntry, '-created_date', 5000, 'RemoteLogEntry');
    const rows = allRows.filter((r: any) => {
      const t = parseServerTs(r?.created_date);
      return t != null && t >= hourAgoMs && t <= nowMs;
    });

    let errors = 0, rateLimits = 0, warnings = 0, noise = 0, weak = 0, nolock = 0;
    const sigMap = new Map<string, any>();
    const churnRows: any[] = [];
    const weakByDevice = new Map<string, { count: number; first: number; last: number }>();
    const nolockByDevice = new Map<string, number>();
    const realFaults: any[] = [];
    // ── STALE-CODE ERRORS WITH THEIR TIMES (owner request Dec 16 2026) ───────
    // "In the future when we see these errors that look like holding a stale copy
    // of code or stale chunks can we get time stamps for when it happened.
    // Because I'm pretty certain most of the time those errors were from before
    // the app had been restarted a few times after updates."
    // His phone and tablet both run the preview path and pick up each push, so a
    // chunk failure is a DEPLOY-WINDOW artifact: the old page asks for a hashed
    // chunk that the new build replaced. A count alone cannot tell him that, but
    // the clock time can - it either lands on a deploy or it does not. Every
    // stale-chunk row is now kept with its local time so the digest can print
    // "Robert's phone, 1:01 PM" instead of "8 times in the last hour".
    const staleChunkHits: any[] = [];
    let bridgeUncaught = 0, bridgeHandled = 0;

    for (const r of rows) {
      const msg = String(r?.message || '');
      const t = parseServerTs(r?.created_date) ?? nowMs;
      const dev = deviceOf(r);
      const level = String(r?.level || '').toLowerCase();

      if (msg.includes('[HeyDoc] native speech bridge unavailable')) { bridgeHandled += 1; noise += 1; continue; }
      if (/Error invoking hasNativeSpeech|Error invoking postMessage/i.test(msg)) bridgeUncaught += 1;
      if (NOISE_PREFIXES.some((p) => msg.startsWith(p))) { noise += 1; continue; }

      if (CHURN_PATTERNS.some((re) => re.test(msg))) {
        churnRows.push({ t, dev, msg });
      }

      if (NOLOCK_PATTERNS.some((re) => re.test(msg))) {
        nolock += 1;
        nolockByDevice.set(dev, (nolockByDevice.get(dev) || 0) + 1);
      }

      const isWeak = WEAK_PATTERNS.some((re) => re.test(msg));
      if (isWeak) {
        weak += 1;
        const w = weakByDevice.get(dev) || { count: 0, first: t, last: t };
        w.count += 1;
        w.first = Math.min(w.first, t);
        w.last = Math.max(w.last, t);
        weakByDevice.set(dev, w);
        continue; // momentary weak signal is never an error row
      }

      // A bare "429" is not a rate limit: a TurnAutoZoom line reading
      // 'sharpM=429' matched the old includes('429') test. Require real
      // rate-limit wording, or 429 next to a status/limit word.
      const isRate = /rate[\s_-]?limit/i.test(msg)
        || (/\b429\b/.test(msg) && /status|limit|rate|throttl|too many/i.test(msg));
      const isErr = level === 'error'
        || (level !== 'error' && /^Error/.test(msg))
        || msg.includes('[Base44 SDK Error]')
        || /Uncaught/i.test(msg)
        || /ChunkErrorBoundary/i.test(msg);
      if (level === 'warn' || level === 'warning') warnings += 1;
      if (!isRate && !isErr) continue;
      if (isRate) rateLimits += 1; else errors += 1;

      const prefix = collapse(msg);
      const key = `${dev}::${prefix}`;
      const cur = sigMap.get(key) || { device: dev, user: r?.user_name || '', prefix, count: 0, rate: 0, err: 0, firstAt: t, lastAt: t };
      cur.count += 1;
      if (isRate) cur.rate += 1; else cur.err += 1;
      cur.lastAt = Math.max(cur.lastAt, t);
      sigMap.set(key, cur);

      // OWNER RULE: a stale-chunk dynamic-import failure right after a deploy is
      // noise, not a significant fault. It is still counted as an error above.
      // The narrow test (unchanged) is what keeps a deploy-window chunk failure
      // out of realFaults. The wider one only decides what gets a timestamp, so
      // a genuine 'ChunkErrorBoundary: Stale chunk' fault is still reported.
      const staleChunk = /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module/i.test(msg);
      if (staleChunk || /Stale chunk|stale-asset rejection/i.test(msg)) {
        const assetMatch = msg.match(/https?:\/\/[^\s"')]+/);
        staleChunkHits.push({
          device: dev,
          user: r?.user_name || '',
          at_ms: t,
          at: clockLabel(t),
          kind: /purging caches/i.test(msg) ? 'recovering'
            : /persists/i.test(msg) ? 'recovery-failed'
            : /stale-asset rejection/i.test(msg) ? 'rejected-stale-asset'
            : 'stale-chunk',
          asset: assetMatch ? assetMatch[0].split('/').pop() : '',
        });
      }
      if (isErr && !staleChunk && REAL_FAULT_PATTERNS.some((re) => re.test(msg))) {
        realFaults.push({ device: dev, user: r?.user_name || '', prefix, at: t });
      }
    }

    const signatures = Array.from(sigMap.values())
      .sort((a, b) => b.count - a.count)
      .slice(0, 6)
      .map((s) => ({ device: s.device, user: s.user, count: s.count, rate: s.rate, err: s.err, prefix: s.prefix }));

    const nolockList = Array.from(nolockByDevice.entries())
      .map(([device, count]) => ({ device, count }))
      .sort((a, b) => b.count - a.count);

    const weakSustained = Array.from(weakByDevice.entries())
      .map(([device, w]) => ({ device, count: w.count, span_min: Math.round((w.last - w.first) / 60000) }))
      .filter((w) => w.count >= 10 && w.span_min >= 10);

    const zone = zoneLabel(nowMs);
    const window = {
      now: clockLabel(nowMs),
      start: clockLabel(hourAgoMs),
      mid: clockLabel(halfMs),
      zone,
      label: `${clockLabel(hourAgoMs)} to ${clockLabel(nowMs)} ${zone}`,
      date_edmonton: ymdInAppTz(nowMs),
      local_hour: Number(new Intl.DateTimeFormat('en-US', { timeZone: APP_TZ, hour: 'numeric', hour12: false }).format(new Date(nowMs))),
    };

    // Off-schedule guard (the workflow runs 10am-9pm Edmonton only).
    const offSchedule = window.local_hour < 10 || window.local_hour > 21;

    const significant = realFaults.length > 0 || bridgeUncaught > 0;
    const reasons = Array.from(new Set(realFaults.map((f) => f.prefix))).slice(0, 5);
    if (bridgeUncaught > 0) reasons.unshift(`${bridgeUncaught} uncaught native bridge error(s): hasNativeSpeech/postMessage`);

    return Response.json({
      ok: true,
      window,
      off_schedule: offSchedule,
      duty: { found: dutyFound, drivers: dutyDrivers.slice(0, 8) },
      counts: {
        rows_scanned: rows.length,
        errors,
        rate_limits: rateLimits,
        warnings,
        noise_skipped: noise,
        weak_signal: weak,
        gps_nolock: nolock,
      },
      signatures,
      // Stale-code / stale-chunk errors with the exact local time of each one,
      // grouped per device, so the owner can match them against a deploy or a
      // restart instead of guessing from a count (owner request Dec 16 2026).
      stale_chunks: (() => {
        const byDev = new Map<string, any>();
        for (const h of staleChunkHits) {
          const cur = byDev.get(h.device) || { device: h.device, count: 0, first_at: h.at, last_at: h.at, first_ms: h.at_ms, last_ms: h.at_ms, times: [], kinds: {}, assets: [] };
          cur.count += 1;
          if (h.at_ms < cur.first_ms) { cur.first_ms = h.at_ms; cur.first_at = h.at; }
          if (h.at_ms > cur.last_ms) { cur.last_ms = h.at_ms; cur.last_at = h.at; }
          if (!cur.times.includes(h.at)) cur.times.push(h.at);
          cur.kinds[h.kind] = (cur.kinds[h.kind] || 0) + 1;
          if (h.asset && !cur.assets.includes(h.asset)) cur.assets.push(h.asset);
          byDev.set(h.device, cur);
        }
        return Array.from(byDev.values())
          .map((d) => ({ ...d, span_min: Math.round((d.last_ms - d.first_ms) / 60000), assets: d.assets.slice(0, 3) }))
          .sort((a, b) => b.count - a.count);
      })(),
      // One churn total for the whole hour (owner rule Dec 3 2026).
      churn: {
        total: churnRows.length,
        label: window.label,
      },
      gps_nolock_by_device: nolockList,
      weak_sustained: weakSustained,
      bridge: { uncaught: bridgeUncaught, handled: bridgeHandled },
      significant: { is: significant, reasons },
      // Ready-to-send sentence naming the times, so the digest can never report a
      // stale-code error as a bare count again (owner request Dec 16 2026).
      stale_chunks_line: (() => {
        if (!staleChunkHits.length) return '';
        const byDev = new Map<string, any>();
        for (const h of staleChunkHits) {
          const cur = byDev.get(h.device) || { count: 0, times: [] as string[] };
          cur.count += 1;
          if (!cur.times.includes(h.at)) cur.times.push(h.at);
          byDev.set(h.device, cur);
        }
        return Array.from(byDev.entries())
          .map(([dev, d]: [string, any]) => `${dev} ${d.count} at ${d.times.join(', ')}`)
          .join('; ');
      })(),
      debug: DEBUG.slice(0, 8),
      skip_line: 'No drivers on duty or on break in the last hour and no significant errors - hourly digest skipped.',
    });
  } catch (e: any) {
    return Response.json({ ok: false, error: e?.message || String(e) }, { status: 500 });
  }
});
