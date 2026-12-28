// Guard: an impossible (negative) card balance must never be painted anywhere.
// Owner rule Dec 4 2026: a Square Card has no overdraft, so a negative card
// estimate is always an app math error. Owner report Dec 28 2026: the nav and
// sidebar swung $151 -> -$53 -> $41 and every device followed the negative.
import fs from 'fs';

const hook = fs.readFileSync('src/components/square/useSquareBalancesSummary.js', 'utf8');
const badge = fs.readFileSync('src/components/layout/SquareNavBadge.jsx', 'utf8');
const view = fs.readFileSync('src/components/square/SquareBalancesView.jsx', 'utf8');
const rule = fs.readFileSync('src/components/square/pendingSwipeDeduction.js', 'utf8');
const backend = fs.readFileSync('base44/functions/squareBalancesCompute/entry.ts', 'utf8');

let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log(`  ok  ${name}`); } else { fail++; console.log(`  FAIL ${name}`); } };

console.log('check:no-negative-card-balance');

ok('the summary store inspects every location estimate before painting', /for \(const \[locId, row\] of \(data\?\.byLocId \|\| new Map\(\)\)\)/.test(hook));
ok('a negative estimate is treated as impossible', /est < -0\.005/.test(hook));
ok('the bad summary is rejected rather than applied', /rejected an impossible summary/.test(hook));
ok('the rejection returns before storeCurrent is replaced', /keeping the last good balances`\);\s*\n\s*return false;/.test(hook));
ok('storeApply reports success so callers can tell', /storeSubs\.forEach\(\(fn\) => \{ try \{ fn\(\); \} catch \{\} \}\);\s*\n\s*return true;/.test(hook));
ok('the nav badge refuses to print a negative total', /if \(total < -0\.005\) return null;/.test(badge));

ok('the page no longer publishes the instant the throttle allows', !/if \(since >= 60_000\) \{runPagePublish\(\);return;\}/.test(view));
ok('the page waits for a settled compute before publishing', /PAGE_PUBLISH_SETTLE_MS = 2500/.test(view));
ok('each input change re-arms the publish timer (debounce)', /if \(pagePublishTimerRef\.current\) clearTimeout\(pagePublishTimerRef\.current\);/.test(view));
ok('a hard cap still lands the publish during a long load', /PAGE_PUBLISH_MAX_WAIT_MS = 12000/.test(view));

ok('leaving the page flushes the pending publish instead of dropping it', /try \{ runPagePublishRef\.current\?\.\(\); \}/.test(view));
ok('the flush reads the newest publisher through a ref', /useEffect\(\(\) => \{ runPagePublishRef\.current = runPagePublish; \}, \[runPagePublish\]\)/.test(view));

// ── true-up cutoff on dismissed-swipe credits (Dec 28 2026) ────────────────
ok('the credit rule accepts the true-up timestamp', /truedUpAt = null,\n\}\) \{/.test(rule));
ok('a dismissal before the latest true-up is not credited', /if \(Number\.isFinite\(tuMs\) && at < tuMs\) return false;/.test(rule));
ok('the client compute passes truedUpAt into the rule', /dismissedSwipeCreditCentsFor\(\{[\s\S]{0,400}?deductedCents: swipeDeductedCents,[\s\S]{0,300}?truedUpAt\s*\n\s*\}\);/.test(hook));
ok('the backend applies the same cutoff', /if \(Number\.isFinite\(tuMs\) && at < \(tuMs as number\)\) return false;/.test(backend));

console.log(`\ncheck:no-negative-card-balance — ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
