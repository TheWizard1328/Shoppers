#!/usr/bin/env node
// OWNER REQUEST (Dec 30 2026): "when a return delivery is deleted ... update the
// patients failed delivery ... have that failed deliveries notes have the return
// tag removed so that the buttons become active again for retry and return and
// also the retry return badge updates on the stats card as well."
// OWNER'S KEY: "the name of a patient plus the date of the original failed
// delivery along with a store ... with all three of these we can precisely find
// the exact failed delivery ... if there are multiple names in the notes then we
// would undo the return for all those patients."
import fs from 'node:fs';
import {
  parseReturnedPatients, returnPlacedDayKey, stripReturnTag, isPatientReturn,
  isMarkedReturned, selectFailedOriginals,
} from '../src/components/utils/returnNoteParsing.js';

let pass = 0; const fails = [];
const ok = (n, c) => { c ? pass++ : fails.push(n); };

// ── 1. the return's notes are the key ───────────────────────────────────────
{
  const p = parseReturnedPatients('For: Andriana Faria [Dec 30, 26]\n(RTN)');
  ok('a For: line gives name + the failure date',
    p.length === 1 && p[0].name === 'Andriana Faria' && p[0].failedDate === '2026-12-30');
  const m = parseReturnedPatients('For: Lisa Kunce [Dec 8, 26]\nAnd: Bob Smith [Dec 09, 26]\n(RTN)');
  ok('a merged And: line carries its own date',
    m.length === 2 && m[1].name === 'Bob Smith' && m[1].failedDate === '2026-12-09');
  ok('a dateless And: line is ignored, never guessed',
    parseReturnedPatients('For: Lisa Kunce [Dec 8, 26]\nAnd: Lisa Kunce\n(RTN)').length === 1);
  ok('(RTN) and DMR lines never become patients',
    parseReturnedPatients('(RTN)').length === 0 && parseReturnedPatients('DMR Dropoff for Shirley Mayes').length === 0);
  ok('a patient return is recognised, a DMR return is not',
    isPatientReturn({ delivery_notes: 'For: X [Dec 30, 26]\n(RTN)' }) === true
    && isPatientReturn({ delivery_notes: 'DMR Dropoff for Y' }) === false
    && isPatientReturn({ delivery_notes: '[FAILED] Patient Unavailable' }) === false);
}

// ── 2. only the app's own tag comes off ─────────────────────────────────────
{
  ok('the app tag line is removed and the driver text survives',
    stripReturnTag('NEEDS SIGNATURE\n[FAILED] Patient Unavailable\n[Returned] [Today]') === 'NEEDS SIGNATURE\n[FAILED] Patient Unavailable');
  ok('a dated tag is removed too',
    stripReturnTag('[FAILED] Patient Unavailable\n[Returned] [Dec 29, 26]') === '[FAILED] Patient Unavailable');
  ok('a DMR tag is removed', stripReturnTag('[FAILED] Refused\n[DMR Return] [Today]') === '[FAILED] Refused');
  ok('a note that merely MENTIONS returning is untouched',
    stripReturnTag('Patient said to return the cooler tomorrow') === 'Patient said to return the cooler tomorrow');
  // Owner's own description (Dec 30 2026): the failed row reads "[FAILED] <reason>"
  // then "redelivery or return and a date". The reason line and the RETRY markers
  // must survive; only the return marker comes off.
  ok('the older "[Returned] From Yesterday" wording is removed too',
    stripReturnTag('[FAILED] Patient Unavailable\n[Returned] From Yesterday') === '[FAILED] Patient Unavailable');
  ok('the failed reason line always survives',
    stripReturnTag('[FAILED] Refused by Patient\n[Returned] [Today]') === '[FAILED] Refused by Patient');
  ok('[Retried] and [Redelivery] are retry markers and are never stripped',
    stripReturnTag('[FAILED] X\n[Retried] Dec 30, 26\n[Redelivery] From Today') === '[FAILED] X\n[Retried] Dec 30, 26\n[Redelivery] From Today');
  ok('no notes at all is safe', stripReturnTag('') === '' && stripReturnTag(null) === '');
}

