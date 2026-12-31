#!/usr/bin/env node
// OWNER REPORT (Dec 30 2026): "The callingwood card is showing the correct balance
// of $3.71 for a split sec as the page loads but then looses $3.05 for the
// processed refund a few days ago." / "it's not charging it 2x, it is removing it
// a fraction of a sec after the page loads."
//
// A refunded COD credits its amount back to the card from the DELIVERY ROW. That
// row only reached the credit pass if the general delivery set happened to hold
// it, and two gaps drop old rows: the IDB mirror only carries the days the
// dashboard loads, and the server overlay is a DELTA since a stamp. Once both
// move past the refund date the credit silently stops and the card loses exactly
// the refunded amount a fraction of a second after paint.
//
// This guard pins the fix: refunded deliveries are read on their own bounded
// window (stamped at/after the last true-up), cached, failure-safe, and fed
// through the SAME credit pass — and never into the deduction pool.
import fs from 'node:fs';

const src = fs.readFileSync('src/components/square/useSquareBalancesSummary.js', 'utf8');
// Slice one whole top-level function: from its declaration to the next one.
const pick = (start) => {
  const i = src.indexOf(start);
  if (i < 0) return '';
  const rest = src.slice(i + start.length);
  const m = rest.search(/\nexport (?:async )?function |\n\/\*\*/);
  return i < 0 ? '' : src.slice(i, m < 0 ? src.length : i + start.length + m);
};
const loader = pick('async function loadRefundedDeliveriesSince');
const creditFn = pick('export async function loadDeliveryCardCredits');
const outstandingFn = pick('export async function computeCodOutstandingDetailed');

let pass = 0; const fails = [];
const ok = (n, c) => { c ? pass++ : fails.push(n); };

// ── the dedicated loader ───────────────────────────────────────────────────
ok('a dedicated loader reads refunded deliveries on their own window',
  !!loader && /Delivery\.filter\(\s*\{ cod_refunded_at: \{ \$gte: tuIso \} \}/.test(loader));
ok('its window is the last true-up, the same gate the refund credit uses',
  /const tuIso = cfg\?\.trued_up_at \|\| null;/.test(loader) && /if \(!tuIso\) return \[\];/.test(loader));
ok('the read is bounded (paged with a cap, not an unlimited scan)',
  /for \(let page = 0; page < 6; page\+\+\)/.test(loader) && /500, page \* 500/.test(loader));
ok('it is cached in the shared ledger windows, so no per-load read storm',
  /refunded_deliveries_since === tuIso && cached\.fetched\?\.refunded_deliveries/.test(loader)
  && /writeLedgerCache\(\{ trued_up_at: tuIso, refunded_deliveries_since: tuIso, refunded_deliveries: out \}, userId\)/.test(loader));
ok('a failed read keeps the last good refunded set instead of crediting nothing',
  /if \(failed\) return lastGoodLedgerField\('refunded_deliveries', 'refunded deliveries'\);/.test(loader));

// ── the credit pass uses it ────────────────────────────────────────────────
ok('the credit pass builds its delivery set from the mirror PLUS the refunded tail',
  /const creditRows = \[\.\.\.\(allDeliveries \|\| \[\]\)\];/.test(creditFn)
  && /for \(const d of await loadRefundedDeliveriesSince\(cfg, userId\)\)/.test(creditFn));
ok('the tail is deduped by delivery id, so no refund is credited twice',
  /const creditRowIds = new Set\(creditRows\.map\(\(d\) => String\(d\?\.id \|\| ''\)\)\.filter\(Boolean\)\);/.test(creditFn)
  && /if \(!id \|\| creditRowIds\.has\(id\)\) continue;/.test(creditFn));
ok('the tail rows go through the SAME collectFrom pass, not a second credit rule',
  /for \(const d of creditRows\) collectFrom\(d\);/.test(creditFn));
ok('a failure to read the tail never blocks the rest of the pass',
  /\} catch \{ \/\* the refunded tail is additive — never block the pass \*\/ \}/.test(creditFn));
ok('the failed+refunded pass reads the widened set too, so an aged-out failed refund still credits',
  (creditFn.match(/deliveriesWithStatus\(creditRows, 'failed'\)/g) || []).length === 2
  && !/deliveriesWithStatus\(allDeliveries, 'failed'\)/.test(creditFn));

// ── the refund credit rule itself is unchanged ─────────────────────────────
ok('a refund still credits only when it is stamped at or after the last true-up',
  /const refundSinceTrueUp = _refundMs != null && Number\.isFinite\(_refundMs\) && \(tuMs == null \|\| _refundMs >= tuMs\);/.test(creditFn));
ok('the refunded amount still credits in full with no fee, loan or folder slice',
  /const feeC = 0;/.test(creditFn) && /const loanC = 0;/.test(creditFn) && /const folderC = 0;/.test(creditFn)
  && /const settledC = grossC;/.test(creditFn));
ok('the credit is still marked so an unlinked arrival cannot count the same money twice',
  /markCredited\(locId, grossC, settledC\);/.test(creditFn));

// ── and it can never become a deduction ────────────────────────────────────
ok('a refunded COD still never enters the uncollected or cash deduction lists',
  /if \(d\?\.cod_refunded_at\) continue; \/\/ refunded/.test(outstandingFn)
  && /if \(String\(d\?\.cod_refunded_at \|\| ''\)\) continue;/.test(outstandingFn));
ok('the refunded tail is NOT fed into the outstanding/deduction scan',
  !/loadRefundedDeliveriesSince/.test(outstandingFn));

console.log(`${pass}/${pass + fails.length} assertions pass`);
if (fails.length) { console.log('FAILED:'); fails.forEach((f) => console.log(' -', f)); }
process.exit(fails.length ? 1 : 0);
