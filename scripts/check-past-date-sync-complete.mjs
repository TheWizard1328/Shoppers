#!/usr/bin/env node
// OWNER REPORT (Dec 30 2026): "When I change the date to a past date, there are
// still times where some of the data for the selected date + Driver is missing.
// Sometimes all the markers appear then all disappear, but a click of the refresh
// spinner brings them back. Other dates only a few markers and cards appear and
// nothing I do will bring any of the missing data back and other times it just
// appears moments later. The historical sync is supposed to be making sure that
// the IDB is properly synced and up to date."
//
// Two defects, both proven here by source:
//   • one Delivery.filter() call is ONE page, so a busy past date was truncated,
//     and the short list was then treated as the whole date and PURGED the rest
//     out of IndexedDB (permanent loss, and the reason a refresh could not heal it);
//   • `.catch(() => [])` turned a failed read into "the server has nothing",
//     which purged the whole date (markers appear, then all vanish).
// Nothing may delete rows, or stamp an offline slice as the whole date, unless
// the read reported itself COMPLETE.
import fs from 'fs';
let failed = 0;
const ok = (name, cond) => {
  if (cond) console.log(`  ok  ${name}`);
  else { console.log(`  FAIL ${name}`); failed++; }
};
const read = (p) => fs.readFileSync(p, 'utf8');
const helper = read('src/components/utils/datedDeliveryFetch.js');
const sync = read('src/components/utils/filterChangeSync.jsx');
const loader = read('src/components/utils/dataManagerDeliveryLoader.jsx');
const hist = read('src/components/utils/historicalDeliverySync.js');

// ── the helper itself ──────────────────────────────────────────────────────
ok('a paged fetch helper exists and reports completeness',
  /export async function fetchDeliveriesPaged/.test(helper)
  && /complete: true, failed: false, capped: false/.test(helper));
ok('the helper keeps paging while the server returns a full page',
  /if \(batch\.length < pageSize\) return \{ rows, complete: true/.test(helper));
ok('a thrown page read is reported as failed, never as an empty date',
  /catch \(error\) \{\s*\n\s*return \{ rows, complete: false, failed: true, capped: false, error \};/.test(helper));
ok('hitting the page cap is NOT proof the rest is gone',
  /return \{ rows, complete: false, failed: false, capped: true \};/.test(helper));

// ── the date-change sync ───────────────────────────────────────────────────
ok('the date sync pages the city, marker and unscoped reads',
  /fetchDeliveriesPaged\(/.test(sync)
  && /Delivery\.filter\(f, '-updated_date', limit, skip\)/.test(sync)
  && (sync.match(/fetchDeliveriesPaged\(/g) || []).length >= 3);
ok('no bare capped filter call is left in the date sync',
  !/Delivery\.filter\(\{ delivery_date: selectedDateStr[^)]*?\}, '-updated_date', \d+\)/.test(sync));
ok('the date sync tracks whether the read was complete',
  /let _deliveriesConfirmed = false;/.test(sync)
  && /_deliveriesConfirmed = cityRes\.complete;/.test(sync)
  && /_deliveriesConfirmed = allRes\.complete;/.test(sync));
ok('nothing is purged from a short or failed read',
  /if \(!_deliveriesConfirmed\) return false;/.test(sync)
  && /if \(d\?\.is_cycling_marker && !_markersConfirmed\) return false;/.test(sync));
ok('the offline-slice stamp is only written from a complete read',
  /if \(!_sliceFromIdb && _deliveriesConfirmed\) _recordStamp/.test(sync));
ok('a failed or capped read is reported instead of silently accepted',
  /delivery fetch FAILED for/.test(sync) && /hit the page cap for/.test(sync));

// ── the per-date and per-range loaders ─────────────────────────────────────
ok('the priority per-date loader pages its read',
  /const paged = await fetchDeliveriesPaged\(/.test(loader)
  && /entities\.Delivery\.filter\(f, '-updated_date', limit, skip\)/.test(loader));
ok('an incomplete loader read warns instead of pretending to be the date',
  /read incomplete/.test(loader));
ok('the date-range loaders page too',
  (loader.match(/fetchDeliveriesPaged\(/g) || []).length >= 3
  && !/entities\.Delivery\.filter\(rangeFilters, '-updated_date'\)/.test(loader)
  && !/entities\.Delivery\.filter\(\s*\n\s*\{ delivery_date: \{ \$gte: spanStart, \$lte: spanEnd \} \},\s*\n\s*'-updated_date'\s*\n\s*\)/.test(loader));

// ── the historical sync the owner named ────────────────────────────────────
ok('the historical date sync pages its read',
  /fetchDeliveriesPaged\(/.test(hist) && !/'-updated_date', 5000/.test(hist));
ok('the historical sync compares ID SETS, not just counts',
  /const _setsMatch = _onlineIds\.size === _offlineIds\.size/.test(hist)
  && /if \(_setsMatch && offlineCount > 0\)/.test(hist));
ok('the historical sync never heals or prunes from an incomplete read',
  /if \(!readComplete\) \{/.test(hist) && /incomplete: true/.test(hist));

ok('a stamp from a short or older pass is never trusted again',
  /_stamp\.complete === true/.test(sync)
  && /complete: true \};/.test(sync)
  && /complete: raw\.complete === true/.test(sync));

console.log(`\ncheck:past-date-sync-complete — ${failed ? failed + ' failed' : 'all passed'}`);
process.exit(failed ? 1 : 0);
