#!/usr/bin/env node
// A STORE WITH NO PATIENTS NEVER GETS A STORE PICKUP (owner rule, Dec 22-23 2026).
//
// Owner, twice: "I am still seeing the My Store being auto selected even though My
// Store has no patients yet", then "Also we are still getting default store pickups
// from stores that have no patients. ie: Roberts route for tomorrow was created and
// the My Store for Wizard Worxx was still created when the rest of his default
// stores were created."
//
// The Wizard Worxx "My Store" test store (the owner's own home address, ZERO
// patients, Robert set as its weekday AM driver) is the canary: every creator below
// must skip it. There are four of them and each was fixed separately, so each is
// asserted separately. The test is PATIENTS ASSIGNED TO THE STORE, never deliveries:
// a quiet real store still gets its pickup.
import fs from 'node:fs';

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const fail = [];
const ok = [];
const check = (name, cond, why) => (cond ? ok.push(name) : fail.push(`${name} — ${why}`));

// 1. THE BACKEND (the one that actually created tomorrow's pickup)
const fn = read('base44/functions/ensureDefaultPickupsForDriver/entry.ts');
check('the default-pickup backend asks whether the store has patients',
  /const storeHasPatients = async \(storeId\) => \{[\s\S]{0,400}?entities\.Patient\.filter\(\{ store_id: storeId \}/.test(fn),
  'it only asked whether the driver is the store default, so a zero-patient store got a pickup');
check('the backend drops the zero-patient stores before creating anything',
  /filteredStores = \(filteredStores \|\| \[\]\)\.filter\(\(store, index\) => patientChecks\[index\]\);/.test(fn) &&
  /const patientChecks = await Promise\.all\(\(filteredStores \|\| \[\]\)\.map/.test(fn),
  'the check must run on the resolved store list, before the ensure loop');
check('the backend skips when it cannot verify',
  /Patient check failed for store[\s\S]{0,200}?return false;/.test(fn),
  'a failed patient read must never invent a pickup');

// 2. THE DASHBOARD ADD-DELIVERY FIRST-STOP BRANCH
const save = read('src/components/dashboard/handleSaveDelivery.jsx');
check('the dashboard first-stop branch filters assigned stores by patients',
  /\}\)\.filter\(\(store\) => storeHasPatients\(store\.id\)\);/.test(save),
  'it created a pickup for every assigned store on the first save of the day');
check('the dashboard treats an unloaded patient list as unknown',
  /if \(rows\.length === 0\) return false;/.test(save),
  'a cold list must not look like "every store has patients"');

// 3. THE ADD PICKUP TAB
const form = read('src/components/deliveries/DeliveryFormView.jsx');
check('the Add Pickup tab refuses a zero-patient store',
  /const storeHasPatients = \(storeId\) => \{[\s\S]{0,1400}?if \(patientRows\.length === 0\) return false;/.test(form) &&
  /\.filter\(\(variant\) => storeHasPatients\(variant\._originalStoreId \|\| variant\.id\)\)/.test(form),
  'the tab is the fourth creator and must keep the same rule');

// 4. PROJECTED ROUTES
const proj = read('src/components/deliveries/useProjectedRoutes.jsx');
check('projected routes draw no pickup for a store with no patients',
  /if \(storePatients\.length === 0\) return;/.test(proj),
  'a projection with nothing under it is the same phantom pickup');

console.log(`\ncheck:zero-patient-pickups — ${ok.length} passed, ${fail.length} failed`);
if (fail.length) { fail.forEach((f) => console.error('  FAIL ' + f)); process.exit(1); }
console.log('  All four pickup creators skip a store with no patients');
