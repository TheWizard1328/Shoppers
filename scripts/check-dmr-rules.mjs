// DMR rules (owner rule, Dec 23 2026): a delivery named "DMR (StoreName)" is
// created as in_transit and never gets a store pickup created for it.
// Tests the real helper the app uses, then guards the source so a new pickup
// site cannot appear without the DMR check.
import { readFileSync } from 'node:fs';
import {
  isDmrDeliveryName,
  resolveNewDeliveryStageStatus,
  shouldCreateStorePickupForNewDelivery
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

console.log(bad ? `\n${bad} FAILED` : '\nall DMR rules hold');
process.exit(bad ? 1 : 0);
