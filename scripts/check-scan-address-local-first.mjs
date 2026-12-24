#!/usr/bin/env node
/**
 * check:scan-address-local-first
 *
 * OWNER SPEC (Dec 24 2026): "will be label scanner address lookup for a new
 * patient check existing database first before hitting the Google API just like
 * it does when we type it in. So that it finds a relatively similar address
 * matching the new patient it should use those coordinates and distance if
 * they're from the same store if they're from a different store but same address
 * use the same coordinates but then Google search the distance."
 */
import { readFileSync } from 'node:fs';
import { findLocalAddressMatch, normalizeStreet, houseNumber } from '../src/components/patients/localAddressLookup.js';

const ok = [], fail = [];
const check = (n, c, d = '') => (c ? ok.push(n) : fail.push(`${n}${d ? ' — ' + d : ''}`));

const S = 'store-A', T = 'store-B';
const patients = [
  { id: 'p1', full_name: 'Mirelle Isidore', address: '5158 190A Street NW', latitude: 53.488873, longitude: -113.653395, distance_from_store: 3.22, store_id: S },
  { id: 'p2', full_name: 'Jacques Romulus', address: '9009 85 Avenue NW', latitude: 53.5, longitude: -113.6, distance_from_store: 9.1, store_id: S },
  { id: 'p3', full_name: 'Other', address: '4635 199 Street NW', latitude: 53.51, longitude: -113.62, distance_from_store: 4.1, store_id: S },
  { id: 'p4', full_name: 'No coords', address: '5158 190A Street NW', latitude: null, longitude: null, distance_from_store: null, store_id: S },
];

// ── The reported case: label prints "ST", record holds "Street" ──
const same = findLocalAddressMatch(patients, '5158 190A ST NW', { storeId: S });
check('St matches Street', !!same);
check('reuses the saved coordinates', same?.latitude === 53.488873 && same?.longitude === -113.653395);
check('reports same store', same?.sameStore === true);
check('carries the stored distance for a same-store match', same?.storedDistanceKm === 3.22);
check('names the patient it borrowed from', same?.patientName === 'Mirelle Isidore');

// ── Different store, same address: coordinates yes, distance re-measured ──
const other = findLocalAddressMatch(patients, '5158 190A ST NW', { storeId: T });
check('a different store still supplies the coordinates', other?.latitude === 53.488873 && other?.longitude === -113.653395);
check('a different store is flagged, so the distance is re-measured', other?.sameStore === false);
check('the stored distance rides along but is NOT reused', other?.storedDistanceKm === 3.22 && other?.sameStore === false);

// ── Label quirks ──
check('glued street type 190AST still matches', !!findLocalAddressMatch(patients, '5158 190AST NW', { storeId: S }));
check('a unit prefixed onto the label still matches', !!findLocalAddressMatch(patients, '217-5158 190A Street NW', { storeId: S }));
check('a saved address holding the unit still matches', findLocalAddressMatch(patients, '4635 199 Street NW', { storeId: S })?.latitude === 53.51);
check('a one-letter slip in the street still matches', !!findLocalAddressMatch(patients, '5158 1908 Street NW', { storeId: S }));

// ── Never a match ──
check('a different house number is never a match', findLocalAddressMatch(patients, '5160 190A Street NW', { storeId: S }) === null);
check('a different street with the same number is never a match', findLocalAddressMatch(patients, '5158 120 Street NW', { storeId: S }) === null);
check('an empty address never matches', findLocalAddressMatch(patients, '', { storeId: S }) === null);
check('no patients never matches', findLocalAddressMatch([], '5158 190A ST NW', { storeId: S }) === null);
check('null patients never throws', findLocalAddressMatch(null, '5158 190A ST NW', {}) === null);

// ── Records without coordinates are not a source of coordinates ──
const onlyNoCoords = findLocalAddressMatch([patients[3]], '5158 190A ST NW', { storeId: S });
check('a record with no coordinates is skipped', onlyNoCoords === null);

// ── The record under edit cannot be borrowed from ──
check('the patient being edited is excluded', findLocalAddressMatch(patients, '5158 190A ST NW', { storeId: S, excludeIds: ['p1'] }) === null);

// ── Same-store preference when two records share the address ──
const shared = [
  { id: 'a', address: '5158 190A Street NW', latitude: 1, longitude: 1, distance_from_store: 9, store_id: T },
  { id: 'b', address: '5158 190A Street NW', latitude: 2, longitude: 2, distance_from_store: 3.2, store_id: S },
];
check('the same-store record wins a shared address', findLocalAddressMatch(shared, '5158 190A ST NW', { storeId: S })?.latitude === 2);

// ── Normalizers ──
check('normalizeStreet drops the type and direction', normalizeStreet('5158 190A Street NW') === '5158 190a');
check('houseNumber reads past a unit', houseNumber('217-4635 199 Street NW') === '4635');

// ── Wiring ──
const form = readFileSync(new URL('../src/components/patients/PatientForm.jsx', import.meta.url), 'utf8');
check('the form imports the local lookup', form.includes("from \"@/components/patients/localAddressLookup\""));
const effect = form.slice(form.indexOf('const local = findLocalAddressMatch'), form.indexOf("invoke('geocodeAddress'"));
check('the local lookup runs BEFORE the Google call', effect.length > 0 && form.indexOf('findLocalAddressMatch(allPatientsRef.current') < form.indexOf("invoke('geocodeAddress'"));
check('a same-store distance is reused', form.includes('const reuseDistance = local.sameStore && local.storedDistanceKm !== null;'));
check('the distance key is claimed so it is not re-measured', form.includes('lastStoreIdForDistanceRef.current = distanceKeyFor(formData.store_id, lat, lng);'));
check('a different store leaves the distance to Google', form.includes('...(reuseDistance ? { distance_from_store: local.storedDistanceKm } : {})'));

console.log(`\ncheck:scan-address-local-first — ${ok.length} passed, ${fail.length} failed`);
if (fail.length) { fail.forEach((f) => console.error('  FAIL ' + f)); process.exit(1); }
console.log('  saved patients are consulted before Google, distance reused only from the same store');
