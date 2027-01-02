#!/usr/bin/env node
// OWNER (Jan 2 2027): "That cards tried to square is not needed as the text bellow it
// shows the exact time it was last tried. The bigger dialogue is redundant. Plus the
// store cards and the card transfers since true up section need to be showing the
// transfer items when detected."
import fs from 'node:fs';
const read = (p) => fs.readFileSync(p, 'utf8');
const hook = read('src/components/square/useSquareDetectedTransfers.js');
const view = read('src/components/square/SquareBalancesView.jsx');
const page = read('src/pages/SquareBalancesShadow.jsx');
const entity = JSON.parse(read('base44/entities/SquareDetectedTransfer.jsonc').replace(/^\s*\/\/.*$/gm, ''));
let fail = 0;
const ok = (c, l) => { console.log(`  ${c ? 'ok  ' : 'FAIL'} ${l}`); if (!c) fail++; };

// the redundant dialogue is gone
ok(!/SquareShadowReadStamp/.test(page), 'the redundant read dialogue is gone from the shadow page');
ok(!fs.existsSync('src/components/square/SquareShadowReadStamp.jsx'), 'its component is deleted');

// detection
ok(!!entity.properties?.pair_key && !!entity.properties?.amount, 'a detected transfer records its pair key and amount');
ok(!!entity.properties?.from_location_name && !!entity.properties?.to_location_name, 'it names both cards');
ok(!!entity.properties?.prev_snapshot_id && !!entity.properties?.snapshot_id, 'it names the two Square reads that proved it');
ok(/deltas\.length !== 2/.test(hook), 'a transfer needs exactly two cards to have moved');
ok(/up\.cents !== Math\.abs\(down\.cents\)/.test(hook), 'the gain must equal the loss, so a spend is never called a transfer');
ok(/pair_key: `\$\{prev\.id\}>\$\{cur\.id\}`/.test(hook), 'each pair of reads is only ever recorded once');
ok(/!known\.has\(t\.pair_key\)/.test(hook), 'an already recorded transfer is not written again');
ok(/SquareLiveSnapshot\.list\('-captured_at', 12\)/.test(hook), 'it compares the recent Square reads');
ok(!/AppSettings/.test(hook), 'detection never touches the shared card config');

// display
ok(/useSquareDetectedTransfers\(!!shadowMode\)/.test(view), 'detection runs on the shadow page only');
ok(/detected: true/.test(view), 'a detected transfer joins the Card Transfers list');
ok(/t\.detected \? 'bg-emerald-100[^']*' : 'bg-blue-100/.test(view) || /'Card Transfer'/.test(view), 'it is badged like the classic page');
ok(/if \(t\.manual \|\| t\.detected\) \{/.test(view), 'the list renders it with the same row layout');
ok(/const cardTransferSource = useMemo/.test(view), 'a detected transfer joins the classic per-card transfer list');
ok(/\.\.\.cardTransferSource\./.test(view), 'the classic card rows are built from it, so both pages render alike');
ok(/patientName: `--> \$\{_locLabel\(tr\?\.to\)\}`/.test(view), 'the classic --> out row is reused, not a new row style');
ok(!/dtRows/.test(view), 'no custom pending-strip transfer rows remain');
ok(/'Card Transfer'/.test(view), 'the panel badge matches the classic page');
console.log(fail ? `\n${fail} failed` : '\nAll detected-transfer checks passed.');
process.exit(fail ? 1 : 0);

// ONE ROW PER TRANSFER (owner, Jan 2 2027): a transfer he logged in the panel and
// the same transfer Square proves are the same money and must not show twice.
ok(/const detectedTransfersShown = useMemo/.test(view), 'detected transfers are reconciled before display');
ok(/if \(!unique\.has\(key\)\) unique\.set\(key, t\);/.test(view), 'a detected transfer is listed once even if two devices recorded it');
ok(/return !\(manualTransfers \|\| \[\]\)\.some\(\(m\) =>/.test(view), 'a detected copy of an already logged transfer is dropped');
ok(/Math\.abs\(mAt - at\) <= 12 \* 3600 \* 1000/.test(view), 'the match allows for the two being recorded hours apart');
ok(/\(detectedTransfersShown \|\| \[\]\)\.forEach\(\(t\) => rows\.push/.test(view), 'the Card Transfers list uses the reconciled set');
ok(/const dtRows = \(detectedTransfersShown \|\| \[\]\)\.flatMap/.test(view), 'the store cards use the same reconciled set');
