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

console.log(`\ncheck:rxassist-query — ${pass} passed, ${fails.length} failed`);
if (fails.length) {
  for (const f of fails) console.log('  FAIL', f);
  process.exit(1);
}
console.log('  The assistant can search records, and only inside the caller\'s own scope');
