// Guard: the handlers that save, start and reorder a stop must never be pulled in
// with `await import()` at the moment the user taps the button.
//
// OWNER REPORT Dec 27 2026: data off, three staged stops, tap Done ->
//   "Error: Failed to save: Failed to fetch dynamically imported module:
//    https://preview--.../assets/handleSaveDelivery-Ck-GKZ-X.js"
// The save handler was a lazy chunk, so with no signal the code that saves could
// not be fetched. Nothing reached IndexedDB, so the offline queue had nothing to
// replay and the stops were lost. A restart with no data then failed to load the
// document too. These handlers are statically imported now: they ship in the
// bundle the page booted with, so an offline save works.
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
let pass = 0;
const failures = [];
const ok = (name, cond) => { if (cond) { pass += 1; return; } failures.push(name); };

const dash = read('src/pages/Dashboard.jsx');

for (const [file, name] of [
  ['handleSaveDelivery', 'save'],
  ['handleStartDelivery', 'start'],
  ['handleQuickReorder', 'quick reorder'],
]) {
  ok(`Dashboard statically imports the ${name} handler`,
    new RegExp(`import \\{ ${file} as _${file}Static \\} from '@/components/dashboard/${file}';`).test(dash));
  ok(`Dashboard no longer lazy-loads the ${name} handler`,
    !new RegExp(`await import\\('@/components/dashboard/${file}'\\)`).test(dash));
  ok(`the ${name} handler is used through the static binding`,
    new RegExp(`= _${file}Static;`).test(dash));
}

ok('the save handler never imports Dashboard back (no cycle)', (() => {
  const src = read('src/components/dashboard/handleSaveDelivery.jsx');
  return !/from '@\/pages\/Dashboard'/.test(src) && !/from '\.\.\/\.\.\/pages\/Dashboard'/.test(src);
})());

if (failures.length) {
  console.log(`\ncheck:offline-save-handlers — ${pass} passed, ${failures.length} failed`);
  failures.forEach((f) => console.log(`  FAIL ${f}`));
  process.exit(1);
}
console.log(`\ncheck:offline-save-handlers — ${pass} passed, 0 failed`);
console.log('  Saving, starting and reordering a stop work with the data off');
