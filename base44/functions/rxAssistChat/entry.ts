import { createClientFromRequest } from 'npm:@base44/sdk@0.8.31';

// ─────────────────────────────────────────────────────────────────────────────
// rxAssistChat — LLM-backed assistant proxy (RxAssist Superagent relay)
//
// Architecture (FEATURE SPEC v1.0):
//   RxDeliver frontend → this proxy → RxAssist Superagent API → reply.
//   The agent API key lives ONLY in server env (RXASSIST_API_KEY) — never in
//   the client bundle. PLATFORM CONSTRAINT (verified by probing): the agent
//   API keys to ONE shared conversation — POST /conversations is get-current,
//   not create-per-user. Isolation is therefore enforced at the prompt level:
//   every relayed message is marked STANDALONE (ignore conversation history)
//   and carries only the requesting user's own scoped context. RxAssist's
//   Custom Instructions must repeat the "answer only from the context block"
//   rule (see rollout notes).
//
// CONTEXT PROVIDER PATTERN (key design decision):
//   The LLM never gets raw database access. This function runs as the
//   requesting user and builds a compact context payload from ONLY the records
//   the client referenced (patientId / deliveryId / storeId) after validating
//   them against the user's own scope (admin / dispatcher store_ids / driver).
//   The LLM sees exactly what the requesting user is allowed to see — never
//   more.
//
// ESCALATION:
//   Replies may carry an [ESCALATE] block (see spec). This function strips it
//   from the user-visible reply, creates a SupportTicket (no PHI), and returns
//   the escalation metadata so the client can fire the owner push notification.
//
// COST GUARDRAIL:
//   Daily per-user message cap (RXASSIST_DAILY_CAP, default 30) enforced
//   server-side in RxAssistSession (usage_date + message_count, Edmonton tz).
// ─────────────────────────────────────────────────────────────────────────────

const RXASSIST_BASE = Deno.env.get('RXASSIST_BASE_URL') ||
  'https://app.base44.com/api/agents/6a9b985ac88c01ac82209999';
const DAILY_CAP = parseInt(Deno.env.get('RXASSIST_DAILY_CAP') || '30', 10);
// Exchanges kept in the per-user rolling transcript. Six is enough for pronouns
// and follow-ups ("and the next one") without turning the prompt into a log.
const MEMORY_TURNS = 6;
const AGENT_TIMEOUT_MS = 27000; // ceiling for ONE agent call
// REQUEST DEADLINE (owner report Dec 24 2026): the record-search path makes TWO
// agent calls (name the search, then word the exact result) and each one could
// retry through three auth forms, every attempt with its own 27s limit, so one
// slow reply let the request run far past the client's budget and the panel fell
// through to the scripted COD tutorial. Every agent fetch now draws from ONE
// shared clock: a call gets what is left of the budget (never more than
// AGENT_TIMEOUT_MS), and the wording call is skipped when too little is left so
// the app-computed answer is returned instead of nothing.
const REQUEST_BUDGET_MS = 52000;      // client waits 60s; leave room to reply
const MIN_WORDING_BUDGET_MS = 6000;   // below this, answer from the computed summary
let _requestStartedAt = Date.now();
function resetRequestClock() { _requestStartedAt = Date.now(); }
function requestMsLeft() { return REQUEST_BUDGET_MS - (Date.now() - _requestStartedAt); }
function agentTimeoutMs() { return Math.max(1500, Math.min(AGENT_TIMEOUT_MS, requestMsLeft())); }
const FINISHED_STATUSES = new Set(['completed', 'failed', 'cancelled']);

// ── Helpers ─────────────────────────────────────────────────────────────────

function edmontonTodayStr() {
  // App business timezone is America/Edmonton (MDT/MST).
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Edmonton', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date());
}

function getPrimaryRole(appUser: any, isOwner: boolean): string {
  if (isOwner) return 'admin';
  const roles = Array.isArray(appUser?.app_roles) ? appUser.app_roles : [];
  if (roles.includes('admin')) return 'admin';
  if (roles.includes('store_owner')) return 'store_owner';
  if (roles.includes('dispatcher')) return 'dispatcher';
  if (roles.includes('driver')) return 'driver';
  return '';
}

