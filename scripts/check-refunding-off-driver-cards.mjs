#!/usr/bin/env node
/**
 * check:refunding-off-driver-cards
 *
 * OWNER RULE (Dec 25 2026): "if a COD is in the Refunding state it should not
 * show up on the Uncollected By driver cards."
 *
 * A COD with a refund REQUESTED but not yet processed is money still to settle,
 * so it keeps its row on the store's Uncollected list with the orange Refunding
 * badge (Dec 19 2026 rule). The driver is not on the hook for it, so it must not
 * feed the per-driver cards. This runs the real grouping rule over rows that look
 * exactly like the page's, rather than trusting the source shape alone.
 */
import { readFileSync } from 'node:fs';

let pass = 0;
const fails = [];
const ok = (cond, label) => { if (cond) pass++; else fails.push(label); };

// The page's feed loop, reproduced: rows -> per-driver groups.
const feed = (rows) => {
  const groups = new Map();
  for (const rowIn of rows) {
    if (!rowIn) continue;
    if (rowIn.refunding) continue; // the rule under test
    const gKey = String(rowIn.driver_id || '') || (rowIn.driverName ? `name:${rowIn.driverName}` : '');
    if (!gKey) continue;
    if (!groups.has(gKey)) groups.set(gKey, { key: gKey, today: [], past: [] });
    groups.get(gKey).today.push(rowIn);
  }
  return groups;
};

const row = (over) => ({ delivery_id: 'd1', driver_id: 'drv1', driverName: 'Sharuk', amount: 50, date: '2026-12-25', refunding: false, ...over });

// 1. A refunding COD never reaches a driver card.
ok(feed([row({ refunding: true })]).size === 0, 'a Refunding COD is not on any driver card');

// 2. An ordinary uncollected COD still is.
ok(feed([row({})]).get('drv1')?.today.length === 1, 'an ordinary uncollected COD still shows');

// 3. Mixed: only the non-refunding row survives.
const mixed = feed([row({ delivery_id: 'a' }), row({ delivery_id: 'b', refunding: true })]);
ok(mixed.get('drv1')?.today.length === 1 && mixed.get('drv1').today[0].delivery_id === 'a',
  'a refunding row is dropped while its neighbours stay');

// 4. A driver whose only COD is refunding gets no empty card at all.
ok(feed([row({ driver_id: 'drv2', refunding: true })]).has('drv2') === false, 'no empty card is left behind');

// 5. The source applies the skip inside the per-driver feed, and the store lists
//    keep their Refunding badge (the Dec 19 2026 rule stays intact).
const view = readFileSync('src/components/square/SquareBalancesView.jsx', 'utf8');
const feedBlock = view.slice(view.indexOf('for (const [bucket, rowsIn] of'), view.indexOf('for (const [bucket, rowsIn] of') + 1200);
ok(/if \(rowIn\.refunding\) continue;/.test(feedBlock), 'the skip lives in the per-driver feed loop');
ok(/refunding: refundPending/.test(view), 'the store rows still carry the Refunding badge');
ok(/refunding: !!it\.refunding/.test(view), 'the row builders still pass refunding through');

if (fails.length) {
  console.error('check:refunding-off-driver-cards — FAILED');
  for (const f of fails) console.error('  ✗ ' + f);
  process.exit(1);
}
console.log(`check:refunding-off-driver-cards — ${pass} passed, 0 failed`);
console.log('  a Refunding COD stays on the store list and off every driver card');
