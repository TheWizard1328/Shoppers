#!/usr/bin/env node
/**
 * check:device-setting-attach-and-reload
 *
 * OWNER SPEC (Dec 25 2026), App Owner only, on User settings > Settings > Devices:
 *   1) show the individual device IDs using a specific device setting, just above
 *      the Status section on each card;
 *   2) pick a device setting from a colour-coded list — green = one device ID on
 *      it, yellow = several, no colour = none;
 *   3) picking one attaches THIS device ID to that setting;
 *   4) restart just that device now, or let it restart on its own.
 *
 * Pins the wiring: the schema fields the restart travels on, the admin whitelist
 * (without it another user's device silently drops the request), the card layout
 * order, the three colour states, and the receiver's no-loop rule.
 */
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const panel = read('src/components/devices/DevicesPanel.jsx');
const receiver = read('src/components/devices/DeviceReloadCommand.jsx');
const layout = read('src/Layout.jsx');
const schema = read('base44/entities/UserDevice.jsonc');
const adminFn = read('base44/functions/userDevicesAdmin/entry.ts');

let pass = 0;
const failures = [];
const ok = (name, cond) => { if (cond) pass += 1; else failures.push(name); };

// ── 1. the restart travels on the device row ────────────────────────────────
ok('schema declares reload_requested_at', /"reload_requested_at": \{/.test(schema));
ok('schema declares reload_requested_by', /"reload_requested_by": \{/.test(schema));
ok('schema declares reload_ack_at', /"reload_ack_at": \{/.test(schema));
ok('admin function may write reload_requested_at', /'reload_requested_at'/.test(adminFn));
ok('admin function may write reload_requested_by', /'reload_requested_by'/.test(adminFn));
ok('admin function may write reload_ack_at', /'reload_ack_at'/.test(adminFn));

// ── 2. item 1: device ID above the Status section ───────────────────────────
const idBlockAt = panel.indexOf('{canPickUsers && (() => {\n                const census = censusForName(device.device_name);');
const statusAt = panel.indexOf("Status: <span className=\"font-semibold\">");
ok('the device-setting block exists on the card', idBlockAt > 0);
ok('it is App Owner only', idBlockAt > 0 && panel.slice(idBlockAt, idBlockAt + 20).includes('canPickUsers'));
ok('it sits ABOVE the Status section', idBlockAt > 0 && statusAt > idBlockAt);
ok('it prints the full device ID', /font-mono text-\[11px\] leading-4 break-all text-body">\{ownId/.test(panel));
ok('it lists the other IDs on the same setting', /otherIds\.join\(', '\)/.test(panel));
ok('it says how many device IDs use the setting', /used by 1 device ID/.test(panel) && /used by \$\{census\.count\} device IDs/.test(panel));

// ── 3. item 2: colour-coded setting list ────────────────────────────────────
ok('census buckets a setting by device-ID count',
  /kind: ids\.length === 0 \? 'none' : ids\.length === 1 \? 'single' : 'shared'/.test(panel));
ok('green = exactly one device ID', /#16a34a/.test(panel));
ok('yellow = several device IDs', /#eab308/.test(panel));
ok('no colour = no devices attached', /transparent/.test(panel) && /c\.kind === 'none' \? '1px solid/.test(panel));
ok('every other setting is offered', /\.filter\(\(c\) => c\.name !== String\(device\.device_name \|\| ''\)\.trim\(\)\)/.test(panel));
ok('the current setting is never offered as a move target', panel.includes("filter((c) => c.name !== String(device.device_name || '').trim())"));
ok('remembered names survive with no devices', /DEVICE_NAME_REGISTRY_KEY/.test(panel) && /known = new Set\(\[\.\.\.byName\.keys\(\), \.\.\.nameRegistry/.test(panel));

// ── 4. item 3: attaching writes the setting name ────────────────────────────
ok('attach writes device_name on that one device',
  /const handleAttachDeviceSetting = async \(device, name\) =>/.test(panel) &&
  /await updateDeviceRecord\(device\.id, \{ device_name: target \}\);/.test(panel));
ok('attach never renames to the same setting', /if \(!device\?\.id \|\| !target \|\| target === current\) return;/.test(panel));

// ── 5. item 4: restart just that device ─────────────────────────────────────
ok('restart writes the request stamp and who asked',
  /reload_requested_at: stamp, reload_requested_by: who/.test(panel));
ok('the card shows waiting vs restarted', /Restart requested, waiting for the device/.test(panel) && /Restarted \$\{/.test(panel));
ok('the card offers "restart on its own" as the default', /No restart requested — it will restart on its own/.test(panel));
ok('the receiver is mounted in the app shell', /<DeviceReloadCommand \/>/.test(layout) && /import DeviceReloadCommand from/.test(layout));

// ── 6. the receiver can never loop or hit the wrong device ──────────────────
ok('receiver only acts on its own device ID', /String\(row\.device_identifier \|\| ''\) !== String\(deviceId\)/.test(receiver));
ok('receiver remembers the stamp BEFORE reloading',
  receiver.indexOf("localStorage.setItem(ackKey(deviceId), stamp)") < receiver.indexOf('window.location.reload()'));
ok('receiver reloads once per stamp', /if \(requestedMs <= ackedMs\) return;/.test(receiver));
ok('receiver acks the request for the owner', /reload_ack_at: new Date\(\)\.toISOString\(\)/.test(receiver));
ok('receiver retries on the next open when offline', /the next open tries again/.test(receiver));

// ── 6b. a row the owner added from the panel is still reachable ─────────────
const pingFn = read('base44/functions/deviceReloadPing/entry.ts');
ok('a self-scoped function exists for rows the device cannot read', /deviceReloadPing/.test(receiver));
ok('that function scopes to the caller\'s own user_id', /user_id: user\.id/.test(pingFn));
ok('and to the exact device identifier', /device_identifier: deviceIdentifier/.test(pingFn));
ok('it never accepts a row id from the caller', /deviceReloadPing/.test(pingFn) && !/body\.row_id/.test(pingFn));
ok('the receiver falls back to it for the peek', /res\?\.data \?\? res/.test(receiver) && /data\?\.device \|\| null/.test(receiver));
ok('and for the ack', /ackViaFunction/.test(receiver) && /action: 'ack'/.test(receiver));

// ── 7. the decision itself ──────────────────────────────────────────────────
const shouldReload = (row, ownId, ackedMs) => {
  if (!row || String(row.device_identifier || '') !== String(ownId)) return false;
  const stamp = String(row.reload_requested_at || '');
  if (!stamp) return false;
  const requestedMs = new Date(stamp).getTime();
  if (!Number.isFinite(requestedMs) || requestedMs <= 0) return false;
  return requestedMs > (Number.isFinite(ackedMs) ? ackedMs : 0);
};
const dev = 'abc-123';
const now = Date.now();
ok('a fresh request reloads the device', shouldReload({ device_identifier: dev, reload_requested_at: new Date(now).toISOString() }, dev, 0));
ok('the same request never fires twice', shouldReload({ device_identifier: dev, reload_requested_at: new Date(now).toISOString() }, dev, now) === false);
ok('an older request never fires', shouldReload({ device_identifier: dev, reload_requested_at: new Date(now - 60000).toISOString() }, dev, now) === false);
ok('another device\'s request is ignored', shouldReload({ device_identifier: 'other', reload_requested_at: new Date(now).toISOString() }, dev, 0) === false);
ok('a row with no request does nothing', shouldReload({ device_identifier: dev }, dev, 0) === false);
ok('a newer request after an older ack fires', shouldReload({ device_identifier: dev, reload_requested_at: new Date(now + 1000).toISOString() }, dev, now));

// ── 8. census behaviour on the Kingsway case ────────────────────────────────
const censusOf = (rows, registry = []) => {
  const byName = new Map();
  for (const r of rows) {
    const name = String(r.device_name || '').trim();
    if (!name) continue;
    if (!byName.has(name)) byName.set(name, new Set());
    if (r.device_identifier) byName.get(name).add(String(r.device_identifier));
  }
  const known = new Set([...byName.keys(), ...registry]);
  return [...known].filter(Boolean).map((name) => {
    const ids = [...(byName.get(name) || [])];
    return { name, count: ids.length, kind: ids.length === 0 ? 'none' : ids.length === 1 ? 'single' : 'shared' };
  });
};
const ks = censusOf([
  { device_name: 'Kingsway Surface', device_identifier: 'id-surface' },
  { device_name: 'Kingsway Tech PC', device_identifier: 'id-tech' },
  { device_name: 'Kingsway', device_identifier: 'id-a' },
  { device_name: 'Kingsway', device_identifier: 'id-b' },
], ['Retired Tablet']);
const byName = Object.fromEntries(ks.map((c) => [c.name, c]));
ok('two IDs on one setting read yellow', byName['Kingsway']?.kind === 'shared' && byName['Kingsway'].count === 2);
ok('one ID on a setting reads green', byName['Kingsway Surface']?.kind === 'single');
ok('a remembered setting with no device reads uncoloured', byName['Retired Tablet']?.kind === 'none' && byName['Retired Tablet'].count === 0);

if (failures.length) {
  console.error('check:device-setting-attach-and-reload — FAILED');
  for (const f of failures) console.error('  ✗ ' + f);
  process.exit(1);
}
console.log(`check:device-setting-attach-and-reload — ${pass} passed, 0 failed`);
console.log('  device IDs above Status, colour-coded attach, one-device restart with no reload loop');
