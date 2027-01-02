#!/usr/bin/env node
// OWNER SPEC (Jan 2 2027): read Square when a COD is entered (pending/in transit),
// 3 min after a COD finishes, on shadow page load and Refresh Square, and as a
// backup once every 5 minutes after the last of those.
import fs from 'node:fs';
const read = (p) => fs.readFileSync(p, 'utf8');
const mod = read('src/components/square/squareLiveVerify.jsx');
const gw = read('src/components/utils/offlineMutations.jsx');
const page = read('src/pages/SquareBalancesShadow.jsx');
let fail = 0;
const ok = (c, l) => { console.log(`  ${c ? 'ok  ' : 'FAIL'} ${l}`); if (!c) fail++; };

ok(/const MIN_GAP_MS = 45 \* 1000;/.test(mod), 'reads have a 45s floor so a COD burst cannot flood the read budget');
ok(/const IDLE_MS = 5 \* 60 \* 1000;/.test(mod), 'the backup heartbeat is 5 minutes');
ok(/const FINISH_DELAY_MS = 3 \* 60 \* 1000;/.test(mod), 'the post-completion read is 3 minutes');
ok(/if \(inFlight\) return inFlight;/.test(mod), 'only one read runs at a time');
ok(/squareLedgerSync/.test(mod) && /squarePendingSwipes/.test(mod), "the read reuses the app's own Square payment pull");
ok(/carriesCod/.test(mod) && /cod_total_amount_required \?\? delivery.cod_amount/.test(mod), 'only a delivery carrying money triggers a read');
ok(/export function verifyCodEntered/.test(mod), 'trigger 1 exists: COD entered');
ok(/export function verifyCodFinished/.test(mod), 'trigger 2 exists: COD finished');
ok(/export function startSquareIdleVerify/.test(mod), 'trigger 4 exists: the idle backup');
ok(/NO card spends, NO card-to-card transfers and NO card balance/.test(mod), 'the module states that transfers and spends are dashboard-only');

ok(/import\('@\/components\/square\/squareLiveVerify'\)/.test(gw), 'the delivery gateway loads the module lazily');
ok(/\['pending', 'in_transit'\]\.includes\(String\(merged\.status/.test(gw), 'pending and in transit read Square straight away');
ok(/\['completed', 'failed'\]\.includes\(String\(merged\.status/.test(gw), 'completed and failed schedule the 3-minute read');
ok(/never waits on a Square read/.test(gw), 'the completion path is not made to wait');

ok(/requestSquareLiveVerify\(\{ reason: 'shadow-page-load' \}\)/.test(page), 'trigger 3 exists: opening the shadow page reads Square');
ok(/return startSquareIdleVerify\(currentUser\?\.id \|\| null\);/.test(page), 'the page starts the 5-minute backup and clears it on unmount');
ok(/if \(!allowed\) return;/.test(page), 'a viewer who is not allowed triggers nothing');
ok(/base44\.functions\.invoke\('squareLedgerSync'/.test(read('src/components/square/SquareBalancesView.jsx')), 'Refresh Square already runs the same pull');
console.log(fail ? `\n${fail} failed` : '\nAll Square live-verify trigger checks passed.');
process.exit(fail ? 1 : 0);

// OWNER SPEC (Jan 2 2027): "the 5 minute square account page read should only be
// done by The-Desktop(Editor) or fall back to The-Desktop(PWA) if the editor is not
// running."
ok(/export async function isSquareReadHost/.test(mod), 'the backup read has a designated host check');
ok(/name === EDITOR_HOST_DEVICE_NAME/.test(mod), 'THE-DESKTOP(Editor) owns it');
ok(/const PWA_HOST_DEVICE_NAME = 'THE-DESKTOP\(PWA\)';/.test(mod), 'THE-DESKTOP(PWA) is the named fallback');
ok(/EDITOR_SILENT_MS = 10 \* 60 \* 1000/.test(mod), 'the fallback only applies while the editor has been silent');
ok(/value = !Number\.isFinite\(seen\) \|\| Date\.now\(\) - seen > EDITOR_SILENT_MS;/.test(mod), 'a live editor keeps the PWA out of it');
ok(/if \(!allowed\) return;/.test(mod), 'no other device runs the five-minute read');
ok(/startSquareIdleVerify\(currentUser\?\.id \|\| null\)/.test(page), 'the shadow page passes the signed-in user to the gate');
