// End-to-end harness for the RxAssist proxy. check-rxassist-query.mjs strips the
// SDK import, prepends the stubs below, and calls the real Deno.serve handler.
// It exists because a `let` used above its own declaration (scopeNames) passed the
// build and every guard, then 500'd on every request in production — the minified
// TDZ read "Cannot access 'b' before initialization". Only running the handler
// catches that class of bug.
type Any = any;
const calls: Any[] = [];
const queries: Any[] = [];
const delivered: Any[] = [];

// Applies the subset of the query language the proxy emits, so a scenario's
// numbers come from filtering, not from returning everything.
function rowMatches(where: Any, row: Any): boolean {
  for (const [field, cond] of Object.entries(where || {})) {
    const v = row?.[field];
    if (cond === null || cond === undefined) continue;
    if (typeof cond !== 'object') {
      if (String(v ?? '') !== String(cond ?? '')) return false;
      continue;
    }
    for (const [op, val] of Object.entries(cond as Any)) {
      const a = v, b = val as Any;
      const num = a !== null && a !== undefined && a !== '' && Number.isFinite(Number(a)) && Number.isFinite(Number(b));
      if (op === '$gte' && !(num ? Number(a) >= Number(b) : String(a) >= String(b))) return false;
      if (op === '$lte' && !(num ? Number(a) <= Number(b) : String(a) <= String(b))) return false;
      if (op === '$gt' && !(Number(a) > Number(b))) return false;
      if (op === '$lt' && !(Number(a) < Number(b))) return false;
      if (op === '$in' && !(Array.isArray(b) && b.map(String).includes(String(a)))) return false;
    }
  }
  return true;
}

function mkEntity(rows: Any[], name: string) {
  return {
    filter: async (q: Any) => { calls.push([name, 'filter', q]); return (rows || []).filter((r) => rowMatches(q, r)); },
    get: async (id: string) => rows.find((r) => r.id === id) || null,
    list: async () => rows,
    create: async (b: Any) => { calls.push([name, 'create', b]); return { id: `${name}-new`, ...b }; },
    update: async (id: string, b: Any) => { calls.push([name, 'update', b]); return { id, ...b }; },
    delete: async () => ({}),
  };
}

const USERS = [{ id: 'au-1', user_id: 'u-1', user_name: 'Robert', app_roles: ['admin'], company_ids: ['co-1'], company_id: 'co-1', city_id: 'city-1' }];
const TODAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Edmonton' }).format(new Date());
// Mutable per scenario, so one harness can prove COD-by-owed, COD-by-taken, the
// two-source COD answer and both route states.
let DELIVERIES: Any[] = [
  { id: 'd1', delivery_date: '2026-12-20', driver_id: 'u-1', driver_name: 'Robert', store_id: 's1', status: 'completed', cod_total_amount_required: 103.57, company_id: 'co-1' },
  { id: 'd2', delivery_date: '2026-12-19', driver_id: 'u-2', driver_name: 'Erin', store_id: 's1', status: 'completed', cod_total_amount_required: 40, company_id: 'co-1' },
];
let SQUARE: Any[] = [];
let agentPlan: string[] = [];
const sentBodies: Any[] = [];

const KNOWN_ENTITIES: Any = {
    AppUser: mkEntity(USERS, 'AppUser'),
    Delivery: { ...mkEntity([], 'Delivery'), filter: async (q: Any) => { queries.push({ __entity: 'Delivery', ...q }); return (DELIVERIES || []).filter((r) => rowMatches(q, r)); } },
    SquareLedgerEntry: { ...mkEntity([], 'SquareLedgerEntry'), filter: async (q: Any) => { queries.push({ __entity: 'SquareLedgerEntry', ...q }); return (SQUARE || []).filter((r) => rowMatches(q, r)); } },
    Payroll: mkEntity([], 'Payroll'),
    Store: mkEntity([{ id: 's1', name: 'Kingsway', city_id: 'city-1', company_id: 'co-1' }], 'Store'),
    Patient: mkEntity([], 'Patient'),
    DriverDailyActivity: mkEntity([], 'DriverDailyActivity'),
    DriverAvailabilityRequest: mkEntity([], 'DriverAvailabilityRequest'),
    Company: mkEntity([{ id: 'co-1', name: 'RGistics' }], 'Company'),
    City: mkEntity([{ id: 'city-1', name: 'Edmonton' }], 'City'),
    RxAssistSession: mkEntity([], 'RxAssistSession'),
    SupportTicket: mkEntity([], 'SupportTicket'),
    RemoteLogEntry: mkEntity([], 'RemoteLogEntry'),
    InterStore: mkEntity([], 'InterStore'),
    PatientHistory: mkEntity([], 'PatientHistory'),
    AppSettings: mkEntity([], 'AppSettings'),
};

