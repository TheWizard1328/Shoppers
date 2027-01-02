#!/usr/bin/env node
// OWNER (Jan 2 2027): "make sure the time stamp on the shadow page updates correctly
// and since the web version number is getting so close to 999 let's make this update
// roll to 2.114.000 without a native iOS or APK update."
import fs from 'node:fs';
const read = (p) => fs.readFileSync(p, 'utf8');
const view = read('src/components/square/SquareBalancesView.jsx');
const hook = read('src/components/square/useSquareLiveSnapshot.js');
const ver = read('src/version.js');
let fail = 0;
const ok = (c, l) => { console.log(`  ${c ? 'ok  ' : 'FAIL'} ${l}`); if (!c) fail++; };

// ── the shadow stamp ────────────────────────────────────────────────────────
ok(/shadowMode && shadowLive\?\.capturedAt/.test(view), 'on the shadow page the stamp is the Square read, not the config true-up');
ok(/Trued to Square \{new Date\(shadowLive\.capturedAt\)\.toLocaleString\(\)\}/.test(view), 'it prints the read time');
ok(/squareReadAge/.test(view), 'and the age since that read');
ok(/useSquareLiveSnapshot\(!!shadowMode, 60000\)/.test(view), 'the read is re-checked every minute while the page is open');
ok(/const timer = refreshMs > 0 \? setInterval/.test(hook), 'the hook can poll for a newer read');
ok(/if \(timer\) clearInterval\(timer\)/.test(hook), 'the poll is cleared on unmount');
ok(/Estimates since true-up \{new Date\(config\.trued_up_at\)/.test(view), 'the classic page keeps its own true-up stamp');

// ── the version roll ────────────────────────────────────────────────────────
ok(/export const WEB_DIGIT_MAX = 999;/.test(ver), 'the web tail is capped at 999');
ok(/export function rollVersionDigits/.test(ver), 'a roll helper advances the middle digit');
ok(/const rolls = Math\.floor\(web \/ \(WEB_DIGIT_MAX \+ 1\)\);/.test(ver), 'one roll per 1000');
ok(/return \{ apk: apk \+ rolls, web: web % \(WEB_DIGIT_MAX \+ 1\) \};/.test(ver), 'the web tail restarts at 000');
ok(/formatAppVersion = \(apkUpdates = 0\) => \{\s*const \{ apk, web \} = rollVersionDigits/.test(ver), 'the badge version rolls');
ok(/export function formatVersionDigits\(apkDigit = 0, webDigit = 0\) \{\s*const \{ apk, web \} = rollVersionDigits/.test(ver), 'the published-version formatter rolls too');
ok(!/BAKED_APK_DIGIT = 114/.test(ver), 'no native APK digit was changed to make the roll happen');

// the arithmetic itself
// evaluate the pure helpers out of the source without a build step
const body = ver.replace(/^export /gm, '');
const { rollVersionDigits, formatWebDigit } = new Function(`${body}\nreturn { rollVersionDigits, formatWebDigit };`)();
const show = (w) => { const r = rollVersionDigits(113, w); return `2.${r.apk}.${formatWebDigit(r.web)}`; };
ok(show(999) === '2.113.999', '999 still reads 2.113.999');
ok(show(1000) === '2.114.000', '1000 rolls to 2.114.000');
ok(show(1001) === '2.114.001', 'and keeps counting from 000');
console.log(fail ? `\n${fail} failed` : '\nAll shadow-stamp and version-roll checks passed.');
process.exit(fail ? 1 : 0);
