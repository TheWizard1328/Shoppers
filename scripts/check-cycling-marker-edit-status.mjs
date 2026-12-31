#!/usr/bin/env node
// OWNER REQUEST (Dec 31 2026): "On the edit cycling marker panels I need to see
// time windows as well as the status which include in transit and completed in
// the options status."
import fs from 'fs';
const view = fs.readFileSync('src/components/deliveries/DeliveryFormView.jsx', 'utf8');
const sat = fs.readFileSync('src/components/deliveries/DeliveryStatusAndTiming.jsx', 'utf8');
let fail = 0;
const ok = (c, m) => { if (!c) { console.error('  FAIL ' + m); fail++; } else console.log('  ok  ' + m); };

// ── the EDIT cycling marker branch ────────────────────────────────────────────
const branchAt = view.indexOf('{delivery?.is_cycling_marker ?');
const afterBranch = view.indexOf('{isPickupMode && delivery &&', branchAt);
ok(branchAt > 0 && afterBranch > branchAt, 'the edit cycling marker branch is found');
const branch = view.slice(branchAt, afterBranch);

ok(/<DeliveryStatusAndTiming/.test(branch),
  'the edit cycling marker panel renders the status + timing block');
ok(/isCyclingMarker=\{true\}/.test(branch),
  'it is rendered in cycling marker mode (Cycling Status, not Delivery Status)');
ok(/delivery=\{delivery\}/.test(branch),
  'it receives the real delivery so an existing marker shows its saved times');
ok(/completionTime=\{completionTime\} setCompletionTime=\{setCompletionTime\}/.test(branch),
  'a switch to Completed can stamp the completion time');
ok(/isCompletionStatus=\{isCompletionStatus\}/.test(branch),
  'it follows the form status');

// order: Cycling Point buttons, then the status/times block, then latitude/longitude
const pointAt = branch.indexOf('Cycling Route Start');
const statusAt = branch.indexOf('<DeliveryStatusAndTiming');
const latAt = branch.indexOf('cycling_latitude');
ok(pointAt > 0 && statusAt > pointAt && latAt > statusAt,
  'the status and time windows sit between the Cycling Point buttons and the coordinates');

// the Add Cycling Marker form keeps its own block
const addAt = view.indexOf('{isCyclingMarkerMode && !delivery &&');
const addBlock = view.slice(addAt, addAt + 8000);
ok(addAt > 0 && /<DeliveryStatusAndTiming/.test(addBlock) && /isCyclingMarker=\{true\}/.test(addBlock),
  'the Add Cycling Marker form still shows the same block');

// ── the status options the owner named ───────────────────────────────────────
ok(/isCyclingMarker \?\s*<><SelectItem value="in_transit">In Transit<\/SelectItem><SelectItem value="completed">Completed<\/SelectItem><\/>/.test(sat.replace(/\r/g, '')),
  'the Cycling Status select offers exactly In Transit and Completed');
ok(/'Cycling Status'/.test(sat), 'the label reads Cycling Status for a marker');

// ── the time windows ─────────────────────────────────────────────────────────
ok(/isCyclingMarker && isActive/.test(sat), 'an active marker gets its own layout');
ok(/<Label className="text-sm font-semibold text-body">Start Time<\/Label>/.test(sat),
  'an active marker shows a Start Time field');
ok(/<Label className="text-sm font-semibold text-body">End Time<\/Label>/.test(sat),
  'an active marker shows an End Time field');
ok(/isCyclingMarker && isCompletion/.test(sat), 'a completed marker gets its own layout');
ok(/<Label className="text-sm font-semibold text-body">Completed At \*<\/Label>/.test(sat),
  'a completed marker shows Completed At');
ok(/value=\{formData\.delivery_time_start\}/.test(sat) && /value=\{formData\.delivery_time_end\}/.test(sat),
  'both time windows are bound to the delivery time fields that the save path writes');

if (fail) { console.error(`\ncheck:cycling-marker-edit-status — ${fail} failed`); process.exit(1); }
console.log('\ncheck:cycling-marker-edit-status — all passed');
