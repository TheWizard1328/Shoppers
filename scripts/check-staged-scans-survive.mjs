#!/usr/bin/env node
// Guard: a pool refresh must never erase scanned barcodes from the staged panel
// (owner report Dec 30 2026), and the edit override must not be released on a
// field the pool mapping cannot confirm.
import fs from 'node:fs';
const form = fs.readFileSync('src/components/deliveries/DeliveryForm.jsx', 'utf8');
let pass = 0; const fails = [];
const ok = (n, c) => { c ? pass++ : fails.push(n); };

ok('the merge keeps local scans', /const _keepScans = \(incoming\) => \{/.test(form));
ok('an incoming row with no barcodes keeps the local ones', /const keepRx = !has\(it\.barcode_values\) && has\(local\.barcode_values\);/.test(form));
ok('the same holds for receipt barcodes', /const keepRcpt = !has\(it\.receipt_barcode_values\) && has\(local\.receipt_barcode_values\);/.test(form));
ok('rows are matched by id or patient id', /r\?\.id \? `id:\$\{r\.id\}` : \(r\?\.patient_id \? `pid:\$\{r\.patient_id\}` : null\)/.test(form));
ok('the keep runs on the no-unsaved path', /if \(!unsaved\.length\) return _keepScans\(stagedItems2\);/.test(form));
ok('the keep runs on the merged path', /return _keepScans\(\[\.\.\.kept,/.test(form));
ok('the override is not released on an unexposed non-empty field', /const v = ov\[f\];\s*return v === null \|\| v === undefined \|\| v === '' \|\| \(Array\.isArray\(v\) && v\.length === 0\);/.test(form));
ok('the old blanket pass is gone', !/if \(!\(f in it\)\) return true; \/\/ pool mapping does not expose/.test(form));

console.log(`${pass}/${pass + fails.length} assertions pass`);
if (fails.length) { console.log('FAILED:'); fails.forEach((f) => console.log(' -', f)); }
process.exit(fails.length ? 1 : 0);