function compactStr(v: any, max = 120): string | undefined {
  if (v === null || v === undefined || v === '') return undefined;
  const s = String(v).trim();
  if (!s) return undefined;
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

// Defensive PHI scrub for escalation tickets — tickets must carry the ISSUE,
// never patient data. RxAssist's prompt already forbids PHI in the block; this
// is defense-in-depth (long digit runs = phones/HINs).
function scrubPhi(text: string): string {
  return String(text || '')
    .replace(/\b\d{7,}\b/g, '[redacted]')
    .replace(/\b\d{3}[-.\s]?\d{3}[-.\s]?\d{4}\b/g, '[redacted]');
}

// Memory scrubbing. The rolling transcript is stored in RxAssistSession, so it
// must never hold PHI. scrubPhi kills digit runs (phones, HINs); this also strips
// the patient name, address, unit and the record ids the context block carried.
function scrubForMemory(text: string, contextJson: string): string {
  let out = scrubPhi(String(text || ''));
  try {
    const ctx = JSON.parse(contextJson || '{}');
    const p = ctx?.patient;
    const sensitive: string[] = [];
    if (p) {
      for (const v of [p.full_name, p.address, p.phone, p.unit]) if (v) sensitive.push(String(v));
    }
    if (ctx?.delivery?.id) sensitive.push(String(ctx.delivery.id));
    if (ctx?.delivery?.patient_id) sensitive.push(String(ctx.delivery.patient_id));
    for (const v of sensitive) {
      if (!v || v.length < 3) continue;
      out = out.split(v).join('[redacted]');
    }
    // A first name alone still identifies when the full name was known.
    const first = String(p?.full_name || '').trim().split(/\s+/)[0];
    if (first && first.length >= 4) out = out.split(first).join('[patient]');
  } catch (_) { /* fall back to the digit-scrubbed text */ }
  return out.replace(/\s+/g, ' ').trim().slice(0, 320);
}

// ── Route forecasting ───────────────────────────────────────────────────────
// Answers "when will I finish", "what time will I reach stop 12", "will I make
// the window at stop 9" for a driver or an admin. It is an ESTIMATE built from
// the leg estimates the optimiser already stored plus the pace the driver is
// actually running today. Never a promise, and the note says so, because the
// model must present it as a projection with its assumption named.
const FORECAST_TERMINAL = new Set(['completed', 'failed', 'cancelled', 'returned']);
const FORECAST_SERVICE_MINUTES = 4; // door time allowance at an average stop
const FORECAST_AVG_KMH = 25;        // urban fallback when a leg has no estimate

function edmNowMinutes(): number {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Edmonton', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date());
  const h = Number(parts.find((x) => x.type === 'hour')?.value || 0);
  const m = Number(parts.find((x) => x.type === 'minute')?.value || 0);
  return (h % 24) * 60 + m;
}

function hhmmFromMinutes(mins: number): string {
  const m = ((Math.round(mins) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

// Reads the clock out of 'YYYY-MM-DDTHH:MM:SS' or a bare 'HH:mm'.
function clockToMinutes(v: any): number | null {
  const m = String(v || '').match(/(\d{1,2}):(\d{2})/);
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (!Number.isFinite(h) || !Number.isFinite(mi)) return null;
  return (h % 24) * 60 + mi;
}

function buildRouteForecast(stops: any[], nowMin: number, referencedPatientId?: string | null) {
  const list = (stops || []).filter((d) => d?.id);
  const active = list
    .filter((d) => !FORECAST_TERMINAL.has(String(d.status || '').toLowerCase()))
    .sort((a, b) => (Number(a.stop_order ?? 9999) - Number(b.stop_order ?? 9999)));

  const finished = list
    .filter((d) => String(d.status || '').toLowerCase() === 'completed')
    .map((d) => clockToMinutes(d.actual_delivery_time))
    .filter((v) => v !== null) as number[];
  finished.sort((a, b) => a - b);

  // Observed pace: median gap between today's completions. Three completions
  // (two gaps) before it is worth trusting over the stored estimates.
  let observedPace: number | null = null;
  if (finished.length >= 3) {
    const gaps: number[] = [];
    for (let i = 1; i < finished.length; i++) gaps.push(finished[i] - finished[i - 1]);
    const sane = gaps.filter((g) => g > 0 && g < 240).sort((a, b) => a - b);
    if (sane.length) observedPace = sane[Math.floor(sane.length / 2)];
  }

  const lastFinished = finished.length ? finished[finished.length - 1] : null;
  let cursor = Math.max(nowMin, lastFinished ?? 0);
  let guessedLegs = 0;
  const rows: any[] = [];
  let referencedStop: any = null;

  for (const d of active) {
    const leg = Number(d.estimated_duration_minutes);
    const km = Number(d.estimated_distance_km);
    const extra = Number(d.extra_time) || 0;
    let step: number;
    if (observedPace !== null) step = observedPace;
    else if (Number.isFinite(leg) && leg > 0) step = leg + FORECAST_SERVICE_MINUTES;
    else if (Number.isFinite(km) && km > 0) step = (km / FORECAST_AVG_KMH) * 60 + FORECAST_SERVICE_MINUTES;
    else { step = 12 + FORECAST_SERVICE_MINUTES; guessedLegs++; }
    cursor += step + extra;

    const row: any = {
      stop: d.stop_order,
      status: d.status,
      projected_arrival: hhmmFromMinutes(cursor),
      window: [d.delivery_time_start, d.delivery_time_end].filter(Boolean).join('-') || undefined,
      leg_minutes: Number.isFinite(leg) && leg > 0 ? Math.round(leg) : undefined,
      leg_km: Number.isFinite(km) && km > 0 ? Math.round(km * 10) / 10 : undefined,
    };
    if (referencedPatientId && String(d.patient_id || '') === String(referencedPatientId)) {
      referencedStop = { stop: d.stop_order, projected_arrival: row.projected_arrival, window: row.window };
    }
    rows.push(row);
  }

  const windowRisks = rows
    .map((r) => {
      const end = clockToMinutes(String(r.window || '').split('-').pop());
      const proj = clockToMinutes(r.projected_arrival);
      if (end === null || proj === null || proj <= end) return null;
      return { stop: r.stop, window_end: String(r.window).split('-').pop(), projected_arrival: r.projected_arrival, minutes_late: proj - end };
    })
    .filter(Boolean);

  const confidence = observedPace !== null && guessedLegs === 0 ? 'high'
    : (observedPace !== null || guessedLegs <= 2) ? 'medium' : 'low';

  return {
    as_of: hhmmFromMinutes(nowMin),
    completed_today: finished.length,
    observed_minutes_per_stop: observedPace !== null ? Math.round(observedPace) : undefined,
    projected_finish: rows.length
      ? rows[rows.length - 1].projected_arrival
      : (lastFinished !== null ? hhmmFromMinutes(lastFinished) : undefined),
    remaining_stops: rows.slice(0, 25),
    window_risks: windowRisks.slice(0, 8),
    referenced_patient_stop: referencedStop || undefined,
    confidence,
    basis: observedPace !== null
      ? `the pace actually being run today (median ${Math.round(observedPace)} min per stop)`
      : 'the stored leg estimates plus a 4 minute allowance per stop',
    note: 'Estimate only. Traffic, waiting at the door and any route change move it. Present it as a projection and name the assumption. Never state it as a guaranteed arrival time.',
  };
}

// ── RxAssist (Superagent) API client — response-shape tolerant ──────────────

async function agentFetch(path: string, init: any, apiKey: string): Promise<any> {
  // Key travels as header first; on auth failure retry once as query param
  // (the agent API accepts either).
  const urlWithKey = `${RXASSIST_BASE}${path}${path.includes('?') ? '&' : '?'}api_key=${encodeURIComponent(apiKey)}`;
  // A browser-like User-Agent is REQUIRED. The agent host sits behind Cloudflare,
  // which answers a bare Deno fetch UA with `error code: 1010` before the API ever
  // sees the key — verified Dec 10 2026. Same request with a UA succeeds.
  const baseHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  };
  // HEADER MATTERS (Dec 10 2026): a personal access token MUST travel as
  // `Authorization: Bearer`. The legacy `api_key` header is rejected for tokens,
  // so a perfectly good token fails there. Bearer is tried first, then the two
  // legacy forms, so either credential type works.
  let res = await fetch(`${RXASSIST_BASE}${path}`, {
    ...init,
    headers: { ...baseHeaders, 'Authorization': `Bearer ${apiKey}`, ...(init?.headers || {}) },
    signal: AbortSignal.timeout(agentTimeoutMs()),
  }).catch((err: any) => { throw new Error(`agent_fetch_failed: ${err?.message || err}`); });

  if (res.status === 401 || res.status === 403) {
    res = await fetch(`${RXASSIST_BASE}${path}`, {
      ...init,
      headers: { ...baseHeaders, 'api_key': apiKey, ...(init?.headers || {}) },
      signal: AbortSignal.timeout(agentTimeoutMs()),
    }).catch((err: any) => { throw new Error(`agent_fetch_failed: ${err?.message || err}`); });
  }

  if (res.status === 401 || res.status === 403) {
    res = await fetch(urlWithKey, {
      ...init,
      headers: { ...baseHeaders, ...(init?.headers || {}) },
      signal: AbortSignal.timeout(agentTimeoutMs()),
    }).catch((err: any) => { throw new Error(`agent_fetch_failed: ${err?.message || err}`); });
  }
  const raw = await res.text();
  if (!res.ok) {
    throw new Error(`agent_api_${res.status}: ${raw.slice(0, 300)}`);
  }
  try { return JSON.parse(raw); } catch { return raw; }
}

function extractConversationId(data: any): string | null {
  if (!data) return null;
  return data._id || data.id || data.conversation_id || data.conversationId ||
    data?.data?._id || data?.data?.id || data?.conversation?._id || data?.conversation?.id || null;
}

async function ensureConversation(base44: any, session: any, userLabel: string, apiKey: string): Promise<string> {
  if (session?.conversation_id) return session.conversation_id;
  const created = await agentFetch('/conversations', {
    method: 'POST',
    body: JSON.stringify({ title: `RxDeliver — ${userLabel}` })
  }, apiKey);
  const convId = extractConversationId(created);
  if (!convId) throw new Error('agent_conversation_create_failed: no id in response');
  return convId;
}

function extractReply(data: any): string | null {
  if (!data) return null;
  if (typeof data === 'string') return data;
  const last = (arr: any[]) => (Array.isArray(arr) && arr.length ? arr[arr.length - 1] : null);
  const candidates = [
    data?.message?.content ?? data?.message?.text,
    data?.reply ?? data?.response ?? data?.content ?? data?.text,
    last(data?.messages)?.content ?? last(data?.messages)?.text,
    last(data?.data)?.content,
    data?.data?.message?.content ?? data?.data?.content,
    data?.assistant_message?.content,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c;
  }
  return null;
}

// ── [ESCALATE] block parsing ────────────────────────────────────────────────

interface Escalation { category: string; priority: string; summary: string; details?: string }

function parseEscalation(reply: string): { reply: string; escalation: Escalation | null } {
  const match = reply.match(/\[ESCALATE\][\s\S]*?(?:\n\s*\n|\n(?=\S)|$)/i);
  if (!match) return { reply, escalation: null };
  const block = match[0];
  const grab = (key: string) => {
    const m = block.match(new RegExp(`${key}\\s*:\\s*(.+)`, 'i'));
    return m ? m[1].trim() : undefined;
  };
  const categoryRaw = (grab('category') || 'question').toLowerCase();
  const priorityRaw = (grab('priority') || 'medium').toLowerCase();
  let summary = grab('summary') || '';
  let details = grab('details') || undefined;
  // LLMs sometimes run summary + details onto one line — split them back apart.
  if (/\s*details\s*:/i.test(summary)) {
    const parts = summary.split(/\s*details\s*:/i);
    summary = parts[0].trim();
    if (!details) details = parts.slice(1).join(' ').trim() || undefined;
  }
  const valid = (v: string, list: string[], dflt: string) => list.includes(v) ? v : dflt;
  if (!summary) return { reply: reply.replace(block, '').trim(), escalation: null };
  const escalation: Escalation = {
    category: valid(categoryRaw, ['bug', 'feature_request', 'account', 'question'], 'question'),
    priority: valid(priorityRaw, ['low', 'medium', 'high', 'urgent'], 'medium'),
    summary: scrubPhi(summary.slice(0, 300)),
    details: details ? scrubPhi(details.slice(0, 1500)) : undefined,
  };
  return { reply: reply.replace(block, '').trim(), escalation };
}

// ── SCREENSHOT SUPPORT (owner request Dec 21 2026) ─────────────────────────
// "users can upload images and somehow have the assistant explain what the user
// is seeing on the screen... and if the image uploaded is something to do with a
// bug report then we can have it set up so that that bug report is forwarded for
// you to assess."
//
// The RxAssist agent is text-only, so the screenshot is read here first, in this
// proxy, by the same vision path the prescription scanner uses (UploadFile URL ->
// InvokeLLM file_urls). The result is a structured description that rides into the
// agent's context block. That keeps the agent's own prompt untouched and means a
// model swap can never silently drop image support.

/** Only ever fetch an image the app itself could have produced. */
function sanitizeImageUrl(raw: any): string | null {
  const value = String(raw || '').trim();
  if (!value || value.length > 2000) return null;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'https:') return null;
  const host = url.hostname.toLowerCase();
  const allowed = host === 'base44.com' || host.endsWith('.base44.com') ||
    host.endsWith('.base44.app') || host.endsWith('.amazonaws.com') ||
    host.endsWith('.cloudfront.net') || host.endsWith('.googleusercontent.com');
  return allowed ? url.toString() : null;
}

// The screen map. Every region name here is the name the app itself uses, so the
// agent can answer "what is this panel" in the user's own language instead of
// inventing labels.
const RX_SCREEN_MAP = `RxDeliver SCREEN MAP (name these regions when you explain a screenshot):
• Top bar (mobile header): back arrow, notifications bell with count, RxDeliver mark, overflow (three dots) menu, the Live/Preview switch (owner only), QR button, battery percent, avatar initial.
• Immersive top panel (the floating card over the map): stop-number badge (coloured per store), batch/tracking badge (two-letter store code + number), patient or store name, ETA badge, address line, remaining-distance badge, the special-symbols pill and the cyan fridge thermometer badge.
• Special-symbols pill: $ COD due (colour = collected state), N first delivery, O oversized, pen = signature, phone = call on arrival, bell = ring bell, bell-off = do not ring, mailbox = mailbox OK, door = back door, sticky note = a note on the stop or the patient.
• Stats card: stops done/remaining, packages, van, COD total, km, on-duty time, route progress, driver status toggle (on duty / break / off duty), temperature badge.
• Stop cards rail (bottom sheet): stop order, patient name, address, ETA, status buttons (Start / Complete / Fail / Return / Retry / Restart), crosshair (update GPS), Navigate, Call, and the expand chevron.
• Map: numbered stop markers, the route polyline, the live driver marker, store markers, cluster balloons when stops overlap.
• Floating buttons (right/bottom): RxAssist (sparkle), route optimization, cycling mode, repolyline, compass/recentre.
• Bottom FAB row: compass, fridge temperature badge (live sensor), call store, navigate, cycling FAB with its stop count.
• Bottom navigation: Menu, Dashboard, COD total, Patients, Routes, Scanner.
• Dialogs and sheets: stop details, patient, temp log, payroll, invoices, settings.`;

/**
 * Read the screenshot. Returns null when the image cannot be read, so a vision
 * failure never blocks the text answer the user was going to get anyway.
 */
async function describeScreen(base44: any, imageUrl: string, role: string, page: string): Promise<any | null> {
  try {
    const res = await base44.integrations.Core.InvokeLLM({
      prompt: `You are reading ONE screenshot taken inside RxDeliver, a pharmacy delivery app used by drivers, dispatchers and store owners.
Describe ONLY what is visible in the image. Never use a name, phone number, address or value from any other source, including the app user's own profile.

${RX_SCREEN_MAP}

Return ONLY this JSON, nothing else:
{"screen":"","mode":"","panels":[{"area":"","label":"","contents":""}],"values":{},"anomalies":[],"looks_like_bug":false,"bug_summary":""}
Rules:
- "screen" is the surface you see: "driver dashboard in immersive map mode", "dashboard stop card list", "patients page", "payroll", "invoices", "temp log", "settings", or "not RxDeliver" when it clearly is not this app.
- "mode" is "immersive", "dashboard", "admin" or "unknown".
- "panels": one entry per visible region, using the SCREEN MAP names, with the actual text/numbers you can read in "contents". Cover the top panel, the stats card, the stop cards, the floating buttons, the bottom navigation and any open dialog.
- "values": flat object of the readable facts, e.g. {"stop":"#34","tracking":"BS25","name":"Betty Gillis","eta":"18:37","distance":"6.0 km","cod_total":"$189.89"}.
- "anomalies": only real visual defects or inconsistencies you can SEE: overlapping or clipped text, a missing badge where the panel clearly expects one, an element covering another, a stuck spinner, an error banner, an empty or blank map, misaligned or cut-off buttons, a count that contradicts another count. Empty array when nothing is wrong.
- "looks_like_bug": true only when an anomaly is present or the screen clearly shows a failure state.
- "bug_summary": one short sentence naming the defect when looks_like_bug is true, otherwise "".
- If the image is not a screenshot of this app at all, return {"screen":"not RxDeliver","mode":"unknown","panels":[],"values":{},"anomalies":[],"looks_like_bug":false,"bug_summary":""}.
Caller context: role ${role}, page ${page}.`,
      file_urls: [imageUrl],
    });
    if (!res) return null;
    if (typeof res === 'object' && res.screen !== undefined) return res;
    const text = typeof res === 'string' ? res : JSON.stringify(res);
    const cleaned = String(text).replace(/```json\s*/gi, '').replace(/```\s*/g, '').trim();
    const match = cleaned.match(/\{[\s\S]*\}/);
    if (!match) return null;
    return JSON.parse(match[0]);
  } catch (err: any) {
    console.warn('[rxAssistChat] screen read failed:', err?.message || err);
    return null;
  }
}

// ── [ACTION] block parsing (write actions, v1) ──────────────────────────────
// The model NEVER writes. It proposes one action; this proxy validates it
// against a whitelist and the caller's scope, logs the proposal with the value
// before the change, and returns it. The client renders a confirm card and, on
// the user's tap, performs the write through the same path a human edit uses.
// Nothing here can touch a record the caller could not already edit by hand,
// and the target is always the delivery the app put in context, never an id the
// model invented.

interface ActionSpec { entity: 'Delivery' | 'Patient'; field: string; label: string; maxLen?: number; numeric?: boolean }

const ACTION_SPECS: Record<string, ActionSpec> = {
  delivery_notes: { entity: 'Delivery', field: 'delivery_notes', label: 'Delivery note', maxLen: 500 },
  patient_notes: { entity: 'Patient', field: 'notes', label: 'Patient note', maxLen: 1000 },
  patient_phone: { entity: 'Patient', field: 'phone', label: 'Patient phone', maxLen: 32 },
  patient_unit: { entity: 'Patient', field: 'unit_number', label: 'Unit number', maxLen: 20 },
  cod_amount: { entity: 'Delivery', field: 'cod_total_amount_required', label: 'COD amount', numeric: true },
};

// Actions that need the client's own handler rather than a plain field write.
// Duty status is the first: the app owns three guards the assistant must never
// bypass, so the panel calls the same toggle a tap does and reports what it did.
const CLIENT_ACTIONS: Record<string, { label: string; field: string; value: string }> = {
  duty_on: { label: 'Go on duty', field: 'driver_status', value: 'on_duty' },
  duty_off: { label: 'Go off duty', field: 'driver_status', value: 'off_duty' },
  duty_break: { label: 'Start break', field: 'driver_status', value: 'on_break' },
};

// ── Stop actions (v2.52.011) ────────────────────────────────────────────────
// Complete, Fail and Start are NOT field writes. Each one runs through the stop
// card's own handler on the client, because those handlers stamp the things a
// plain status write silently skips: actual_delivery_time, COD collection, the
// breadcrumb slice, km and payroll. This proxy only validates the proposal and
// logs it; the panel calls the card's handler after the user taps.
//
// `from` is the set of statuses the action is legal from, so the assistant can
// never "complete" a stop that is already finished or start one that is done.
const STOP_ACTIONS: Record<string, { label: string; from: string[]; to: string; needs_reason?: boolean; handoff?: boolean }> = {
  stop_start: { label: 'Start stop', from: ['pending', 'en_route'], to: 'in_transit' },
  stop_complete: { label: 'Complete stop', from: ['pending', 'en_route', 'in_transit'], to: 'completed' },
  stop_fail: { label: 'Fail stop', from: ['pending', 'en_route', 'in_transit'], to: 'failed', needs_reason: true },
  // Retry and Restart bring a stop back into play; Return turns it into a
  // return patient; Delete opens the card's own dialog because a pickup carries
  // its pending stops and a COD stop removes its Square catalog item.
  stop_retry: { label: 'Retry stop', from: ['failed', 'cancelled'], to: 'pending' },
  stop_restart: { label: 'Restart stop', from: ['completed', 'failed', 'cancelled', 'en_route', 'in_transit'], to: 'in_transit' },
  stop_return: { label: 'Return stop', from: ['pending', 'en_route', 'in_transit'], to: 'returned' },
  stop_delete: { label: 'Delete stop', from: ['pending', 'staged', 'en_route', 'in_transit', 'completed', 'failed', 'cancelled', 'returned'], to: 'deleted', handoff: true },
};

function parseActionBlock(reply: string): { reply: string; raw: any | null } {
  const match = reply.match(/\[ACTION\][\s\S]*?(?:\n\s*\n|$)/i);
  if (!match) return { reply, raw: null };
  const block = match[0];
  const jsonText = block.replace(/^\[ACTION\]/i, '').trim();
  let raw: any = null;
  try {
    raw = JSON.parse(jsonText);
  } catch (_) {
    const brace = jsonText.match(/\{[\s\S]*\}/);
    if (brace) { try { raw = JSON.parse(brace[0]); } catch (_) { raw = null; } }
  }
  return { reply: reply.replace(block, '').trim(), raw };
}

async function resolveAction(base44: any, raw: any, body: any, platformUser: any, appUser: any, role: string, question: string) {
  if (!raw || typeof raw !== 'object') return null;
  const type = String(raw.type || '').trim().toLowerCase();

  // ── Duty status: the caller's OWN status only, never another driver's ──
  const duty = CLIENT_ACTIONS[type];
  if (duty) {
    if (!['driver', 'admin'].includes(role) && platformUser?.role !== 'admin') return null;
    const me = await base44.entities.AppUser.get(appUser.id).catch(() => null);
    if (!me?.id) return null;
    const before = me.driver_status ? String(me.driver_status) : '';
    if (before === duty.value) return null;
    let dutyLogId: string | null = null;
    try {
      const row = await base44.entities.RxAssistActionLog.create({
        user_id: platformUser.id,
        user_name: appUser?.user_name || platformUser?.full_name || platformUser?.email || 'User',
        user_role: role,
        question: scrubPhi(String(question || '')).slice(0, 300),
        action_type: type,
        target_type: 'AppUser',
        target_id: me.id,
        target_label: 'Your duty status',
        field: duty.field,
        value_before: before,
        value_after: duty.value,
        status: 'proposed',
        source: body?.source === 'voice' ? 'voice' : 'panel',
        proposed_at: new Date().toISOString(),
      });
      dutyLogId = row?.id || null;
    } catch (err: any) {
      console.warn('[rxAssistChat] duty log create failed:', err?.message || err);
    }
    return {
      log_id: dutyLogId,
      type,
      label: duty.label,
      target_type: 'AppUser',
      target_id: me.id,
      target_label: 'Your duty status',
      field: duty.field,
      before,
      after: duty.value,
    };
  }

  // ── Stop actions: propose only, the card's handler does the write ──
  const stopAct = STOP_ACTIONS[type];
  if (stopAct) {
    const stopId = body?.deliveryId;
    if (!stopId) return null;
    const stop = await base44.entities.Delivery.get(stopId).catch(() => null);
    if (!stop?.id) return null;

    const isOwnerStop = platformUser?.role === 'admin';
    const driverIds = new Set<string>([appUser?.id, appUser?.user_id].filter(Boolean) as string[]);
    const allowedStop =
      role === 'admin' || isOwnerStop || role === 'store_owner' ||
      (role === 'dispatcher' && (appUser?.store_ids || []).includes(stop.store_id)) ||
      (role === 'driver' && driverIds.has(String(stop.driver_id)));
    if (!allowedStop) return null;

    const current = String(stop.status || '');
    if (!stopAct.from.includes(current)) return null;

    const stopLabel = stop.patient_id
      ? `Stop ${stop.stop_order || '?'}`
      : `Store pickup ${stop.stop_order || ''}`.trim();

    let stopLogId: string | null = null;
    try {
      const row = await base44.entities.RxAssistActionLog.create({
        user_id: platformUser.id,
        user_name: appUser?.user_name || platformUser?.full_name || platformUser?.email || 'User',
        user_role: role,
        question: scrubPhi(String(question || '')).slice(0, 300),
        action_type: type,
        target_type: 'Delivery',
        target_id: stop.id,
        target_label: stopLabel,
        field: 'status',
        value_before: current,
        value_after: stopAct.to,
        status: 'proposed',
        source: body?.source === 'voice' ? 'voice' : 'panel',
        proposed_at: new Date().toISOString(),
      });
      stopLogId = row?.id || null;
    } catch (err: any) {
      console.warn('[rxAssistChat] stop action log create failed:', err?.message || err);
    }

    return {
      log_id: stopLogId,
      type,
      label: stopAct.label,
      target_type: 'Delivery',
      target_id: stop.id,
      target_label: stopLabel,
      field: 'status',
      before: current,
      after: stopAct.to,
      needs_reason: !!stopAct.needs_reason,
      handoff: !!stopAct.handoff,
    };
  }

  const spec = ACTION_SPECS[type];
  if (!spec) return null;

  const deliveryId = body?.deliveryId;
  if (!deliveryId) return null;
  const delivery = await base44.entities.Delivery.get(deliveryId).catch(() => null);
  if (!delivery?.id) return null;

  const isOwner = platformUser?.role === 'admin';
  const driverIdSet = new Set<string>([appUser?.id, appUser?.user_id].filter(Boolean) as string[]);
  const allowed =
    role === 'admin' || isOwner || role === 'store_owner' ||
    (role === 'dispatcher' && (appUser?.store_ids || []).includes(delivery.store_id)) ||
    (role === 'driver' && driverIdSet.has(String(delivery.driver_id)));
  if (!allowed) return null;

  let targetType: 'Delivery' | 'Patient' = spec.entity;
  let targetId = delivery.id;
  let before = '';
  let patientName = '';
  if (spec.entity === 'Patient') {
    if (!delivery.patient_id) return null;
    const patient = await base44.entities.Patient.get(delivery.patient_id).catch(() => null);
    if (!patient?.id) return null;
    targetType = 'Patient';
    targetId = patient.id;
    patientName = String(patient.full_name || '').trim();
    before = patient[spec.field] == null ? '' : String(patient[spec.field]);
  } else {
    before = delivery[spec.field] == null ? '' : String(delivery[spec.field]);
  }

  let after = raw.value;
  if (spec.numeric) {
    const n = Number(after);
    if (!Number.isFinite(n) || n < 0 || n > 100000) return null;
    after = String(Math.round(n * 100) / 100);
  } else {
    after = String(after == null ? '' : after).trim().slice(0, spec.maxLen || 200);
    if (!after) return null;
  }
  if (after === before) return null;

  const label = delivery.patient_id
    ? `Stop ${delivery.stop_order || '?'}${patientName ? ` — ${patientName}` : ''}`
    : `Store pickup ${delivery.stop_order || ''}`.trim();

  let logId: string | null = null;
  try {
    const row = await base44.entities.RxAssistActionLog.create({
      user_id: platformUser.id,
      user_name: appUser?.user_name || platformUser?.full_name || platformUser?.email || 'User',
      user_role: role,
      question: scrubPhi(String(question || '')).slice(0, 300),
      action_type: type,
      target_type: targetType,
      target_id: targetId,
      target_label: label,
      field: spec.field,
      value_before: before.slice(0, 400),
      value_after: after.slice(0, 400),
      status: 'proposed',
      source: body?.source === 'voice' ? 'voice' : 'panel',
      proposed_at: new Date().toISOString(),
    });
    logId = row?.id || null;
  } catch (err: any) {
    console.warn('[rxAssistChat] action log create failed:', err?.message || err);
  }

  return {
    log_id: logId,
    type,
    label: spec.label,
    target_type: targetType,
    target_id: targetId,
    target_label: label,
    field: spec.field,
    before,
    after,
  };
}

// ── READ-ONLY QUERY TOOL (owner request Dec 24 2026) ─────────────────────────
// "yes I would like the assistant to be able to answer questions about individual
//  drivers for drivers own routes and all stores in their city. Admins can ask
//  about and driver, stop, route or store in their city. App owner can ask for any
//  city or company. same for payroll and metrics questions and scheduling too."
//
// The model STILL never touches the database. It emits ONE [QUERY] block; this
// proxy validates the entity and every field against the allowlist below, forces
// the caller's own scope on top of whatever was asked (a driver can only ever
// match their own stops, a dispatcher only their stores, an admin only their
// city), runs the read itself with hard caps, and hands back a compact result.
// Counts and sums are computed HERE, never by the model, so an arithmetic answer
// is exact instead of estimated.

type QFieldType = 'string' | 'number' | 'date';

interface QEntitySpec {
  label: string;
  dateField?: string;
  driverField?: string;
  storeField?: string;
  companyField?: string;
  cityField?: string;
  maxRows: number;
  fields: Record<string, QFieldType>;
}

const QUERY_ENTITIES: Record<string, QEntitySpec> = {
  Delivery: {
    label: 'a delivery stop, store pickup or COD',
    dateField: 'delivery_date',
    driverField: 'driver_id',
    storeField: 'store_id',
    companyField: 'company_id',
    maxRows: 2000,
    fields: {
      id: 'string', delivery_date: 'date', driver_id: 'string', driver_name: 'string',
      store_id: 'string', store_name: 'string', status: 'string', patient_id: 'string',
      patient_name: 'string', tracking_number: 'string', stop_order: 'number',
      ampm_deliveries: 'string', actual_delivery_time: 'date',
      cod_total_amount_required: 'number', cod_confirmed_collected: 'number',
      cod_refunded_amount: 'number', cod_paid_by_name: 'string',
      distance_from_store: 'number', delivery_notes: 'string', company_id: 'string',
      no_charge: 'string', oversized: 'string', after_hours_pickup: 'string',
    },
  },
  Payroll: {
    label: 'a driver pay period',
    dateField: 'pay_period_start',
    driverField: 'driver_id',
    companyField: 'company_id',
    cityField: 'city_id',
    maxRows: 800,
    fields: {
      id: 'string', driver_id: 'string',
      pay_period_start: 'date', pay_period_end: 'date', pay_period_type: 'string',
      total_deliveries: 'number', total_extra_km: 'number', total_deductions: 'number',
      payable_amount: 'number', base_pay: 'number',
      gross_pay: 'number', net_pay: 'number', paid_amount: 'number', bonus_pay: 'number',
      // OWNER REPORT (Dec 24 2026): the app fee and tax were not queryable, so the
      // assistant could not explain what moved a driver's pay.
      app_fee_amount: 'number', app_fee_percentage: 'number', tax_amount: 'number',
      status: 'string', company_id: 'string', city_id: 'string',
      pay_rate_per_delivery: 'number', extra_km_rate: 'number',
    },
  },
  AppUser: {
    label: 'a driver or staff account',
    driverField: 'user_id',
    companyField: 'company_id',
    cityField: 'city_id',
    maxRows: 500,
    fields: {
      id: 'string', user_id: 'string', user_name: 'string', status: 'string',
      driver_status: 'string', company_id: 'string', city_id: 'string',
      pay_rate_per_delivery: 'number', extra_km_rate: 'number',
      pay_cycle_type: 'string', sort_order: 'number', phone: 'string',
    },
  },
  Store: {
    label: 'a store',
    storeField: 'id',
    companyField: 'company_id',
    cityField: 'city_id',
    maxRows: 500,
    fields: {
      id: 'string', name: 'string', abbreviation: 'string', company_id: 'string',
      city_id: 'string', status: 'string', phone: 'string',
      weekday_am_driver_id: 'string', weekday_pm_driver_id: 'string',
    },
  },
  Patient: {
    label: 'a patient (counts only)',
    storeField: 'store_id',
    maxRows: 2000,
    fields: {
      id: 'string', store_id: 'string', status: 'string', full_name: 'string',
      city: 'string', created_date: 'date',
    },
  },
  DriverDailyActivity: {
    label: 'a driver shift',
    dateField: 'activity_date',
    driverField: 'driver_id',
    maxRows: 800,
    fields: {
      id: 'string', driver_id: 'string', driver_name: 'string', activity_date: 'date',
    },
  },
  DriverAvailabilityRequest: {
    label: 'a driver availability request',
    driverField: 'responded_driver_id',
    storeField: 'store_id',
    cityField: 'city_id',
    companyField: 'company_id',
    maxRows: 500,
    fields: {
      id: 'string', status: 'string', city_id: 'string', city_name: 'string',
      store_id: 'string', store_name: 'string', dispatcher_id: 'string',
      dispatcher_name: 'string', responded_driver_id: 'string',
      responded_driver_name: 'string', created_date: 'date',
      timeout_expires_at: 'date', extra_info: 'string',
    },
  },
  SquareLedgerEntry: {
    label: 'a Square payment, refund or fee',
    dateField: 'occurred_at',
    companyField: 'company_id',
    maxRows: 800,
    fields: {
      id: 'string', square_id: 'string', entry_kind: 'string', tender_type: 'string',
      amount_cents: 'number', fee_cents: 'number', status: 'string',
      occurred_at: 'date', location_id: 'string', location_name: 'string',
      order_id: 'string', card_last4: 'string', card_brand: 'string',
      delivery_id: 'string', attributed_location_id: 'string',
    },
  },
};

// Square money records are the owner's and an admin's business only.
const QUERY_OWNER_ONLY = new Set(['SquareLedgerEntry']);
const Q_MAX_LIST_ROWS = 25;
const Q_MAX_GROUPS = 40;

const qNum = (v: any): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const qDay = (v: any): string => String(v || '').slice(0, 10);

// ── DERIVED COD FIELDS (owner request Dec 24 2026) ───────────────────────────
// "if questions are asked about COD's the answers can also be gotten from the
//  Delivery Data and the all Square data too."
// A stop's COD is not one column: what was owed (cod_total_amount_required),
// what was actually taken (the cod_payments ledger, or cod_confirmed_collected on
// older rows) and what was refunded are separate. Those derived totals are
// computed here, once per row, and then behave like ordinary numeric fields — the
// model can filter on them and the function can sum them, so "a COD for $103.57"
// finds a stop whether 103.57 was the amount owed or the amount taken.
const qCodCollected = (r: any): number => {
  const pays = Array.isArray(r?.cod_payments) ? r.cod_payments : [];
  let sum = 0;
  for (const p of pays) {
    if (!p || typeof p !== 'object') continue;
    const amt = p.amount != null ? qNum(p.amount) : p.amount_cents != null ? qNum(p.amount_cents) / 100 : 0;
    sum += amt;
  }
  return sum > 0 ? Math.round(sum * 100) / 100 : qNum(r?.cod_confirmed_collected);
};

const Q_DERIVED: Record<string, Record<string, (row: any) => number>> = {
  // OWNER REPORT (Dec 24 2026): "the assistant is not taking into account bonuses
  // and app fees in its net calculations." In this app the Payroll row keeps the
  // PAYABLE amount in gross_pay (PayrollSummaryCard writes gross_pay =
  // getPeriodNetAmount = base + tax - deductions + bonus + app fee) and keeps the
  // RAW delivery pay in net_pay — the two names are swapped from what they look
  // like. So the amount owed IS gross_pay, and adding bonus_pay or app_fee_amount
  // on top double counts, which is the exact bug the sidebar badge had. These
  // derived fields make the right answer explicit and queryable.
  Payroll: {
    amount_owed: (r: any) => (r?.payable_amount != null ? qNum(r.payable_amount) : qNum(r?.gross_pay)),
    still_owed: (r: any) => Math.round(((r?.payable_amount != null ? qNum(r.payable_amount) : qNum(r?.gross_pay)) - qNum(r?.paid_amount)) * 100) / 100,
    adjustments_total: (r: any) => Math.round((qNum(r?.bonus_pay) + qNum(r?.app_fee_amount) + qNum(r?.tax_amount) - qNum(r?.total_deductions)) * 100) / 100,
  },
  Delivery: {
    cod_collected_total: qCodCollected,
    cod_outstanding: (r: any) => Math.round((qNum(r?.cod_total_amount_required) - qCodCollected(r) - qNum(r?.cod_refunded_amount)) * 100) / 100,
  },
};

// A reply may carry up to THREE [QUERY] blocks, because a COD question legitimately
// needs two sources in one turn: the stop's own COD fields and the Square ledger.
// Each block is validated and scoped on its own, and every result goes back to the
// model together.
const Q_MAX_BLOCKS = 3;

function parseQueryBlocks(reply: string): { reply: string; blocks: any[] } {
  const text = String(reply || '');
  const re = /\[QUERY\]([\s\S]*?)\[\/QUERY\]/gi;
  const blocks: any[] = [];
  let cleaned = text;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null && blocks.length < Q_MAX_BLOCKS) {
    const body = m[1].trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
    try {
      const raw = JSON.parse(body);
      if (raw && typeof raw === 'object') blocks.push(raw);
    } catch (_) { /* a malformed block is ignored; the reply still goes out */ }
    cleaned = cleaned.replace(m[0], '');
  }
  // Drop any extra blocks beyond the cap so nothing leaks to the user.
  cleaned = cleaned.replace(/\[QUERY\][\s\S]*?\[\/QUERY\]/gi, '').replace(/\n{3,}/g, '\n\n').trim();
  return { reply: cleaned, blocks };
}

function parseQueryBlock(reply: string): { reply: string; raw: any | null } {
  const { reply: cleaned, blocks } = parseQueryBlocks(reply);
  return { reply: cleaned, raw: blocks[0] || null };
}

interface QueryScope {
  role: string;
  isOwner: boolean;
  driverIdSet: Set<string>;
  ownCompanyIds: Set<string>;
  homeCityId: string | null;
  storeIds: Set<string>;
  crossesCities: boolean;
}

function resolveQueryScope(appUser: any, platformUser: any, role: string): QueryScope {
  const isOwner = platformUser?.role === 'admin';
  const companyIds = new Set<string>();
  for (const id of [...(Array.isArray(appUser?.company_ids) ? appUser.company_ids : []), appUser?.company_id]) {
    if (id) companyIds.add(String(id));
  }
  const driverIdSet = new Set<string>();
  for (const id of [appUser?.id, appUser?.user_id]) if (id) driverIdSet.add(String(id));
  return {
    role,
    isOwner,
    driverIdSet,
    ownCompanyIds: companyIds,
    homeCityId: appUser?.city_id ? String(appUser.city_id) : null,
    storeIds: new Set<string>((Array.isArray(appUser?.store_ids) ? appUser.store_ids : []).filter(Boolean).map(String)),
    // Only the app owner may ask across cities ("any city or company").
    crossesCities: isOwner,
  };
}

async function storesInCity(base44: any, cityId: string): Promise<Set<string>> {
  const out = new Set<string>();
  try {
    const rows = await base44.entities.Store.filter({ city_id: cityId }, null, 500);
    for (const s of (Array.isArray(rows) ? rows : [])) if (s?.id) out.add(String(s.id));
  } catch (_) { /* an unreadable store set never widens scope */ }
  return out;
}

async function runScopedQuery(base44: any, raw: any, scope: QueryScope, defaults: any = {}): Promise<any> {
  const entity = String(raw?.entity || '');
  const spec = QUERY_ENTITIES[entity];
  if (!spec) return { ok: false, error: 'unknown_entity', allowed: Object.keys(QUERY_ENTITIES) };
  if (QUERY_OWNER_ONLY.has(entity) && !scope.isOwner) {
    return { ok: false, error: 'not_allowed', message: 'Square money records are only available to the app owner.' };
  }

  // ── Requested city / company, then forced back inside the caller's scope ──
  const reqCity = raw?.cityId && raw.cityId !== 'all'
    ? String(raw.cityId)
    : (defaults?.cityId && defaults.cityId !== 'all' ? String(defaults.cityId) : null);
  let cityId = scope.crossesCities ? reqCity : (scope.homeCityId || null);
  const reqCompany = raw?.companyId && raw.companyId !== 'all'
    ? String(raw.companyId)
    : (defaults?.companyId && defaults.companyId !== 'all' ? String(defaults.companyId) : null);
  let companyId = reqCompany;
  if (companyId && !scope.isOwner && scope.ownCompanyIds.size && !scope.ownCompanyIds.has(companyId)) {
    companyId = null; // someone else's company is never readable
  }
  if (companyId && !scope.isOwner && !scope.ownCompanyIds.size) companyId = null;

  // ── The caller's own scope, resolved once ──
  let storeScope: Set<string> | null = null;
  let driverScope: Set<string> | null = null;
  const isDriver = scope.role === 'driver';
  const isStoreBound = scope.role === 'dispatcher' || scope.role === 'store_owner';
  if (isDriver) {
    driverScope = scope.driverIdSet.size ? new Set(scope.driverIdSet) : null;
    storeScope = scope.storeIds.size ? new Set(scope.storeIds) : null;
  } else if (isStoreBound && scope.storeIds.size) {
    storeScope = new Set(scope.storeIds);
  } else if (cityId) {
    storeScope = await storesInCity(base44, cityId);
  }
  if (!isDriver && cityId) {
    try {
      const users = await base44.entities.AppUser.filter({ city_id: cityId }, null, 500);
      driverScope = new Set<string>();
      for (const u of (Array.isArray(users) ? users : [])) {
        for (const id of [u?.user_id, u?.id]) if (id) driverScope.add(String(id));
      }
    } catch (_) { driverScope = null; }
  }

  // ── Build the server filter ──
  const where: any = {};
  const post: Array<{ field: string; op: string; value: any }> = [];
  const whereIn = raw?.where && typeof raw.where === 'object' ? raw.where : {};
  const derivedFns = Q_DERIVED[entity] || {};
  const isDerived = (f: string) => !!derivedFns[f];
  for (const field of Object.keys(whereIn)) {
    if (!spec.fields[field] && !isDerived(field)) return { ok: false, error: 'field_not_allowed', field };
    const cond = whereIn[field];
    if (cond === null || cond === undefined) continue;
    if (typeof cond !== 'object') {
      if (isDerived(field)) post.push({ field, op: 'eq', value: cond });
      else where[field] = cond;
      continue;
    }
    for (const op of Object.keys(cond)) {
      const value = (cond as any)[op];
      if (value === null || value === undefined) continue;
      if (isDerived(field)) { post.push({ field, op, value }); continue; }
      if (op === 'eq') where[field] = value;
      else if (op === 'ne') post.push({ field, op, value });
      else if (op === 'gt') where[field] = { ...(where[field] || {}), $gt: value };
      else if (op === 'gte') where[field] = { ...(where[field] || {}), $gte: value };
      else if (op === 'lt') where[field] = { ...(where[field] || {}), $lt: value };
      else if (op === 'lte') where[field] = { ...(where[field] || {}), $lte: value };
      else if (op === 'in') where[field] = { $in: (Array.isArray(value) ? value : [value]).slice(0, 50) };
      else if (op === 'contains') post.push({ field, op, value: String(value).toLowerCase() });
      else return { ok: false, error: 'operator_not_allowed', operator: op };
    }
  }

  // Date window (never wider than the entity's own date field).
  const from = /^\d{4}-\d{2}-\d{2}/.test(String(raw?.from || '')) ? String(raw.from).slice(0, 10) : null;
  const to = /^\d{4}-\d{2}-\d{2}/.test(String(raw?.to || '')) ? String(raw.to).slice(0, 10) : null;
  if (spec.dateField && (from || to)) {
    const range: any = {};
    if (from) range.$gte = spec.dateField === 'occurred_at' ? `${from}T00:00:00Z` : from;
    if (to) range.$lte = spec.dateField === 'occurred_at' ? `${to}T23:59:59Z` : to;
    where[spec.dateField] = { ...(where[spec.dateField] || {}), ...range };
  }

  // ── Scope clauses (always applied AFTER the request, so they cannot be asked away) ──
  const scopeNotes: string[] = [];
  if (isDriver) {
    if (spec.driverField) {
      const ids = [...(driverScope || [])];
      if (!ids.length) return { ok: false, error: 'no_scope', message: 'This account has no driver identity to search with.' };
      where[spec.driverField] = { $in: ids };
      scopeNotes.push('own records only');
    } else if (spec.storeField && storeScope && storeScope.size) {
      where[spec.storeField] = { $in: [...storeScope] };
      scopeNotes.push('own stores only');
    }
  } else {
    if (spec.storeField && storeScope && storeScope.size) {
      where[spec.storeField] = { $in: [...storeScope] };
      scopeNotes.push(`${storeScope.size} store(s) in scope`);
    } else if (spec.driverField && driverScope && driverScope.size) {
      where[spec.driverField] = { $in: [...driverScope] };
      scopeNotes.push(`${driverScope.size} driver(s) in scope`);
    } else if (spec.cityField && cityId) {
      where[spec.cityField] = cityId;
      scopeNotes.push('city in scope');
    }
  }
  if (companyId && spec.companyField) {
    where[spec.companyField] = companyId;
    scopeNotes.push('company filter applied');
  }

  // ── Fetch (hard cap, never a full-table scan) ──
  let rows: any[] = [];
  let truncated = false;
  try {
    rows = await base44.entities[entity].filter(where, null, spec.maxRows) || [];
  } catch (err: any) {
    return { ok: false, error: 'query_failed', message: String(err?.message || err).slice(0, 200) };
  }
  if (rows.length >= spec.maxRows) truncated = true;

  // Derived COD totals are materialised once, so the filters, the aggregates and
  // the returned rows all read the same number.
  if (Object.keys(derivedFns).length) {
    rows = rows.map((r: any) => {
      const extra: any = {};
      for (const [k, fn] of Object.entries(derivedFns)) {
        try { extra[k] = fn(r); } catch (_) { extra[k] = 0; }
      }
      return { ...r, ...extra };
    });
  }

  // ── In-memory filters (operators the entity API cannot express) ──
  for (const f of post) {
    rows = rows.filter((r: any) => {
      const v = r?.[f.field];
      if (f.op === 'ne') return String(v ?? '') !== String(f.value ?? '');
      if (f.op === 'contains') return String(v ?? '').toLowerCase().includes(f.value);
      const numeric = v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
      if (numeric && f.value !== null && f.value !== undefined && f.value !== '' && Number.isFinite(Number(f.value))) {
        const a = Number(v), b = Number(f.value);
        if (f.op === 'eq') return Math.abs(a - b) < 0.005;
        if (f.op === 'gt') return a > b;
        if (f.op === 'gte') return a >= b - 0.005;
        if (f.op === 'lt') return a < b;
        if (f.op === 'lte') return a <= b + 0.005;
      }
      if (f.op === 'eq') return String(v ?? '') === String(f.value ?? '');
      return true;
    });
  }

  // ── Aggregate HERE, deterministically ──
  const agg = String(raw?.aggregate || (raw?.groupBy ? 'group' : 'count')).toLowerCase();
  const sumField = raw?.sumField ? String(raw.sumField) : null;
  const groupBy = raw?.groupBy ? String(raw.groupBy) : null;
  if (sumField && !spec.fields[sumField]) return { ok: false, error: 'field_not_allowed', field: sumField };
  if (groupBy && !spec.fields[groupBy]) return { ok: false, error: 'field_not_allowed', field: groupBy };

  const result: any = {
    ok: true,
    entity,
    label: spec.label,
    matched: rows.length,
    truncated,
    scope: scopeNotes.join('; ') || 'full scope for this role',
  };
  if (from || to) result.window = { from, to };

  const numbers = sumField ? rows.map((r: any) => qNum(r?.[sumField])) : [];
  if (agg === 'count') {
    result.aggregate = { type: 'count', value: rows.length };
  } else if (agg === 'sum' || agg === 'avg' || agg === 'min' || agg === 'max') {
    if (!sumField) return { ok: false, error: 'sumField_required', message: `${agg} needs sumField.` };
    const total = numbers.reduce((a, b) => a + b, 0);
    const value = agg === 'sum' ? Math.round(total * 100) / 100
      : agg === 'avg' ? (numbers.length ? Math.round((total / numbers.length) * 100) / 100 : 0)
        : agg === 'min' ? (numbers.length ? Math.min(...numbers) : 0)
          : (numbers.length ? Math.max(...numbers) : 0);
    result.aggregate = { type: agg, field: sumField, value };
  } else if (agg === 'group' || groupBy) {
    if (!groupBy) return { ok: false, error: 'groupBy_required' };
    const buckets = new Map<string, { key: any; count: number; sum: number }>();
    for (const r of rows) {
      const key = String(r?.[groupBy] ?? 'unknown');
      const b = buckets.get(key) || { key: r?.[groupBy] ?? 'unknown', count: 0, sum: 0 };
      b.count += 1;
      if (sumField) b.sum += qNum(r?.[sumField]);
      buckets.set(key, b);
    }
    result.groups = [...buckets.values()]
      .sort((a, b) => (sumField ? b.sum - a.sum : b.count - a.count))
      .slice(0, Q_MAX_GROUPS)
      .map((b) => (sumField
        ? { key: b.key, count: b.count, [sumField]: Math.round(b.sum * 100) / 100 }
        : { key: b.key, count: b.count }));
    if (buckets.size > Q_MAX_GROUPS) result.groups_truncated = buckets.size;
  }

  if (agg === 'list') {
    const fields = Array.isArray(raw?.fields)
      ? raw.fields.filter((f: any) => spec.fields[String(f)]).slice(0, 12)
      : ['id'].concat(Object.keys(spec.fields).filter((f) => ['delivery_date', 'activity_date', 'occurred_at', 'pay_period_start'].includes(f)));
    const usable = fields.length ? fields : Object.keys(spec.fields).slice(0, 8);
    result.rows = rows.slice(0, Q_MAX_LIST_ROWS).map((r: any) => {
      const o: any = {};
      for (const f of usable) o[f] = r?.[f] ?? null;
      return o;
    });
    if (rows.length > Q_MAX_LIST_ROWS) result.rows_truncated_to = Q_MAX_LIST_ROWS;
  }
  if (truncated) {
    result.warning = `Stopped at the ${spec.maxRows}-row cap. Narrow the dates or add a filter for an exact total.`;
  }
  return result;
}

/** Deterministic wording used when the second agent call fails — the answer still lands. */
function summarizeQueryResult(raw: any, result: any): string {
  if (!result?.ok) {
    if (result?.error === 'not_allowed' || result?.error === 'field_not_allowed') return String(result?.message || 'That search is outside what this account may read.');
    return 'I could not run that search. Try asking for a shorter date range or a specific driver.';
  }
  const entity = result.label || 'record';
  const parts: string[] = [];
  if (result.aggregate?.type === 'count') parts.push(`${result.matched} ${entity}${result.matched === 1 ? '' : 's'}`);
  else if (result.aggregate) parts.push(`${result.aggregate.type} ${result.aggregate.field} = ${result.aggregate.value}`);
  else parts.push(`${result.matched} matching ${entity}${result.matched === 1 ? '' : 's'}`);
  if (Array.isArray(result.groups) && result.groups.length) {
    parts.push(result.groups.slice(0, 8).map((g: any) => `${g.key}: ${g.count}`).join(', '));
  }
  const head = parts.join(' — ');
  const window = result.window?.from ? ` (${result.window.from} to ${result.window.to || 'now'})` : '';
  return `${head}${window}.${result.truncated ? ' That hit the row cap, so narrow the range for an exact count.' : ''}`;
}

/**
 * Run the [QUERY] block the model emitted, then ask it once more to word the
 * answer from the exact result. Two agent calls, so the panel raises its own
 * timeout; if the second call fails the deterministic summary is returned.
 */
async function answerWithQueryTool(args: {
  base44: any; body: any; platformUser: any; appUser: any; role: string;
  question: string; reply: string; conversationId: string; apiKey: string;
}): Promise<{ reply: string; query: any; result: any }> {
  const { reply, blocks } = parseQueryBlocks(args.reply);
  if (!blocks.length) return { reply: args.reply, query: null, result: null };

  const scope = resolveQueryScope(args.appUser, args.platformUser, args.role);
  const results: any[] = [];
  for (const raw of blocks) {
    try {
      results.push(await runScopedQuery(args.base44, raw, scope, {
        cityId: args.body?.cityId, companyId: args.body?.companyId
      }));
    } catch (err: any) {
      results.push({ ok: false, error: 'query_failed', message: String(err?.message || err).slice(0, 200) });
    }
  }
  // One result keeps the old shape; several are returned as a list so the model
  // can report each source (the stop's COD fields and the Square ledger).
  const result: any = results.length === 1 ? results[0] : { ok: results.every((r) => r?.ok !== false), results };
  const raw = blocks[0];

  const fallback = results.map((r, i) => summarizeQueryResult(blocks[i], r)).filter(Boolean).join('\n');
  const followUp =
    `STANDALONE REQUEST — ignore the platform conversation history.\n\n` +
    `[QUERY RESULT — computed by the app, exact, trust it over any guess]\n${JSON.stringify(result)}\n[/QUERY RESULT]\n\n` +
    `The user asked: ${args.question || '(no text)'}\n\n` +
    `Answer that question from the QUERY RESULT only. Lead with the number or the direct answer, then one short line of context (the window, the driver, the store). ` +
    `Never add rows or figures that are not in the result, never re-run the search, and never emit another [QUERY] block. ` +
    `If ok is false, say in one line what could not be read and what to ask instead. ` +
    `If truncated is true, say the result stopped at the row cap. Keep it under 60 words.`;

  if (requestMsLeft() < MIN_WORDING_BUDGET_MS) {
    console.warn('[rxAssistChat] wording call skipped, budget spent; answering from the computed summary');
    return { reply: fallback, query: raw, result };
  }
  try {
    const sent = await agentFetch(`/conversations/${encodeURIComponent(args.conversationId)}/messages`, {
      method: 'POST',
      body: JSON.stringify({ content: followUp })
    }, args.apiKey);
    const answered = extractReply(sent);
    if (answered && answered.trim()) return { reply: answered.trim(), query: raw, result };
  } catch (err: any) {
    console.warn('[rxAssistChat] query follow-up failed:', err?.message || err);
  }
  return { reply: fallback, query: raw, result };
}

// ── Context builder (user-scoped) ────────────────────────────────────────────

async function buildContext(base44: any, body: any, platformUser: any, appUser: any, role: string): Promise<string> {
  const isOwner = platformUser?.role === 'admin';
  // CRITICAL (Dec 10 2026): Delivery / Payroll / DriverDocument store driver_id
  // as the AUTH user id (AppUser.user_id), never the AppUser record id. Every
  // driver lookup here used appUser.id, so those filters silently returned zero
  // rows and drivers got no route, no active stop and no day summary at all.
  const driverKey: string | null = appUser?.user_id || appUser?.id || null;
  const driverIdSet = new Set<string>([appUser?.id, appUser?.user_id].filter(Boolean) as string[]);
  const ctx: any = {
    user: {
      name: appUser?.user_name || platformUser?.full_name || platformUser?.email || 'RxDeliver user',
      role,
      city_id: appUser?.city_id || undefined,
      store_ids: role === 'dispatcher' ? (appUser?.store_ids || []) : undefined,
    },
    page: body?.page || undefined,
  };

  // ── Referenced delivery (scope-validated) ──
  let delivery: any = null;
  if (body?.deliveryId) {
    const d = await base44.entities.Delivery.get(body.deliveryId).catch(() => null);
    if (d?.id) {
      const allowed =
        role === 'admin' || isOwner ||
        (role === 'dispatcher' && (appUser?.store_ids || []).includes(d.store_id)) ||
        (role === 'driver' && driverIdSet.has(String(d.driver_id)));
      if (allowed) delivery = d;
    }
  } else if (role === 'driver' && driverKey) {
    // Driver without a specific delivery — resolve their current active stop for today.
    const todays = await base44.entities.Delivery.filter({
      driver_id: driverKey, delivery_date: edmontonTodayStr()
    }).catch(() => []);
    const active = (todays || []).find((d: any) => d?.status === 'in_transit') || null;
    if (active) delivery = active;
  }

  if (delivery) {
    ctx.delivery = {
      id: delivery.id,
      date: delivery.delivery_date,
      status: delivery.status,
      stop_order: delivery.stop_order,
      time_window: [delivery.delivery_time_start, delivery.delivery_time_end].filter(Boolean).join('–') || undefined,
      notes: compactStr(delivery.delivery_notes, 200),
      cod_total: delivery.cod_total_amount_required || undefined,
      // COD state for "did the money get collected / was it refunded".
      cod_collected: delivery.cod_confirmed_collected || undefined,
      cod_refunded: delivery.cod_refunded_amount || undefined,
      cod_payment_count: Array.isArray(delivery.cod_payments) ? delivery.cod_payments.length : undefined,
      store_id: delivery.store_id,
      patient_id: delivery.patient_id || undefined,
    };
    if (body?.patientId && delivery.patient_id && body.patientId !== delivery.patient_id) {
      // Client hint disagrees with the delivery — prefer the delivery's patient.
      body.patientId = delivery.patient_id;
    }
  }

  // ── Referenced patient (scope-validated) ──
  const patientId = body?.patientId || delivery?.patient_id || null;
  if (patientId) {
    const p = await base44.entities.Patient.get(patientId).catch(() => null);
    if (p?.id) {
      const storeIds = role === 'dispatcher' ? (appUser?.store_ids || []) : null;
      let allowed = role === 'admin' || isOwner || role === 'store_owner';
      if (!allowed && role === 'dispatcher' && storeIds) allowed = storeIds.includes(p.store_id);
      if (!allowed && role === 'driver' && driverKey && p.store_id) {
        // Drivers may see patients of stores they have (or had) deliveries for.
        const drvDeliveries = await base44.entities.Delivery.filter({
          driver_id: driverKey, store_id: p.store_id
        }).catch(() => []);
        allowed = (drvDeliveries || []).length > 0;
      }
      if (allowed) {
        ctx.patient = {
          full_name: p.full_name,
          address: p.address,
          unit: p.unit_number || undefined,
          phone: p.phone || undefined,
          status: p.status,
          // Delivery preferences the driver needs at the door:
          ring_bell: p.ring_bell, dont_ring_bell: p.dont_ring_bell,
          call_upon_arrival: p.call_upon_arrival, back_door: p.back_door,
          mailbox_ok: p.mailbox_ok,
          notes: compactStr(p.notes, 200),
          last_delivery_date: p.last_delivery_date || undefined,
        };
        // Patient delivery history — last 10, most recent first.
        const history = await base44.entities.Delivery.filter({ patient_id: p.id }).catch(() => []);
        ctx.patient_history = (history || [])
          .filter(Boolean)
          .sort((a: any, b: any) => String(b.delivery_date || '').localeCompare(String(a.delivery_date || '')))
          .slice(0, 10)
          .map((d: any) => ({
            date: d.delivery_date,
            status: d.status,
            driver: d.driver_name || undefined,
            notes: FINISHED_STATUSES.has(d.status) ? compactStr(d.delivery_notes, 80) : undefined,
          }));
      }
    }
  }

  // ── Referenced store (or the delivery's store) ──
  const storeId = body?.storeId || delivery?.store_id || null;
  if (storeId) {
    const s = await base44.entities.Store.get(storeId).catch(() => null);
    if (s?.id) {
      ctx.store = {
        name: s.name,
        address: compactStr(s.address, 120),
        phone: s.phone || undefined,
        pickup_window: [s.weekday_am_start, s.weekday_pm_end].filter(Boolean).join('–') || undefined,
      };
    }
  }

  // ── Driver's remaining route (compact) — helps "what's next" questions ──
  // Keyed on the caller's own driver id, so an owner or dispatcher who also
  // drives still gets their own route instead of nothing.
  if (driverKey) {
    const todays = await base44.entities.Delivery.filter({
      driver_id: driverKey, delivery_date: edmontonTodayStr()
    }).catch(() => []);
    const unfinished = (todays || [])
      .filter((d: any) => d && !FINISHED_STATUSES.has(d.status))
      .sort((a: any, b: any) => (a.stop_order ?? 999) - (b.stop_order ?? 999))
      .slice(0, 30)
      .map((d: any) => ({ stop: d.stop_order, status: d.status, store_id: d.store_id, time: d.delivery_time_start || undefined }));
    if (unfinished.length) ctx.remaining_route = unfinished;

    // Day totals, so "how many are left" and "how is my day going" need no
    // guessing from the remaining-route list alone.
    const dayCounts: any = { total: (todays || []).length, completed: 0, failed: 0, cancelled: 0, returned: 0, unfinished: 0 };
    let estKm = 0, estMin = 0;
    for (const d of ((todays || []).filter(Boolean))) {
      if (d.status === 'completed') dayCounts.completed++;
      else if (d.status === 'failed') dayCounts.failed++;
      else if (d.status === 'cancelled') dayCounts.cancelled++;
      else if (d.status === 'returned') dayCounts.returned++;
      else dayCounts.unfinished++;
      estKm += Number(d.estimated_distance_km || 0);
      estMin += Number(d.estimated_duration_minutes || 0);
    }
    ctx.route_summary = { ...dayCounts, estimated_km: Math.round(estKm * 10) / 10, estimated_minutes: Math.round(estMin) };

    // Route forecast for the caller's own day: projected arrivals, projected
    // finish and any window that looks like it will be missed.
    const ownForecast = buildRouteForecast(todays || [], edmNowMinutes(), body?.patientId || null);
    if (ownForecast.remaining_stops.length > 0 || ownForecast.completed_today > 0) {
      ctx.forecast = ownForecast;
    }

    // ── ROUTE STATE + TIME OF DAY (owner request Dec 24 2026) ────────────────
    // "we need the assistant to be answering the user about a drivers route info
    //  based on the time of day. If the route has not started would give a
    //  different answere then if the route is in progress."
    // The state is derived from the stops themselves, never from the clock, so a
    // 9am question and a 3pm question about the same untouched route both answer
    // "not started". The clock is supplied alongside it, with the first and next
    // stop's window and whether that window is open now, so the wording can be
    // time-aware without guessing.
    const nowMin = edmNowMinutes();
    const dayStops = (todays || []).filter(Boolean);
    const liveStops = dayStops.filter((d: any) => d.status === 'in_transit' || d.status === 'en_route');
    const doneCount = dayStops.filter((d: any) => FINISHED_STATUSES.has(d.status)).length;
    const hasAny = dayStops.length > 0;
    const state = !hasAny
      ? 'no_route'
      : dayCounts.unfinished === 0
        ? 'finished'
        : (liveStops.length > 0 || doneCount > 0)
          ? 'in_progress'
          : 'not_started';
    const windowInfo = (d: any) => {
      if (!d) return null;
      const startMin = clockToMinutes(d.delivery_time_start);
      const endMin = clockToMinutes(d.delivery_time_end);
      const openNow = startMin !== null && endMin !== null ? (nowMin >= startMin && nowMin <= endMin) : null;
      return {
        window: [d.delivery_time_start, d.delivery_time_end].filter(Boolean).join('-') || null,
        open_now: openNow,
        opens_in_minutes: startMin !== null && startMin > nowMin ? startMin - nowMin : null,
        closes_in_minutes: endMin !== null && endMin >= nowMin ? endMin - nowMin : null,
        late: endMin !== null && nowMin > endMin,
      };
    };
    const byOrder = (a: any, b: any) => (a.stop_order ?? 9999) - (b.stop_order ?? 9999);
    const openStops = dayStops.filter((d: any) => !FINISHED_STATUSES.has(d.status)).sort(byOrder);
    const firstStop = dayStops.slice().sort(byOrder)[0] || null;
    const pinnedNext = openStops.find((d: any) => d.isNextDelivery === true) || openStops[0] || null;
    const brief = (d: any) => d ? {
      stop: d.stop_order ?? undefined,
      status: d.status,
      store_id: d.store_id || undefined,
      patient: d.patient_name ? String(d.patient_name).split(' ')[0] : undefined,
      is_pickup: !d.patient_id,
      ...(windowInfo(d) || {}),
    } : null;
    ctx.route_state = {
      state,
      now_local: hhmmFromMinutes(nowMin),
      day_part: nowMin < 12 * 60 ? 'morning' : nowMin < 17 * 60 ? 'afternoon' : 'evening',
      stops_total: dayStops.length,
      stops_done: doneCount,
      stops_left: dayCounts.unfinished,
      stops_active: liveStops.length,
      first_stop: brief(firstStop),
      next_stop: state === 'in_progress' ? brief(pinnedNext) : null,
      planned_first: state === 'not_started' ? brief(firstStop) : null,
    };
  }

  // ── Driver schedule (dispatcher/admin/store_owner) — "who is my driver /
  // who is scheduled today / who is scheduled for store X" questions ──
  // One entry per driver: scheduled stores (override → store default, ignoring
  // the AM/PM slot split), booked-off stores, duty status, and the day's
  // pickup/delivery counts broken down by status. Drivers get ONLY their own
  // entry (so "what's my day" works for them) — other drivers are filtered out.
  if (role === 'dispatcher' || role === 'admin' || role === 'store_owner' || isOwner || role === 'driver') {
    const schedDate = (typeof body?.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.date)) ? body.date : edmontonTodayStr();
    const dow = new Date(`${schedDate}T12:00:00Z`).getUTCDay();
    const dayName = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][dow];
    const slotAm = dow === 6 ? 'saturday_am' : dow === 0 ? 'sunday_am' : 'weekday_am';
    const slotPm = dow === 6 ? 'saturday_pm' : dow === 0 ? 'sunday_pm' : 'weekday_pm';
    const myStoreIds = role === 'dispatcher' ? (appUser?.store_ids || []) : null;

    // AppUser maps — schedule driver ids may be either AppUser.id or AppUser.user_id
    const allUsers = await base44.entities.AppUser.list().catch(() => []);
    const nameById = new Map();
    const statusById = new Map();
    for (const u of (allUsers || [])) {
      if (!u) continue;
      const nm = u.user_name || u.full_name;
      if (u.id) { nameById.set(u.id, nm); statusById.set(u.id, u.driver_status); }
      if (u.user_id) { nameById.set(u.user_id, nm); statusById.set(u.user_id, u.driver_status); }
    }

    // Store list + name map
    let stores: any[] = await base44.entities.Store.list().catch(() => []);
    stores = (stores || []).filter(Boolean);
    const storeNameById = new Map(stores.map((s: any) => [s.id, s.name]));
    if (myStoreIds) stores = stores.filter((s: any) => myStoreIds.includes(s?.id));

    // Per-driver aggregation
    const emptyCounts = () => ({ total: 0, completed: 0, cancelled: 0, failed: 0, returned: 0, unfinished: 0, unfinished_by_status: {} });
    const byDriver = new Map();
    const ensure = (key: any, name: any) => {
      const k = key || name;
      if (!byDriver.has(k)) byDriver.set(k, {
        driver: name || nameById.get(k) || k,
        duty_status: statusById.get(k) || null,
        stores: [], booked_off_stores: [],
        pickups: emptyCounts(), deliveries: emptyCounts(),
      });
      return byDriver.get(k);
    };

    // Scheduled stores per driver (override first, then store default)
    const overrides = await base44.entities.DriverScheduleOverride.filter({ date: schedDate }).catch(() => []);
    const ovs = (overrides || []).filter(Boolean);
    for (const s of stores) {
      const schedFor = (slotKey: string, dfltId: any, dfltName: any) => {
        const ov = ovs.find((x: any) => x?.store_id === s?.id && x?.slot_key === slotKey);
        if (ov?.driver_id && ov.driver_id !== '__booked_off__') {
          return { id: ov.driver_id, name: ov.driver_name || nameById.get(ov.driver_id) };
        }
        if (ov?.driver_id === '__booked_off__') {
          return { bookedOff: ov.booked_off_driver_id || ov.driver_name, name: ov.driver_name || nameById.get(ov.booked_off_driver_id) };
        }
        return dfltId ? { id: dfltId, name: dfltName || nameById.get(dfltId) } : null;
      };
      for (const sl of [schedFor(slotAm, s[`${slotAm}_driver_id`], s[`${slotAm}_driver`]), schedFor(slotPm, s[`${slotPm}_driver_id`], s[`${slotPm}_driver`])]) {
        if (!sl) continue;
        if (sl.bookedOff) {
          const e = ensure(sl.bookedOff, sl.name);
          if (!e.booked_off_stores.includes(s.name)) e.booked_off_stores.push(s.name);
        } else {
          const e = ensure(sl.id, sl.name);
          if (!e.stores.includes(s.name)) e.stores.push(s.name);
        }
      }
    }

    // Assigned stops for the date, split pickups (no patient) vs deliveries
    const stops = await base44.entities.Delivery.filter({ delivery_date: schedDate }).catch(() => []);
    for (const d of ((stops || []).filter(Boolean))) {
      if (!d?.driver_id && !d?.driver_name) continue;
      if (myStoreIds && !myStoreIds.includes(d.store_id)) continue;
      const e = ensure(d.driver_id || d.driver_name, d.driver_name);
      const cat = d.patient_id ? e.deliveries : e.pickups;
      cat.total++;
      if (d.status === 'completed') cat.completed++;
      else if (d.status === 'cancelled') cat.cancelled++;
      else if (d.status === 'failed') cat.failed++;
      else if (d.status === 'returned') cat.returned++;
      else {
        cat.unfinished++;
        cat.unfinished_by_status[d.status] = (cat.unfinished_by_status[d.status] || 0) + 1;
      }
      // Drivers with stops but no scheduled store — fill stores from their stops
      if (!e.stores.includes(storeNameById.get(d.store_id)) && storeNameById.get(d.store_id)) {
        // only add if not already scheduled elsewhere; stop stores are fallback info
        if (!e.stop_store_names) e.stop_store_names = new Set();
        e.stop_store_names.add(storeNameById.get(d.store_id));
      }
    }

    // Driver privacy scope: a driver must only ever see their OWN entry.
    const ownKeys = new Set([appUser?.id, appUser?.user_id, appUser?.user_name, platformUser?.full_name].filter(Boolean));
    const scopedEntries: any[] = [];
    for (const [k, e] of byDriver) {
      if (role === 'driver' && !ownKeys.has(k) && !ownKeys.has((e as any).driver)) continue;
      scopedEntries.push(e);
    }
    const driverList = scopedEntries.map((e: any) => {
      const clean: any = { driver: e.driver, duty_status: e.duty_status || undefined };
      if (e.stores.length) clean.stores = e.stores;
      else if (e.stop_store_names && e.stop_store_names.size) clean.stores = [...e.stop_store_names];
      if (e.booked_off_stores.length) clean.booked_off_stores = e.booked_off_stores;
      if (e.pickups.total) clean.pickups = e.pickups;
      if (e.deliveries.total) clean.deliveries = e.deliveries;
      return clean;
    }).sort((a: any, b: any) => String(a.driver).localeCompare(String(b.driver)));

    if (driverList.length) {
      ctx.driver_schedule = { date: schedDate, day: dayName, drivers: driverList };
    }

    // Fleet forecast — "will Riyaz finish by 5", "who is running late today".
    // Same engine as the driver's own forecast, one line per driver. A driver
    // still only ever sees their own row.
    try {
      const fleetNowMin = edmNowMinutes();
      const rowsByDriver = new Map<string, any[]>();
      for (const d of ((stops || []).filter(Boolean))) {
        if (!d?.driver_id) continue;
        if (myStoreIds && !myStoreIds.includes(d.store_id)) continue;
        const k = String(d.driver_id);
        if (!rowsByDriver.has(k)) rowsByDriver.set(k, []);
        rowsByDriver.get(k)!.push(d);
      }
      const fleet: any[] = [];
      for (const [dk, drows] of rowsByDriver) {
        if (role === 'driver' && !driverIdSet.has(dk)) continue;
        const f = buildRouteForecast(drows, fleetNowMin, null);
        if (!f.remaining_stops.length) continue;
        fleet.push({
          driver: (drows.find((x: any) => x?.driver_name) || {}).driver_name || nameById.get(dk) || dk,
          remaining: f.remaining_stops.length,
          completed: f.completed_today,
          projected_finish: f.projected_finish,
          window_risks: f.window_risks.length,
          confidence: f.confidence,
        });
      }
      if (fleet.length) {
        ctx.fleet_forecast = {
          as_of: hhmmFromMinutes(fleetNowMin),
          drivers: fleet.sort((a, b) => String(a.driver).localeCompare(String(b.driver))).slice(0, 25),
        };
      }
    } catch (err: any) {
      console.warn('[rxAssistChat] fleet forecast skipped:', err?.message || err);
    }
  }

  // ── Payroll: the caller's own recent cycles ─────────────────────────────
  // Answers "why is my pay short", "have I been paid", "what did I earn".
  // Every role sees only their OWN rows, matched on either id form the app
  // uses. Gating this on role === 'driver' left the owner and dispatchers,
  // who also drive, with an empty payroll block.
  if (driverKey) {
    let payrollRows: any[] = [];
    for (const ownId of [...new Set([driverKey, ...driverIdSet])]) {
      payrollRows = await base44.entities.Payroll.filter({ driver_id: ownId }).catch(() => []);
      if (payrollRows && payrollRows.length) break;
    }
    const latest = (payrollRows || []).filter(Boolean)
      .sort((a: any, b: any) => String(b.pay_period_end || '').localeCompare(String(a.pay_period_end || '')))
      .slice(0, 3);
    if (latest.length) {
      ctx.payroll = latest.map((p: any) => {
        const net = typeof p.net_pay === 'number' ? p.net_pay : null;
        const paid = typeof p.paid_amount === 'number' ? p.paid_amount : 0;
        return {
          period: [p.pay_period_start, p.pay_period_end].filter(Boolean).join(' to ') || undefined,
          status: p.status || undefined,
          deliveries: p.total_deliveries ?? undefined,
          gross_pay: p.gross_pay ?? undefined,
          net_pay: net ?? undefined,
          paid_amount: paid,
          short_by: net === null ? undefined : Math.round((net - paid) * 100) / 100,
          deductions: p.total_deductions ?? undefined,
          driver_note: compactStr(p.driver_notes, 120),
          driver_confirmed: !!p.driver_finalized_at,
          admin_finalized: !!p.admin_finalized_at,
        };
      });
    }
  }

  // ── Compliance documents: what is expired or about to expire ────────────
  // Answers "is my licence current", "what do I owe the office".
  if (driverKey) {
    let docs: any[] = [];
    for (const docId of [...new Set([driverKey, ...driverIdSet])]) {
      docs = await base44.entities.DriverDocument.filter({ driver_id: docId }).catch(() => []);
      if (docs && docs.length) break;
    }
    const nowMs = Date.now();
    const expiring = (docs || []).filter(Boolean)
      .map((d: any) => {
        const exp = d.document_expiry_date ? new Date(`${d.document_expiry_date}T12:00:00Z`).getTime() : NaN;
        if (!Number.isFinite(exp)) return null;
        return {
          document: d.document_type,
          scope: d.document_scope || undefined,
          expires: d.document_expiry_date,
          days_left: Math.round((exp - nowMs) / 86400000),
        };
      })
      .filter(Boolean)
      .filter((d: any) => d.days_left <= 45)
      .sort((a: any, b: any) => a.days_left - b.days_left)
      .slice(0, 6);
    if (expiring.length) ctx.compliance = expiring;
  }

  return JSON.stringify(ctx);
}

