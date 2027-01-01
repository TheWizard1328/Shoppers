#!/usr/bin/env node
// OWNER REQUEST (Jan 1 2027): "the forward button also adds a note to the current
// payroll period notes for the driver, 'Forwarded to next pay: $[Unpaid Amount]'.
// And use this line to make sure that the Forward button no longer shows for the
// selected pay period with that note. Also if the following pay period has
// finished and there is still an amount unpaid from the previous pay period then
// the Unpaid section for a driver should start showing even if the paid amount =0."
import fs from 'node:fs';
const read = (p) => fs.readFileSync(p, 'utf8');
const note = read('src/components/payroll/forwardPayrollNote.js');
const card = read('src/components/payroll/PayrollSummaryCard.jsx');
const mobile = read('src/components/payroll/PayrollMobileCard.jsx');
let fail = 0;
const ok = (c, l) => { console.log(`  ${c ? 'ok  ' : 'FAIL'} ${l}`); if (!c) fail++; };

// ── the note itself ──────────────────────────────────────────────────────────
ok(/export const FORWARDED_TO_NEXT_PAY_LABEL = 'Forwarded to next pay';/.test(note), 'the label is exactly "Forwarded to next pay"');
// OWNER REQUEST (Jan 1 2027): "now when the forward button is clicked I need the
// Still owed line in the driver notes replaced with the Forwarded to next pay line."
ok(/import \{ STILL_OWED_MATCH_RX, OVER_PAID_MATCH_RX \} from '\.\/stillOwedNote';/.test(note), 'the owed wordings come from the one Still Owed definition');
ok(/const isOwedOrOverLine = \(line\) =>/.test(note), 'either owed line is recognised');
ok(/const slot = lines\.findIndex\(\(l\) => isForward\(l\) \|\| isOwedOrOverLine\(l\)\);/.test(note), 'the forward line takes the owed line\'s slot');
ok(/const kept = lines\.filter\(\(l\) => !isForward\(l\) && !isOwedOrOverLine\(l\)\);/.test(note), 'the owed line is removed, not left beside it');
ok(/return \{ notes: next, changed: next !== current \};/.test(note), 'writing the same amount twice changes nothing');
ok(/export const hasForwardedToNextLine = \(notes\) =>/.test(note), 'the line can be read back off a record');
ok(/LEGACY_CARRIED_LABEL = 'Unpaid from last pay'/.test(note), 'the older wording on live records is recognised');
ok(/export const hasAnyCarryLine = \(notes\) => \{\s*\n\s*if \(hasRolloverLine\(notes\)\) return true;/.test(note), 'any carry wording counts for the duplicate guard');
ok(/FORWARDED_TO_NEXT_PAY_LABEL\]/.test(note), 'clearing the rollover also clears this line');

// ── the button ───────────────────────────────────────────────────────────────
ok(/await markForwardedOnThisCycle\(driverId, amount, currentRecord\);/.test(card), 'Forward writes the note on the selected cycle');
ok(/const markForwardedOnThisCycle = async \(driverId, amount, currentRecord\) =>/.test(card), 'one helper owns that write');
ok(/applyForwardedToNextPayToNotes\(rec\.driver_notes, rounded\)\.notes/.test(card), 'it uses the shared wording');
ok(/if \(thisCycle && hasForwardedToNextLine\(thisCycle\.driver_notes\)\) return true;/.test(card), 'the selected cycle\'s own note hides the Forward button');
ok(/if \(existingNext && hasAnyCarryLine\(existingNext\.driver_notes\)\)/.test(card), 'a tap cannot carry the same variance twice, whatever wording the next cycle holds');
ok(/await updatePayrollLocal\(rec\.id, \{ driver_notes: nextNotes \}\)/.test(card), 'the note write is offline-first like every payroll write');
ok(/const nextRecords = \(payrollRecords \|\| \[\]\)\.map\(\(r\) => \(r && r\.id === rec\.id \? patched : r\)\);/.test(card), 'local state changes so the pill hides at once');

