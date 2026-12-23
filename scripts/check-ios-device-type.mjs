// Guards the native-shell device classification (owner report Dec 23 2026).
// Mirrors the branch in src/components/utils/deviceUtils.jsx getUserAgentInfo():
// the iPadOS "Mac + touch" fallback must never claim an iPhone/iPod, or the whole
// app (and the Add to Route form in particular) renders the tablet layout on iOS.
import { readFileSync } from 'node:fs';

const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';
const IPHONE_APP_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) RxDeliver/2.67.0 CFNetwork/1498.700.2 Darwin/23.6.0';
const IPAD_UA = 'Mozilla/5.0 (iPad; CPU OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';
const IPADOS_MAC_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)';
const MAC_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

// Same expression the app uses.
const classify = ({ ua, maxTouchPoints = 0, innerWidth = 390, platform = 'ios' }) => {
  const isiPhone = /iPhone|iPod/i.test(ua);
  const isIPad = !isiPhone && (/iPad/i.test(ua) || (/Mac/i.test(ua) && maxTouchPoints > 1));
  if (platform === 'ios') return isIPad ? 'Tablet' : 'Mobile';
  return innerWidth > 768 ? 'Tablet' : 'Mobile';
};

const cases = [
  ['iPhone, native app UA', { ua: IPHONE_APP_UA, maxTouchPoints: 5 }, 'Mobile'],
  ['iPhone, WebKit UA', { ua: IPHONE_UA, maxTouchPoints: 5 }, 'Mobile'],
  ['iPad, native app UA', { ua: IPAD_UA, maxTouchPoints: 5 }, 'Tablet'],
  ['iPadOS 13+, Mac UA with touch', { ua: IPADOS_MAC_UA, maxTouchPoints: 5 }, 'Tablet'],
  ['Mac UA with no touch points (iPad fallback must not fire)', { ua: MAC_UA, maxTouchPoints: 0 }, 'Mobile'],
  ['Android phone, native app', { ua: 'Mozilla/5.0 (Linux; Android 14)', innerWidth: 412, platform: 'android' }, 'Mobile'],
  ['Android tablet, native app', { ua: 'Mozilla/5.0 (Linux; Android 14)', innerWidth: 1024, platform: 'android' }, 'Tablet'],
];

let bad = 0;
for (const [name, env, want] of cases) {
  const got = classify(env);
  if (got !== want) { bad++; console.log(`FAIL  ${name}: got ${got}, want ${want}`); }
  else console.log(`ok    ${name} -> ${got}`);
}

// The source must keep the guard, not just this script.
const src = readFileSync(new URL('../src/components/utils/deviceUtils.jsx', import.meta.url), 'utf8');
const guarded = /const isIPad = !isiPhone && \(/.test(src);
if (!guarded) { bad++; console.log('FAIL  deviceUtils.jsx lost the !isiPhone guard on the iPad fallback'); }
else console.log('ok    deviceUtils.jsx keeps !isiPhone on the iPad fallback');

console.log(bad ? `\n${bad} FAILED` : '\nall device classifications correct');
process.exit(bad ? 1 : 0);
