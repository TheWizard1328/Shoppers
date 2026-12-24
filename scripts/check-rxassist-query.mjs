#!/usr/bin/env node
// RxAssist DATA SEARCH (owner request Dec 24 2026): "I would like the assistant to
// be able to answer questions about individual drivers for drivers own routes and
// all stores in their city. Admins can ask about and driver, stop, route or store
// in their city. App owner can ask for any city or company. same for payroll and
// metrics questions and scheduling too."
//
// The LLM still never gets database access. It names an allowlisted entity plus
// filters in one [QUERY] block; rxAssistChat forces the caller's own scope, runs
// the read with hard caps, computes counts and sums itself, then words the answer.
//
// This guard does two things: asserts the structure is still there, then actually
// RUNS the scope rules against the live block with a mock entity layer, because a
// regression here is a data leak, not a layout bug.
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const fnPath = join(root, 'base44/functions/rxAssistChat/entry.ts');
const src = readFileSync(fnPath, 'utf8');

let pass = 0;
const fails = [];
const ok = (name, cond) => { if (cond) { pass++; } else { fails.push(name); } };

// ── structure ───────────────────────────────────────────────────────────────
ok('allowlist exists', /const QUERY_ENTITIES: Record<string, QEntitySpec> = \{/.test(src));
for (const ent of ['Delivery', 'Payroll', 'AppUser', 'Store', 'Patient', 'DriverDailyActivity', 'DriverAvailabilityRequest', 'SquareLedgerEntry']) {
  ok(`allowlist has ${ent}`, new RegExp(`^  ${ent}: \\{`, 'm').test(src));
}
ok('Square money is owner-only', /const QUERY_OWNER_ONLY = new Set\(\['SquareLedgerEntry'\]\)/.test(src));
ok('owner-only entity is refused', /QUERY_OWNER_ONLY\.has\(entity\) && !scope\.isOwner/.test(src));
ok('scope is applied AFTER the request', src.indexOf('// ── Scope clauses (always applied AFTER the request') > 0);
ok('driver scope forces driver_id', /where\[spec\.driverField\] = \{ \$in: ids \};/.test(src));
ok('dispatcher scope forces their stores', /if \(spec\.storeField && storeScope && storeScope\.size\) \{\s*\n\s*where\[spec\.storeField\] = \{ \$in: \[\.\.\.storeScope\] \};/.test(src));
ok('only the owner crosses cities', /crossesCities: isOwner,/.test(src));
ok('city is locked for non-owners', /let cityId = scope\.crossesCities \? reqCity : \(scope\.homeCityId \|\| null\);/.test(src));
ok('a foreign company id is dropped', /!scope\.ownCompanyIds\.has\(companyId\)/.test(src));
ok('hard row cap', /maxRows: 2000/.test(src) && /if \(rows\.length >= spec\.maxRows\) truncated = true;/.test(src));
ok('sum/count computed server-side', /result\.aggregate = \{ type: 'count', value: rows\.length \};/.test(src));
ok('date window built from from/to', /if \(spec\.dateField && \(from \|\| to\)\)/.test(src));
ok('protocol reaches the model', /\$\{actionProtocol\}\$\{queryProtocol\}\$\{routeStateProtocol\}\$\{screenshotProtocol\}/.test(src));
ok('a failed follow-up still answers', /return \{ reply: fallback, query: raw, result \};/.test(src));
ok('query runs after the first reply', src.indexOf('const q = await answerWithQueryTool(') > 0);
ok('client waits longer than one agent call', /RXASSIST_TIMEOUT_MS = 60000/.test(readFileSync(join(root, 'src/components/utils/rxAssistClient.js'), 'utf8')));

// ── behaviour: run the scope harness against the live block ─────────────────
const start = src.indexOf('// ── READ-ONLY QUERY TOOL');
const end = src.indexOf('// ── Context builder (user-scoped)');
ok('query block located', start > 0 && end > start);
if (start > 0 && end > start) {
  const block = src.slice(start, end);
  const harness = readFileSync(join(root, 'scripts/fixtures/rxassist-query-scope.ts'), 'utf8');
  const dir = mkdtempSync(join(tmpdir(), 'rxq-'));
  const tsPath = join(dir, 'scope.ts');
  const cjsPath = join(dir, 'scope.cjs');
  writeFileSync(tsPath, block + '\n' + harness);
  try {
    execFileSync(join(root, 'node_modules/.bin/esbuild'), [tsPath, '--target=esnext', '--format=cjs', `--outfile=${cjsPath}`], { stdio: 'pipe' });
    const out = execFileSync(process.execPath, [cjsPath], { stdio: 'pipe' }).toString();
    ok('scope harness passes', /ALL PASS/.test(out));
  } catch (err) {
    ok('scope harness passes', false);
    const out = String(err?.stdout || '') + String(err?.stderr || '');
    if (out) console.log(out.split('\n').filter((l) => l.includes('FAIL')).join('\n'));
  }
}


// ── routing: a data question is never answered with a how-to tutorial ──────
// Owner report Dec 24 2026: "are there any deliveries with a COD for $103.57 in
// the past week?" got the scripted "Collecting COD Payments" flow.
const clientSrc = readFileSync(join(root, 'src/components/utils/rxAssistClient.js'), 'utf8');
const panelSrc = readFileSync(join(root, 'src/components/guide/GuideAssistant.jsx'), 'utf8');
ok('panel imports the data-question detector', /looksLikeDataQuestion\s*}\s*from '@\/components\/utils\/rxAssistClient'/.test(panelSrc));
{
  const i = panelSrc.indexOf('const aiOk = await handleAiAsk(text, {}, { quietFallback: true });');
  const j = panelSrc.indexOf('const match = matchIntent(text);', i);
  ok('data questions are refused BEFORE the keyword matcher runs', i > 0 && j > i && /looksLikeDataQuestion\(text\)/.test(panelSrc.slice(i, j)));
  ok('the refusal does not teach a tutorial', i > 0 && !/startFlow/.test(panelSrc.slice(i, panelSrc.indexOf('const match = matchIntent(text);', i))));
}
{
  const m = clientSrc.match(/export function looksLikeDataQuestion[\s\S]*?\n}\n/);
  ok('detector located', !!m);
  if (m) {
    const fn = new Function(m[0].replace('export function', 'function') + '; return looksLikeDataQuestion;')();
    const data = [
      'are there any deliveries with a COD for $103.57 in the past week?',
      'how many deliveries did Robert complete last month',
      'total payroll for Sharuk this month',
      'which driver had the most failed stops this week',
      'any COD over $90 yesterday?',
      'who delivered to the Kingsway store this week',
    ];
    const howto = [
      'how do I collect a COD payment', 'how to complete a delivery',
      'what is the process for a failed delivery', 'explain how payroll works',
      'show me how to add a patient', 'help', 'hi', 'where is the square reader button',
    ];
    ok('every data phrasing is recognised', data.every((q) => fn(q)));
    ok('no how-to phrasing is mistaken for a data question', howto.every((q) => !fn(q)));
  }
}


