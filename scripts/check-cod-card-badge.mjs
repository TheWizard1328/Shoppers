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
const storeCard = read('src/components/stores/StoreCard.jsx');

// ── the column ──────────────────────────────────────────────────────────────
ok('the delivery carries the badge state', /"cod_card_spend_expected": \{/.test(schema));
ok('the column documents green = card spend and red = not swiped',
  /GREEN = Card Spend/.test(schema) && /RED = Not Swiped/.test(schema));
ok('the column is distinct from the post-collection correction stamp',
  /Distinct from cod_card_spend_at/.test(schema));

// ── the badge ───────────────────────────────────────────────────────────────
ok('the badge uses the Stores page card visual (CreditCard mark in a Badge)',
  /CreditCard/.test(view) && /<Badge/.test(view) && /CreditCard/.test(storeCard));
ok('the badge sits inside the COD Required row',
  /COD Required<\/Label>[\s\S]{0,4000}data-cod-card-badge/.test(view));
ok('green is card spend', /cardSpend \? '#16a34a' : '#dc2626'/.test(view));
ok('red is not swiped', /'not_swiped'/.test(view) && /Not swiped/.test(view));
ok('clicking toggles between the two states',
  /onClick=\{\(\) => setFormData\(\(p\) => \(\{ \.\.\.p, cod_card_spend_expected: p\.cod_card_spend_expected === false \}\)\)\}/.test(view));
ok('it only appears once a COD amount exists', /formData\.cod_total_amount_required > 0 && \(\(\) => \{/.test(view));
ok('ticking COD Required defaults the badge to green',
  /cod_total_amount_required: 0, \.\.\.\(checked \? \{ cod_card_spend_expected: true \} : \{\}\)/.test(view));
ok('it is a real button (keyboard and screen reader reachable)',
  /<button[\s\S]{0,900}aria-pressed=\{cardSpend\}/.test(view));
ok('it respects the saving lock', /<button[\s\S]{0,600}disabled=\{isSaving\}/.test(view));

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

console.log(`\ncheck:cod-card-badge — ${pass} passed, ${failures.length} failed`);
if (failures.length) {
  failures.forEach((f) => console.log(`  FAIL ${f}`));
  process.exit(1);
}
console.log('  Square card badge on Add to Route + Edit Delivery');
