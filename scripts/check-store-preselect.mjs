#!/usr/bin/env node
// OWNER REPORT (Dec 23 2026): "we are losing the auto store name pick again when the
// Add New Patient form opens from the Add To Route form." It has now been reported three
// times, each time from a different angle (Dec 8: no fix at all; Dec 11: the forced-open
// dropdown over an auto-set store; Dec 23: the fix landed after the dialog had mounted).
// This guard reads the real source files and fails if any link in the chain goes missing:
// the parent must resolve a store, it must hand it to the dialog as a LIVE prop, and the
// dialog must adopt it only while the field is blank and untouched by hand.
import fs from 'node:fs';

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const fail = [];
const ok = [];
const check = (name, cond, why) => (cond ? ok.push(name) : fail.push(`${name} — ${why}`));

const patientForm = read('src/components/patients/PatientForm.jsx');
const deliveryForm = read('src/components/deliveries/DeliveryForm.jsx');
const dialogs = read('src/components/dashboard/DashboardDialogs.jsx');
const dashboard = read('src/pages/Dashboard.jsx');
const dashView = read('src/components/dashboard/DashboardView.jsx');

// 1. The dialog takes a live store prop.
check('PatientForm accepts a defaultStoreId prop', /defaultStoreId = null/.test(patientForm),
  'the dialog can no longer receive the store Add to Route resolved');

// 2. It adopts a late resolution, and only under the right conditions.
check('PatientForm adopts a late store', /useEffect\(\(\) => \{\s*if \(!defaultStoreId\) return;/.test(patientForm),
  'a store that resolves after the dialog opened is dropped again');
check('adoption never overwrites an existing store', /prev\.store_id \|\| storeManuallyPickedRef\.current/.test(patientForm),
  'the adoption could replace a store that is already set');
check('adoption is skipped for an existing patient', /if \(!isNewPatientRecord\) return;/.test(patientForm),
  'editing a saved patient would be overwritten');
check('adoption is skipped for a transfer', /duplicateMode === 'transfer'\) return;/.test(patientForm),
  'a cross-store transfer must force the pick and would be silently filled');
check('a manual store pick is recorded', (patientForm.match(/storeManuallyPickedRef\.current = true;/g) || []).length === 2,
  'both the desktop and mobile Store dropdowns must record a manual pick');
check('the blank-store dropdown still opens when nothing resolved',
  /!patient && !formData\.store_id && !autoStoreIdRef\.current/.test(patientForm),
  'a genuinely unresolved store must still ask for a manual pick');

// 3. The parent resolves a store from more than a GPS fix.
check('DeliveryForm falls back to the earliest uncompleted pickup',
  /const pickups = active/.test(deliveryForm) && /isPickupRecord\(d\) && d\.store_id && forDate\(d\)/.test(deliveryForm),
  'a stale local route copy with no next-delivery flag resolves nothing again');
check('DeliveryForm prefers the form store and the picked patient',
  /const defaultStoreId = formData\?\.store_id\s*\|\| selectedPatient\?\.store_id\s*\|\| nextPickupStoreId\s*\|\| nearestStoreId/.test(deliveryForm),
  'the store the form is already showing no longer wins');
check('DeliveryForm reports the store upward', /onDefaultStoreChange\?\.\(defaultStoreId \|\| null\)/.test(deliveryForm),
  'the dialog never learns the store the parent resolved');

// 4. Every link of the prop chain is present.
check('DashboardDialogs passes onDefaultStoreChange to DeliveryForm',
  /onDefaultStoreChange=\{handleDeliveryDefaultStoreChange\}/.test(dialogs), 'chain broken at DashboardDialogs');
check('DashboardDialogs passes defaultStoreId to PatientForm',
  /<PatientForm[^>]*defaultStoreId=\{newPatientDefaultStoreId\}/.test(dialogs), 'chain broken at the PatientForm call');
check('Dashboard holds the resolved store', /const \[newPatientDefaultStoreId, setNewPatientDefaultStoreId\]/.test(dashboard),
  'nothing keeps the late resolution');
check('Dashboard forwards it to the view', /newPatientDefaultStoreId, handleDeliveryDefaultStoreChange,/.test(dashboard),
  'the value never leaves the page');
check('DashboardView forwards it to the dialogs',
  /newPatientDefaultStoreId=\{newPatientDefaultStoreId\}/.test(dashView), 'chain broken at DashboardView');

// 5. The decision is traceable from the server log, including the empty case.
check('the resolution is server-logged', /default store: NONE/.test(deliveryForm),
  'the blank-store case is invisible in RemoteLogEntry again');

ok.forEach((n) => console.log(`  ok  ${n}`));
fail.forEach((n) => console.error(`  FAIL ${n}`));
console.log(`\n${ok.length} passed, ${fail.length} failed`);
process.exit(fail.length ? 1 : 0);
