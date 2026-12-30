// Guard: a FAILED read must never be published as an empty/partial result.
// Owner report Dec 29 2026: "the Square balance for the Callingwood card keeps
// bouncing between $150.91 and $122.17 and many COD cards keep appearing and
// disappearing and the Cash/Debit/Credit badges keep flickering to pending when
// the refresh cycle is running, while I am just staring at the page."
// Root cause: every ledger loader read with `.catch(() => [])` and wrote that
// empty (or half-paged) array into the shared 10-minute windows cache with a
// fresh saved_at, so one 429 blanked a window for ten minutes; the page's own
// reads did the same per pass; a partially fetched catalog sweep dropped rows as
// "gone"; and each repaint stamped cashAwaitingSquare false before re-tagging.
import fs from 'fs';

const hook = fs.readFileSync('src/components/square/useSquareBalancesSummary.js', 'utf8');
const view = fs.readFileSync('src/components/square/SquareBalancesView.jsx', 'utf8');
const code = (s) => s.split('\n').filter((l) => !l.trim().startsWith('//') && !l.trim().startsWith('*')).join('\n');

let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log(`  ok  ${name}`); } else { fail++; console.log(`  FAIL ${name}`); } };

console.log('check:failed-read-keeps-state');

// ── the hook: one failure-aware ledger read, no silent empties ──────────────
ok('the ledger read helper returns null on failure', /const ledgerRead = \(query, sort, limit, skip\) =>[\s\S]{0,200}catch\(\(\) => null\)/.test(hook));
ok('the last-good store survives a cache invalidation', /const ledgerLastGood = new Map\(\);/.test(hook));
ok('a successful window is remembered per field', /if \(Array\.isArray\(v\)\) ledgerLastGood\.set\(k, v\);/.test(hook));
ok('the fallback prefers the remembered rows', /const prev = ledgerLastGood\.get\(field\) \|\|/.test(hook));

// no SquareLedgerEntry read in the hook may swallow a failure into []
const hookCode = code(hook);
// The ONE deliberate exception is the top-up source-payment label lookup: it
// decorates a display row and never writes the cache or moves money.
const withoutLabelLookup = hookCode.replace(/base44\.entities\.SquareLedgerEntry\.filter\(\{ square_id: sid \}\)\.catch\(\(\) => \[\]\)/g, '');
const silent = (withoutLabelLookup.match(/SquareLedgerEntry\.filter\([\s\S]{0,400}?\)\.catch\(\(\) => \[\]\)/g) || []).length;
ok(`no ledger read swallows a failure into an empty array (found ${silent})`, silent === 0);

for (const [field, label] of [
  ['card_collected_rows', 'card collections'],
  ['sales', 'card sales'],
  ['refund_rows', 'refunds'],
  ['cod_sales', 'COD collections'],
  ['window_sales', 'window sales'],
  ['payouts', 'bank sweeps'],
  ['topups', 'card top-ups'],
  ['swipe_sales', 'cash-swiped'],
  ['transfers', 'card transfers'],
]) {
  ok(`the ${label} window keeps its last good rows`, new RegExp(`lastGoodLedgerField\\('${field}'`).test(hookCode));
}
ok('the card-collections window never caches a failed read', /if \(failed\) return lastGoodLedgerField\('card_collected_rows'/.test(hookCode));
const bailAt = hookCode.indexOf("if (failed) return lastGoodLedgerField('card_collected_rows'");
const writeAt = hookCode.indexOf("card_collected_rows: deduped }, userId)");
ok('a failed window returns BEFORE the cache write', bailAt > 0 && writeAt > bailAt);
ok('the card-spend evidence sales read is failure-aware too', /if \(rows === null\) \{ evidenceFailed = true; break; \}/.test(hookCode));

// ── the page: sweep, tags, own reads, throttle ─────────────────────────────
ok('an incomplete catalog sweep reuses the last complete sweep', /catalog sweep incomplete — reusing the last complete sweep/.test(view));
ok('an incomplete sweep with nothing cached drops no row', /sweepIncomplete = true;/.test(view) && /if \(sweepIncomplete\) \{ if \(!out\[locId\]\)/.test(view));
ok('the miss-streak cannot advance on an incomplete sweep', /if \(sweepIncomplete\)[\s\S]{0,160}continue;[\s\S]{0,120}const misses =/.test(view));

ok('a repaint applies the remembered cash tag', /cashAwaitingSquare: cashCollectedIdsRef\.current\.has\(String\(it\.delivery_id \|\| ''\)\)/.test(view));
ok('the cash tag set is remembered', /const cashCollectedIdsRef = useRef\(new Set\(\)\);/.test(view));
ok('a failed badge check does not publish a thinner set', /if \(!cashCheckFailed\) \{[\s\S]{0,200}cashCollectedIdsRef\.current = new Set\(cashCollectedDeliveryIds\);/.test(view));
ok('a failed badge check keeps the old tags', /for \(const id of cashCollectedIdsRef\.current\) cashCollectedDeliveryIds\.add\(id\);/.test(view));
ok('the ledger evidence read reports its failure', /if \(ledgerRows === null\) cashCheckFailed = true;/.test(view));
ok('the delivery read reports its failure', /if \(rows === null\) cashCheckFailed = true;/.test(view));

ok('the cash-swiped read keeps its last good rows', /_cashSwipedRows = rows;/.test(view) && /keeping the last good \$\{_cashSwipedRows\.length\} row\(s\)/.test(view));
ok('the combining read keeps its last good rows', /_combiningLedgerRows/.test(view) && /grouping from the last good/.test(view));

ok('one compute cycle at a time', /if \(_codRecompute\.running\) return;/.test(view));
ok('at most one cycle per 30s', /const COD_RECOMPUTE_MIN_MS = 30000;/.test(view) && /Math\.max\(8000, COD_RECOMPUTE_MIN_MS - sinceLast\)/.test(view));

console.log(`\n${pass}/${pass + fail} assertions pass`);
process.exit(fail ? 1 : 0);
