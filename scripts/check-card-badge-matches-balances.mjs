#!/usr/bin/env node
/**
 * check:card-badge-matches-balances
 *
 * OWNER RULE (Dec 25 2026): "now we need to make sure that all of the Card tapped
 * badges on the stop cards, and Edit Delivery form show the correct Green or red
 * to match the Balances page."
 *
 * The balances page paints from the shared marks row; the stop card pill and the
 * Edit Delivery pill painted from the delivery's own cod_card_spend_expected flag.
 * A tap that reached the marks row but whose delivery write never landed left the
 * two surfaces disagreeing. This guard pins the fix:
 *   1. one resolver (mark > delivery flag > green default),
 *   2. the store is seeded from the marks wherever the shared summary runs,
 *   3. the delivery row is healed TO the mark (not the other way round),
 *   4. the pill reads the store first, on a stop card and on a controlled form,
 *   5. the behaviour of the resolver itself.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const failures = [];
let pass = 0;
const ok = (name, cond, extra) => { if (cond) { pass += 1; return; } failures.push(name + (extra ? ` (${extra})` : '')); };

const sync = read('src/components/square/codCardSpendMarkSync.js');
const store = read('src/components/square/codCardSpendStore.js');
const badge = read('src/components/square/CodCardSpendBadge.jsx');
const summary = read('src/components/square/useSquareBalancesSummary.js');
const view = read('src/components/square/SquareBalancesView.jsx');

// ── 1. one resolver, with the documented order ──────────────────────────────
ok('a shared resolver exists', /export function resolveCardSpendMode\(/.test(sync));
ok('the mark wins over the delivery flag', /const marked = currentSpendMode\(marks, deliveryId \?\? delivery\?\.id\);\s*\n\s*if \(marked === 'not_tapped' \|\| marked === 'card'\) return marked;/.test(sync));
ok('green is the default with no mark and no flag', /return deliveryPrefersNotTapped\(delivery\) \? 'not_tapped' : 'card';/.test(sync));

// ── 2. the pills are seeded from the marks the page uses ────────────────────
ok('the shared summary seeds the pill store from the marks', /seedCodCardSpendFromMarks\(marksMap\)/.test(summary));
ok('the seed happens after the marks map is built', summary.indexOf('seedCodCardSpendFromMarks(marksMap)') > summary.indexOf('const marksMap = {}'));
ok('seeding can never break the compute', /try \{ seedCodCardSpendFromMarks\(marksMap\); \} catch/.test(summary));

// ── 3. the delivery row is healed TO the mark ───────────────────────────────
ok('the balances page heals rows that disagree with a mark', /wantsGreen !== \(d\.cod_card_spend_expected !== false\)/.test(view));
ok('the heal writes the delivery flag', /writeDeliveryCardSpendFlag\(row\.deliveryId, row\.cardSpend\)/.test(view));
ok('the heal is capped per pass', /driftToMark\.length >= 100/.test(view));
ok('the old flag->mark heal still runs', /syncCodCardSpendMarks\(missingMarks/.test(view));

// ── 4. the pill reads the store first, controlled or not ────────────────────
ok('the pill prefers the seeded store value', /const seeded = optimisticCodCardSpend\(deliveryId\);/.test(badge));
ok('the pill falls back to the prop or the record', /typeof seeded === 'boolean' \? seeded : \(controlled \? cardSpendProp : local\)/.test(badge));
ok('a tap still writes through the store', /applyCodCardSpend\(/.test(badge) && /export function applyCodCardSpend/.test(store));
ok('the seeded map ignores a live tap', /if \(_optimistic\.has\(String\(id\)\)\) continue;/.test(store));

// ── 5. the resolver's behaviour ─────────────────────────────────────────────
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'badge-parity-'));
const stubs = `
export const SPEND_MARKS_KEY = 'square_card_spend_marks';
export function normalizeSpendMarks(raw) { return raw && typeof raw === 'object' ? raw : {}; }
export async function syncCodCardSpendMarks() { return { ok: true, changed: 0, written: false }; }
export function syncCodCardSpendMark() { return Promise.resolve({ ok: true, changed: 0, written: false }); }
export async function writeDeliveryCardSpendFlag() { return true; }
export const base44 = {};
export async function getFreshAppSettingRows() { return []; }
`;
fs.writeFileSync(path.join(tmp, 'stub.mjs'), stubs);
const modSrc = sync
  .replace(/from '@\/api\/base44Client'/, `from '${pathToFileURL(path.join(tmp, 'stub.mjs')).href}'`)
  .replace(/from '@\/components\/utils\/appSettingsCache'/, `from '${pathToFileURL(path.join(tmp, 'stub.mjs')).href}'`);
const modPath = path.join(tmp, 'codCardSpendMarkSync.mjs');
fs.writeFileSync(modPath, modSrc);
const { resolveCardSpendMode } = await import(pathToFileURL(modPath).href);

const marks = { a: { mode: 'not_tapped', touchedAt: 'T' }, b: { mode: 'card', touchedAt: 'T' } };
ok('a not_tapped mark beats a green record', resolveCardSpendMode({ deliveryId: 'a', delivery: { id: 'a', cod_card_spend_expected: true }, marks }) === 'not_tapped');
ok('a card mark beats a red record', resolveCardSpendMode({ deliveryId: 'b', delivery: { id: 'b', cod_card_spend_expected: false }, marks }) === 'card');
ok('with no mark the record decides red', resolveCardSpendMode({ deliveryId: 'c', delivery: { id: 'c', cod_card_spend_expected: false }, marks }) === 'not_tapped');
ok('with no mark and no flag the default is green', resolveCardSpendMode({ deliveryId: 'd', delivery: { id: 'd' }, marks }) === 'card');
ok('no marks at all still resolves', resolveCardSpendMode({ deliveryId: 'e', delivery: { id: 'e', cod_card_spend_expected: false }, marks: null }) === 'not_tapped');
ok('a legacy notTapped mark reads red', resolveCardSpendMode({ deliveryId: 'f', delivery: { id: 'f' }, marks: { f: { notTapped: true } } }) === 'not_tapped');

if (failures.length) {
  console.error('check:card-badge-matches-balances — FAILED');
  for (const f of failures) console.error('  ✗ ' + f);
  process.exit(1);
}
console.log(`check:card-badge-matches-balances — ${pass} passed, 0 failed`);
console.log('  one colour for the pill, the form and the balances page');
