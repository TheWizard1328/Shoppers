// Guard: the failed-deliveries list (owner feature, Dec 29 2026).
// Spec: last 7 days of failures with no matching retry and no matching return,
// one card per failure chain carrying the most recent date, a red F on the stats
// card's green plus when the list is non-empty, and a hold that opens the panel
// with Retry and Return per card. Access is drivers (own) and the App Owner (all).
import fs from 'node:fs';
import {
  buildFailedDeliveryList, hasMatchingRetry, hasMatchingReturn,
  addDaysKey, isRouteFinished, resolveActionDateKey, FAILED_LIST_WINDOW_DAYS,
  extractForName, displayNameFor
} from '../src/components/utils/failedDeliveryList.js';

let n = 0, bad = 0;
const ok = (c, m) => { n++; if (!c) { bad++; console.error('FAIL', m); } };
const read = (p) => fs.readFileSync(p, 'utf8');
const TODAY = '2026-12-29';

// ── 1. durable link fields exist ────────────────────────────────────────────
const schema = read('base44/entities/Delivery.jsonc');
for (const f of ['retried_at', 'retry_delivery_id', 'returned_at']) {
  ok(new RegExp(`"${f}": \\{`).test(schema), `schema declares ${f}`);
}
ok(/retried_at/.test(read('src/components/utils/deliveryPayloadSanitizer.jsx')), 'sanitizer whitelists retried_at');
ok(/returned_at/.test(read('src/components/utils/deliveryPayloadSanitizer.jsx')), 'sanitizer whitelists returned_at');
const rt = read('src/components/utils/realtimeSync.jsx');
ok(/retried_at/.test(rt) && /retry_delivery_id/.test(rt) && /returned_at/.test(rt), 'realtimeSync preserves the three link fields');

