#!/usr/bin/env node
/**
 * check:scanned-patient-coords
 *
 * OWNER REPORT (Dec 24 2026): a patient created from a scanned label opened with
 * blank latitude, longitude and distance from store; only retyping the address
 * through the Google picker filled them. Root cause: toFiniteNumber turned null
 * into 0 (Number(null) === 0), so a blank form looked like it already had
 * coordinates and the geocode effect never ran.
 */
import { readFileSync } from 'node:fs';

const ok = [], fail = [];
const check = (n, c, d = '') => (c ? ok.push(n) : fail.push(`${n}${d ? ' — ' + d : ''}`));
const src = readFileSync(new URL('../src/components/patients/PatientForm.jsx', import.meta.url), 'utf8');

// Pull the real helper out of the file and run it.
const helper = src.match(/const toFiniteNumber = \(value\) => \{[\s\S]*?\n\};/);
check('toFiniteNumber is present', !!helper);
const toFiniteNumber = new Function(`${helper[0]}; return toFiniteNumber;`)();

check('null is NOT zero', toFiniteNumber(null) === null);
check('undefined is not a number', toFiniteNumber(undefined) === null);
check('empty string is not zero', toFiniteNumber('') === null);
check('blank spaces are not zero', toFiniteNumber('   ') === null);
check('a real coordinate parses', toFiniteNumber('53.4888730') === 53.488873);
check('a numeric coordinate parses', toFiniteNumber(-113.653395) === -113.653395);
check('a genuine zero still parses', toFiniteNumber(0) === 0 && toFiniteNumber('0') === 0);
check('garbage is null', toFiniteNumber('abc') === null);

// The effects.
check('geocode gate compares null, not isFinite', /if \(lat0 !== null && lng0 !== null\) return;/.test(src));
check('a failed geocode can be retried (no one-shot flag)', src.includes("_geocodedAddressRef.current = '';") && !src.includes('_geocodeDoneRef'));
check('the geocode retries when the address changes', src.includes('if (_geocodedAddressRef.current === address) return;'));
check('the city is appended to a bare street line', src.includes('`${address}, ${cityName}`'));
check('an absurd geocode is refused', src.includes('kmFromStore > 150'));
check('distance recomputes when coordinates arrive', src.includes('}, [formData.store_id, formData.latitude, formData.longitude]);'));
check('the edit form claims the ref with the same key', src.includes('distanceKeyFor(patient.store_id, patient.latitude, patient.longitude)'));

console.log(`\ncheck:scanned-patient-coords — ${ok.length} passed, ${fail.length} failed`);
if (fail.length) { fail.forEach((f) => console.error('  FAIL ' + f)); process.exit(1); }
console.log('  a scan-created patient gets its coordinates and distance without a manual edit');