// ── Main handler ─────────────────────────────────────────────────────────────

Deno.serve(async (req) => {
  resetRequestClock();
  try {
    const base44 = createClientFromRequest(req);

    const platformUser = await base44.auth.me().catch(() => null);
    if (!platformUser) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const apiKey = Deno.env.get('RXASSIST_API_KEY');
    if (!apiKey) {
      return Response.json({ error: 'ai_not_configured', message: 'RXASSIST_API_KEY secret is not set' }, { status: 503 });
    }

    let body: any = {};
    try { body = await req.json(); } catch (_) {}
    const question = String(body?.question || '').trim().slice(0, 2000);
    // OWNER REQUEST (Dec 21 2026): an uploaded screenshot on its own is a valid
    // question ("what am I looking at?"), so a missing typed question is only an
    // error when there is no image either.
    const imageUrl = sanitizeImageUrl(body?.imageUrl);
    if (body?.imageUrl && !imageUrl) {
      return Response.json({ error: 'bad_request', message: 'imageUrl must be an https URL from the app file store' }, { status: 400 });
    }
    if (!question && !imageUrl) {
      return Response.json({ error: 'bad_request', message: 'question is required' }, { status: 400 });
    }

    // ── Resolve AppUser (role + scoping) ──
    const appUsers = await base44.entities.AppUser.filter({ user_id: platformUser.id }).catch(() => []);
    const appUser = Array.isArray(appUsers) ? appUsers.find((u: any) => u?.user_id === platformUser.id) || appUsers[0] : null;
    const role = getPrimaryRole(appUser, platformUser.role === 'admin');
    if (!role) {
      return Response.json({ error: 'forbidden', message: 'No app role assigned' }, { status: 403 });
    }

    // ── Session: per-user conversation + daily cap ──
    const today = edmontonTodayStr();
    const sessions = await base44.entities.RxAssistSession.filter({ user_id: platformUser.id }).catch(() => []);
    let session = Array.isArray(sessions) ? sessions.find((s: any) => s?.user_id === platformUser.id) || null : null;
    if (session && session.usage_date !== today) {
      session = await base44.entities.RxAssistSession.update(session.id, { usage_date: today, message_count: 0 }).catch(() => session);
    }
    const countSoFar = (session?.usage_date === today ? Number(session.message_count || 0) : 0);
    if (countSoFar >= DAILY_CAP) {
      return Response.json({
        error: 'daily_cap_reached',
        usage: { count: countSoFar, cap: DAILY_CAP },
        message: `You've reached today's RxAssist limit (${DAILY_CAP} messages). The scripted guide answers below still work.`
      }, { status: 429 });
    }

    // ── Build user-scoped context (never raw DB access for the LLM) ──
    const contextJson = await buildContext(base44, body, platformUser, appUser, role);

    // ── Ensure per-user conversation ──
    const userLabel = appUser?.user_name || platformUser?.full_name || platformUser?.email || 'User';
    let conversationId: string;
    try {
      conversationId = await ensureConversation(base44, session, userLabel, apiKey);
    } catch (err: any) {
      return Response.json({ error: 'ai_unavailable', message: err?.message || 'conversation setup failed' }, { status: 502 });
    }

    // ── Our own memory ──
    // The platform agent conversation is shared across RxDeliver users and every
    // relayed message is marked STANDALONE, so the platform cannot carry a thread.
    // This rolling per-user transcript is what lets "that stop" or "and the next
    // one" resolve. It is continuity only, never a source of facts.
    const priorTurns = (Array.isArray(session?.recent_turns) ? session.recent_turns : [])
      .filter((t: any) => t && (t.q || t.a))
      .slice(-MEMORY_TURNS);
    const priorBlock = priorTurns.length
      ? `\n\n[PRIOR CONVERSATION — this same user's last ${priorTurns.length} exchange(s). Use ONLY for continuity: pronouns, "that stop", follow-up questions. Never treat it as a source of facts. The context block above always wins, and when they disagree, say what the current data shows.]\n` +
        priorTurns.map((t: any, i: number) => `${i + 1}. User: ${t?.q || ''}\n   Assistant: ${t?.a || ''}`).join('\n')
      : '';

    // ── Send message (context block + prior turns + question) ──
    // ── READ-ONLY (owner split, 10 Dec 2026) ────────────────────────────────
    // "the following items we're going to remove them from AI control and leave
    // them only as AI instructions" — every stop action and every duty action,
    // plus the value edits, which moved to the voice assistant. This proxy now
    // hands the model NO action protocol at all, so it cannot propose a write.
    // The panel answers, reads data back and teaches the tap or the spoken
    // phrase; the voice assistant performs the change.
    const actionProtocol =
      `\n\n[READ-ONLY — you cannot change anything]\n` +
      `You have no ability to change a stop, a patient, a delivery or the user's duty status. There is no action block, no proposal and no confirm card in this build. Never say a change was made, prepared, queued or is waiting for confirmation, and never emit an [ACTION] block. If the user asks you to change something, answer in one line that this happens by tap or by voice, then give the exact tap or the exact spoken phrase.\n` +
      `WHICH SIDE OWNS WHAT (owner split, 10 Dec 2026):\n` +
      `• VOICE (say "hey doc" first) owns every action: start, complete, fail or cancel, return, retry, restart and delete a stop; go on duty, go off duty, start a break; and every value change — phone number, patient note, delivery note, unit and buzzer, COD amount add/update/remove, the collected COD type, the patient preference checkboxes and the delivery option checkboxes. Voice always reads the value back and asks for a spoken yes. Voice changes the stop the driver is on unless they name a stop number or a stop name.\n` +
      `• THE DRIVER'S OWN TAP owns the same actions without voice: Start, Complete, Fail (pick a reason in the dialog), Return (then confirm), Retry on a failed card, Restart on a finished card, the trash icon to delete (then confirm), the crosshair to update GPS, Navigate, and the duty toggle in the stats panel.\n` +
      `• YOU (this panel) own reading, explaining and answering: route, duty and payroll questions, patient history, arrival and time windows, forecasts, support tickets, and teaching what every action and every voice command does and where the tap is.\n` +
      `TEACHING SET — pair the spoken phrase with the tap whenever you explain one:\n` +
      `"what is the address" / "what is the phone number" / "what are the notes" / "who is this stop" read the stop card aloud. "call the store" dials the pickup store; "call <name>" dials a store or person by name. "optimize my route" is the route optimization floating button. "start this stop", "complete this stop", "fail this stop", "return this stop", "retry this stop", "restart this stop" and "delete this stop" match the buttons on the stop card, and Fail and Delete open their own dialogs. "navigate" opens maps, "update my GPS" is the crosshair on the card, and "go on duty", "go off duty" and "take a break" are the duty toggle. For values: "update the phone number to ...", "set the patient note to ...", "update the delivery note to ...", "update the unit number to 101 Buzz 123" (the buzzer lives inside the unit number field with the word Buzz between them), "add five dollars to the COD", "change the collected COD type to debit", "turn on call on arrival", "remove the fridge item". Each of those is also a field on the stop's edit form or the patient form. "create a support ticket" files a ticket to the app owner.\n` +
      `If a request is not in your power, say which side does it and stop there. Never guess a value on the user's behalf.`;
    // ── Read the uploaded screenshot (owner request Dec 21 2026) ──
    // Runs before the agent call so the agent sees the screen as text. A vision
    // failure never blocks the answer: the question still goes through.
    const screen = imageUrl ? await describeScreen(base44, imageUrl, role, String(body?.page || 'App')) : null;
    const screenBlock = imageUrl
      ? (screen
        ? `\n\n[SCREEN CAPTURE — read from the screenshot the user just uploaded]\n${JSON.stringify(screen)}\n[/SCREEN CAPTURE]`
        : `\n\n[SCREEN CAPTURE — the user uploaded a screenshot but it could not be read. Say that in one line, then answer from their words alone.]`)
      : '';
    const screenshotProtocol = imageUrl
      ? `\n\n[SCREENSHOT RULES — the user attached a picture of their own screen]\n` +
        `1. Open by naming the screen you are looking at (use the SCREEN MAP names) and then walk the regions in plain words: the top panel, the stats card, the stop cards, the floating buttons, the bottom navigation, and any open dialog. Quote the real values you can read (stop number, tracking code, name, ETA, distance, COD total, counts) and say what each one means.\n` +
        `2. Only describe what is in the SCREEN CAPTURE block. Never invent a panel, a badge or a number that is not there. If the capture is empty or unreadable, say so in one line.\n` +
        `3. Then answer the user's question about that screen, and teach the tap or the spoken phrase for anything they want to change.\n` +
        `4. BUG REPORT: when the capture lists an anomaly, or the user's words describe something broken, missing, wrong or stuck, treat the message as a bug report. Say in one sentence what looks wrong and what should happen instead, then END the reply with this block and nothing after it:\n` +
        `[ESCALATE]\ncategory: bug\npriority: low|medium|high|urgent\nsummary: <the user's own words, one line, no patient name or address>\ndetails: <what the screenshot shows, the page, the role, and what you believe is broken>\n` +
        `5. A normal "how do I" or "what is this" question is NOT a bug report. Do not emit the block for it.`
      : '';
    // ── Scope names for the query tool ───────────────────────────────────────
    // "App owner can ask for any city or company" — the model needs the ids to
    // pass in a [QUERY] block, so hand it the names it is allowed to name. The
    // proxy still re-validates every id against the caller's own scope.
    let scopeNames = '';
    try {
      const qScope = resolveQueryScope(appUser, platformUser, role);
      const [companyRows, cityRows] = await Promise.all([
        base44.entities.Company.filter({}, null, 50).catch(() => []),
        base44.entities.City.filter({}, null, 50).catch(() => []),
      ]);
      const companies = (Array.isArray(companyRows) ? companyRows : [])
        .filter((c: any) => c?.id && (qScope.isOwner || !qScope.ownCompanyIds.size || qScope.ownCompanyIds.has(String(c.id))))
        .map((c: any) => `${c.id}=${c.name || c.company_name || 'Company'}`);
      const cities = (Array.isArray(cityRows) ? cityRows : [])
        .filter((c: any) => c?.id && (qScope.crossesCities || !qScope.homeCityId || String(c.id) === qScope.homeCityId))
        .map((c: any) => `${c.id}=${c.name || c.city_name || 'City'}`);
      if (companies.length || cities.length) {
        scopeNames = `\nSCOPE NAMES (id=name; pass the id as companyId / cityId in a [QUERY] block):\n` +
          (companies.length ? `companies: ${companies.join(', ')}\n` : '') +
          (cities.length ? `cities: ${cities.join(', ')}\n` : '');
      }
    } catch (_) { scopeNames = ''; }

    const queryProtocol =
      `\n\n[DATA SEARCH — you may read records with ONE [QUERY] block]\n` +
      `The context block covers today and anything the user referenced. When the question needs anything else — another day, last week, another driver, a specific amount, a count, payroll history, shifts, scheduling — do NOT guess and do NOT say you cannot see it. Emit exactly one block and nothing after it:\n` +
      `[QUERY]\n{"entity":"Delivery","from":"2026-12-17","to":"2026-12-24","where":{"cod_total_amount_required":{"eq":103.57}},"aggregate":"count"}\n[/QUERY]\n` +
      `The app runs it and sends you the exact result, then you word the answer. Never invent a result yourself.\n` +
      `ENTITIES AND FIELDS (only these exist; anything else is rejected):\n` +
      `Delivery: delivery_date, driver_id, driver_name, store_id, store_name, status, patient_name, tracking_number, stop_order, ampm_deliveries, actual_delivery_time, cod_total_amount_required, cod_confirmed_collected, cod_refunded_amount, cod_paid_by_name, distance_from_store, delivery_notes, no_charge, oversized, after_hours_pickup.\n` +
      `Payroll: pay_period_start, pay_period_end, pay_period_type, driver_id, driver_name, total_deliveries, total_extra_km, gross_pay, net_pay, paid_amount, total_deductions, bonus_pay, app_fee_amount, app_fee_percentage, tax_amount, status, pay_rate_per_delivery, extra_km_rate, amount_owed, still_owed, adjustments_total.\n` +
      `AppUser: user_id, user_name, status, driver_status, pay_rate_per_delivery, extra_km_rate, pay_cycle_type, sort_order, phone.\n` +
      `Store: name, abbreviation, status, phone, weekday_am_driver_id, weekday_pm_driver_id.\n` +
      `Patient: store_id, status, full_name (counts preferred).\n` +
      `DriverDailyActivity: driver_id, driver_name, activity_date.\n` +
      `DriverAvailabilityRequest: status, city_name, store_name, dispatcher_name, responded_driver_name, timeout_expires_at.\n` +
      `SquareLedgerEntry (app owner only): entry_kind (payment/refund/fee), tender_type, amount_cents, fee_cents, status, occurred_at, location_name, card_last4, delivery_id, order_id, refund_of_payment_id.\n` +
      `PAYROLL RULES (owner correction Dec 24 2026): gross_pay is NOT the raw delivery pay. Payroll stores the PAYABLE amount in gross_pay (base + tax - deductions + bonus + app fee) and keeps the raw base in net_pay, so the names look swapped and they are. The amount a driver is owed is gross_pay (also exposed as amount_owed); what is left is still_owed = gross_pay - paid_amount. NEVER add bonus_pay or app_fee_amount on top of gross_pay — they are already inside it and adding them double counts, which is the bug that made the sidebar read $1,765.90 while Payroll read $1,325.65. When asked to explain a driver's pay, show the base (net_pay), then tax, bonus, app fee and deductions as the adjustments that got to gross_pay, and quote each from the row rather than estimating.\n` +
      `COD RULES — a COD is answered from BOTH sides, never one:\n` +
      `  Delivery side: cod_total_amount_required (what was owed), cod_collected_total (what was actually taken: the cod_payments ledger, falling back to cod_confirmed_collected), cod_refunded_amount, cod_outstanding (owed minus taken minus refunded), cod_paid_by_name.\n` +
      `  Square side (app owner only): SquareLedgerEntry payments and refunds, matched to a stop by delivery_id or order_id; amount_cents is cents, so $103.57 is 10357.\n` +
      `  When the user names an amount, search BOTH cod_total_amount_required and cod_collected_total: they differ when a partial or different amount was taken, and a COD "for $X" can be either. Send the Delivery block and the Square block together (two blocks in one reply) whenever both could hold the answer, then report what each side says. If the two disagree, say so plainly instead of picking one, and never call a COD uncollected just because the cod_payments ledger is empty when Square shows the payment.\n` +
      `OPERATORS: {"eq":v} {"ne":v} {"gt":v} {"gte":v} {"lt":v} {"lte":v} {"in":[..]} {"contains":"text"}. Use "from"/"to" (YYYY-MM-DD) for dates instead of hand-built date filters.\n` +
      `AGGREGATE: "count" (default), or "sum"/"avg"/"min"/"max" with "sumField", or "group" with "groupBy" plus optional "sumField" (use this for per-driver or per-store totals), or "list" with "fields" for named rows.\n` +
      `SCOPE IS ENFORCED FOR YOU and cannot be widened by the block: a driver only ever matches their own stops, a dispatcher their stores, an admin their city. "cityId" and "companyId" are accepted but ignored outside the caller's own scope.\n` +
      `Use ONE block per source: a single source question gets one block, and a COD question may send up to THREE (the stop's own COD fields, the Square ledger, and payroll if pay is involved). If a result says ok:false, tell the user plainly what could not be read.` + scopeNames;
    // ── ROUTE-STATE WORDING (owner request Dec 24 2026) ─────────────────────
    // A route question must be answered from the route's actual state, not from
    // the clock alone: an untouched route at 3pm is still "not started", and it
    // must never be described as if the driver were already moving.
    const routeStateProtocol =
      `\n\n[ROUTE STATE — read route_state in the context before answering any route, "what's next", "where am I", ETA or "how is my day" question]\n` +
      `state=no_route: nothing is scheduled for this driver today. Say that plainly and do not invent stops.\n` +
      `state=not_started: the route has NOT started — no stop has been accepted, started or finished. Never say "you are on your way", never give a live ETA to a stop, and never imply progress. Instead: name the first pickup in the planned order, say whether its window is open now (open_now), how long until it opens (opens_in_minutes) or how long is left in it (closes_in_minutes), and what the planned order is. If the day part is morning and the first window has not opened, say the route is waiting on that window.\n` +
      `state=in_progress: the route IS running (stops_active active). Report progress with real numbers: stops_done of stops_total done, stops_left left, the current stop if one is active, then next_stop with its window and whether it is open, closing soon or already late (late=true means the window has passed — say so). Keep it to the next two stops.\n` +
      `state=finished: the day's route is done. Summarize the day; never offer a "next stop".\n` +
      `Always use now_local for the time you quote, and answer in the driver's local day part. If the context and route_state disagree, route_state wins.`;
    const messageBody =
      `STANDALONE REQUEST — ignore the platform conversation history; treat this message as a brand-new session. Answer ONLY from the context block below, plus the prior-conversation block if one is present.\n\n[RXDELIVER CONTEXT — user-scoped, use only this]\n${contextJson}\n[/RXDELIVER CONTEXT]${screenBlock}${priorBlock}${actionProtocol}${queryProtocol}${routeStateProtocol}${screenshotProtocol}\n\nUser question: ${question || 'What am I looking at on this screen?'}`;

    let replyRaw: string | null = null;
    try {
      const sent = await agentFetch(`/conversations/${encodeURIComponent(conversationId)}/messages`, {
        method: 'POST',
        body: JSON.stringify({ content: messageBody })
      }, apiKey);
      replyRaw = extractReply(sent);
    } catch (err: any) {
      // Conversation may have been deleted in the agent workspace — recreate once.
      if (String(err?.message || '').includes('agent_api_40')) {
        try {
          const recreated = await agentFetch('/conversations', {
            method: 'POST',
            body: JSON.stringify({ title: `RxDeliver — ${userLabel}` })
          }, apiKey);
          const newId = extractConversationId(recreated);
          if (newId) {
            conversationId = newId;
            if (session?.id) await base44.entities.RxAssistSession.update(session.id, { conversation_id: newId }).catch(() => {});
            const retried = await agentFetch(`/conversations/${encodeURIComponent(newId)}/messages`, {
              method: 'POST',
              body: JSON.stringify({ content: messageBody })
            }, apiKey);
            replyRaw = extractReply(retried);
          }
        } catch (_) { /* fall through to unavailable */ }
      }
      if (!replyRaw) {
        if (session?.id) await base44.entities.RxAssistSession.update(session.id, { last_error: String(err?.message || err).slice(0, 300) }).catch(() => {});
        return Response.json({ error: 'ai_unavailable', message: err?.message || 'agent request failed' }, { status: 502 });
      }
    }

    if (!replyRaw || !replyRaw.trim()) {
      return Response.json({ error: 'ai_unavailable', message: 'agent returned empty reply' }, { status: 502 });
    }

    // ── [QUERY] block → the proxy runs the read → one more agent call words it ──
    // Owner request Dec 24 2026: the panel can now answer data questions ("any
    // delivery with a COD of $103.57 this week for any driver"). The model never
    // sees the database: it names an allowlisted entity plus filters, this proxy
    // forces the caller's own scope, runs the read and returns the exact result.
    let queryOut: any = null;
    let queryResult: any = null;
    try {
      const q = await answerWithQueryTool({
        base44, body, platformUser, appUser, role,
        question, reply: replyRaw, conversationId, apiKey
      });
      replyRaw = q.reply;
      queryOut = q.query;
      queryResult = q.result;
    } catch (err: any) {
      console.warn('[rxAssistChat] query tool failed:', err?.message || err);
    }

    // ── Parse + route escalation ──
    const { reply: replyNoAction, raw: rawAction } = parseActionBlock(replyRaw);
    const { reply, escalation } = parseEscalation(replyNoAction);
    // ── Validate + log a proposed write action (never executed here) ──
    // Read-only build: nothing below can produce a proposal, and this flag is
    // the hard stop even if the model echoes an [ACTION] block from history.
    const AI_WRITES_ENABLED = false;
    let actionOut: any = null;
    if (rawAction) {
      try {
        if (AI_WRITES_ENABLED) actionOut = await resolveAction(base44, rawAction, body, platformUser, appUser, role, question);
      } catch (err: any) {
        console.warn('[rxAssistChat] action resolve failed:', err?.message || err);
      }
    }
    let escalationOut: any = null;
    if (escalation) {
      try {
        const ticket = await base44.entities.SupportTicket.create({
          category: escalation.category,
          priority: escalation.priority,
          summary: escalation.summary,
          details: escalation.details || `Role: ${role}. Page: ${body?.page || 'unknown'}.`,
          status: 'open',
          requester_id: appUser?.id || platformUser.id,
          requester_name: userLabel,
          requester_role: role,
          page: body?.page || undefined,
          // OWNER REQUEST (Dec 21 2026): a bug report arrives with the user's own
          // words and the screenshot that shows the problem, so the report can be
          // read and assessed without asking the user to repeat themselves.
          user_words: question ? scrubPhi(question.slice(0, 800)) : undefined,
          image_url: imageUrl || undefined,
          screen_context: screen
            ? String([screen?.screen, ...(Array.isArray(screen?.panels) ? screen.panels.map((x: any) => x?.label) : [])].filter(Boolean).join(' | ')).slice(0, 500)
            : undefined,
          vision_findings: screen && Array.isArray(screen?.anomalies) && screen.anomalies.length
            ? String(screen.anomalies.join(' | ')).slice(0, 800)
            : undefined,
          escalated_at: new Date().toISOString(),
        });
        escalationOut = {
          id: ticket?.id,
          category: escalation.category,
          priority: escalation.priority,
          summary: escalation.summary,
          // OWNER REQUEST (Dec 21 2026): the push has to say what the user
          // actually reported and what the screenshot showed, so the owner can
          // judge it from the notification instead of opening the ticket blind.
          user_words: question ? question.slice(0, 300) : null,
          screen: screen?.screen || null,
          vision_findings: screen && Array.isArray(screen?.anomalies) && screen.anomalies.length
            ? String(screen.anomalies.join('; ')).slice(0, 300)
            : null,
          has_image: !!imageUrl,
          image_url: imageUrl || null,
        };
      } catch (err: any) {
        console.warn('[rxAssistChat] SupportTicket create failed:', err?.message || err);
      }
    }

    // ── Persist session (upsert) + usage increment + memory turn ──
    const turnsForMemory = [
      ...priorTurns,
      { q: scrubForMemory(question, contextJson), a: scrubForMemory(reply, contextJson), at: new Date().toISOString() },
    ].slice(-MEMORY_TURNS);
    const sessionFields = {
      user_id: platformUser.id,
      user_name: userLabel,
      conversation_id: conversationId,
      conversation_title: `RxDeliver — ${userLabel}`,
      usage_date: today,
      message_count: countSoFar + 1,
      last_message_at: new Date().toISOString(),
      last_error: undefined,
      recent_turns: turnsForMemory,
      turns_updated_at: new Date().toISOString(),
    };
    if (session?.id) {
      await base44.entities.RxAssistSession.update(session.id, sessionFields).catch(() => {});
    } else {
      await base44.entities.RxAssistSession.create(sessionFields).catch(() => {});
    }

    return Response.json({
      reply,
      escalation: escalationOut,
      action: actionOut,
      usage: { count: countSoFar + 1, cap: DAILY_CAP },
    });
  } catch (error) {
    console.error('[rxAssistChat] fatal:', error?.message || error);
    return Response.json({ error: 'ai_unavailable', message: error?.message || 'unexpected error' }, { status: 500 });
  }
});
