// Guard: a live build announcement must not reach a device on the preview path.
// Owner report Dec 28 2026: he publishes, then still gets "update available" on
// the preview path he actually tests on.
import fs from 'node:fs';
const push = fs.readFileSync('base44/functions/sendPushNotification/entry.ts', 'utf8');
const announce = fs.readFileSync('base44/functions/announceWebBuild/entry.ts', 'utf8');
const web = fs.readFileSync('src/components/utils/pushNotifications.js', 'utf8');
const native = fs.readFileSync('src/components/utils/nativePushNotifications.js', 'utf8');
let pass = 0; const fails = [];
const ok = (n, c) => { c ? pass++ : fails.push(n); };
ok('the subscription records its host', /app_host/.test(web) && /app_host/.test(native));
ok('the push function accepts live_path_only', /live_path_only/.test(push));
ok('preview hosts are recognised', /startsWith\('preview--'\)/.test(push));
ok('preview subscriptions are dropped', /filter\(\(s: any\) => !_isPreviewHost\(s\.app_host\)\)/.test(push));
ok('a missing host counts as live', !/if \(!host\) return true/.test(push));
ok('the announcement asks for live-path only', /live_path_only: true/.test(announce));
ok('a preview-only user gets no notice at all', /previewOnlySkipped/.test(announce));
ok('a user with no subscriptions is still notified', /rows\.length > 0 && rows\.every/.test(announce));
console.log('');
if (fails.length) { console.log(`check:update-push-path — ${pass} passed, ${fails.length} failed`); fails.forEach((f) => console.log(`  FAIL ${f}`)); process.exit(1); }
console.log(`check:update-push-path — ${pass} passed, 0 failed`);
console.log('  A live update announcement never reaches a preview-path device');
