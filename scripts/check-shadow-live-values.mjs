#!/usr/bin/env node
// OWNER SPEC (Jan 2 2027): "Instead of the new card to show the live Square apply
// those values directly to the actual card values on the Shadow balances using the
// True up path just for the shadow page. This will get us a perfect start for the
// new year." + "Next we need to keep a snap shot of the items within each of the
// store cards. IE: The recent Activity items for each store for the past 7 days but
// not going back any farther then Jan 1 2027."
import fs from 'node:fs';
const read = (p) => fs.readFileSync(p, 'utf8');
const view = read('src/components/square/SquareBalancesView.jsx');
const page = read('src/pages/SquareBalancesShadow.jsx');
const hook = read('src/components/square/useSquareLiveSnapshot.js');
const entity = read('base44/entities/SquareCardItemsSnapshot.jsonc');
let fail = 0;
const ok = (c, l) => { console.log(`  ${c ? 'ok  ' : 'FAIL'} ${l}`); if (!c) fail++; };

// ── the live read ────────────────────────────────────────────────────────────
ok(/base44\.entities\.SquareLiveSnapshot\.list\('-captured_at', 1\)/.test(hook), 'the hook reads the newest Square live read');
ok(/cardFor:\s*\(name\)/.test(hook) && /loanFor:\s*\(name\)/.test(hook), 'the read is exposed per location by name');
ok(/const findBalance = \(list, name\)/.test(hook) && /m\.includes\(n\) \|\| n\.includes\(m\)/.test(hook), "a short card name still matches Square's full store name");
ok(/if \(!enabled\) return;/.test(hook) && /if \(!enabled \|\| !snapshot\) return null;/.test(hook), 'nothing is read unless the caller asks for it');
ok(!/\.create\(|\.update\(|\.delete\(/.test(hook), 'the live read never writes');

// ── the shadow true-up on the real cards ─────────────────────────────────────
ok(/const shadowLive = useSquareLiveSnapshot\(!!shadowMode\);/.test(view), 'the live read is loaded only in shadow mode');
ok(/const perLocationSwiped = useMemo/.test(view), 'the swiped pass is a separate step from the shadow true-up');
ok(/cardEstimate: targetCents \/ 100/.test(view), "a shadow card's balance is Square's own figure");
ok(/cardBase: \(targetCents - otherTermsCents\) \/ 100/.test(view), 'the base moves so the card still adds up, exactly like a true-up');
ok(/loanRemaining: squareLoan == null \? loc\.loanRemaining/.test(view), "the loan reads Square's figure too");
ok(/level: safeBalanceLevel\(targetCents \/ 100/.test(view), 'the low-balance level is recomputed from Square\'s number');
ok(/shadowTrued: true/.test(view), 'the row is marked as a shadow true-up');
ok(/if \(shadowMode && shadowLive\) return Math\.round\(shadowLive\.foldersTotal \* 100\) \/ 100;/.test(view), 'the folder total is Square\'s figure on the shadow page');
ok(/const shadowLive = useSquareLiveSnapshot\(!!shadowMode\);[\s\S]{0,2500}?\}, \[perLocationSwiped, shadowLive\]\);/.test(view), 'the override depends only on the swiped pass and the live read');
ok(!/AppSettings\.update[\s\S]{0,200}shadowTrued/.test(view), 'a shadow true-up never writes the shared card config');

// ── the per-card items snapshot ──────────────────────────────────────────────
ok(/SquareCardItemsSnapshot\.create\(/.test(view), 'the page writes its per-card items snapshot');
ok(/Date\.parse\('2027-01-01T00:00:00-07:00'\)/.test(view), 'the window never reaches back past Jan 1 2027');
ok(/Date\.now\(\) - 7 \* 86400000/.test(view), 'the window is the last 7 days');
ok(/if \(!shadowMode \|\| !ownerCanEdit\) return;/.test(view), 'only the shadow page, and only for the owner');
ok(/itemsSnapSigRef\.current\.get\(loc\.location_id\) === signature/.test(view), 'an unchanged item list is not written again');
ok(/itemsSnapAtRef\.current && Date\.now\(\) - itemsSnapAtRef\.current < 10 \* 60 \* 1000/.test(view), 'writes are throttled to one pass per 10 minutes');
ok(/items_total: Math\.round\(items\.reduce/.test(view) && /item_count: items\.length/.test(view), 'each card snapshot carries its count and total');
ok(/"window_start"/.test(entity) && /"items"/.test(entity), 'the snapshot entity stores the window and the items');
ok(/delivery_id: String\(it\.delivery_id/.test(view) && /amount: Math\.round\(Number\(it\.amount/.test(view), 'each item keeps its delivery, patient, amount and date');

// ── the strip is gone ────────────────────────────────────────────────────────
ok(!/SquareLiveSnapshotStrip/.test(page), 'the shadow page no longer renders a separate live card');
ok(!fs.existsSync('src/components/square/SquareLiveSnapshotStrip.jsx'), 'the strip component is deleted');
ok(/SquareBalancesView currentUser=\{currentUser\} visibleLocationIds=\{null\} shadowMode/.test(page), 'the shadow page still renders the shared view in shadow mode');

console.log(fail ? `\n${fail} failed` : '\nAll shadow live-value checks passed.');
process.exit(fail ? 1 : 0);
