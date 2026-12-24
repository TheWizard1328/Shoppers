#!/usr/bin/env node
/**
 * check:card-spend-instant — a badge tap must move the card math on the tap, and
 * must never be lost.
 *
 * OWNER (Dec 24 2026): "if I tap the badge to change it to not tapped on the stop
 * card or in the edit delivery form I need those to reflect right away and the
 * money back on the card. And if I tap it again to say card spend I need you to
 * reflect right away throughout the app that the money has been deducted off the
 * card."
 *
 * This runs the REAL store module (only the marks-write import is pointed at a
 * stub, so failures can be injected) against a fake localStorage, and checks:
 *   • a tap notifies every listener and every window event on the same tick,
 *     before any network write resolves;
 *   • a successful write leaves nothing queued;
 *   • a failed/offline write stays queued and lands on a later flush;
 *   • two taps on the same stop collapse to the newest choice, written once;
 *   • a failed flush keeps the rest of the queue (never drops a tap);
 *   • the pending count is honest.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'card-spend-'));
const failures = [];
let pass = 0;
const ok = (name, cond, extra) => { if (cond) { pass += 1; return; } failures.push(name + (extra ? ` (${extra})` : '')); };

// ── stub the marks writer so offline/failure can be injected ────────────────
const stub = `
export const SPEND_MARKS_KEY = 'square_card_spend_marks';
export const writes = [];
export const state = { fail: false };
export function normalizeSpendMarks(raw) { return raw && typeof raw === 'object' ? raw : {}; }
export async function syncCodCardSpendMark(deliveryId, cardSpend, by = null) {
  if (state.fail) return { ok: false, changed: 0, written: false };
  writes.push({ deliveryId: String(deliveryId), cardSpend: cardSpend !== false, by });
  return { ok: true, changed: 1, written: true };
}
export async function syncCodCardSpendMarks() { return { ok: true, changed: 0, written: false }; }
`;
fs.writeFileSync(path.join(tmp, 'marks-stub.mjs'), stub);

// copy the real store, changing ONLY the import specifier
const storeSrc = fs.readFileSync(path.join(root, 'src/components/square/codCardSpendStore.js'), 'utf8')
  .replace("from './codCardSpendMarkSync'", `from '${path.join(tmp, 'marks-stub.mjs').replace(/\\/g, '/')}'`);
const storePath = path.join(tmp, 'codCardSpendStore.mjs');
fs.writeFileSync(storePath, storeSrc);

// ── browser-ish globals the store expects ──────────────────────────────────
const backing = new Map();
globalThis.localStorage = {
  getItem: (k) => (backing.has(k) ? backing.get(k) : null),
  setItem: (k, v) => { backing.set(k, String(v)); },
  removeItem: (k) => { backing.delete(k); },
};
const events = [];
globalThis.window = {
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: (e) => { events.push(e?.detail || null); return true; },
};
globalThis.CustomEvent = class { constructor(type, init) { this.type = type; this.detail = init?.detail; } };
globalThis.document = { visibilityState: 'visible' };

const store = await import(pathToFileURL(storePath).href);
const stubMod = await import(pathToFileURL(path.join(tmp, 'marks-stub.mjs')).href);

// ── 1. a tap is instant: listeners and the window event fire synchronously ──
const heard = [];
const unsub = store.subscribeCodCardSpend((id, cardSpend) => heard.push({ id, cardSpend }));
store.applyCodCardSpend('d1', false);
ok('a tap notifies listeners on the same tick', heard.length === 1 && heard[0].cardSpend === false, JSON.stringify(heard));
ok('a tap broadcasts the app-wide event on the same tick',
  events.length === 1 && events[0].deliveryId === 'd1' && events[0].cardSpend === false, JSON.stringify(events));
ok('the optimistic colour reads back immediately', store.optimisticCodCardSpend('d1') === false);
await new Promise((r) => setTimeout(r, 30));
ok('a successful write leaves nothing queued', store.pendingCodCardSpendWrites() === 0, String(store.pendingCodCardSpendWrites()));
ok('the write carried the new colour', stubMod.writes.at(-1)?.cardSpend === false, JSON.stringify(stubMod.writes.at(-1)));
unsub();

// ── 2. offline: the tap stays queued and lands on a later flush ─────────────
stubMod.state.fail = true;
store.applyCodCardSpend('d2', false);
await new Promise((r) => setTimeout(r, 30));
ok('an offline tap is kept queued, not dropped', store.pendingCodCardSpendWrites() === 1, String(store.pendingCodCardSpendWrites()));
ok('the pill still shows the driver choice while offline', store.optimisticCodCardSpend('d2') === false);
stubMod.state.fail = false;
await store.flushCodCardSpendWrites();
ok('the queued tap lands once there is signal', store.pendingCodCardSpendWrites() === 0);
ok('the retried write carried the queued colour',
  stubMod.writes.some((w) => w.deliveryId === 'd2' && w.cardSpend === false));

// ── 3. two taps collapse to the newest choice, written once ─────────────────
stubMod.state.fail = true;
store.applyCodCardSpend('d3', false);
store.applyCodCardSpend('d3', true);
await new Promise((r) => setTimeout(r, 20));
ok('only the newest tap for a stop is queued', store.pendingCodCardSpendWrites() === 1, String(store.pendingCodCardSpendWrites()));
ok('the newest tap wins in memory', store.optimisticCodCardSpend('d3') === true);
stubMod.state.fail = false;
const before = stubMod.writes.length;
await store.flushCodCardSpendWrites();
const d3Writes = stubMod.writes.slice(before).filter((w) => w.deliveryId === 'd3');
ok('the collapsed tap writes once, with the newest colour', d3Writes.length === 1 && d3Writes[0].cardSpend === true, JSON.stringify(d3Writes));

// ── 4. a failed flush keeps everything, a later one drains it ───────────────
stubMod.state.fail = true;
store.applyCodCardSpend('d4', false);
store.applyCodCardSpend('d5', false);
await new Promise((r) => setTimeout(r, 20));
ok('both taps are queued after a failed flush', store.pendingCodCardSpendWrites() === 2, String(store.pendingCodCardSpendWrites()));
stubMod.state.fail = false;
await store.flushCodCardSpendWrites();
ok('the next flush drains the whole queue', store.pendingCodCardSpendWrites() === 0);
ok('both stops reached the marks row',
  stubMod.writes.some((w) => w.deliveryId === 'd4') && stubMod.writes.some((w) => w.deliveryId === 'd5'));

// ── 5. a form cancel puts the colour back and writes the revert ─────────────
stubMod.state.fail = false;
store.revertCodCardSpend('d6', true);
await new Promise((r) => setTimeout(r, 20));
ok('a cancel restores the saved colour', store.optimisticCodCardSpend('d6') === true);
ok('the revert is written too', stubMod.writes.some((w) => w.deliveryId === 'd6' && w.cardSpend === true));

// ── 6. wiring: one path for both surfaces, and the balances page listens ────
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const badgeSrc = read('src/components/square/CodCardSpendBadge.jsx');
const formSrc = read('src/components/deliveries/DeliveryFormView.jsx');
const balSrc = read('src/components/square/SquareBalancesView.jsx');
ok('the stop-card pill applies through the store', /applyCodCardSpend\(String\(delivery\.id\), next/.test(badgeSrc));
ok('the form tap applies through the store too',
  /applyCodCardSpend\(String\(delivery\.id\), next, \{ by: currentUser\?\.id \?\? null \}\)/.test(formSrc));
ok('the form cancel reverts an unsaved tap', /revertCodCardSpend\(original\.id, original\.cardSpend/.test(formSrc));
ok('the balances page reacts to the tap event',
  /addEventListener\('rxdeliver:cod-card-spend-changed', onCardSpendChanged\)/.test(balSrc)
  && /removeEventListener\('rxdeliver:cod-card-spend-changed', onCardSpendChanged\)/.test(balSrc));
ok('the balances reaction recomputes the card math', /setManualSpendMarks\(next\)[\s\S]{0,300}computeCodCollectedTodayRef\.current\?\.\(\)/.test(balSrc));
ok('retries are wired to online, focus, visibility and a timer',
  /addEventListener\('online'/.test(storeSrc) && /addEventListener\('focus'/.test(storeSrc)
  && /visibilitychange/.test(storeSrc) && /RETRY_INTERVAL_MS/.test(storeSrc));
ok('the queue is durable in localStorage', /localStorage\.setItem\(PENDING_KEY/.test(storeSrc));
ok('a boot flush is wired', /flushCodCardSpendWrites\(\)/.test(read('src/pages/Dashboard.jsx')));

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\ncheck:card-spend-instant — ${pass} passed, ${failures.length} failed`);
if (failures.length) {
  failures.forEach((f) => console.log(`  FAIL ${f}`));
  process.exit(1);
}
console.log('  tap moves the card math instantly, offline taps retry until they land');
process.exit(0);