// ── 3. the third part of the key: the day the return was placed ─────────────
{
  ok('a stamp wins over the note tag',
    returnPlacedDayKey({ returned_at: '2026-12-29T18:04:00.000Z', delivery_notes: '[Returned] [Today]' }) === '2026-12-29');
  ok('a "Today" tag is recognised as a wildcard',
    returnPlacedDayKey({ delivery_notes: '[FAILED] Patient Unavailable\n[Returned] [Today]' }) === 'TODAY');
  ok('a dated tag parses',
    returnPlacedDayKey({ delivery_notes: '[FAILED] X\n[Returned] [Dec 29, 26]' }) === '2026-12-29');
  ok('a failure with no return marker has no placed day',
    returnPlacedDayKey({ delivery_notes: '[FAILED] Patient Unavailable' }) === null);
  ok('marked-returned reads the stamp or the tag',
    isMarkedReturned({ returned_at: 'x' }) && isMarkedReturned({ delivery_notes: '[Returned] [Today]' })
    && !isMarkedReturned({ delivery_notes: '[FAILED] X' }));
}

// ── 4. ROBERT'S REAL RETURNS (live rows, Dec 30 2026) ───────────────────────
const S = '685cd33055969a07cb634fe6';
{
  // Elizabeth Stephens + Elizabeth Hickford: two patients returned from the SAME
  // store for the SAME failure date, one placed Dec 28, one Dec 29.
  const failsAtStore = [
    { id: 'f1', status: 'failed', store_id: S, delivery_date: '2026-12-28', returned_at: '2026-12-29T19:11:00Z', delivery_notes: '[FAILED] Patient Unavailable' },
    { id: 'f2', status: 'failed', store_id: S, delivery_date: '2026-12-28', returned_at: '2026-12-28T20:02:00Z', delivery_notes: '[FAILED] Patient Unavailable' },
    { id: 'f3', status: 'failed', store_id: S, delivery_date: '2026-12-28', returned_at: null, delivery_notes: '[FAILED] Patient Unavailable' },
  ];
  const stephens = selectFailedOriginals(failsAtStore, { patientName: 'Elizabeth Stephens', placedDay: '2026-12-29' });
  ok('the Dec 29 return re-opens only the Dec 29 failure', stephens.length === 1 && stephens[0].id === 'f1');
  const hickford = selectFailedOriginals(failsAtStore, { patientName: 'Elizabeth Hickford', placedDay: '2026-12-28' });
  ok('the Dec 28 return re-opens only the Dec 28 failure', hickford.length === 1 && hickford[0].id === 'f2');
  ok('a failure with no return marker is never re-opened',
    selectFailedOriginals(failsAtStore, { patientName: 'Nobody', placedDay: '2026-12-28' }).every((r) => r.id !== 'f3'));
}
{
  // Andriana Faria: failed and returned the same day, tag written as "Today".
  const rows = [{ id: 'a1', status: 'failed', delivery_date: '2026-12-30', delivery_notes: '[FAILED] Patient Unavailable\n[Returned] [Today]' }];
  const sel = selectFailedOriginals(rows, { patientName: 'Andriana Faria', placedDay: '2026-12-30' });
  ok('a same-day "Today" return still resolves', sel.length === 1 && sel[0].id === 'a1');
}
{
  // Two genuine patients returned together: both must come back (owner rule).
  const rows = [
    { id: 'm1', status: 'failed', delivery_date: '2026-12-08', returned_at: '2026-12-08T21:00:00Z', delivery_notes: '[FAILED] X' },
    { id: 'm2', status: 'failed', delivery_date: '2026-12-08', returned_at: '2026-12-08T21:00:00Z', delivery_notes: '[FAILED] Y' },
  ];
  ok('an ambiguous pair re-opens both, never one at random',
    selectFailedOriginals(rows, { patientName: 'Lisa Kunce', placedDay: '2026-12-08' }).length === 2);
  const named = rows.map((r) => ({ ...r, delivery_notes: r.id === 'm2' ? 'For: Lisa Kunce\n[FAILED] Y' : '[FAILED] X' }));
  ok('the name breaks the tie when it can', selectFailedOriginals(named, { patientName: 'Lisa Kunce', placedDay: '2026-12-08' }).length === 1);
}
{
  // A retried failure stays hidden by its own retry, and the deleted return is
  // never matched against itself.
  const rows = [
    { id: 'r1', status: 'failed', delivery_date: '2026-12-20', returned_at: '2026-12-20T19:00:00Z', delivery_notes: '[FAILED] X' },
  ];
  ok('the deleted return never re-opens itself',
    selectFailedOriginals([...rows, { ...rows[0], id: 'RET' }], { patientName: 'X', placedDay: '2026-12-20', excludeId: 'RET' }).every((r) => r.id !== 'RET'));
  // A legacy "[Returned] From Yesterday" row has no parseable placed day: it must
  // still come back when it is the only thing at that store and failure date.
  const legacy = [{ id: 'l1', status: 'failed', delivery_date: '2026-12-26', delivery_notes: '[FAILED] X\n[Returned] From Yesterday' }];
  ok('a legacy return marker still re-opens', selectFailedOriginals(legacy, { patientName: 'Anyone', placedDay: '2026-12-30' }).length === 1);
  const legacyTwo = [...legacy, { id: 'l2', status: 'failed', delivery_date: '2026-12-26', delivery_notes: '[FAILED] Y\n[Returned] From Yesterday' }];
  ok('two legacy rows are never guessed', selectFailedOriginals(legacyTwo, { patientName: 'Nobody', placedDay: '2026-12-30' }).length === 0);
  ok('the name resolves one of two legacy rows',
    selectFailedOriginals(legacyTwo.map((r) => ({ ...r, delivery_notes: r.delivery_notes + (r.id === 'l2' ? '\nFor: Lisa Kunce' : '') })), { patientName: 'Lisa Kunce', placedDay: '2026-12-30' }).length === 1);
  ok('a completed or cancelled row is never touched',
    selectFailedOriginals([{ id: 'c1', status: 'completed', returned_at: '2026-12-20T19:00:00Z' }], { patientName: 'X', placedDay: '2026-12-20' }).length === 0);
}

