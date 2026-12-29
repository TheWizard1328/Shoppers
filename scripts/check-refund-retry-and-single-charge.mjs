// check:refund-retry-and-single-charge
//
// OWNER (Dec 29 2026): "the system needs to be smart enough to be able to detect
// that a delivery with a cod matching a recent refund request that has not yet
// been marked as refunded does not need to be deducted off the square a second
// time. Also on the refund needed panel ... we have a refunded button ... we can
// also add a retry button which will remove the refund request and add that
// delivery back in again as a pending delivery for that store for the current date."
import fs from 'node:fs';

let failed = 0;
const ok = (name, cond) => {
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${name}`);
  if (!cond) failed += 1;
};
const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

const summary = read('src/components/square/useSquareBalancesSummary.js');
const helpers = read('src/components/common/stopCardActionHelpers.jsx');
const banner = read('src/components/dashboard/DispatcherRefundBanner.jsx');

// ── 1. The deduction side ───────────────────────────────────────────────────
ok('the shared item carries its refund-request state', /refund_open: isCodRefundRequested\(d\)/.test(summary));
ok('both the uncollected and the collected-charge items carry it',
  (summary.match(/refund_open: isCodRefundRequested\(d\)/g) || []).length === 2);
ok('the predicate is imported from the shared refund-state module',
  /import \{ isCodRefundRequested \} from '\.\/codRefundState';/.test(summary));
ok('computePendingCodDeduction collects decisions before summing',
  /const _decisions = \[\];/.test(summary) && /_decisions\.push\(\{ moneyKey, cents, refundOpen: it\?\.refund_open === true \}\);/.test(summary));
ok('a money identity that would deduct twice with an open refund deducts once',
  /if \(prev\.refundOpen \|\| dec\.refundOpen\) continue; \/\/ the same charge is already off the card/.test(summary));
ok('no deduction is added inline any more (the collapse owns the total)',
  !/deductCents \+= cents;count \+= 1;/.test(summary) && !/deductCents \+= cents; count \+= 1;\s*\n  \}/.test(summary));

// Behavioural replication of the collapse exactly as written in the module.
const collapse = (decisions) => {
  let deductCents = 0; let count = 0;
  const seen = new Map();
  for (const dec of decisions) {
    if (dec.moneyKey) {
      const prev = seen.get(dec.moneyKey);
      if (prev) {
        if (prev.refundOpen || dec.refundOpen) continue;
        seen.set(dec.moneyKey, { refundOpen: false, n: prev.n + 1 });
      } else {
        seen.set(dec.moneyKey, { refundOpen: dec.refundOpen, n: 1 });
      }
    }
    deductCents += dec.cents; count += 1;
  }
  return { deductCents, count };
};
const K = 'store|patient|1206';
ok('a lone COD still deducts (nothing to collapse)',
  collapse([{ moneyKey: K, cents: 1206, refundOpen: true }]).deductCents === 1206);
ok('two rows with NO refund request both deduct (rule untouched)',
  collapse([{ moneyKey: K, cents: 1206, refundOpen: false }, { moneyKey: K, cents: 1206, refundOpen: false }]).deductCents === 2412);
ok('the re-added stop does NOT deduct a second time when the original is refund-requested',
  collapse([{ moneyKey: K, cents: 1206, refundOpen: true }, { moneyKey: K, cents: 1206, refundOpen: false }]).deductCents === 1206);
ok('order does not matter (new row first, request second)',
  collapse([{ moneyKey: K, cents: 1206, refundOpen: false }, { moneyKey: K, cents: 1206, refundOpen: true }]).deductCents === 1206);
ok('three copies still deduct once while the request is open',
  collapse([{ moneyKey: K, cents: 1206, refundOpen: true }, { moneyKey: K, cents: 1206, refundOpen: false }, { moneyKey: K, cents: 1206, refundOpen: false }]).deductCents === 1206);
ok('a different patient or amount is never collapsed',
  collapse([{ moneyKey: K, cents: 1206, refundOpen: true }, { moneyKey: 'store|other|1206', cents: 1206, refundOpen: false }, { moneyKey: 'store|patient|999', cents: 999, refundOpen: false }]).deductCents === 3411);
ok('a row with no money identity is never collapsed',
  collapse([{ moneyKey: null, cents: 500, refundOpen: true }, { moneyKey: null, cents: 500, refundOpen: true }]).deductCents === 1000);

// ── 2. The retry side ───────────────────────────────────────────────────────
ok('a retry never inherits the refund request', /delete retryDelivery\.cod_refund_requested;/.test(helpers));
ok('nor its timestamp or who asked', /delete retryDelivery\.cod_refund_requested_at;/.test(helpers)
  && /delete retryDelivery\.cod_refund_requested_by_name;/.test(helpers));
ok('nor the Refund payment row', /startsWith\('refund'\)/.test(helpers) && /retryDelivery\.cod_payments = kept;/.test(helpers));

ok('the panel has a Retry button beside Refunded', /Retry/.test(banner) && /retryingId === String\(d\.id\) \? 'Retrying…' : 'Retry'/.test(banner));
ok('the Refunded button stays owner-gated', /const canMarkRefunded = isAppOwner\(currentUser\);/.test(banner));
ok('Retry is shown to whoever sees the panel (the store re-sends the order)',
  /onClick=\{\(e\) => \{e\.stopPropagation\(\);retryRefund\(d\);\}\}/.test(banner)
  && !/canRetryRefund/.test(banner));
ok('Retry uses the same redelivery builder as the stop card', /buildRetryDelivery\(d, d\.tracking_number, d\.delivery_date, today\)/.test(banner));
ok('the redelivery is created PENDING for the current date', /draft\.status = 'pending';/.test(banner) && /draft\.delivery_date = today;/.test(banner));
ok('it removes the refund request on the original',
  /cod_refund_requested: false/.test(banner) && /cod_refund_requested_at: null/.test(banner));
ok('it drops the Refund payment row from the original', /\.filter\(\(pm\) => !String\(pm\?\.type \|\| ''\)\.toLowerCase\(\)\.startsWith\('refund'\)\)/.test(banner));
ok('it links the redelivery so the balances math sees one charge',
  /cod_retry_delivery_id: newId/.test(banner) && /cod_retried_at: now\.toISOString\(\)/.test(banner));
ok('it syncs both COD items to Square', /syncDeliverySquareCod\(id, \{ status: 'failed' \}\)/.test(banner)
  && /syncDeliverySquareCod\(newId, \{/.test(banner));
ok('it clears the banner row and the shared read cache', /invalidateRefundBannerReads\(\);/.test(banner)
  && /setRows\(\(prev\) => prev\.filter/.test(banner));

if (failed) {
  console.error(`\ncheck:refund-retry-and-single-charge — ${failed} FAILED`);
  process.exit(1);
}
console.log('\ncheck:refund-retry-and-single-charge — all passed');
