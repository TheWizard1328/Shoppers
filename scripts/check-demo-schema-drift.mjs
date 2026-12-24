// Demo twins must answer every query their real entity answers.
//
// Owner report Dec 23 2026: "demo error" — the dashboard's refund banner asked
// DemoRoute for cod_refund_requested, the entity API rejected it with
// unknown_filter_field, and an ERROR balloon painted over the map. The demo
// twins (DemoRoute/DemoPatient/DemoStore/DemoAppUser) are separate entities, so
// every field added to Delivery/Patient/Store/AppUser has to be mirrored or a
// demo-mode read 400s while regular mode is fine.
//
// Run: node scripts/check-demo-schema-drift.mjs
// Exits 1 with the missing fields so the drift is caught before a demo breaks.
import fs from 'node:fs';
import path from 'node:path';

const PAIRS = [
  ['Delivery', 'DemoRoute'],
  ['Patient', 'DemoPatient'],
  ['Store', 'DemoStore'],
  ['AppUser', 'DemoAppUser'],
  // Added with the demo company (Dec 23 2026): in demo mode Company answers
  // DemoCompany, so the twin has to carry every real company field the app reads.
  ['Company', 'DemoCompany'],
];

const read = (name) => {
  const file = path.join('base44', 'entities', `${name}.jsonc`);
  const text = fs.readFileSync(file, 'utf8').replace(/^\s*\/\/.*$/gm, '');
  return Object.keys(JSON.parse(text).properties || {});
};

let missingTotal = 0;
for (const [real, demo] of PAIRS) {
  const realFields = read(real);
  const demoFields = new Set(read(demo));
  const missing = realFields.filter((field) => !demoFields.has(field));
  if (missing.length === 0) {
    console.log(`ok   ${demo} covers all ${realFields.length} ${real} fields`);
    continue;
  }
  missingTotal += missing.length;
  console.log(`FAIL ${demo} is missing ${missing.length} ${real} field(s): ${missing.join(', ')}`);
}

if (missingTotal > 0) {
  console.log('\nAdd the missing fields to the demo entity schema so a demo-mode query cannot 400.');
  process.exit(1);
}
console.log('\nNo demo schema drift.');