// ── 5. the write path and all three delete routes are wired ────────────────
const helper = fs.readFileSync('src/components/utils/returnReopenOnDelete.js', 'utf8');
ok('re-opening clears returned_at', /patch = \{ returned_at: '' \}/.test(helper));
ok('re-opening clears the COD audit stamp too', /if \(target\.cod_returned_at\) patch\.cod_returned_at = ''/.test(helper));
ok('re-opening strips only the tag line', /stripReturnTag\(target\.delivery_notes\)/.test(helper));
ok('the write goes through updateDeliveryLocal', /updateDeliveryLocal\(target\.id, patch\)/.test(helper));
ok('the shared failed-list reader is dropped', /invalidateRefundBannerReads/.test(helper));
ok('the badge recounts off the deliveriesUpdated event', /triggeredBy: 'return_deleted'/.test(helper));
for (const [label, file, needle] of [
  ['Deliveries page delete', 'src/components/deliveries/deleteDeliveryWithPolylineRefresh.jsx', 'reopenFailedOriginalsForReturn(deletedDelivery)'],
  ['stop card delete', 'src/pages/Dashboard.jsx', 'reopenFailedOriginalsForReturn(targetDelivery)'],
  ['bulk delete', 'src/components/dashboard/DashboardBulkEditControls.jsx', 'reopenFailedOriginalsForReturn(delivery)'],
]) {
  ok(label + ' hands the failures back', fs.readFileSync(file, 'utf8').includes(needle));
}
const builder = fs.readFileSync('src/components/utils/returnDeliveryBuilder.jsx', 'utf8');
ok('a merged And: line now carries its own date', /const andLine = `And: \$\{name\}\$\{returnDateTag\(failedDateKey\)\}`/.test(builder));
ok('an older dateless And: line is still not duplicated',
  /\/\^\\s\*And:\/i\.test\(l\) && String\(l\)\.toLowerCase\(\)\.includes\(name\.toLowerCase\(\)\)/.test(builder));
ok('both merge callers pass the failure date',
  /buildMergedReturnNotes\(existingReturn\.delivery_notes, failedPatientName, originalDelivery\?\.delivery_date\)/.test(fs.readFileSync('src/components/dashboard/handleCreateReturn.jsx', 'utf8'))
  && /buildMergedReturnNotes\(existingReturn\.delivery_notes, failedName, item\.delivery\?\.delivery_date\)/.test(fs.readFileSync('src/components/dashboard/FailedDeliveriesDialog.jsx', 'utf8')));

console.log(`${pass}/${pass + fails.length} assertions pass`);
if (fails.length) { console.log('FAILED:'); fails.forEach((f) => console.log(' -', f)); }
process.exit(fails.length ? 1 : 0);
