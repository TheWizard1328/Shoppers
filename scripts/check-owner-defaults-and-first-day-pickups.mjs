#!/usr/bin/env node
// Guards for two owner reports (Dec 30 2026):
//  A "What is it that I keep getting Sharuk's name selected for the driver when I
//     open the Add to Route form. I am an administrator and the app owner I should
//     be getting all drivers selected otherwise it should be my name selected by
//     default." + "this is why I have tomorrow's date selected"
//  B "when I picked up this interstore from Rexall Cay clinic and selected tomorrow
//     to confirm an interstore drop off for tomorrow it created the interstore drop
//     off for tomorrow but did not generate my default pickup stops for tomorrow
//     since there was no route for tomorrow yet"
import fs from 'node:fs';
let pass = 0; const fails = [];
const ok = (n, c) => { c ? pass++ : fails.push(n); };
const read = (p) => fs.readFileSync(p, 'utf8');

// ── A: the App Owner's driver field ───────────────────────────────────────────
const helpers = read('src/components/deliveries/deliveryStoreResolutionHelpers.jsx');
const ownerIdx = helpers.indexOf('if (isAppOwner(currentUser))');
const scheduleIdx = helpers.indexOf('const overrideDriverId = scheduledDriverMap[storeId]');
const existingPickupIdx = helpers.indexOf('const existingPickupDriverId = deliveryDate');
ok('the resolver knows who the app owner is', /import \{ isAppOwner \} from '@\/components\/utils\/userRoles'/.test(helpers));
ok('the owner branch exists', ownerIdx > -1);
ok('the owner branch runs BEFORE the store-schedule lookup', ownerIdx > -1 && ownerIdx < scheduleIdx && ownerIdx < existingPickupIdx);
ok('the owner opens on All Drivers', /allDriversDefault: true/.test(helpers));
ok('a driver the dashboard is watching today still wins', /ownerDateKey === todayKeyOwner && wantedOwnerDriverId/.test(helpers));
ok('the owner branch sits after the driver-only self rule', ownerIdx > helpers.indexOf("if (isDriver && !isAdmin && !isDispatcher)"));
ok('the store schedule still answers for everyone else', scheduleIdx > -1);

const form = read('src/components/deliveries/DeliveryForm.jsx');
ok('the form reads allDriversDefault', /const \{ driverId: driverIdToSet, driverName: driverNameToSet, allDriversDefault \}/.test(form));
ok('All Drivers raises no pick-a-driver prompt', /if \(allDriversDefault\) setDriverUnresolved\(false\);/.test(form));

const isr = read('src/components/deliveries/interStoreDriverResolver.jsx');
ok('the InterStore form also opens on All Drivers for the owner', /if \(isAppOwner\(currentUser\)\) return \{ driverId: '', driverName: '', allDriversDefault: true \};/.test(isr));
ok('that guard runs before the From/To store lookup', isr.indexOf('isAppOwner(currentUser)') < isr.indexOf('const fromDriver = driverForStore(fromStore)'));

// ── B: a first stop on a day with no route ───────────────────────────────────
const handler = read('src/components/deliveries/interStoreTransferHandler.jsx');
const ensureIdx = handler.indexOf('ensureDefaultPickupsForDay({');
const buildIdx = handler.indexOf('const routeDeliveriesAll =');
ok('the transfer creates the day\'s default pickups', ensureIdx > -1);
ok('it does that BEFORE the record is built', ensureIdx > -1 && ensureIdx < buildIdx);
ok('the transfer is built against those pickups', /const routeDeliveriesAll = \(dayRows \|\| \[\]\)\.filter/.test(handler));
ok('the created pickups are merged into the day', /dayRows = \[\.\.\.dayRows, \.\.\.defaults\.created\.filter\(Boolean\)\]/.test(handler));
ok('they are applied to the UI too', /applyDeliveryChangesLocally\?\.\(\{ upserts: defaults\.created/.test(handler));
ok('patients are passed so empty stores are skipped', /patients: patients \|\| \[\]/.test(handler) && /patients,/.test(form));
ok('a failure never blocks the transfer', /default pickup creation failed \(non-critical\)/.test(handler));

const placement = read('src/components/utils/transferStopPlacement.jsx');
ok('the helper still only fires on a day with no pickups', /if \(localPickups\.length\) return \{ created: \[\], existing: localPickups/.test(placement) && /if \(serverPickups\.length\) return \{ created: \[\], existing: serverPickups/.test(placement));
ok('retry still creates them', /ensureDefaultPickupsForDay/.test(read('src/components/common/stopCardStartActions.js')));
ok('return still creates them', /ensureDefaultPickupsForDay/.test(read('src/components/dashboard/handleCreateReturn.jsx')));

console.log(`${pass}/${pass + fails.length} assertions pass`);
if (fails.length) { console.log('FAILED:'); fails.forEach((f) => console.log(' -', f)); }
process.exit(fails.length ? 1 : 0);
