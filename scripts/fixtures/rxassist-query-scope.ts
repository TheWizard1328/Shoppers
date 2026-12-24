// Scope + math harness for the RxAssist [QUERY] tool. check-rxassist-query.mjs
// prepends the live query block from base44/functions/rxAssistChat/entry.ts and
// runs this, so the security rules are exercised against the shipped code.
// ── harness ────────────────────────────────────────────────────────────────
const DELIVERIES = [
  { id: 'd1', delivery_date: '2026-12-20', driver_id: 'robert', driver_name: 'Robert', store_id: 's1', status: 'completed', cod_total_amount_required: 103.57 },
  { id: 'd2', delivery_date: '2026-12-21', driver_id: 'erin',   driver_name: 'Erin',   store_id: 's1', status: 'completed', cod_total_amount_required: 40 },
  { id: 'd3', delivery_date: '2026-12-22', driver_id: 'other',  driver_name: 'Other',  store_id: 's9', status: 'completed', cod_total_amount_required: 103.57 },
];
const STORES = [
  { id: 's1', city_id: 'edm' }, { id: 's2', city_id: 'edm' }, { id: 's9', city_id: 'cal' },
];
const USERS = [
  { id: 'au1', user_id: 'robert', city_id: 'edm' },
  { id: 'au2', user_id: 'erin', city_id: 'edm' },
  { id: 'au3', user_id: 'other', city_id: 'cal' },
];
const PAY = [
  { id: 'p1', driver_id: 'robert', pay_period_start: '2026-12-01', gross_pay: 100, net_pay: 100 },
  { id: 'p2', driver_id: 'other',  pay_period_start: '2026-12-01', gross_pay: 900, net_pay: 900 },
];
function makeB44() {
  const calls: any[] = [];
  const mk = (name: string, rows: any[]) => ({
    filter: (q: any) => { calls.push({ name, q }); return Promise.resolve(applyMock(rows, q)); }
  });
  return {
    calls,
    entities: {
      Delivery: mk('Delivery', DELIVERIES),
      Store: mk('Store', STORES),
      AppUser: mk('AppUser', USERS),
      Payroll: mk('Payroll', PAY),
      SquareLedgerEntry: mk('SquareLedgerEntry', []),
    }
  };
}
function match(row: any, q: any): boolean {
  for (const k of Object.keys(q || {})) {
    const want = q[k]; const have = row[k];
    if (want && typeof want === 'object' && !Array.isArray(want)) {
      if ('$in' in want && !want.$in.map(String).includes(String(have))) return false;
      if ('$gte' in want && String(have) < String(want.$gte)) return false;
      if ('$lte' in want && String(have) > String(want.$lte)) return false;
      if ('$gt' in want && !(Number(have) > Number(want.$gt))) return false;
    } else if (String(have) !== String(want)) return false;
  }
  return true;
}
function applyMock(rows: any[], q: any) { return rows.filter((r) => match(r, q)); }

let failures = 0;
function check(name: string, cond: boolean, extra?: any) {
  if (!cond) { failures++; console.log('  FAIL', name, extra ?? ''); }
  else console.log('  ok  ', name);
}

const COD_Q = { entity: 'Delivery', from: '2026-12-17', to: '2026-12-24',
  where: { cod_total_amount_required: { eq: 103.57 } }, aggregate: 'count' };

