#!/usr/bin/env node
// OWNER REQUEST (Dec 31 2026): "align the retry and return buttons to the right
// but at the bottom of each card and then at the top right corner of each card we
// will place the driver's name and tracking number badges on the same row but at
// the top right corner fully right aligned and then beside the retry button we
// will add a phone call Button exact same button we use on the stop cards with
// the same ability for tap and hold to text with the T visible as well for texting"
import fs from 'fs';
const card = fs.readFileSync('src/components/dashboard/FailedDeliveriesDialog.jsx', 'utf8');
const call = fs.readFileSync('src/components/common/CallButtonWithText.jsx', 'utf8');
const panel = fs.readFileSync('src/components/dashboard/StatsPanel.jsx', 'utf8');
let fail = 0;
const ok = (c, m) => { if (!c) { console.error('  FAIL ' + m); fail++; } else console.log('  ok  ' + m); };

ok(/import CallButtonWithText from "@\/components\/common\/CallButtonWithText"/.test(card),
  'the card uses the stop card call button component');
const badgeRowAt = card.indexOf('ml-auto flex shrink-0 items-center justify-end');
const actionsAt0 = card.indexOf('mt-1.5 flex items-center justify-end gap-1');
ok(badgeRowAt > 0 && actionsAt0 > badgeRowAt, 'the badges own the top row and the actions own the bottom row');
ok(card.indexOf('<CallButtonWithText') > actionsAt0,
  'the call button is back in the bottom action row, not up with the badges');
ok(/justify-end gap-1">\s*\{callPhone &&\s*<CallButtonWithText/.test(card.replace(/\r/g, '')),
  'it sits immediately beside Retry');
// badges flush: the wrapper carries no gap class and no inner badge group
const badgeChunk = card.slice(badgeRowAt, badgeRowAt + 400);
ok(/^ml-auto flex shrink-0 items-center justify-end">/.test(badgeChunk),
  'the badge wrapper has no gap utility, so the badges touch');
ok(!/gap-[0-9]/.test(badgeChunk.split('{driverBadge')[0]),
  'nothing separates the driver badge from the store badge');
ok(/<CallButtonWithText[\s\S]{0,300}patient=\{callPatient\}/.test(card),
  'it gets the real patient record (that is what carries sms_primary for the T)');
ok(/const callPatient = patientById\.get\(String\(item\.patient_id \|\| ''\)\)/.test(card),
  'the patient is looked up from the patients prop by patient_id');
ok(/offlineDB\.getByIds\(offlineDB\.STORES\.PATIENTS, missing\)/.test(card),
  'a patient the panel was not handed is filled from the offline cache (no server read)');
ok(/\{callPhone &&[\s\S]{0,120}<CallButtonWithText/.test(card),
  'no phone, no button (same rule as the stop card)');

// top row: name left, driver + TR badges hard right, same row
const topRow = card.slice(card.indexOf('flex items-center justify-between gap-2'));
const topChunk = topRow.slice(0, 1600);
ok(/justify-between/.test(topChunk) && /ml-auto flex shrink-0 items-center justify-end/.test(topChunk),
  'the top row pushes the badges to the right edge');
ok(topChunk.indexOf('driverBadge(') > 0 && topChunk.indexOf('storeTrBadge(') > topChunk.indexOf('driverBadge('),
  'driver badge and tracking badge sit together on that row');
const dateRowStart = card.indexOf('mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-label');
const dateRow = card.slice(dateRowStart, card.indexOf('{item.notes &&'));
ok(dateRowStart > 0 && !/driverBadge\(/.test(dateRow) && !/storeTrBadge\(/.test(dateRow),
  'the failed-date line carries the date and COD only, no badges');

// action row is last and right aligned
const actionsAt = card.indexOf('mt-1.5 flex items-center justify-end gap-1');
ok(actionsAt > 0, 'the action row is a bottom row, right aligned');
ok(card.indexOf('planRetry(item)') > actionsAt && card.indexOf('planReturn(item)') > actionsAt,
  'Retry and Return live in that bottom row');
ok(card.indexOf('{item.notes &&') < actionsAt,
  'the buttons sit below the notes, at the bottom of the card');
ok(/mt-1\.5 flex items-center justify-end gap-1">\s*\{callPhone &&[\s\S]{0,900}planReturn/.test(card.replace(/\r/g, '')),
  'the bottom row holds the call button with Retry and Return');

// the button itself keeps tap-to-call, hold-to-text and the T
ok(/const HOLD_MS = 1500/.test(call), 'hold-to-text still fires at 1.5s');
ok(/showTextBadge = canTextOnDevice && patient\?\.sms_primary === true/.test(call),
  'the T only shows for a textable primary number on a primary mobile device');
ok(/window\.location\.href = `tel:/.test(call) && /window\.location\.href = `sms:/.test(call),
  'tap dials, hold opens the texting app');

// the dialog actually receives patients
ok(/patients=\{patients \|\| \[\]\}/.test(panel), 'StatsPanel passes patients into the panel');

if (fail) { console.error(`\ncheck:failed-card-layout — ${fail} failed`); process.exit(1); }
console.log('\ncheck:failed-card-layout — all passed');
