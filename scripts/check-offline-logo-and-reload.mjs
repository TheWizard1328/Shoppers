// Guard: offline must not strand the logo or loop the boot.
//
// OWNER REPORT Dec 28 2026: "the app logo fails to load when offline and does not
// recover when data resumes" and "live and preview are loading the shell when
// offline but no offline data and it keeps reloading every few sec".
//   1. /icons/* was never precached (the manifest only walked /assets), so a cold
//      offline start had no logo, and both logo sites gave up for the session.
//   2. useLayoutInit reloaded the page after 60s of a stuck boot with no offline
//      check and no cap, restarting the boot forever.
import fs from 'node:fs';
const read = (p) => fs.readFileSync(p, 'utf8');
const vite = read('vite.config.js');
const logo = read('src/components/common/RecoveringLogo.jsx');
const header = read('src/components/layout/MobileHeader.jsx');
const side = read('src/components/layout/AppSidebar.jsx');
const init = read('src/components/layout/useLayoutInit.jsx');
let pass = 0; const fail = [];
const ok = (n, c) => { if (c) pass++; else fail.push(n); };

ok('the precache manifest walks /icons as well as /assets', /e\.name === 'assets' \|\| e\.name === 'icons'/.test(vite));
ok('the logo retries when the browser reports online', /addEventListener\('online', retry\)/.test(logo));
ok('the logo retries when the tab becomes visible', /visibilitychange/.test(logo));
ok('the logo retries on a slow timer', /setInterval\(retry, RETRY_INTERVAL_MS\)/.test(logo));
ok('a retry never fires while the device is offline', /navigator\.onLine === false\) return/.test(logo));
ok('a retry carries a cache-buster', /logoRetry=/.test(logo));
ok('the mobile header uses the recovering logo', /<RecoveringLogo/.test(header));
ok('the header no longer parks the fallback on one error', !/onError=\{\(\) => setLogoFailed\(true\)\}/.test(header));
ok('the sidebar uses the recovering logo', /<RecoveringLogo/.test(side));
ok('the sidebar no longer gives up after two tries', !/logoAttempt < 2/.test(side));
ok('the boot stall reload checks for offline', /Boot stalled while offline/.test(init) && /navigator\.onLine === false/.test(init));
ok('the boot stall reload is capped per session', /rx_boot_stall_autoreload_at/.test(init));
ok('the bare 60s reload is gone', !/setTimeout\(\(\) => window\.location\.reload\(\), 60000\)/.test(init));

if (fail.length) { console.error(`check:offline-logo-and-reload — ${pass} passed, ${fail.length} failed`); fail.forEach((f) => console.error('  FAIL ' + f)); process.exit(1); }
console.log(`check:offline-logo-and-reload — ${pass} passed, 0 failed`);
console.log('  The logo heals itself and an offline boot never reload-loops');
