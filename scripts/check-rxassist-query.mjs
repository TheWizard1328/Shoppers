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
ok('protocol reaches the model', /\$\{actionProtocol\}\$\{queryProtocol\}\$\{screenshotProtocol\}/.test(src));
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

console.log(`\ncheck:rxassist-query — ${pass} passed, ${fails.length} failed`);
if (fails.length) {
  for (const f of fails) console.log('  FAIL', f);
  process.exit(1);
}
console.log('  The assistant can search records, and only inside the caller\'s own scope');
