#!/usr/bin/env node
/**
 * check:swipe-dismiss-returns-money
 *
 * OWNER RULE (Dec 25 2026): "we need to make sure that if a pending swipe is
 * Dismisses even after a true up that the amount is returned to the card always."
 *
 * A logged pending swipe deducts while open. Dismissing it means the charge was
 * never real, so the card gets the amount back — including when the swipe
 * predates the true-up, where the deduction is baked into the typed balance and
 * there is nothing left to release. That makes a dismissal a CREDIT, and the
 * credit is status-based so it survives every later true-up.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';

// The helper imports albertaTime through the '@' alias, which Node cannot
// resolve, so copy it into a temp dir with that one specifier rewritten.
const root = process.cwd();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'swipe-dismiss-'));
const src = readFileSync(path.join(root, 'src/components/square/pendingSwipeDeduction.js'), 'utf8')
  .replace("from '@/components/utils/albertaTime'", `from '${pathToFileURL(path.join(root, 'src/components/utils/albertaTime.js')).href}'`);
const modPath = path.join(tmp, 'pendingSwipeDeduction.mjs');
fs.writeFileSync(modPath, src);
const { dismissedSwipeCreditCentsFor, SWIPE_DISMISS_CREDIT_SINCE } = await import(pathToFileURL(modPath).href);

let pass = 0;
const fails = [];
const ok = (cond, label) => { if (cond) pass++; else fails.push(label); };

const LOC = 'L3KB5GVRT8XBS';
const after = (iso) => iso;
const row = (over) => ({ location_id: LOC, status: 'dismissed', amount_cents: 10357, cleared_at: after('2026-12-25T19:34:36.717Z'), ...over });

// 1. THE REPORTED CASE: Londonderry $103.57, swipe dated Dec 22, dismissed after
//    the Dec 23 true-up. Its deduction was inside the typed balance, so the
//    dismissal has to credit the full amount back.
ok(dismissedSwipeCreditCentsFor({ locId: LOC, rows: [row({})] }) === 10357,
  'a swipe dismissed after the true-up credits its amount back');

// 2. Never credits a swipe that is still open.
ok(dismissedSwipeCreditCentsFor({ locId: LOC, rows: [row({ status: 'open' })] }) === 0,
  'an open swipe is a deduction, never a credit');

// 3. Never credits a cleared (matched) swipe.
ok(dismissedSwipeCreditCentsFor({ locId: LOC, rows: [row({ status: 'cleared' })] }) === 0,
  'a cleared swipe matched a COD and is not handed back');

// 4. Dismissals from before the rule existed never move historical balances.
ok(dismissedSwipeCreditCentsFor({ locId: LOC, rows: [row({ cleared_at: '2026-12-20T10:00:00Z' })] }) === 0,
  'a dismissal older than the rule is left alone');

// 5. Another store's dismissal never credits this card.
ok(dismissedSwipeCreditCentsFor({ locId: LOC, rows: [row({ location_id: 'LJGVZC7VPCJRQ' })] }) === 0,
  'the credit is scoped to its own location');

// 6. Same money still deducting as a COD: no double hand-back.
ok(dismissedSwipeCreditCentsFor({ locId: LOC, rows: [row({})], deductedCents: new Set([10357]) }) === 0,
  'a dismissal whose cents still deduct as a COD is skipped');

// 7. Several dismissals add up.
ok(dismissedSwipeCreditCentsFor({ locId: LOC, rows: [row({}), row({ amount_cents: 500 })] }) === 10857,
  'dismissals add up');

// 8. The rule is status-based, so it is the same number before and after any
//    later true-up (the credit can never be lost or double-counted).
const rows = [row({})];
const before = dismissedSwipeCreditCentsFor({ locId: LOC, rows });
const afterNext = dismissedSwipeCreditCentsFor({ locId: LOC, rows, since: SWIPE_DISMISS_CREDIT_SINCE });
ok(before === afterNext && before === 10357, 'the credit survives later true-ups unchanged');

// 9. Zero and negative amounts never credit.
ok(dismissedSwipeCreditCentsFor({ locId: LOC, rows: [row({ amount_cents: 0 })] }) === 0, 'a zero swipe credits nothing');
ok(dismissedSwipeCreditCentsFor({ locId: LOC, rows: [row({ amount_cents: -1105 })] }) === 0, 'a negative swipe credits nothing');

// 10. Both computes apply it, and the client reads dismissed rows.
const client = readFileSync('src/components/square/useSquareBalancesSummary.js', 'utf8');
const backend = readFileSync('base44/functions/squareBalancesCompute/entry.ts', 'utf8');
ok(/dismissedSwipeCreditCentsFor\(\{/.test(client), 'the page compute applies the dismissal credit');
ok(/\+ dismissedSwipeCreditCents \+ adjCents/.test(client), 'the credit is added into the page card estimate');
ok(/'open', 'cleared', 'dismissed'/.test(client), 'the page reads dismissed swipes');
ok(/dismissedSwipeCreditCents \+ adjCents/.test(backend), 'the backend compute adds the same credit');
ok(/SWIPE_DISMISS_CREDIT_SINCE = '2026-12-25T19:00:00Z'/.test(backend), 'the backend carries the same cutoff');

if (fails.length) {
  console.error('check:swipe-dismiss-returns-money — FAILED');
  for (const f of fails) console.error('  ✗ ' + f);
  process.exit(1);
}
console.log(`check:swipe-dismiss-returns-money — ${pass} passed, 0 failed`);
console.log('  dismissing a pending swipe always hands the amount back to the card');
