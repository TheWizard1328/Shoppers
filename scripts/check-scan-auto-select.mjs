#!/usr/bin/env node
/**
 * check:scan-auto-select
 *
 * OWNER REPORT (Dec 24 2026): a label scan found the right patient at 98% but a
 * second record (different name, same phone and address) at 63%, so the lone-match
 * rule never fired and the driver was left with a two-card list and a big Create
 * New Patient button. A clear winner must be selected; a tight race must still ask.
 */
import { readFileSync } from 'node:fs';
import { pickAutoSelectMatch } from '../src/components/deliveries/scanAutoSelect.js';

const ok = [], fail = [];
const check = (n, c, d = '') => (c ? ok.push(n) : fail.push(`${n}${d ? ' — ' + d : ''}`));
const m = (name, score) => ({ patient: { id: name, full_name: name }, matchScore: score });
const pick = (list, o) => pickAutoSelectMatch(list, o)?.patient?.full_name ?? null;

// 1. The reported case.
check('98% beside a 63% decoy is selected', pick([m('Mirelle', 98), m('Jacques', 63)]) === 'Mirelle');
check('order of the list does not matter', pick([m('Jacques', 63), m('Mirelle', 98)]) === 'Mirelle');
// 2. Unchanged behaviour.
check('a lone confident match is still selected', pick([m('A', 90)]) === 'A');
check('a lone low-confidence match still asks', pick([m('A', 70)]) === null);
check('no matches still asks', pick([]) === null);
check('null input never throws', pick(null) === null);
// 3. Genuine races still go to the list.
check('92 vs 88 is a tight race and asks', pick([m('A', 92), m('B', 88)]) === null);
check('two records at 100 (one patient, two addresses) ask', pick([m('A', 100), m('B', 100)]) === null);
check('a confident leader under the threshold still asks', pick([m('A', 75), m('B', 40)]) === null);
check('exactly the minimum gap wins', pick([m('A', 95), m('B', 80)]) === 'A');
check('one point under the gap asks', pick([m('A', 94), m('B', 80)]) === null);
// 4. Exact beats a partial.
check('a 100 beside an 85 is selected', pick([m('A', 100), m('B', 85)]) === 'A');

// 5. Wiring.
const ov = readFileSync(new URL('../src/components/deliveries/DeliveryCameraOverlay.jsx', import.meta.url), 'utf8');
check('overlay imports the rule', ov.includes("from './scanAutoSelect'"));
check('both capture paths use it', (ov.match(/pickAutoSelectMatch\(allMatches/g) || []).length === 2);
check('the lone-match test is gone', !/allMatches\.length === 1 && allMatches\[0\]\.matchScore >= CONFIDENCE_THRESHOLD\) \{/.test(ov));
check('the list is sorted best first', ov.includes('.sort(\n    (a, b) => (b.matchScore || b.score || 0) - (a.matchScore || a.score || 0)'));
check('the top card is marked Best match', ov.includes('Best match'));

console.log(`\ncheck:scan-auto-select — ${ok.length} passed, ${fail.length} failed`);
if (fail.length) { fail.forEach((f) => console.error('  FAIL ' + f)); process.exit(1); }
console.log('  a clear winner is selected, a tight race still asks');
