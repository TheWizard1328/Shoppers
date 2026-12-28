// Guard: an offline session must not bury the owner in API issue balloons.
// Owner report Dec 28 2026: "I kept getting Get & Put errors" while offline.
import fs from 'node:fs';
const api = fs.readFileSync('src/api/base44Client.js', 'utf8');
let pass = 0; const fails = [];
const ok = (n, c) => { c ? pass++ : fails.push(n); };
ok('an offline-failure exemption exists', /const isExpectedOfflineFailure = \(error\)/.test(api));
ok('a real server answer is still an issue', /if \(status >= 400\) return false;/.test(api));
ok('being offline counts as expected', /navigator\.onLine === false\) return true;/.test(api));
ok('a degraded link counts as expected', /canAttemptNetwork && !connectionMonitor\.canAttemptNetwork\(\)/.test(api));
ok('the interceptor consults it before publishing',
  /!isExpectedOfflineFailure\(error\) && !isSilentBackground/.test(api));
console.log('');
if (fails.length) { console.log(`check:offline-api-noise — ${pass} passed, ${fails.length} failed`); fails.forEach((f) => console.log(`  FAIL ${f}`)); process.exit(1); }
console.log(`check:offline-api-noise — ${pass} passed, 0 failed`);
console.log('  Offline failures do not spam API issue balloons');
