#!/usr/bin/env node
/**
 * check:cod-card-badge — the Square card badge on the Add to Route and Edit
 * Delivery forms (owner request Dec 24 2026):
 *
 *   "on the Add To Route form and the Edit Delivery form I need a Square card
 *    image badge like on the Stores page cards. Place it next to the COD
 *    Required Checkbox and text. Clicking it will change it from green(Default)
 *    to red and back Red = Not Swiped Green = Card Spend (Defualt when COD is
 *    initailly checked"
 *
 * Both forms render DeliveryFormView, so the badge has ONE home. The state is a
 * delivery column, so a saved stop comes back the same colour.
 */
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
let pass = 0;
const failures = [];
const ok = (name, cond) => { if (cond) { pass += 1; return; } failures.push(name); };

const schema = read('base44/entities/Delivery.jsonc');
const view = read('src/components/deliveries/DeliveryFormView.jsx');
const form = read('src/components/deliveries/DeliveryForm.jsx');
const save = read('src/components/dashboard/handleSaveDelivery.jsx');
const batch = read('src/components/dashboard/handleBatchSaveDelivery.jsx');
const sanitizer = read('src/components/utils/deliveryPayloadSanitizer.jsx');
const realtime = read('src/components/utils/realtimeSync.jsx');
const badge = read('src/components/square/CodCardSpendBadge.jsx');
const stopCard = read('src/components/common/StopCardExpandedSections.jsx');
const storeCard = read('src/components/stores/StoreCard.jsx');

// ── the column ──────────────────────────────────────────────────────────────
ok('the delivery carries the badge state', /"cod_card_spend_expected": \{/.test(schema));
ok('the column documents green = card spend and red = not swiped',
  /GREEN = Card Spend/.test(schema) && /RED = Not Swiped/.test(schema));
ok('the column is distinct from the post-collection correction stamp',
  /Distinct from cod_card_spend_at/.test(schema));

// ── the badge ───────────────────────────────────────────────────────────────
ok('the badge uses the Stores page card visual (CreditCard mark in a Badge)',
  /CreditCard/.test(badge) && /<Badge/.test(badge) && /CreditCard/.test(storeCard));
ok('the badge sits inside the COD Required row',
  /COD Required<\/Label>[\s\S]{0,4000}CodCardSpendBadge/.test(view));
ok('green is card spend', /CARD_SPEND_GREEN = '#16a34a'/.test(badge));
ok('red is not tapped', /NOT_TAPPED_RED = '#dc2626'/.test(badge) && /'not_tapped'/.test(badge));
ok('clicking toggles between the two states', /const next = !cardSpend/.test(badge));
ok('it only appears once a COD amount exists',
  /formData\.cod_total_amount_required > 0 && \(\s*\n\s*<CodCardSpendBadge/.test(view));
ok('ticking COD Required defaults the badge to green',
  /cod_total_amount_required: 0, \.\.\.\(checked \? \{ cod_card_spend_expected: true \} : \{\}\)/.test(view));
ok('it is a real button (keyboard and screen reader reachable)',
  /<button[\s\S]{0,900}aria-pressed=\{cardSpend\}/.test(badge));
ok('it respects the saving lock', /disabled=\{disabled \|\| readOnly\}/.test(badge)
  && /disabled=\{isSaving\}/.test(view));

// ── the round trip ──────────────────────────────────────────────────────────
ok('a loaded delivery defaults to green when the column is absent',
  (form.match(/cod_card_spend_expected: (d|delivery)\.cod_card_spend_expected !== false/g) || []).length >= 2);
ok('the Add to Route override pool tracks the badge',
  /'no_charge', 'extra_time',\s*\n\s*'cod_card_spend_expected'/.test(form));
ok('the single save writes it', /cod_card_spend_expected: stop\.cod_card_spend_expected !== false/.test(save));
ok('the batch save writes it', /cod_card_spend_expected: stop\.cod_card_spend_expected !== false/.test(batch));
ok('an edit with only the badge changed counts as a change',
  /'delivery_date', 'cod_card_spend_expected'/.test(save));
ok('the payload sanitizer allows it', /'cod_card_spend_expected'/.test(sanitizer));
ok('realtime writes preserve it', /'cod_card_spend_at', 'cod_card_spend_expected'/.test(realtime));

// ── the delivery stop cards (owner request Dec 24 2026) ─────────────────────
ok('the stop card renders the same shared badge',
  /import CodCardSpendBadge/.test(stopCard) && (stopCard.match(/<CodCardSpendBadge/g) || []).length >= 2);
ok('the stop card pill sits on the COD Collected bar the owner circled',
  /COD Collected:[\s\S]{0,1600}<CodCardSpendBadge[\s\S]{0,400}variant="onBar"/.test(stopCard));
ok('and on the COD Required row while nothing is collected yet',
  /codPayments\.length === 0 &&\s*\n\s*<CodCardSpendBadge/.test(stopCard));
ok('the pill sits BESIDE the COD amount, not after the Collect button',
  /COD Required: \$\{codTotalRequired\.toFixed\(2\)\}[\s\S]{0,300}<CodCardSpendBadge[\s\S]{0,300}<\/div>\s*\n\s*\{\(userHasRole/.test(stopCard));
ok('Collect/Edit stays hard right (justify-between on the row)', (() => {
  const rowAt = stopCard.indexOf('COD Required: ${codTotalRequired.toFixed(2)}');
  const pillAt = stopCard.indexOf('<CodCardSpendBadge', rowAt);
  const collectAt = stopCard.indexOf("{codPayments.length > 0 ? 'Edit' : 'Collect'}", rowAt);
  return rowAt >= 0 && pillAt > rowAt && collectAt > pillAt;
})());
ok('only one pill shows at a time',
  (stopCard.match(/<CodCardSpendBadge/g) || []).length === 2);
ok('the stop card pill hides when there is no COD to swipe',
  /if \(!hasCODRequired \|\| isPickup\) return null;/.test(stopCard));
ok('tapping it on a stop writes offline-first',
  /updateDeliveryLocal\(String\(delivery\.id\), \{ cod_card_spend_expected: next \}/.test(badge));
ok('tapping it keeps Square Balances in step (through the durable queue)',
  /applyCodCardSpend\(String\(delivery\.id\), next/.test(badge)
  && /syncCodCardSpendMark\(id, entry\.cardSpend !== false/.test(read('src/components/square/codCardSpendStore.js')));
ok('a failed write puts the pill back instead of lying',
  /setLocal\(!next\)/.test(badge));
ok('stripped/dispatcher viewers cannot toggle it',
  /readOnly=\{!\(\(userHasRole\(currentUser, 'driver'\) \|\| userHasRole\(currentUser, 'admin'\)\) && !isStrippedForDriver\)\}/.test(stopCard));

console.log(`\ncheck:cod-card-badge — ${pass} passed, ${failures.length} failed`);
if (failures.length) {
  failures.forEach((f) => console.log(`  FAIL ${f}`));
  process.exit(1);
}
console.log('  Square card badge on Add to Route, Edit Delivery and the stop cards');
