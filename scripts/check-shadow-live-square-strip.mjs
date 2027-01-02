#!/usr/bin/env node
// LIVE SQUARE STRIP ON THE SHADOW PAGE (owner request Jan 2 2027): "the best page
// to look at where all the ballances will be is the Money link on the side bar and
// the overview tab".
// Square exposes no API for Square Card or loan balances, so the shadow page has
// to print what Square's own Money > Overview page said. This guard holds the
// shape of that read: the snapshot entity, the read-only strip, the capture time
// on screen, the stale warning, and the rule that the LIVE balances page never
// renders the strip.
import fs from 'node:fs';
const read = (p) => fs.readFileSync(p, 'utf8');
let fail = 0;
const ok = (c, l) => { console.log(`  ${c ? 'ok  ' : 'FAIL'} ${l}`); if (!c) fail++; };

// ── the snapshot entity ─────────────────────────────────────────────────────
const entity = JSON.parse(read('base44/entities/SquareLiveSnapshot.jsonc').replace(/^\s*\/\/.*$/gm, ''));
const props = entity.properties || {};
ok(entity.name === 'SquareLiveSnapshot', 'the entity is called SquareLiveSnapshot');
ok(props.captured_at && props.captured_at.format === 'date-time', 'every snapshot carries the time it was captured');
ok(props.source_url, 'the source page is recorded');
ok(props.cards && props.cards.type === 'array' && props.cards.items?.properties?.balance, 'cards hold a balance per location');
ok(props.cards.items?.properties?.location_name, 'each card row names its Square location');
ok(props.loans && props.loans.type === 'array' && props.loans.items?.properties?.balance, 'loans hold a balance per location');
ok(props.card_total && props.loan_total, "Square's own card and loan totals are stored");
ok(props.folders_total && props.folder_count, 'the folder total and count are stored');
ok(props.loan_paid_percent, 'the loan percent paid is stored');

// ── the strip ───────────────────────────────────────────────────────────────
const strip = read('src/components/square/SquareLiveSnapshotStrip.jsx');
ok(/base44\.entities\.SquareLiveSnapshot\.list\("-captured_at", 1\)/.test(strip), 'the strip reads the newest snapshot only');
ok(!/SquareLiveSnapshot\.(create|update|delete)/.test(strip), 'the strip never writes a snapshot');
ok(/read \{ageLabel\(minutes\)\}/.test(strip), 'the strip prints when Square was read');
ok(/minutes > 60/.test(strip), 'a read older than an hour is called stale');
ok(/Stale: Square may have moved since this read/.test(strip), 'the stale warning says Square may have moved');
ok(/Square Card/.test(strip) && /Loans/.test(strip) && /Folders/.test(strip), 'card, loan and folder figures all print');
ok(/\.map\(\(row\) =>/.test(strip), 'every location prints as its own row');
ok(/No live Square read yet/.test(strip), 'with no snapshot it says so instead of printing nothing');
ok(/balances below are the app's own calculation/i.test(strip), "and it is explicit that those numbers are the app's own");

// ── shadow only ─────────────────────────────────────────────────────────────
const shadow = read('src/pages/SquareBalancesShadow.jsx');
const live = read('src/pages/SquareBalances.jsx');
ok(/import SquareLiveSnapshotStrip from "@\/components\/square\/SquareLiveSnapshotStrip"/.test(shadow), 'the shadow page imports the strip');
const stripAt = shadow.indexOf('<SquareLiveSnapshotStrip />');
const viewAt = shadow.indexOf('<SquareBalancesView');
ok(stripAt > -1 && viewAt > -1 && stripAt < viewAt, 'the strip sits above the app-calculated view');
ok(!/SquareLiveSnapshotStrip/.test(live), 'the live Square Balances page does not render the strip');
ok(/shadowMode/.test(shadow), 'the shadow view still runs in shadow mode');

if (fail) { console.log(`\n${fail} failed`); process.exit(1); }
console.log('\nAll live-Square-strip checks passed.');
