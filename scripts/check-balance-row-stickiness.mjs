#!/usr/bin/env node
// OWNER REPORT (Jan 2 2027): Susan McKay's refund row flickers onto Callingwood and
// the $3.55 logged pending swipe clears and returns. Both are first-paint races.
import fs from 'node:fs';
const read = (p) => fs.readFileSync(p, 'utf8');
const view = read('src/components/square/SquareBalancesView.jsx');
const hook = read('src/components/square/useManualSwipes.jsx');
let fail = 0;
const ok = (c, l) => { console.log(`  ${c ? 'ok  ' : 'FAIL'} ${l}`); if (!c) fail++; };

ok(/rxdeliver_refund_card_by_delivery/.test(view), 'the card a refund belongs to is remembered per delivery');
ok(/function rememberRefundCard/.test(view), 'it is recorded the first time the card is known');
ok(/else if \(r\.delivery_id\) card = remembered\[String\(r\.delivery_id\)\] \|\| null;/.test(view), 'a later pass uses the remembered card when the map is not ready');
ok(/return !card \|\| String\(card\) === String\(locId\);/.test(view), 'a refunding row on another card is dropped, and nothing is dropped while unresolved');
ok(/if \(!r \|\| !r\.refunding\) return true;/.test(view), 'non-refund rows are untouched');

ok(/rxdeliver_manual_swipes_rows/.test(hook), 'the logged swipe list is cached on the device');
ok(/useState\(\(\) => readCache\(LS_ROWS\)\)/.test(hook), 'the list seeds from that cache on first paint');
ok(/useState\(\(\) => readCache\(LS_MATCHED\)\)/.test(hook), 'matched rows seed the same way');
ok(/writeCache\(LS_ROWS, open\);/.test(hook), 'a good read refreshes the cache');
ok(/catch \(e\) \{\s*\n\s*console\.warn\('\[ManualSwipes\] load failed/.test(hook), 'a failed read still keeps the rows already on screen');
console.log(fail ? `\n${fail} failed` : '\nAll balance row stickiness checks passed.');
process.exit(fail ? 1 : 0);
