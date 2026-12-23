// DMR rules (owner rule, Dec 23 2026): a delivery named "DMR (StoreName)" is
// created as in_transit and never gets a store pickup created for it.
// Tests the real helper the app uses, then guards the source so a new pickup
// site cannot appear without the DMR check.
import { readFileSync } from 'node:fs';
import {
  isDmrDeliveryName,
  resolveNewDeliveryStageStatus,
  shouldCreateStorePickupForNewDelivery,
  isDmrPickupStop,
  findStoreDmrPatient,
  buildDmrReturnNotes
} from '../src/components/utils/dmrDelivery.js';

let bad = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) bad++;
  console.log(`${ok ? 'ok   ' : 'FAIL '} ${name}: ${JSON.stringify(got)}${ok ? '' : ` (want ${JSON.stringify(want)})`}`);
};

check('DMR (Callingwood) detected', isDmrDeliveryName('DMR (Callingwood)'), true);
check('DMR (Londonderry) detected', isDmrDeliveryName('DMR (Londonderry)'), true);
check('lowercase dmr detected', isDmrDeliveryName('dmr (beverly)'), true);
check('normal patient not DMR', isDmrDeliveryName('Shirley MacLeod'), false);
check('blank name not DMR', isDmrDeliveryName(''), false);

check('DMR stages in_transit', resolveNewDeliveryStageStatus({ formData: { patient_name: 'DMR (Callingwood)' } }), 'in_transit');
check('DMR from patient record stages in_transit', resolveNewDeliveryStageStatus({ formData: { patient_name: '' }, patient: { full_name: 'DMR (Hamptons)' } }), 'in_transit');
check('normal patient stages Staged', resolveNewDeliveryStageStatus({ formData: { patient_name: 'Shirley MacLeod' } }), 'Staged');
check('ISP/ISD still in_transit', resolveNewDeliveryStageStatus({ isInterStore: true, formData: { patient_name: 'X' } }), 'in_transit');
check('manual in_transit still honoured', resolveNewDeliveryStageStatus({ formData: { patient_name: 'X', status: 'in_transit' } }), 'in_transit');
check('leaked pending draft still stages Staged', resolveNewDeliveryStageStatus({ formData: { patient_name: 'X', status: 'pending' } }), 'Staged');

check('DMR gets no pickup', shouldCreateStorePickupForNewDelivery({ formData: { patient_name: 'DMR (Callingwood)' } }), false);
check('DMR patient record gets no pickup', shouldCreateStorePickupForNewDelivery({ patient: { full_name: 'DMR (Callingwood)' } }), false);
check('normal patient gets a pickup', shouldCreateStorePickupForNewDelivery({ formData: { patient_name: 'Shirley MacLeod' } }), true);

// Source guard: every buildPendingNewPickup call must sit behind the DMR check.
const src = readFileSync(new URL('../src/components/deliveries/DeliveryForm.jsx', import.meta.url), 'utf8').split('\n');
let sites = 0;
src.forEach((line, i) => {
  if (!line.includes('buildPendingNewPickup({')) return;
  sites++;
  const window = src.slice(Math.max(0, i - 4), i + 1).join('\n');
  if (!window.includes('shouldCreateStorePickupForNewDelivery')) {
    bad++;
    console.log(`FAIL  unguarded buildPendingNewPickup at DeliveryForm.jsx:${i + 1}`);
  }
});
if (sites === 0) { bad++; console.log('FAIL  no buildPendingNewPickup sites found — guard scan is stale'); }
else console.log(`ok    ${sites} pickup-creation sites are DMR-guarded`);

// ── DMR PICKUP + DMR RETURN (owner request, Dec 23 2026) ───────────────────
check('flagged patient stop is a DMR pickup', isDmrPickupStop({ dmr_pickup: true, patient_id: 'p1', status: 'in_transit' }), true);
check('unflagged stop is not', isDmrPickupStop({ patient_id: 'p1', status: 'in_transit' }), false);
check('a store pickup (no patient) is not', isDmrPickupStop({ dmr_pickup: true, status: 'in_transit' }), false);
check('a cancelled DMR pickup never prompts', isDmrPickupStop({ dmr_pickup: true, patient_id: 'p1', status: 'cancelled' }), false);

