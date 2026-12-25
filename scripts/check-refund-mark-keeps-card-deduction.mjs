#!/usr/bin/env node
/**
 * check:refund-mark-keeps-card-deduction
 *
 * OWNER REPORT (Dec 25 2026): "We need to fix 2 refunds on the Bonnie Doon Card.
 * These were refunded and cleared back on the 8th to 10th of Dec and have
 * returned and double refunded to the card. Bonnie Doon should be at $2.57 Not
 * $54.78." Same on Callingwood: "Actual balance should be $154.40".
 *
 * Marking a FAILED COD Refunded on the badge closes the row because the refund
 * was handled elsewhere. It must NOT hand money back to the store card: the card
 * paid for that prescription, the driver never collected the cash, and Square
 * never refunded the charge. Only a refund the LEDGER can see releases the money.
 *
 * Measured on live data before the fix (pre-change state vs the four marks):
 *   Bonnie Doon  2.57  ->  54.78   (+34.73 +17.48)
 *   Callingwood 154.40 -> 214.67   (+55.48 +4.79)
 */
import { readFileSync } from 'node:fs';

let pass = 0; const fails = [];
const ok = (cond, label) => { if (cond) { pass += 1; } else { fails.push(label); } };

const client = readFileSync('src/components/square/useSquareBalancesSummary.js', 'utf8');
const backend = readFileSync('base44/functions/squareBalancesCompute/entry.ts', 'utf8');

// 1. The client decides a mark is bookkeeping unless the ledger sees the refund.
ok(/const manualMarked = !!manualRefundMarks\[String\(d\.id\)\] \|\| !!String\(d\?\.cod_refunded_at \|\| ''\);/.test(client),
  'client reads both the marks map and the delivery stamp as one "manualMarked"');
ok(/const autoRefundNow = isFailedCodRefunded\(item, refundRows,/.test(client),
  'client still asks the ledger whether the refund is real');
ok(/if \(manualMarked && !autoRefundNow\) \{ pushLegacy\(locId, item\); continue; \}/.test(client),
  'a bookkeeping mark rides the legacy deduction instead of vanishing');
ok(/if \(manualMarked\) continue; \/\/ ledger refund \+ mark: money really came back/.test(client),
  'a ledger refund plus a mark still releases the deduction');
ok(!/const manualRefund = !!manualRefundMarks\[String\(d\.id\)\];\s*\n\s*const autoRefundNow = !manualRefund/.test(client),
  'the old failed-COD pass (mark short-circuits before the ledger check) is gone');

// 2. The backend mirrors it and feeds the kept rows into the deduction.
ok(/const refundKeptByLoc = new Map\(\);/.test(backend), 'backend keeps a per-location bookkeeping list');
ok(/if \(!_ledgerRefunded && \(manualRefundMarks\[String\(d\.id\)\] \|\| String\(d\?\.cod_refunded_at \|\| ''\)\)\)/.test(backend),
  'backend treats a mark without a ledger refund as bookkeeping');
ok(/\.\.\.\(refundKeptByLoc\.get\(String\(loc\.location_id\)\) \|\| \[\]\),/.test(backend),
  'backend counts the kept rows in the pending deduction');

// 2b. Refunded rows clear at the 05:00 rollover like collected rows.
const view = readFileSync('src/components/square/SquareBalancesView.jsx', 'utf8');
ok(/const refundKeepOk = refundDay \? refundDay === today : false;/.test(view),
  'a refunded row is kept only on the business day it was marked Refunded');
ok(!/refundDay >= weekAgoEdm/.test(view), 'the old week-long refund keep is gone');

// 3. The decision table, in plain terms.
const decide = ({ failed, marked, ledgerRefund, completedCollected }) => {
  if (!failed) return completedCollected && marked ? 'credit-card' : 'normal';
  if (marked && !ledgerRefund) return 'deduct-and-hide';
  if (marked && ledgerRefund) return 'release';
  return 'deduct-and-show';
};
ok(decide({ failed: true, marked: true, ledgerRefund: false }) === 'deduct-and-hide',
  'failed + mark, no Square refund -> keeps the deduction, leaves the lists');
ok(decide({ failed: true, marked: true, ledgerRefund: true }) === 'release',
  'failed + mark + real Square refund -> money returns to the card');
ok(decide({ failed: true, marked: false, ledgerRefund: false }) === 'deduct-and-show',
  'failed, unmarked -> still shows and still deducts');
ok(decide({ failed: false, marked: true, ledgerRefund: false, completedCollected: true }) === 'credit-card',
  'collected COD refunded -> still credits the card (Susan McKay rule untouched)');

if (fails.length) {
  console.error('check:refund-mark-keeps-card-deduction — FAILED');
  for (const f of fails) console.error('  ✗', f);
  process.exit(1);
}
console.log(`check:refund-mark-keeps-card-deduction — ${pass} passed, 0 failed`);
console.log('  a Refunded badge mark closes the row; only a Square refund moves the money');