// Any entity the proxy touches that the harness does not list still answers
// empty, so a new lookup can never block the run (it would hide a real crash).
const entitiesProxy = new Proxy(KNOWN_ENTITIES, {
  get: (target: Any, prop: string) => {
    if (!(prop in target)) target[prop] = mkEntity([], prop);
    return target[prop];
  },
});

// The platform role drives Square access: only the app owner (platform admin) may
// read SquareLedgerEntry, so the harness runs as the owner unless a scenario says
// otherwise. Role scoping itself is proven by the scope harness.
let platformRole = 'admin';
const base44: Any = {
  auth: { me: async () => ({ id: 'u-1', role: platformRole, full_name: 'Robert' }) },
  entities: entitiesProxy,
  functions: { invoke: async () => ({ data: {} }) },
  asServiceRole: { entities: entitiesProxy },
};

// The agent: first call names the search, the wording call returns the answer.
let agentTurn = 0;
const fetchStub = async (url: string, init: Any) => {
  delivered.push(String(url));
  const body = JSON.parse(String(init?.body || '{}'));
  sentBodies.push(String(body?.content || ''));
  const isMessage = String(url).includes('/messages');
  if (isMessage) agentTurn += 1;
  // Only a MESSAGE call advances the plan: the conversation-create call also goes
  // through this stub and must not consume the agent's scripted reply.
  const content = isMessage && agentPlan.length
    ? (agentPlan.shift() || 'Done.')
    : `Answering from the result. ${String(body?.content || '').includes('"matched":1') ? 'One delivery matches.' : 'No match.'}`;
  return new Response(JSON.stringify({ id: 'c1', messages: [{ role: 'assistant', content }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
};

const stubs = {
  Deno: {
    env: { get: (k: string) => (k === 'RXASSIST_API_KEY' ? 'test-key' : undefined) },
    serve: (fn: Any) => { (globalThis as Any).__rxHandler = fn; },
  },
  createClientFromRequest: () => base44,
  fetch: fetchStub,
  console: { log: () => {}, warn: () => {}, error: () => {} },
};
(globalThis as Any).__rxStubs = stubs;
for (const [k, v] of Object.entries(stubs)) {
  if (k === 'Deno') (globalThis as Any).Deno = v;
  else if (k === 'fetch') (globalThis as Any).fetch = v;
  else if (k === 'console') { /* keep real console for failures */ }
  else (globalThis as Any)[k] = v;
}

async function ask(question: string, opts: { deliveries?: Any[]; square?: Any[]; plan?: string[] } = {}) {
  const handler = (globalThis as Any).__rxHandler;
  if (typeof handler !== 'function') throw new Error('handler was never registered');
  DELIVERIES = opts.deliveries || DELIVERIES;
  SQUARE = opts.square || [];
  agentPlan = (opts.plan || []).slice();
  agentTurn = 0;
  queries.length = 0;
  delivered.length = 0;
  sentBodies.length = 0;
  const res = await handler(new Request('https://example.test/rxAssistChat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ question, page: 'Dashboard' }),
  }));
  const data = await res.json();
  // The first agent call is the conversation-create (no content); the real
  // messages are the ones with a body.
  const msgs = sentBodies.filter((b) => String(b || '').length > 0);
  return { status: res.status, data, reply: String(data?.reply || ''), msgs };
}

export async function runProxyE2E() {
  const checks: Array<[string, boolean, Any]> = [];
  const push = (label: string, ok: boolean, detail: Any) => checks.push([label, ok, detail]);

  // ── 1. the original COD question, matched on the amount owed ──────────────
  let r = await ask('are there any deliveries with a COD for $103.57 in the past week?', {
    plan: ['Let me look.\n[QUERY]\n{"entity":"Delivery","from":"2026-12-17","to":"2026-12-24","where":{"cod_total_amount_required":{"eq":103.57}},"aggregate":"count"}\n[/QUERY]'],
  });
  push('handler answers 200 (no TDZ / ordering crash)', r.status === 200, r.status);
  push('reply is present', r.reply.length > 0, r.data);
  push('the [QUERY] block never reaches the user', !r.reply.includes('[QUERY]'), r.reply);
  push('the app ran the search', queries.length > 0, queries.length);
  push('two agent messages (name it, then word it)', r.msgs.length === 2, { msgs: r.msgs.length, urls: delivered.length });
  push('the search block reached the proxy and was run', queries.length > 0 && r.msgs.length >= 2, { queries: queries.length, msgs: r.msgs.length });
  push('the wording call received the exact result', /"matched":1/.test(r.msgs[r.msgs.length - 1] || ''), (r.msgs[r.msgs.length - 1] || '').slice(-400));

  // ── 2. COD found by what was TAKEN, not what was owed ─────────────────────
  // The stop was owed 100 and 103.57 was taken through the cod_payments ledger.
  const taken = [{
    id: 'c1', delivery_date: '2026-12-20', driver_id: 'u-1', driver_name: 'Robert', store_id: 's1',
    status: 'completed', company_id: 'co-1',
    cod_total_amount_required: 100,
    cod_payments: [{ amount: 103.57, method: 'cash' }],
  }];
  r = await ask('any COD of 103.57 collected?', {
    deliveries: taken,
    plan: ['[QUERY]\n{"entity":"Delivery","from":"2026-12-17","to":"2026-12-24","where":{"cod_collected_total":{"eq":103.57}},"aggregate":"count"}\n[/QUERY]'],
  });
  push('COD matches on the amount taken (cod_collected_total)', /"matched":1/.test(r.msgs[r.msgs.length - 1] || ''), r.msgs[r.msgs.length - 1]);
  push('a derived field is never sent to the server as a column', queries.every((q) => !('cod_collected_total' in (q || {}))), queries);

  // ── 3. two sources in one turn: the stop's COD and the Square ledger ──────
  r = await ask('was the 103.57 COD on the Callingwood stop actually taken?', {
    deliveries: taken,
    square: [{ id: 'sq1', occurred_at: '2026-12-20T18:00:00Z', entry_kind: 'payment', tender_type: 'card', amount_cents: 10357, company_id: 'co-1' }],
    plan: ['[QUERY]\n{"entity":"Delivery","from":"2026-12-17","to":"2026-12-24","where":{"cod_collected_total":{"eq":103.57}},"aggregate":"count"}\n[/QUERY]\n[QUERY]\n{"entity":"SquareLedgerEntry","from":"2026-12-17","to":"2026-12-24","where":{"amount_cents":{"eq":10357}},"aggregate":"count"}\n[/QUERY]'],
  });
  push('both COD sources run in one turn',
    queries.some((q) => q?.__entity === 'Delivery') && queries.some((q) => q?.__entity === 'SquareLedgerEntry'),
    queries.map((q) => q?.__entity));
  push('the wording call receives both results', /"results"/.test(r.msgs[r.msgs.length - 1] || ''), r.msgs[r.msgs.length - 1]);

  // ── 4. route state: untouched vs running ─────────────────────────────────
  const todays = (status: string) => ([{
    id: 't1', delivery_date: TODAY, driver_id: 'u-1', driver_name: 'Robert', store_id: 's1',
    status, stop_order: 1, delivery_time_start: '09:00', delivery_time_end: '12:00',
    delivery_time_start: '09:00', company_id: 'co-1',
  }, {
    id: 't2', delivery_date: TODAY, driver_id: 'u-1', driver_name: 'Robert', store_id: 's1',
    status: 'pending', stop_order: 2, delivery_time_start: '13:00', delivery_time_end: '17:00', company_id: 'co-1',
  }]);
  r = await ask('how is my route going?', { deliveries: todays('pending') });
  const notStartedBody = r.msgs[0] || '';
  push('an untouched route reports state=not_started', /"state":"not_started"/.test(notStartedBody), notStartedBody.match(/"state":"[a-z_]+"/)?.[0]);
  push('a not-started route has no next_stop', /"next_stop":null/.test(notStartedBody), notStartedBody.match(/"next_stop":[^,]+/)?.[0]);
  push('a not-started route still names its planned first stop', /"planned_first":\{/.test(notStartedBody), notStartedBody.match(/"planned_first":\{[^}]*\}/)?.[0]);
  push('the answer carries the local clock', /"now_local":"\d{2}:\d{2}"/.test(notStartedBody), notStartedBody.match(/"now_local":"[^"]*"/)?.[0]);

  r = await ask('how is my route going?', { deliveries: todays('in_transit') });
  const runningBody = r.msgs[0] || '';
  push('a running route reports state=in_progress', /"state":"in_progress"/.test(runningBody), runningBody.match(/"state":"[a-z_]+"/)?.[0]);
  push('a running route names the next stop', /"next_stop":\{/.test(runningBody), runningBody.match(/"next_stop":\{[^}]*\}/)?.[0]);
  push('the two states are actually different answers', notStartedBody !== runningBody, null);

  // ── 5. finished day ──────────────────────────────────────────────────────
  const finishedDay = todays('completed').map((d) => ({ ...d, status: 'completed' }));
  r = await ask('how did my day go?', { deliveries: finishedDay });
  push('a finished route reports state=finished', /"state":"finished"/.test(r.msgs[0] || ''), (r.msgs[0] || '').match(/"state":"[a-z_]+"/)?.[0]);

  return checks;
}
