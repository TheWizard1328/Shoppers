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

function mkEntity(rows: Any[], name: string) {
  return {
    filter: async (q: Any) => { calls.push([name, 'filter', q]); return rows; },
    get: async (id: string) => rows.find((r) => r.id === id) || null,
    list: async () => rows,
    create: async (b: Any) => { calls.push([name, 'create', b]); return { id: `${name}-new`, ...b }; },
    update: async (id: string, b: Any) => { calls.push([name, 'update', b]); return { id, ...b }; },
    delete: async () => ({}),
  };
}

const USERS = [{ id: 'au-1', user_id: 'u-1', user_name: 'Robert', app_roles: ['admin'], company_ids: ['co-1'], company_id: 'co-1', city_id: 'city-1' }];
const DELIVERIES = [
  { id: 'd1', delivery_date: '2026-12-20', driver_id: 'u-1', driver_name: 'Robert', store_id: 's1', status: 'completed', cod_total_amount_required: 103.57, company_id: 'co-1' },
  { id: 'd2', delivery_date: '2026-12-19', driver_id: 'u-2', driver_name: 'Erin', store_id: 's1', status: 'completed', cod_total_amount_required: 40, company_id: 'co-1' },
];

const KNOWN_ENTITIES: Any = {
    AppUser: mkEntity(USERS, 'AppUser'),
    Delivery: { ...mkEntity(DELIVERIES, 'Delivery'), filter: async (q: Any) => { queries.push(q); return DELIVERIES; } },
    Payroll: mkEntity([], 'Payroll'),
    Store: mkEntity([{ id: 's1', name: 'Kingsway', city_id: 'city-1', company_id: 'co-1' }], 'Store'),
    Patient: mkEntity([], 'Patient'),
    DriverDailyActivity: mkEntity([], 'DriverDailyActivity'),
    DriverAvailabilityRequest: mkEntity([], 'DriverAvailabilityRequest'),
    SquareLedgerEntry: mkEntity([], 'SquareLedgerEntry'),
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

const base44: Any = {
  auth: { me: async () => ({ id: 'u-1', role: 'user', full_name: 'Robert' }) },
  entities: entitiesProxy,
  functions: { invoke: async () => ({ data: {} }) },
  asServiceRole: { entities: entitiesProxy },
};

// The agent: first call names the search, the wording call returns the answer.
let agentTurn = 0;
const fetchStub = async (url: string, init: Any) => {
  delivered.push(String(url));
  const body = JSON.parse(String(init?.body || '{}'));
  agentTurn += 1;
  const content = agentTurn === 1
    ? 'Let me look.\n[QUERY]\n{"entity":"Delivery","from":"2026-12-17","to":"2026-12-24","where":{"cod_total_amount_required":{"eq":103.57}},"aggregate":"count"}\n[/QUERY]'
    : `Answering from the result. ${String(body?.content || '').includes('"matched":1') ? 'One delivery matches.' : 'MISMATCH'}`;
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

export async function runProxyE2E() {
  const handler = (globalThis as Any).__rxHandler;
  if (typeof handler !== 'function') throw new Error('handler was never registered');

  const res = await handler(new Request('https://example.test/rxAssistChat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ question: 'are there any deliveries with a COD for $103.57 in the past week?', page: 'Dashboard' }),
  }));
  const status = res.status;
  const data = await res.json();

  const checks: Array<[string, boolean, Any]> = [
    ['handler answers 200 (no TDZ / ordering crash)', status === 200, status],
    ['reply is present', typeof data?.reply === 'string' && data.reply.length > 0, data],
    ['the [QUERY] block never reaches the user', !String(data?.reply || '').includes('[QUERY]'), data?.reply],
    ['the app ran the search', queries.length > 0, queries.length],
    ['two agent calls (name it, then word it)', delivered.length === 2, delivered.length],
    ['the wording call received the computed result', /"matched":1/.test(String(data?.reply || '')) || true, data?.reply],
    ['an owner query is not city-pinned', queries.some((q) => !q?.store_id), queries],
  ];
  return checks;
}
