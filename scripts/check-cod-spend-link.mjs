#!/usr/bin/env node
/**
 * check:cod-spend-link — the Square card badge on the delivery forms and the
 * Card Spend / Not Tapped pill on Square Balances are the same decision.
 *
 * Owner request Dec 24 2026: "Now that not tapped and card spend feature we just
 * added we need that to link to the square balances page so that the not tapped
 * in the card spend badge and totals match up."
 *
 * The form badge writes `cod_card_spend_expected` on the Delivery; the balances
 * pill lives in the `square_card_spend_marks` AppSettings row, and that row is
 * the only thing the card math reads. This guard keeps both directions wired:
 *   form -> balances (mark written on every save path, self-healed on load)
 *   balances -> form (pill tap writes the delivery flag back)
 */
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
let pass = 0;
const failures = [];
const ok = (name, cond) => { if (cond) { pass += 1; return; } failures.push(name); };

const sync = read('src/components/square/codCardSpendMarkSync.js');
const form = read('src/components/deliveries/DeliveryForm.jsx');
const single = read('src/components/dashboard/handleSaveDelivery.jsx');
const batch = read('src/components/dashboard/handleBatchSaveDelivery.jsx');
const balances = read('src/components/square/SquareBalancesView.jsx');

// ── the shared module ───────────────────────────────────────────────────────
ok('the link module owns the balances key', /export const SPEND_MARKS_KEY = 'square_card_spend_marks';/.test(sync));
ok('it exposes a batch writer and a single writer',
  /export async function syncCodCardSpendMarks/.test(sync) && /export function syncCodCardSpendMark\(/.test(sync));
ok('red writes Not Tapped', /const targetMode = entry\.cardSpend \? 'card' : 'not_tapped';/.test(sync));
ok('a red COD that already reads Not Tapped is not rewritten', /if \(existing === targetMode\) continue;/.test(sync));
ok('green only claims Card Spend when a mark already exists',
  /if \(targetMode === 'card' && !existing\) continue;/.test(sync));
ok('a cleared COD drops its mark', /if \(entry\.cardSpend === null \|\| entry\.cardSpend === undefined\) \{/.test(sync));
ok('it keeps the touchedAt/by evidence the true-up math needs',
  /next\[key\] = \{ mode: targetMode, notTapped: targetMode !== 'card', touchedAt: nowIso, by: userId \|\| null \}/.test(sync));
ok('it reads fresh, never a cached marks row', /getFreshAppSettingRows\(SPEND_MARKS_KEY\)/.test(sync));
ok('it refreshes the cache after writing (the Nov 26 stale-marks trap)',
  /getFreshAppSettingRows\(SPEND_MARKS_KEY\)\.catch\(\(\) => \{\}\);\s*\n\s*try \{ window\.dispatchEvent\(new CustomEvent\('squareBalancesRefreshed'\)\)/.test(sync));
ok('it never throws into a save path', /return \{ ok: false, changed: 0, written: false \};/.test(sync));
ok('it can write the delivery flag back', /export async function writeDeliveryCardSpendFlag/.test(sync));

// ── form -> balances, on every save path ────────────────────────────────────
ok('the Edit Delivery save writes the mark',
  /import \{ syncCodCardSpendMark \} from '@\/components\/square\/codCardSpendMarkSync';/.test(form) &&
  /buildUpdatedDeliveryPayload\(\{ dataToSave, formData \}\)[\s\S]{0,1400}syncCodCardSpendMark\(/.test(form));
ok('the edit path passes the badge, and null when the COD is gone',
  /Number\(formData\.cod_total_amount_required \|\| 0\) > 0 \? formData\.cod_card_spend_expected !== false : null/.test(form));
ok('the Add to Route batch writes every stop in one batch',
  /import \{ syncCodCardSpendMarks \}/.test(batch) && /syncCodCardSpendMarks\(codMarkEntries, currentUser\?\.id\)/.test(batch));
ok('the single create path writes the mark for the created stop',
  /const createdStop = await base44\.entities\.Delivery\.create\(payload\);/.test(single) &&
  /syncCodCardSpendMark\(\s*createdStop\?\.id,/.test(single));

// ── balances -> form, and the self-heal ─────────────────────────────────────
ok('the balances page imports the link',
  // Tolerant of extra named imports: the page also pulls in currentSpendMode, and an
  // exact-list match turned this into a false failure. What matters is that BOTH
  // writers come from the link module.
  /import \{[^}]*\bsyncCodCardSpendMarks\b[^}]*\bwriteDeliveryCardSpendFlag\b[^}]*\} from '\.\/codCardSpendMarkSync';/.test(balances));
ok('a pill tap writes the delivery badge back',
  (balances.match(/writeDeliveryCardSpendFlag\(deliveryId, nextMode === 'card'\)/g) || []).length === 2);
ok('a red delivery with no mark heals itself on load',
  /missingMarks = deliveryList\.filter\(\(d\) => d\?\.id && d\.cod_card_spend_expected === false && !manualSpendMarksRef\.current\?\.\[String\(d\.id\)\]\)/.test(balances));
ok('the self-heal writes in one batch and stays quiet on failure',
  /syncCodCardSpendMarks\(missingMarks\.slice\(0, 200\)\.map\(\(d\) => \(\{ deliveryId: d\.id, cardSpend: false \}\)\), null\)\.catch\(\(\) => \{\}\)/.test(balances));

console.log(`\ncheck:cod-spend-link — ${pass} passed, ${failures.length} failed`);
if (failures.length) {
  failures.forEach((f) => console.log(`  FAIL ${f}`));
  process.exit(1);
}
console.log('  Square card badge <-> Square Balances Not Tapped / Card Spend');