// ── the unpaid section on a closed, unpaid cycle ─────────────────────────────
ok(/const cycleHasEnded = !!periodEndStr && periodEndStr < payrollTodayKey;/.test(card), 'the selected cycle has ended');
ok(/const nextCycleHasEnded = !!nextCycleEnd && nextCycleEnd < payrollTodayKey;/.test(card), 'the FOLLOWING cycle has ended too');
ok(/const showZeroPaidArrears = cycleHasEnded && nextCycleHasEnded;/.test(card), 'that pair is the zero-paid arrears gate');
ok(/const zeroPaidArrears = paidFieldValue === 0 && cardNet > 0\.005 && showZeroPaidArrears;/.test(card), 'the desktop Underpaid row prints at zero paid');
ok(/const canForwardNow = paidNow < owedNow - 0\.005 &&\s*\n\s*\(paidNow > 0 \|\| \(paidNow === 0 && owedNow > 0\.005 && showZeroPaidArrears\)\);/.test(card), 'the desktop Forward pill prints at zero paid');
ok(/showZeroPaidArrears=\{showZeroPaidArrears\}/.test(card), 'the mobile card is told the same thing');
// OWNER (Jan 1 2027, follow-up): "along with that last fix was supposed to be the
// Forward button to be visible too for a $0 paid driver too." The confirmed-status
// gate was still hiding the pill on a closed cycle nobody had confirmed.
ok(/const forwardOnClosedCycle = showZeroPaidArrears && \(isAdmin \|\| selectedDriverId === currentUser\?\.id\);/.test(card), 'a closed cycle offers the Forward overlay without the status gate');
ok(/secondChildren=\{canEditPaid \|\| forwardOnClosedCycle \?/.test(card), 'the desktop overlay opens for that case too');
ok(/if \(!driverHasConfirmed && !showZeroPaidArrears\) return null;/.test(card), 'the desktop pill prints on a closed cycle without the confirmed status');
ok(/\(driverHasConfirmed \|\| zeroPaidArrears\) && variance < -0\.005/.test(mobile), 'the mobile pill prints on a closed cycle without the confirmed status');
// The pill also needs a record id, and the card used to get one from a single
// network filter — a refused read left the id null and hid the pill.
ok(/payrollRecord: pagePayrollRecord = null/.test(mobile), 'the mobile card reads the record the page already passes');
ok(/applyRecord\(pagePayrollRecord\);\s*\n\s*return;/.test(mobile), 'that record is applied with no request');
ok(/if \(pagePayrollRecord && dayOnly\(pagePayrollRecord\.pay_period_start\)/.test(mobile), 'the server is only asked when the page has no record');
ok(/lastAppliedPaidRef/.test(mobile), 'a refresh cannot wipe an amount being typed in Paid');
ok(/showZeroPaidArrears = false,/.test(mobile), 'the mobile card takes the flag');
ok(/const zeroPaidArrears = !paidNow && showZeroPaidArrears && periodNet > 0\.005;/.test(mobile), 'the mobile Underpaid line prints at zero paid');

// ── a forwarded cycle is settled: Paid locked, + and check gone ──────────────
// OWNER (Jan 1 2027): "when forwarded the + and Check buttons should be hidden too
// and the Paid field locked from being edited."
ok(/const forwardedForCard = isVarianceForwardedFor\(driverKey\);/.test(card), 'the card knows it was forwarded (same predicate as the pill)');
ok(/\{\(canEditPaid \|\| forwardedForCard\) &&\s*\n\s*<tr className="text-label" data-period-paid-row="true">/.test(card), 'the Paid row stays visible so the amount can still be read');
ok(/const paidAtNet = Number\(cardNet\) > 0\.005 && paidMatchesNet\(paidValue, cardNet\);/.test(card), 'the desktop box knows when Paid has reached Net');
ok(/const paidLocked = \(forwardedForCard \|\| paidAtNet\) && !paidIsFocused;/.test(card), 'forwarded or paid in full locks it, never mid-keystroke');
ok(/disabled=\{paidLocked\}/.test(card), 'the desktop Paid box is locked');
ok(/\{canEditPaid && !forwardedForCard \?/.test(card), 'the desktop + and green check are hidden');
ok(/const paidAtNet = periodNet > 0\.005 && paidMatchesNet\(Number\.parseFloat\(paidDraft \|\| '0'\) \|\| 0, periodNet\);/.test(mobile), 'the phone box knows when Paid has reached Net');
ok(/const paidFieldLocked = \(isVarianceForwarded \|\| paidAtNet\) && !paidFocused;/.test(mobile), 'forwarded or paid in full locks it, never mid-keystroke');
ok(/disabled=\{paidFieldLocked\}/.test(mobile), 'the mobile Paid box is locked');
ok(/driverHasConfirmed && !isVarianceForwarded && !paidMatchesNet/.test(mobile), 'the mobile + is hidden');
ok(/driverHasConfirmed && !isVarianceForwarded && paidIsShort/.test(mobile), 'the mobile green check is hidden');

console.log(`\ncheck:payroll-forward-note — ${fail ? `${fail} failed` : 'all passed'}`);
process.exit(fail ? 1 : 0);
