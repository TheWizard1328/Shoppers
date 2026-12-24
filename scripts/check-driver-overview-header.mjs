#!/usr/bin/env node
// DRIVER OVERVIEW: former drivers keep a card, and the refresh spinner sits to the
// RIGHT of the title (owner reports Dec 23 2026).
//   "now there are drivers missing for the RGistics company that have had
//    deliveries for 2026"  -> Jas drove 475 stops May 19-Jun 23 2026 but the AppUser
//    row was deleted, and the grid was built only from AppUser rows.
//   "also swap the Refresh spinner to the other side of the header title."
import fs from 'node:fs';
const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const fail = []; const ok = [];
const check = (n, c, w) => (c ? ok.push(n) : fail.push(`${n} — ${w}`));
const s = read('src/pages/Deliveries.jsx');

check('a stand-in card is built for a driver_id with no account',
  /const formerDriverStandIns = \(\(\) => \{[\s\S]{0,400}?userHasRole\(currentUser, 'admin'\) \|\| userHasRole\(currentUser, 'dispatcher'\)/.test(s),
  'a deleted AppUser must not erase that driver\'s card');
check('stand-ins are marked inactive so they land in the Inactive section',
  /status: 'inactive',\s*\n\s*is_active: false,\s*\n\s*_formerDriver: true/.test(s),
  'the card must be dimmed with the Inactive badge');
check('a stale name on a known driver does not spawn a second card',
  /if \(nm && knownNames\.has\(nm\.toLowerCase\(\)\)\) return;/.test(s),
  'sharu harshan / Mathew Maki are the same people, not new drivers');
check('stand-ins are appended for admins and dispatchers only',
  /driversToShow = \[\.\.\.driversWithDeliveries, \.\.\.formerDriverStandIns\];/.test(s),
  'a driver must still see only their own card');
check('unassigned stops (blank driver_id) get no card',
  /if \(!d \|\| !d\.driver_id\) return;/.test(s), 'a blank id is not a driver');
check('desktop header: title first, spinner after it',
  /<h1 className="text-3xl font-bold text-body">Driver Overview<\/h1>\s*\n\s*<SmartRefreshIndicator inline=\{true\} \/>/.test(s),
  'spinner belongs on the right of the title');
check('mobile header: title first, spinner after it',
  /<h1 className="text-xl font-bold text-body">Driver Overview<\/h1>\s*\n\s*<SmartRefreshIndicator inline=\{true\} \/>/.test(s),
  'same order on phones');
console.log(`\ncheck:driver-overview-header — ${ok.length} passed, ${fail.length} failed`);
if (fail.length) { fail.forEach((f) => console.error('  FAIL ' + f)); process.exit(1); }
