#!/usr/bin/env node
/**
 * check:cold-boot — two owner reports from Dec 24 2026.
 *
 * 1. "When there is low bad or weak Network the app still runs as long as it's
 *    already running when the network went down but if the app is opened fresh
 *    with bad lower weak Network it fails to load because there's something in
 *    the boot process that checks on the online data before it even touches any
 *    of the offline data."
 *    The gate was AuthContext: App.jsx's AuthenticatedApp and ProtectedRoute both
 *    render nothing while isLoadingPublicSettings || isLoadingAuth, and both
 *    started true, so a cold start waited on the public-settings round trip
 *    (12s ceiling) and auth.me (10s ceiling) before the first pixel. A cached
 *    session must now seed the first render and the network calls validate it in
 *    the background.
 *
 * 2. "as for the flashlight button let's get it working on iOS and yeah I guess
 *    we can remove the primary device only flag."
 *    iOS had no torch bridge at all (a WKWebView has no torch API), so the
 *    Capacitor shell now registers an AVFoundation plugin named Torch and the web
 *    side finds it; the primary-device requirement is gone.
 */
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

let pass = 0;
const failures = [];
const ok = (name, cond) => {
  if (cond) { pass += 1; return; }
  failures.push(name);
};

const auth = read('src/lib/AuthContext.jsx');
const app = read('src/App.jsx');
const protectedRoute = read('src/components/ProtectedRoute.jsx');
const fabControls = read('src/components/dashboard/FABControls.jsx');
const torchFab = read('src/components/dashboard/TorchFAB.jsx');
const torchBridge = read('src/components/utils/torchBridge.jsx');
const sceneDelegate = read('capacitor/ios/App/App/SceneDelegate.swift');

// ── 1. offline-first cold boot ──────────────────────────────────────────────
ok('the boot gates still exist (the fix must target them)',
  /isLoadingPublicSettings \|\| isLoadingAuth/.test(app) && /if \(isLoadingAuth\)/.test(protectedRoute));
ok('the last good session seeds the first render',
  /bootSnapshotRef/.test(auth) && /useState\(bootSnapshot\?\.user \|\| null\)/.test(auth));
ok('authentication state seeds from the snapshot',
  /useState\(!!bootSnapshot\?\.user\)/.test(auth));
ok('the loading gates start false when a session is cached',
  /useState\(!bootSnapshot\?\.user\)/.test(auth) && (auth.match(/useState\(!bootSnapshot\?\.user\)/g) || []).length >= 2);
ok('public settings seed from the snapshot',
  /useState\(bootSnapshot\?\.settings \|\| null\)/.test(auth) && /publicSettingsRef = useRef\(bootSnapshot\?\.settings \|\| null\)/.test(auth));
ok('a cached boot never re-arms the public-settings gate',
  /if \(!bootedFromCacheRef\.current\) setIsLoadingPublicSettings\(true\)/.test(auth));
ok('a cached boot never re-arms the auth gate',
  /if \(!bootedFromCacheRef\.current\) setIsLoadingAuth\(true\)/.test(auth));
ok('a missing token does not sign out a cached session mid-boot',
  /\} else if \(!bootedFromCacheRef\.current\) \{[\s\S]{0,120}setIsAuthenticated\(false\)/.test(auth));
ok('the snapshot is still written after a live auth check',
  /writeAuthSnapshot\(currentUser, publicSettingsRef\.current\)/.test(auth));
ok('a real 401 still signs the user out (offline-first must not soften it)',
  /status === 401 \|\| status === 403/.test(auth) && /clearAuthSnapshot\(\)/.test(auth));

// ── 2. flashlight: primary-device gate gone, iOS bridge present ─────────────
ok('the flashlight no longer requires the primary device',
  /enabled=\{isDriver === true\}/.test(fabControls) && !/enabled=\{isPrimaryDevice === true && isDriver === true\}/.test(fabControls));
ok('dispatchers and admins still never get the flashlight',
  /enabled=\{isDriver === true\}/.test(fabControls) && !/enabled=\{[^}]*isAdmin[^}]*\}/.test(fabControls));
ok('the web bridge knows the iOS plugin', /registerPlugin\('Torch'\)/.test(torchBridge));
ok('the iOS plugin is primed once and cached', /export async function primeTorchBridge/.test(torchBridge) && /ios\.available/.test(torchBridge));
ok('availability answers from the cache, never a promise',
  /export function isTorchBridgeAvailable/.test(torchBridge) && /return ios\.available === true;/.test(torchBridge));
ok('a rejected iOS toggle reverts the cached state',
  /status === 'permission' \|\| status === 'no_torch' \|\| status === 'error'/.test(torchBridge) && /ios\.on = false;/.test(torchBridge));
ok('the FAB holds availability in state and reacts to the shell',
  /const \[bridgeAvailable, setBridgeAvailable\]/.test(torchFab) && /TORCH_STATE_EVENT/.test(torchFab));
ok('the native shell defines the Torch plugin', /class TorchPlugin: CAPPlugin, CAPBridgedPlugin/.test(sceneDelegate));
ok('the plugin advertises the jsName the web side asks for', /let jsName = "Torch"/.test(sceneDelegate));
ok('the plugin exposes the three RxTorch methods',
  /name: "isAvailable"/.test(sceneDelegate) && /name: "isOn"/.test(sceneDelegate) && /name: "set"/.test(sceneDelegate));
ok('the plugin drives the real LED', /setTorchModeOn\(level: AVCaptureDevice\.maxAvailableTorchLevel\)/.test(sceneDelegate) && /torchMode = \.off/.test(sceneDelegate));
ok('the plugin reports a torch-less device instead of failing silently', /"status": "no_torch"/.test(sceneDelegate));
ok('the plugin asks for the camera grant iOS requires', /requestAccess\(for: \.video\)/.test(sceneDelegate));
ok('the plugin is registered on the bridge once it exists',
  /bridge\.registerPluginInstance\(TorchPlugin\(\)\)/.test(sceneDelegate) && /registerTorchPlugin\(on: bridgeVC\)/.test(sceneDelegate));
ok('registration retries instead of assuming a fixed delay', /attempt < 24/.test(sceneDelegate));

console.log(`\ncheck:cold-boot — ${pass} passed, ${failures.length} failed`);
if (failures.length) {
  failures.forEach((f) => console.log(`  FAIL ${f}`));
  process.exit(1);
}
console.log('  Offline-first cold boot + iOS flashlight');
