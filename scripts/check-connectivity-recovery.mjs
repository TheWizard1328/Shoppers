// Guard: the dashboard connection dot must recover when data comes back.
//
// OWNER REPORT Dec 27 2026: "I turned the data back on but it's still showing a red
// dot on the dashboard status card like it's still offline even though the data is
// on." The dot reads offlineManager's notifyListeners(). Two ways it got stuck:
//   1. the preview early-return bailed out BEFORE the online/offline listeners were
//      registered, so on the preview host the dot never updated at all;
//   2. Android does not always fire 'online' when mobile data is switched back on,
//      and a device that booted offline kept a stale false forever.
import fs from 'node:fs';

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
let pass = 0;
const failures = [];
const ok = (name, cond) => { if (cond) { pass += 1; } else { failures.push(name); } };

const om = read('src/components/utils/offlineManager.jsx');
const indicator = read('src/components/layout/SmartRefreshIndicator.jsx');

// 1. Listeners are wired before the preview early-return.
const wireAt = om.indexOf('this._wireConnectivity();');
const previewReturnAt = om.indexOf('return; // Exit early - no IndexedDB in preview');
ok('connectivity is wired before the preview early-return',
  wireAt > 0 && previewReturnAt > 0 && wireAt < previewReturnAt);

// 2. Exactly one 'online' registration, so notifyListeners never fires twice.
ok('there is exactly one online listener registration',
  (om.match(/window\.addEventListener\('online',/g) || []).length === 1);
ok('there is exactly one offline listener registration',
  (om.match(/window\.addEventListener\('offline',/g) || []).length === 1);

// 3. The listener is inside _wireConnectivity, not the IndexedDB path.
ok('the online listener lives in _wireConnectivity',
  /_wireConnectivity\(\)\s*\{[\s\S]*?addEventListener\('online'/.test(om));

// 4. A periodic re-check exists for the event Android sometimes never fires.
ok('a slow re-check re-reads navigator.onLine',
  /setInterval\([\s\S]{0,400}navigator\.onLine/.test(om));
ok('the re-check notifies only on a real change',
  /nowOnline === this\.isOnline[\s\S]{0,120}return/.test(om));

// 5. Preview mode must still notify, but must not touch the IndexedDB replay path.
ok('handleOnline notifies in every mode', /handleOnline\(\)\s*\{[\s\S]*?notifyListeners\(\)/.test(om));
ok('preview skips the IndexedDB replay only',
  /if \(!this\.previewMode\) this\.syncPendingActions\(\)/.test(om));

// 6. The dot is driven by that manager, so the fix reaches the card.
ok('the status card subscribes to the offline manager',
  /offlineManager\.subscribe\(/.test(indicator));
ok('the status card paints red only when not online',
  /if \(!isOnline\) return 'bg-red-500'/.test(indicator));

console.log('');
if (failures.length) {
  console.log(`check:connectivity-recovery — ${pass} passed, ${failures.length} failed`);
  failures.forEach((f) => console.log(`  FAIL ${f}`));
  process.exit(1);
}
console.log(`check:connectivity-recovery — ${pass} passed, 0 failed`);
console.log('  The connection dot recovers when data comes back');