// ── one shared deadline across both agent calls ─────────────────────────────
ok('no agent fetch keeps its own fixed 27s limit', !/signal: AbortSignal\.timeout\(AGENT_TIMEOUT_MS\)/.test(src));
ok('every agent fetch draws from the shared clock', (src.match(/signal: AbortSignal\.timeout\(agentTimeoutMs\(\)\)/g) || []).length === 3);
ok('the request clock resets at the start of each request', /Deno\.serve\(async \(req\) => \{\s*resetRequestClock\(\);/.test(src));
ok('the wording call is skipped when the budget is spent', /requestMsLeft\(\) < MIN_WORDING_BUDGET_MS/.test(src) && /return \{ reply: fallback, query: raw, result \};/.test(src));
ok('the request budget stays inside the client wait', (() => {
  const m = src.match(/REQUEST_BUDGET_MS = (\d+)/); const c = clientSrc.match(/RXASSIST_TIMEOUT_MS = (\d+)/);
  return !!m && !!c && Number(m[1]) < Number(c[1]);
})());



// ── COD from both sources, and time-aware route answers (Dec 24 2026) ───────
ok('COD has derived taken/outstanding totals', /cod_collected_total/.test(src) && /cod_outstanding/.test(src));
ok('a COD question can match the amount taken, not just owed', /qCodCollected/.test(src) && /cod_payments/.test(src));
ok('up to three search blocks are allowed in one reply', /Q_MAX_BLOCKS = 3/.test(src) && /parseQueryBlocks/.test(src));
ok('every block is run, not just the first', /for \(const raw of blocks\)/.test(src));
ok('the COD rules name both sides', /COD RULES/.test(src) && /Square side/.test(src) && /Delivery side/.test(src));
ok('Square stays owner-only', /QUERY_OWNER_ONLY = new Set\(\['SquareLedgerEntry'\]\)/.test(src));
ok('route state is derived from the stops, not the clock', /state=not_started/.test(src) && /const state = !hasAny/.test(src));
ok('a not-started route is never described as moving', /Never say "you are on your way"/.test(src));
ok('route state carries the local clock and day part', /now_local: hhmmFromMinutes\(nowMin\)/.test(src) && /day_part:/.test(src));
ok('a running route names its next stop, an untouched one does not', /next_stop: state === 'in_progress'/.test(src));


// ── payroll money: one formula, no double count (owner report Dec 24 2026) ───
const badgeSrc = readFileSync(join(root, 'src/components/layout/usePayrollBadge.jsx'), 'utf8');
ok('the sidebar badge no longer adds bonus or app fee to gross_pay',
  !/gross_pay\) \|\| 0\) \+ \(Number\([^)]*app_fee_amount/.test(badgeSrc) &&
  !/\+ \(Number\((match|c)\.bonus_pay\) \|\| 0\)/.test(badgeSrc));
ok('every badge site reads the payable helper', (badgeSrc.match(/getPayableAmount\(/g) || []).length >= 3 && !/Number\((match|c|p)\??\.gross_pay\) \|\| 0/.test(badgeSrc));
ok('the assistant can query the app fee and tax', /app_fee_amount: 'number', app_fee_percentage: 'number', tax_amount: 'number'/.test(src));
ok('the assistant sees the correctly named payroll columns', /payable_amount: 'number', base_pay: 'number'/.test(src));
ok('the assistant exposes the amount owed and what is still owed', /amount_owed: \(r: any\) => \(r\?\.payable_amount != null \? qNum\(r\.payable_amount\) : qNum\(r\?\.gross_pay\)\)/.test(src) && /still_owed:/.test(src));
ok('the payroll rule forbids adding bonus or fee to gross_pay', /NEVER add bonus_pay or app_fee_amount on top of gross_pay/.test(src));
ok('the payroll rule states the swapped field names', /gross_pay is NOT the raw delivery pay/.test(src));

// ── end to end: run the real handler with a mocked SDK, agent and entities ──
// A `let` used above its declaration (scopeNames) passed the build and every
// static check, then 500'd on EVERY request in production. Only running it catches
// that, so the proxy is exercised here: a [QUERY] question must come back 200 with
// the block stripped, the search executed and exactly two agent calls.
{
  const entryPath = join(root, 'base44/functions/rxAssistChat/entry.ts');
  const srcLines = readFileSync(entryPath, 'utf8').split('\n').filter((l) => !l.startsWith('import '));
  const harness = readFileSync(join(root, 'scripts/fixtures/rxassist-proxy-e2e.ts'), 'utf8');
  const main = `
runProxyE2E().then((checks) => {
  let bad = 0;
  for (const [label, ok, detail] of checks) {
    if (!ok) { bad += 1; console.log('  FAIL', label, JSON.stringify(detail)?.slice(0, 300)); }
  }
  console.log(bad ? 'E2E ' + bad + ' FAILED' : 'E2E ALL PASS');
  process.exit(bad ? 1 : 0);
}).catch((e) => { console.log('E2E CRASHED:', e && e.message); process.exit(1); });
`;
  const dir = mkdtempSync(join(tmpdir(), 'rxe2e-'));
  const tsPath = join(dir, 'e2e.ts');
  const cjsPath = join(dir, 'e2e.cjs');
  writeFileSync(tsPath, harness + '\n' + srcLines.join('\n') + main);
  try {
    execFileSync(join(root, 'node_modules/.bin/esbuild'), [tsPath, '--target=esnext', '--format=cjs', `--outfile=${cjsPath}`], { stdio: 'pipe' });
    const out = execFileSync(process.execPath, [cjsPath], { stdio: 'pipe' }).toString();
    ok('proxy runs end to end (no TDZ / ordering crash)', /E2E ALL PASS/.test(out));
  } catch (err) {
    ok('proxy runs end to end (no TDZ / ordering crash)', false);
    const out = String(err?.stdout || '') + String(err?.stderr || '');
    const line = out.split('\n').find((l) => l.includes('FAIL') || l.includes('CRASHED'));
    if (line) console.log('   ', line.trim());
  }
}

console.log(`\ncheck:rxassist-query — ${pass} passed, ${fails.length} failed`);
if (fails.length) {
  for (const f of fails) console.log('  FAIL', f);
  process.exit(1);
}
console.log('  The assistant can search records, and only inside the caller\'s own scope');