async function main() {
  // A DRIVER asking the COD question must only ever see their own stop.
  const drvScope = resolveQueryScope({ id: 'au1', user_id: 'robert', city_id: 'edm', company_ids: ['c1'] }, { role: 'user' }, 'driver');
  let b44 = makeB44();
  let res = await runScopedQuery(b44, COD_Q, drvScope);
  check('driver: count is own stop only (1, not 2)', res.ok && res.aggregate.value === 1, res);
  const dq = b44.calls.find((c) => c.name === 'Delivery')!.q;
  check('driver: query forced driver_id $in own ids', JSON.stringify(dq.driver_id) === '{"$in":["au1","robert"]}', dq);

  // A DISPATCHER scoped to store s1 sees their store, never the other city's stop.
  const dspScope = resolveQueryScope({ id: 'au9', user_id: 'disp', city_id: 'edm', store_ids: ['s1'], company_ids: ['c1'] }, { role: 'user' }, 'dispatcher');
  b44 = makeB44();
  res = await runScopedQuery(b44, COD_Q, dspScope);
  check('dispatcher: only their store (1)', res.ok && res.aggregate.value === 1, res);

  // An ADMIN is city-scoped: edm has s1,s2 → the cal stop is excluded.
  const admScope = resolveQueryScope({ id: 'au8', user_id: 'adm', city_id: 'edm', company_ids: ['c1'] }, { role: 'user' }, 'admin');
  b44 = makeB44();
  res = await runScopedQuery(b44, COD_Q, admScope);
  check('admin: city only (1, cal excluded)', res.ok && res.aggregate.value === 1, res);

  // The APP OWNER crosses cities and sees both.
  const ownScope = resolveQueryScope({ id: 'au7', user_id: 'owner', city_id: 'edm', company_ids: ['c1'] }, { role: 'admin' }, 'admin');
  b44 = makeB44();
  res = await runScopedQuery(b44, COD_Q, ownScope);
  check('owner: both cities (2)', res.ok && res.aggregate.value === 2, res);

  // A driver cannot ask their way into another city.
  b44 = makeB44();
  res = await runScopedQuery(b44, { ...COD_Q, cityId: 'cal' }, drvScope);
  check('driver: requested other city ignored', res.ok && res.aggregate.value === 1, res);

  // Square money is owner-only.
  b44 = makeB44();
  res = await runScopedQuery(b44, { entity: 'SquareLedgerEntry', aggregate: 'count' }, admScope);
  check('admin: Square denied', res.ok === false && res.error === 'not_allowed', res);

  // Field allowlist.
  b44 = makeB44();
  res = await runScopedQuery(b44, { entity: 'Delivery', where: { ssn: { eq: 'x' } } }, ownScope);
  check('unknown field rejected', res.ok === false && res.error === 'field_not_allowed', res);

  // Unknown entity.
  b44 = makeB44();
  res = await runScopedQuery(b44, { entity: 'Payment' }, ownScope);
  check('unknown entity rejected', res.ok === false && res.error === 'unknown_entity', res);

  // Exact math: sum and group.
  b44 = makeB44();
  res = await runScopedQuery(b44, { entity: 'Delivery', from: '2026-12-17', to: '2026-12-24', aggregate: 'sum', sumField: 'cod_total_amount_required' }, ownScope);
  check('sum is exact (247.14)', res.ok && res.aggregate.value === 247.14, res);
  b44 = makeB44();
  res = await runScopedQuery(b44, { entity: 'Delivery', aggregate: 'group', groupBy: 'driver_name', sumField: 'cod_total_amount_required' }, ownScope);
  check('group by driver (top sum 103.57, Erin last)',
    res.ok && res.groups[0].cod_total_amount_required === 103.57 && res.groups[res.groups.length - 1].key === 'Erin',
    res.groups);

  // list returns only allowlisted fields, capped at 25
  b44 = makeB44();
  res = await runScopedQuery(b44, { entity: 'Delivery', aggregate: 'list', fields: ['delivery_date', 'driver_name', 'cod_total_amount_required'] }, ownScope);
  check('list: named fields only', res.ok && res.rows.length === 3 && Object.keys(res.rows[0]).length === 3, res.rows);

  // row cap surfaces a warning instead of a silent wrong total
  b44 = makeB44();
  res = await runScopedQuery(b44, { entity: 'Store', aggregate: 'count' }, ownScope);
  check('no cap warning on a small read', res.ok && !res.truncated, res);

  // Payroll for an admin is driver-scoped to their city.
  b44 = makeB44();
  res = await runScopedQuery(b44, { entity: 'Payroll', aggregate: 'sum', sumField: 'gross_pay' }, admScope);
  check('payroll admin city only (100)', res.ok && res.aggregate.value === 100, res);

  // parseQueryBlock strips the block and survives fenced JSON.
  const p1 = parseQueryBlock('Checking.\n[QUERY]\n{"entity":"Delivery"}\n[/QUERY]');
  check('parse: block stripped', p1.raw?.entity === 'Delivery' && !p1.reply.includes('[QUERY]'), p1.reply);
  const p2 = parseQueryBlock('[QUERY]\n```json\n{"entity":"Payroll"}\n```\n[/QUERY]');
  check('parse: fenced json tolerated', p2.raw?.entity === 'Payroll', p2);

  console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILED`);
  if (failures) throw new Error('test failures');
}
main().catch((e) => { console.error(e.message); throw e; });