const pats = [
  { id: 'meadows', store_id: 'MD', full_name: 'DMR (Meadows)', status: 'inactive' },
  { id: 'cw', store_id: 'CW', full_name: 'DMR (Callingwood)', status: 'active' },
  { id: 'cw-person', store_id: 'CW', full_name: 'Jane Doe', status: 'active' },
  { id: 'dup-old', store_id: 'SC', full_name: 'DMR (Scona)', status: 'inactive' },
  { id: 'dup-new', store_id: 'SC', full_name: 'DMR (Scona)', status: 'active' },
];
check('inactive-only store still resolves its DMR patient', findStoreDmrPatient(pats, 'MD')?.id, 'meadows');
check('active DMR patient found', findStoreDmrPatient(pats, 'CW')?.id, 'cw');
check('an active DMR patient beats an inactive twin', findStoreDmrPatient(pats, 'SC')?.id, 'dup-new');
check('a store with no DMR patient resolves null (prompt skipped)', findStoreDmrPatient(pats, 'RC'), null);
check('never returns a normal patient', findStoreDmrPatient([{ id: 'x', store_id: 'CW', full_name: 'Jane Doe' }], 'CW'), null);
check('DMR return driver notes', buildDmrReturnNotes('Jane Doe'), 'DMR Dropoff for Jane Doe');

// Source guards: the new field must reach every layer, or it silently drops.
const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const mustContain = (label, rel, needle) => {
  const ok = read(rel).includes(needle);
  if (!ok) bad++;
  console.log(`${ok ? 'ok   ' : 'FAIL '} ${label}`);
};
mustContain('entity schema has dmr_pickup', 'base44/entities/Delivery.jsonc', '"dmr_pickup"');
mustContain('payload whitelist keeps dmr_pickup', 'src/components/utils/deliveryPayloadSanitizer.jsx', "'dmr_pickup'");
mustContain('form initial state', 'src/components/deliveries/deliveryFormInitialState.jsx', 'dmr_pickup: false');
mustContain('submit helper persists it', 'src/components/deliveries/deliverySubmitHelpers.jsx', 'dmr_pickup: !!data.dmr_pickup');
mustContain('pending update persists it', 'src/components/deliveries/persistPendingDeliveryUpdate.jsx', 'dmr_pickup: formData.dmr_pickup');
mustContain('batch save keeps it', 'src/components/deliveries/deliveryBatchSaveHelpers.jsx', 'dmr_pickup: delivery.dmr_pickup');
mustContain('edit form loads it', 'src/components/deliveries/DeliveryForm.jsx', 'dmr_pickup: delivery.dmr_pickup');
mustContain('stop card badge shows D', 'src/components/utils/SpecialSymbolsBadges.jsx', 'hasDmrPickup');
mustContain('completion flow prompts', 'src/components/common/stopCardCompletionActions.js', 'promptDmrReturn');
mustContain('return builder writes DMR notes', 'src/components/utils/returnDeliveryBuilder.jsx', 'DMR Dropoff for');
mustContain('handleCreateReturn skips failed stamps for DMR', 'src/components/dashboard/handleCreateReturn.jsx', "dmrReturn ? '[DMR Return]'");

// The checkbox must sit BETWEEN Oversized and Signature Needed (owner spec).
const form = read('src/components/deliveries/DeliveryFormView.jsx');
const iOv = form.indexOf('id="oversized"'), iDmr = form.indexOf('id="dmr_pickup"'), iSig = form.indexOf('id="signature_needed"');
const placed = iOv > 0 && iDmr > iOv && iSig > iDmr;
if (!placed) bad++;
console.log(`${placed ? 'ok   ' : 'FAIL '} DMR Pickup checkbox sits between Oversized and Signature Needed`);

console.log(bad ? `\n${bad} FAILED` : '\nall DMR rules hold');
process.exit(bad ? 1 : 0);