// ── 2. every retry and return stamps them ───────────────────────────────────
const start = read('src/components/common/stopCardStartActions.js');
const linkAt = start.indexOf('retried_at: new Date().toISOString()');
const codGate = start.indexOf('if ((delivery.cod_total_amount_required || 0) > 0) {');
ok(linkAt > -1, 'stop card retry stamps retried_at');
ok(linkAt > codGate, 'the retried_at stamp sits OUTSIDE the COD-only branch');
ok(/retry_delivery_id: retryDeliveryId/.test(start.slice(linkAt)), 'stop card retry stamps retry_delivery_id');
ok(/retried_at: now.toISOString\(\)/.test(read('src/components/dashboard/DispatcherRefundBanner.jsx')), 'refund-panel retry stamps retried_at');
const ret = read('src/components/dashboard/handleCreateReturn.jsx');
ok(/const _retPatch = \{ returned_at: new Date\(\).toISOString\(\) \}/.test(ret), 'handleCreateReturn stamps returned_at');
ok(/_retPatch/.test(ret) && /updateDeliveryLocal\(originalDelivery\.id, _retPatch/.test(ret), 'the return stamp is actually written');
ok(/returned_at: new Date\(\)\.toISOString\(\)/.test(read('src/components/common/stopCardReturnActions.js')), 'stop card return stamps returned_at');

// ── 3. matching reads data first, notes only as legacy fallback ─────────────
ok(hasMatchingRetry({ retried_at: 'x' }), 'retried_at means retried');
ok(hasMatchingRetry({ retry_delivery_id: 'abc' }), 'retry_delivery_id means retried');
ok(hasMatchingRetry({ cod_retried_at: 'x' }), 'legacy cod_retried_at means retried');
ok(hasMatchingRetry({ delivery_notes: 'x [Retried] Today' }), 'legacy [Retried] note means retried');
ok(!hasMatchingRetry({ delivery_notes: '[FAILED] Patient Unavailable' }), 'a plain failure is not retried');
ok(hasMatchingReturn({ returned_at: 'x' }), 'returned_at means returned');
ok(hasMatchingReturn({ cod_returned_at: 'x' }), 'legacy cod_returned_at means returned');
ok(hasMatchingReturn({ delivery_notes: '[FAILED] Refused\n[Returned] [Today]' }), 'legacy [Returned] note means returned');
ok(hasMatchingReturn({ delivery_notes: '[DMR Return] Today' }), 'legacy [DMR Return] note means returned');

// ── 4. the list itself ──────────────────────────────────────────────────────
const f = (id, day, extra = {}) => ({ id, status: 'failed', delivery_date: day, driver_id: 'drv1', driver_name: 'Robert', patient_name: 'Pat', ...extra });
const list = buildFailedDeliveryList({
  todayKey: TODAY,
  deliveries: [
    f('open-today', '2026-12-29'),
    f('open-old', '2026-12-23'),
    f('too-old', '2026-12-20'),
    f('returned', '2026-12-28', { returned_at: 'x' }),
    f('returned-legacy', '2026-12-28', { delivery_notes: '[Returned] [Today]' }),
    f('retried', '2026-12-27', { retry_delivery_id: 'r1' }),
    f('retried-legacy', '2026-12-27', { cod_retried_at: 'x' }),
    f('interstore', '2026-12-28', { _interstore_source_id: 's1' }),
    f('completed', '2026-12-28', { status: 'completed' }),
    f('other-driver', '2026-12-28', { driver_id: 'drv2' })
  ]
});
const ids = list.map((r) => r.id);
ok(ids.includes('open-today') && ids.includes('open-old'), 'unresolved failures in the window are listed');
ok(!ids.includes('too-old'), 'a failure older than the window is not listed');
ok(!ids.includes('returned') && !ids.includes('returned-legacy'), 'a returned failure leaves the list (both stamps)');
ok(!ids.includes('retried') && !ids.includes('retried-legacy'), 'a retried failure leaves the list (both stamps)');
ok(!ids.includes('interstore'), 'a store-to-store leg is not a patient failure');
ok(!ids.includes('completed'), 'only failures are listed');
ok(ids.includes('other-driver'), 'the owner sees every driver');
ok(list[0].delivery_date >= list[list.length - 1].delivery_date, 'newest failure first');
const scoped = buildFailedDeliveryList({ todayKey: TODAY, deliveries: [f('a', '2026-12-28'), f('b', '2026-12-28', { driver_id: 'drv2' })], driverId: 'drv1' });
ok(scoped.length === 1 && scoped[0].id === 'a', 'a driver sees only their own failures');
ok(FAILED_LIST_WINDOW_DAYS === 7, 'the window is 7 days');

// one card per chain: the original drops when its retry exists, and the failed
// retry becomes the single card carrying the newer date
const chain = buildFailedDeliveryList({
  todayKey: TODAY,
  deliveries: [
    f('orig', '2026-12-24', { retried_at: 'x', retry_delivery_id: 'retry1' }),
    f('retry1', '2026-12-27')
  ]
});
ok(chain.length === 1 && chain[0].id === 'retry1' && chain[0].delivery_date === '2026-12-27', 'one card per chain, carrying the most recent failure date');

// ── 5. the date rule ────────────────────────────────────────────────────────
ok(addDaysKey('2026-12-31', 1) === '2027-01-01', 'addDaysKey crosses the year');
ok(addDaysKey('2026-12-29', -7) === '2026-12-22', 'addDaysKey walks back the window');
ok(isRouteFinished([{ id: 1, status: 'completed' }, { id: 2, status: 'failed' }]), 'all terminal = finished');
ok(!isRouteFinished([{ id: 1, status: 'completed' }, { id: 2, status: 'in_transit' }]), 'an active stop = not finished');
ok(!isRouteFinished([]), 'an empty route is not a finished route');
ok(resolveActionDateKey({ selectedDateKey: '2026-12-29', driverRouteDeliveries: [{ id: 1, status: 'in_transit' }], todayKey: TODAY }) === '2026-12-29', 'an open route takes the selected date');
ok(resolveActionDateKey({ selectedDateKey: '2026-12-29', driverRouteDeliveries: [{ id: 1, status: 'completed' }], todayKey: TODAY }) === '2026-12-30', 'a finished route steps to the next date');

// ── 6. access, badge, hold, panel ───────────────────────────────────────────
const hook = read('src/components/dashboard/useFailedDeliveryList.jsx');
ok(/isDriver = roles\.includes\('driver'\) && !owner/.test(hook), 'a driver is scoped to their own list');
ok(/seesAll: owner/.test(hook), 'the App Owner sees every driver');
ok(/allowed: owner \|\| isDriver/.test(hook), 'store accounts and dispatchers get nothing');
const panel = read('src/components/dashboard/StatsPanel.jsx');
ok(/useFailedDeliveryList\(currentUser\)/.test(panel), 'StatsPanel reads the list');
ok(/absolute left-0 top-0[^`]*bg-red-600/.test(panel), 'the red F sits fully inside the top-left corner of the plus');
ok(/onPointerDown=\{startFailedHold\}/.test(panel), 'holding the plus starts the panel');
ok(/failedHoldRef\.current\.fired\) \{ failedHoldRef\.current\.fired = false; return; \} openAddDeliveryGuarded\(\)/.test(panel), 'a hold never also opens the add-delivery form');
ok(/<FailedDeliveriesDialog/.test(panel), 'the panel is mounted');
const dlg = read('src/components/dashboard/FailedDeliveriesDialog.jsx');
ok(/buildRetryDelivery\(item\.delivery/.test(dlg), 'Retry reuses the stop card retry builder');
ok(/handleCreateReturn\(/.test(dlg), 'Return reuses the real return flow');
ok(/resolveActionDateKey\(/.test(dlg), 'both actions follow the selected-date rule');
ok(/retried_at: nowIso/.test(dlg) && /retry_delivery_id: newId/.test(dlg), 'the panel retry links the original');
// OWNER DIRECTION (Dec 29 2026): a return is filed against the store's own
// "<Store> Return" patient, never against the failed delivery's patient.
ok(/resolveStoreReturnPatient\(/.test(dlg), 'the panel return opens the store Return stop');
ok(!/Patient\.get\(item\.patient_id\)/.test(dlg), 'the panel return no longer files against the failed patient');
ok(/failedPatientNameOverride/.test(dlg), 'the panel return names the real patient on a secondary-location drop');
ok(/draft\.patient_name = realPatient\.full_name/.test(dlg), 'the panel retry carries the real patient name');

// ── 6b. secondary-location resolution ──────────────────────────────────────
const secSrc = read('src/components/utils/secondaryLocationPatient.jsx');
ok(/export function secondaryLocationName/.test(secSrc), 'the resolver reads the real name off the For line');
ok(/matches\.length === 1/.test(secSrc), 'a name shared by several records at the store is refused, not guessed');
ok(/String\(p\.store_id \|\| ''\) === storeId/.test(secSrc), 'the match is limited to the delivery own store');
const hcr = read('src/components/dashboard/handleCreateReturn.jsx');
ok(/findSecondaryLocationPatientSync/.test(hcr), 'the shared return flow names the real patient too');
const rb = read('src/components/utils/returnDeliveryBuilder.jsx');
ok(/failedPatientNameOverride/.test(rb), 'the return note honours the resolved name');
const spa = read('src/components/common/stopCardReturnActions.js');
ok(/resolveStoreReturnPatient/.test(spa), 'the stop card and the panel share one return-patient resolver');

// ── 7. patient names (owner report Dec 29 2026: the first row said "Patient") ─
ok(extractForName('For Juanita Ferris\n[FAILED] Patient Unavailable') === 'Juanita Ferris', 'a "For <name>" note line is the patient name');
ok(extractForName('For: Marjorie Pylypow [Dec 23, 26]\n(RTN)') === 'Marjorie Pylypow', 'a return stop\'s "For:" line names the patient');
ok(extractForName('FOR PICKUP OF 4 PACKS BACK TO PHARMACY AND WE WILL RE-DELIVER') === '', 'a shouted pickup instruction is not a name');
ok(extractForName('') === '', 'no notes means no note name');
ok(displayNameFor({ notes: 'For Juanita Ferris' }, 'Royal Alec Hospital(CW)') === 'Juanita Ferris', 'the note name wins over a hospital pseudo patient');
ok(displayNameFor({ notes: '', patient_name: '' }, 'Ali Abrishamian') === 'Ali Abrishamian', 'a nameless row reads the patient record');
ok(displayNameFor({ notes: '', patient_name: 'Robert Smith' }, 'Ali Abrishamian') === 'Robert Smith', 'a row that already has a name keeps it');
const hookSrc = read('src/components/dashboard/useFailedDeliveryList.jsx');
ok(/getPatientNameForRefund/.test(hookSrc), 'the list resolves missing patient names through the cached lookup');
ok(/patient_label/.test(hookSrc), 'every card carries a patient label');

// ── 8. colours (owner report Dec 29 2026) ───────────────────────────────────
const dlgSrc = read('src/components/dashboard/FailedDeliveriesDialog.jsx');
ok(/getStoreColor\(store\)/.test(dlgSrc), 'the store badge uses the store colour');
ok(/getPolylineColorForDriver\(/.test(dlgSrc), 'the driver badge uses the map legend colour');
ok(!/Store className/.test(dlgSrc), 'the store badge no longer carries an icon');
ok(/item\.patient_label \|\| item\.patient_name/.test(dlgSrc), 'the card renders the resolved patient label');

// ── 9. the owner sees every driver ─────────────────────────────────────────
ok(/roles\.includes\('admin'\)/.test(hookSrc), 'an app admin counts as the owner for this list');

// ── 10. confirm panels (owner request Dec 29 2026) ──────────────────────────
// "yes I want the same retry and return confirm panels for these too."
const confirmSrc = read('src/components/dashboard/FailedDeliveryConfirmDialog.jsx');
ok(/Confirm Retry/.test(confirmSrc) && /Confirm Return/.test(confirmSrc), 'the panel offers both confirmations');
ok(/bg-blue-600/.test(confirmSrc) && /bg-green-600/.test(confirmSrc), 'button colours match the stop card panels');
ok(/Goes on:/.test(confirmSrc), 'the panel states the date the action lands on');
ok(/is finished, so it lands on the next date/.test(confirmSrc), 'a stepped date explains itself');
ok(/Existing Return Stop/.test(confirmSrc), 'a merge into an existing return stop is called out');
ok(/notesPreview/.test(confirmSrc), 'the exact notes are previewed before anything is written');
ok(!/Delivery\.create|Delivery\.update/.test(confirmSrc), 'the panel itself writes nothing');
// nothing is created on the first tap: the buttons only plan
ok(/onClick=\{\(\) => planRetry\(item\)\}/.test(dlg), 'Retry opens the panel instead of acting');
ok(/onClick=\{\(\) => planReturn\(item\)\}/.test(dlg), 'Return opens the panel instead of acting');
const planIdx = dlg.indexOf('const planRetry');
const execIdx = dlg.indexOf('const executeRetry');
ok(planIdx > -1 && execIdx > planIdx, 'plan and execute are separate steps');
ok(/onConfirm=\{\(\) => \(plan\?\.action === 'return' \? executeReturn\(\) : executeRetry\(\)\)\}/.test(dlg), 'Confirm is the only path to execution');
ok(/redeliveryNoteText\(item\.delivery, finalKey\)/.test(dlg), 'the retry preview uses the stop card note builder');
ok(/buildMergedReturnNotes\(existingReturn\.delivery_notes/.test(dlg), 'the merge preview uses the shared merge builder');
ok(/findExistingReturnDelivery\(/.test(dlg), 'the panel checks for an existing return stop before offering it');

// ── CARD LAYOUT (owner spec Dec 29 2026) ────────────────────────────────────
// "we have a lot of extra space on the left of each card, can we inline the
// Retry and return buttons on the right side. This button row will include 2
// text rows for the items on the left. Patient Name TR# / Failed Date and
// driver badge. Combine the Store badge and Tr# into a single store colored
// badge. IE: LD64 & CW25"
ok(/storeTrBadge/.test(dlgSrc), 'the card has a combined store+TR badge');
ok(!/const storeBadge = /.test(dlgSrc), 'the separate store badge is gone');
ok(/const label = abbr \? `\$\{abbr\}\$\{tr\}`/.test(dlg), 'the badge reads abbreviation + TR digits (LD64)');
ok(/tr \? `TR#\$\{tr\}`/.test(dlg), 'a delivery with no store falls back to plain TR#');
ok(/style=\{\{ background: colour, color: getContrastColor\(colour\) \}\}/.test(dlg), 'the combined badge keeps the store colour');
// OWNER REQUEST (Dec 31 2026) REPLACED the inline row: "align the retry and
// return buttons to the right but at the bottom of each card and then at the top
// right corner of each card we will place the driver's name and tracking number
// badges on the same row but at the top right corner fully right aligned and
// then beside the retry button we will add a phone call Button". So the card is
// stacked: name row with both badges hard right, the failed-date line, notes,
// then the actions hard right at the bottom led by the call button.
const row = dlgSrc.slice(dlg.indexOf('OWNER REQUEST (Dec 31 2026)'), dlg.indexOf('<FailedDeliveryConfirmDialog'));
ok(/flex items-center justify-between gap-2/.test(row), 'the name row holds the badges at the right edge');
ok(/min-w-0 flex-1 truncate text-sm font-semibold text-body/.test(row), 'the patient name takes the leftover width');
ok(/ml-auto flex shrink-0 items-center justify-end/.test(row), 'the badges are pinned right and never shrink');
ok(/ml-auto flex shrink-0 items-center justify-end gap-1/.test(row), 'the actions are pinned right, on the failed-date row');
ok(/className="h-8 bg-sky-600 px-2\.5/.test(row) && /className="h-8 bg-emerald-600 px-2\.5/.test(row), 'Retry stays blue and Return green, compact');
ok(/Failed \{dayLabel\(item\.delivery_date\)\}/.test(row), 'the failed date has its own line');
ok(/driverBadge\(item\.driver_id, item\.driver_name\)/.test(row) && /storeTrBadge\(/.test(row), 'the driver and tracking badges are both on the card');
ok(/ml-auto flex shrink-0 items-center justify-end gap-1">\s*\{callPhone &&\s*<CallButtonWithText/.test(row.replace(/\r/g, '')),
  'the stop card call button sits next to Retry on that tight row');

// ── THE FAB BADGE CARRIES THE COUNT (owner request Dec 29 2026) ─────────────
// "now change the Red F badge to a red Number badge for the number of failed
// deliveries that need retries or returns on the + FAB"
const stats = read('src/components/dashboard/StatsPanel.jsx');
ok(/\{failedList\.count > 99 \? '99\+' : failedList\.count\}/.test(stats), 'the badge renders the count, capped at 99+');
ok(!/ring-1 ring-white dark:ring-slate-900">\s*\n\s*F\s*\n/.test(stats), 'the letter F is gone');
ok(/failedList\.count > 0 &&[\s\S]{0,1400}failedList\.count/.test(stats), 'the badge is still driven by the same count the panel uses');
ok(/tabular-nums/.test(stats), 'the digits are tabular so 1 and 11 centre the same');

// ── THE CONFIRM PANEL OPENS OUTSIDE AND ON TOP (owner report Dec 29 2026) ────
// "the confirmation dialogue is opening within this dialogue. It needs to open
// outside and on top of this dialogue both the retry and return dialogues."
const confirm = read('src/components/dashboard/FailedDeliveryConfirmDialog.jsx');
ok(/import \{ createPortal \} from "react-dom"/.test(confirm), 'the confirm panel imports createPortal');
ok(/return createPortal\(/.test(confirm), 'it renders through a portal, not inline in the parent dialog');
ok(/document\.body\s*\)\s*;/.test(confirm), 'the portal target is document.body');
ok(/zIndex: 999999/.test(confirm), 'it sits above every dialog layer');
ok(/pointerEvents: 'auto'/.test(confirm), 'Radix modal pointer lock cannot swallow its clicks');
ok(/onPointerDown=\{\(e\) => e\.stopPropagation\(\)\}/.test(confirm), 'presses do not bubble into the card list behind');
ok(!/z-\[10001\]/.test(confirm), 'the old in-dialog z-index layer is gone');
// both actions share this one panel, so retry and return are both covered
ok(/const isReturn = action === 'return'/.test(confirm), 'one panel serves both Retry and Return');

// ── ONE CREATE PER RETRY (owner report Dec 29 2026) ─────────────────────────
// "i also got double additions for both the retries I just did"
const panelSrc = read('src/components/dashboard/FailedDeliveriesDialog.jsx');
const bannerSrc = read('src/components/dashboard/DispatcherRefundBanner.jsx');
const codeOnly = (src) => src.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
ok(!/base44\.entities\.Delivery\.create\(/.test(codeOnly(panelSrc)), 'the panel never creates a delivery twice (no direct entity create)');
ok(/const created = await createDeliveryLocal\(draft\)/.test(panelSrc), 'the retry is created once, through the offline-first creator');
ok(/created\?\.id \|\| created\?\.data\?\.id/.test(panelSrc), 'the link id comes from that one create');
ok(/liveOriginal\?\.retry_delivery_id/.test(panelSrc), 'a failure that already has a retry is never retried again');
ok(/const executingRef = useRef\(false\)/.test(panelSrc), 'a synchronous lock guards the confirm');
ok((panelSrc.match(/executingRef\.current = false/g) || []).length === 2, 'both actions release the lock in finally');
ok(!/base44\.entities\.Delivery\.create\(/.test(codeOnly(bannerSrc)), 'the refund banner Retry has the same single-create fix');

// ── CLOSE ON THE LAST CARD, THEN OPTIMIZE + POLYLINE (owner request) ────────
// "when the last item is retired or returned in the dialogue it closes and when
// the dialogue closes after a single retry or return was confirmed we need to
// optimize and polyline the route(s)"
ok(/const wasLastCard = \(item\) =>/.test(panelSrc), 'the panel knows when the confirmed card was the last one');
ok((panelSrc.match(/if \(wasLastCard\(item\)\) closePanel\(\);/g) || []).length === 2, 'retry and return both close the panel on the last card');
ok(/const closePanel = \(\) => \{\s*flushRouteWork\(\);\s*onClose\?\.\(\);/.test(panelSrc), 'every close path flushes the queued route work');
ok(/onOpenChange=\{\(v\) => \{ if \(!v\) closePanel\(\); \}\}/.test(panelSrc), 'closing the panel by hand flushes it too');
ok(/queueRouteWork\(driverId, finalKey, item\.driver_name\)/.test(panelSrc), 'a confirmed retry records the route it landed on');
ok(/source: 'failed_delivery_retry'/.test(panelSrc), 'the pass runs through the shared coordinator, which also repolylines');
ok(/currentLocation: isToday \? await readDriverLocation\(job\.driverId\) : null/.test(panelSrc), 'a future route never takes the live fix');
ok(/includePendingPolylines: !isToday/.test(panelSrc), 'a retry onto another day polylines its pending stops too');
ok(/performRouteOptimization\(\{/.test(panelSrc), 'the route is optimized');
// a Return must not be queued a second time: handleCreateReturn already optimized it
ok(/Nothing queued: handleCreateReturn already optimized/.test(panelSrc), 'a Return is not optimized twice');

// ── THE RETRY IS FILED UNDER THE REAL PATIENT (owner report Dec 29 2026) ────
// "Juanita Ferris was not created as her actual patient delivery instead it
// recreated the Royal Alec Hospital(CW) stop."
ok(/if \(realPatient\?\.id\) draft\.patient_id = realPatient\.id;/.test(panelSrc), 'the retry takes the resolved patient record id');
ok(/draft\.patient_id = realPatient\.id;\s*\n\s*if \(realPatient\?\.full_name\)/.test(panelSrc), 'the id is set beside the name, not instead of it');
ok(!/The stop keeps its own location \(a patient stop's coordinates come from/.test(panelSrc), 'the superseded name-only rule is gone from the retry');
const resolverSrc = read('src/components/utils/secondaryLocationPatient.jsx');
ok(/draft\.patient_id|SUPERSEDED \(owner direction Dec 29 2026\)/.test(resolverSrc), 'the resolver documents the corrected rule');

// ── THE FAILED STOP'S OWN NOTE (owner request Dec 29 2026) ──────────────────
// "the only thing missing on the Retry and Return confirmations are the added
// notes to the original failed deliveries, '[Retried] [date]' ... we will always
// use the actual date unless the retry or returns are confirmed for the same day
// then we will still use the '[Retried] Today' format we already use."
const helpersSrc = read('src/components/common/stopCardActionHelpers.jsx');
ok(/function _stampDayWord\(targetDateKey\)/.test(helpersSrc), 'one day-word rule serves both stamps');
ok(/return target === _localKey\(0\) \? 'Today' : _shortDate\(target\);/.test(helpersSrc), 'Today only when the action lands today, the real date otherwise');
ok(/export function retriedStampText\(failedDateKey, targetDateKey = null\) \{\s*return `\[Retried\] \$\{_stampDayWord\(targetDateKey\)\}`;/.test(helpersSrc), 'the Retry stamp reads [Retried] + that day word');
ok(/export function returnedStampSuffix\(failedDateKey, targetDateKey = null\) \{[^}]*return target === _localKey\(0\) \? '\[Today\]' : `\[\$\{_shortDate\(target\)\}\]`;/.test(helpersSrc), 'the Return stamp keys off today, not off the failed date');
ok(!/'Tomorrow'|Later Today/.test(codeOnly(helpersSrc)), 'no relative "Tomorrow"/"Later Today" wording survives');
ok(/export function returnedStampText\(failedDateKey, targetDateKey = null\) \{\s*return `\[Returned\] \$\{returnedStampSuffix\(failedDateKey, targetDateKey\)\}`;/.test(helpersSrc), 'the Return preview and the Return write are one function');

ok(/failedNotePreview: retriedStampText\(item\.delivery\?\.delivery_date, finalKey\)/.test(panelSrc), 'the Retry plan carries the failed stop note');
ok(/failedNotePreview: returnedStampText\(item\.delivery\?\.delivery_date, targetKey\)/.test(panelSrc), 'the Return plan carries the failed stop note');
ok(/const retriedLine = retriedStampText\(item\.delivery\?\.delivery_date, finalKey\)/.test(panelSrc), 'the Retry writes that note on the failed original');
ok(/\.\.\.\(patchedNotes !== liveNotes \? \{ delivery_notes: patchedNotes \} : \{\}\)/.test(panelSrc), 'the note rides in the same patch as the retry stamp');
const confirmSrc2 = read('src/components/dashboard/FailedDeliveryConfirmDialog.jsx');
ok(/failedNotePreview/.test(confirmSrc2), 'the confirmation panel shows it');
ok(/Failed delivery notes get:/.test(confirmSrc2), 'labelled as the failed delivery notes');

// LIVE BADGE UPDATES (owner report Dec 30 2026): the retry/return badge on the
// plus FAB must count a failure as it happens, not after a restart.
const liveHook = fs.readFileSync('src/components/dashboard/useFailedDeliveryList.jsx','utf8');
const failPath = fs.readFileSync('src/components/common/stopCardCompletionActions.js','utf8');
ok('the count hook listens for deliveriesUpdated', /window\.addEventListener\("deliveriesUpdated", onDeliveries\)/.test(liveHook));
ok('the count hook listens for realtime delivery changes', /window\.addEventListener\("realtimeUpdate_Delivery", onRealtime\)/.test(liveHook));
ok('the count hook re-checks on focus and visibility', /window\.addEventListener\("focus", onVisible\)/.test(liveHook) && /document\.addEventListener\("visibilitychange", onVisible\)/.test(liveHook));
ok('the count hook has a 60s backstop', /setInterval\(\(\) => bump\(false\), 60000\)/.test(liveHook));
ok('an event-driven refresh forces a fresh read past the 5-minute cache', /getRefundInputs\(\{ force: forceNextRef\.current \}\)/.test(liveHook));
ok('a burst of writes is debounced to one read', /setTimeout\(\(\) => \{ timer = null; bump\(force\); \}, 1200\)/.test(liveHook));
ok('a failure drops the shared refund reader', /invalidateRefundBannerReads\?\.\(\)/.test(failPath) && /status \|\| ''\)\.toLowerCase\(\) === 'failed'/.test(failPath));

console.log(`${n - bad}/${n} assertions pass`);
process.exit(bad ? 1 : 0);
