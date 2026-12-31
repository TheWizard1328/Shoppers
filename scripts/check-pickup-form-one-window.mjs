#!/usr/bin/env node
// OWNER REQUEST (Dec 31 2026): "Why are there 2 start and end time windows for
// pickups. We should remove the top ones and move the entire bottom section to
// above the notes section."
//
// The Edit Pickup form carried the window twice: a "Delivery Start Time /
// Delivery End Time" pair above Pickup Notes, and the real Start/End pair inside
// the store/status block below it. The pair is gone and the store/status/window
// block now sits directly above the notes, once.
import fs from 'fs';
import path from 'path';

const root = process.cwd();
const form = fs.readFileSync(path.join(root, 'src/components/deliveries/DeliveryFormView.jsx'), 'utf8');
const dst = fs.readFileSync(path.join(root, 'src/components/deliveries/DeliveryStatusAndTiming.jsx'), 'utf8');

let failed = 0;
const ok = (name, cond) => {
  if (cond) console.log(`  ok  ${name}`);
  else { console.log(`  FAIL ${name}`); failed++; }
};

ok('the duplicate Delivery Start/End pair is gone from the pickup form',
  !/>Delivery Start Time</.test(form) && !/>Delivery End Time</.test(form));

ok('the pickup store/status/window block sits above the notes',
  (() => {
    const block = form.indexOf('EDIT only: the Add Pickup tab keeps its own store picker.');
    const notes = form.indexOf('>Pickup Notes<');
    return block > 0 && notes > block && notes - block < 1600;
  })());

ok('that block is the real store/status/timing component, shown in edit mode',
  /\{isPickupMode && delivery &&\s*<div[^>]*>\s*<DeliveryStatusAndTiming/.test(form));

ok('the lower column no longer renders a second one in pickup mode',
  /\/\* Pickup mode renders its store\/status\/window above the notes[\s\S]{0,160}?!isPickupMode \?/.test(form)
  && !/!\(isPickupMode && !delivery\) \?/.test(form));

ok('the form still has exactly one Pickup Notes field',
  (form.match(/>Pickup Notes</g) || []).length === 1);

ok('typing a pickup window still marks the times as chosen (add-pickup default window)',
  (dst.match(/_pickupTimesTouched: true/g) || []).length >= 2
  && /delivery_time_start: e\.target\.value, \.\.\.\(isPickupMode \? \{ _pickupTimesTouched: true \}/.test(dst));

ok('the pickup window is still editable from that one place',
  /isPickupMode \? 'Start Time' : 'Delivery Start'/.test(dst) && /isPickupMode \? 'End Time' : 'Delivery End'/.test(dst));

console.log(failed === 0 ? '\ncheck:pickup-form-one-window — all passed' : `\ncheck:pickup-form-one-window — ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
