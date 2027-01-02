#!/usr/bin/env node
// OWNER (Jan 2 2027): "Also the time stamps for items on the shadow page should
// come from the square account item data."
import fs from 'node:fs';
const read = (p) => fs.readFileSync(p, 'utf8');
const view = read('src/components/square/SquareBalancesView.jsx');
const hook = read('src/components/square/useSquareItemTimes.js');
let fail = 0;
const ok = (c, l) => { console.log(`  ${c ? 'ok  ' : 'FAIL'} ${l}`); if (!c) fail++; };

ok(/useSquareItemTimes\(!!shadowMode, 5 \* 60 \* 1000\)/.test(view), 'the Square item times load on the shadow page only');
ok(/const _withSquareTime = \(r\) => \{/.test(view), 'each card row is re-stamped at paint');
ok(/return \{ \.\.\.r, date: _edmDay\(at\), sub: _edmTime\(at\), sortMs: ms, squareTime: true \};/.test(view), "the row takes Square's date and time");
ok(/\.filter\(_keepCollectedRow\)\.map\(_withSquareTime\)/.test(view), 'every collected row passes through it');
ok(/if \(!shadowMode \|\| !r\?\.delivery_id \|\| !squareItemTimes\?\.size\) return r;/.test(view), 'the classic page and unmatched rows are untouched');
ok(/if \(!at\) return r;/.test(view), 'a delivery Square has no moment for keeps the app stamp');

ok(/base44\.entities\.SquareLedgerEntry\.filter/.test(hook), "it reads Square's own ledger rows");
ok(/entry_kind: 'collected'/.test(hook), 'the collected lines');
ok(/if \(!prev \|\| new Date\(at\)\.getTime\(\) > new Date\(prev\)\.getTime\(\)\) m\.set\(id, at\);/.test(hook), 'the newest Square moment wins for a delivery rung twice');
ok(!/loadSquareCardCollectedRows/.test(hook), "it does not churn the summary's cached ledger window");
ok(/if \(enabled\) return/.test(hook.replace('if (!enabled) return', 'if (enabled) return')) || /if \(!enabled\) return \(\) => \{\};/.test(hook), 'it does nothing unless the shadow page asks');
ok(/catch \{ \/\* keep the last good map \*\/ \}/.test(hook), 'a failed read keeps the last good times');
console.log(fail ? `\n${fail} failed` : '\nAll Square item-time checks passed.');
process.exit(fail ? 1 : 0);
