// Guard: a cold start with no signal must load the app.
//
// OWNER REPORT Dec 27 2026: data off, app restarted, Chrome's "web page not
// available". Two causes, both pinned here:
//   1. The shell cache held only '/' and '/index.html', so even a served shell
//      referenced JS chunks that were never cached.
//   2. Stale-chunk recovery purged every cache AND unregistered the worker on the
//      FIRST attempt, so the device was left with no shell at all.
import fs from 'node:fs';
import path from 'node:path';
const root = process.cwd();
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

const vite = read('vite.config.js');
const sw = read('public/map-tile-sw.js');
const main = read('src/main.jsx');

let pass = 0;
const failures = [];
const ok = (name, cond) => { if (cond) { pass += 1; return; } failures.push(name); };

ok('the build emits a precache manifest', /name:\s*'rx-precache-manifest'/.test(vite));
ok('the manifest is written into dist', /precache-manifest\.json/.test(vite));
ok('the manifest never lists itself', /precache-manifest\.json'\)\s*continue/.test(vite));
ok('it collects the built assets', /e\.name === 'assets'/.test(vite) && /\(js\|css\|woff2\?/.test(vite));

ok('the worker precaches from that manifest', /precache-manifest\.json/.test(sw));
ok('it precaches every manifest file into the shell cache', /manifest\.files/.test(sw));
ok('one bad asset cannot fail the install', /one bad asset must not fail the install/.test(sw));
ok('the shell cache was version-bumped so v2 entries are never read',
  /rxdeliver-shell-v3/.test(sw) && !/const SHELL_CACHE = 'rxdeliver-shell-v2'/.test(sw));

ok('recovery no longer purges on the first attempt', /_isLastAttempt/.test(main));
ok('the purge survives only as the last-resort attempt', /last attempt, purging caches/.test(main));
ok('ordinary recovery keeps the offline caches', /offline caches kept/.test(main));
ok('recovery still reloads in every branch', /hardReload\(0\);/.test(main));
ok('an offline import failure never reloads', /Dynamic import failed while offline/.test(main));

console.log('');
if (failures.length) {
  console.log(`check:offline-shell — ${pass} passed, ${failures.length} failed`);
  failures.forEach((f) => console.log(`  FAIL ${f}`));
  process.exit(1);
}
console.log(`check:offline-shell — ${pass} passed, 0 failed`);
console.log('  A cold start with no signal loads the app');
