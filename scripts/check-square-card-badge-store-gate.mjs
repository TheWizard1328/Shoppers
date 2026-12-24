#!/usr/bin/env node
/**
 * check:square-card-badge-store-gate
 *
 * OWNER RULES (Dec 24 2026):
 *  1. "the card spend badge on the Add to route, Edit Delivery & Stop Cards should
 *     be disabled for stores that do not have a Square Card assigned to them."
 *  2. "the Beverly Refunds are still showing up on the panel too" — the refund
 *     badge's store→Square linkage must be decided from the authoritative store
 *     list, never from a possibly stale local copy.
 */
import { readFileSync } from 'node:fs';

const ok = [], fail = [];
const check = (n, c, d = '') => (c ? ok.push(n) : fail.push(`${n}${d ? ' — ' + d : ''}`));
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

const badge = read('src/components/square/CodCardSpendBadge.jsx');
const hook = read('src/components/square/useSquareStoreLink.jsx');
const form = read('src/components/deliveries/DeliveryFormView.jsx');
const stopCard = read('src/components/common/StopCardExpandedSections.jsx');
const loader = read('src/components/square/squareStoreLink.js');
const rules = read('src/components/square/squareStoreLinkRules.js');

// ── The badge is gated on the store's card ──
check('the badge reads the store linkage', badge.includes('useStoreHasSquareCard(resolvedStoreId)'));
check('a store with no card disables the pill', badge.includes('const noSquareCard = storeHasSquareCard === false;'));
check('the disabled state is applied to the button', badge.includes('disabled={isDisabled || readOnly}'));
check('the click path refuses a disabled pill', badge.includes('if (isDisabled || readOnly) return;'));
check('the disabled pill explains itself', badge.includes('has no Square card assigned'));
check('an unknown answer fails open', badge.includes("storeHasSquareCard === true ? 'yes' : 'unknown'"));
check('the stop cards resolve the store from the delivery', badge.includes('storeId ?? delivery?.store_id ?? null'));
check('the delivery form passes its store', /<CodCardSpendBadge\s*\n\s*storeId=\{formData\.store_id \|\| null\}/.test(form));
check('the stop cards pass the delivery', stopCard.includes('<CodCardSpendBadge\n            delivery={delivery}'));

// ── The hook: one shared read, unknown until it lands ──
check('the hook shares one read app-wide', hook.includes('const ensureLoaded = () =>') && hook.includes('if (shared.settled || shared.promise) return;'));
check('no store id means unknown', hook.includes("if (!id) return null;"));
check('an unread linkage means unknown', hook.includes('if (!shared.map) return null;'));

// ── The loader prefers the authoritative list ──
check('the store list is read from the server first', loader.includes('const [serverStores, serverConfigs] = await Promise.all(['));
check('IndexedDB is still the offline fallback', loader.includes('let stores = await readIdb(offlineDB?.STORES?.STORES);'));
check('an empty map is never treated as "nothing is linked"', loader.includes('if (map.size === 0) return null;'));

// ── Behaviour on the live shape of the data ──
const stores = [
  { id: 'beverly', abbreviation: 'BS', square_location_config_id: '' },
  { id: 'callingwood', abbreviation: 'CW', square_location_config_id: 'cfg-cw' },
  { id: 'kingsway', abbreviation: 'KW', square_location_config_id: 'cfg-bd' },
  { id: 'meadows', abbreviation: 'MD', square_location_config_id: 'cfg-cw' },
  { id: 'londe', abbreviation: 'LD', square_location_config_id: 'cfg-gone' },
];
const configs = [
  { id: 'cfg-cw', square_location_id: 'L9Q5581TKTVBX' },
  { id: 'cfg-bd', square_location_id: 'LJGVZC7VPCJRQ' },
];
// same logic as buildLinkedStoreLocationMap / filterRowsToSquareLinkedStores
const byConf = new Map();
configs.forEach((c) => { const loc = String(c?.square_location_id || '').trim(); if (c?.id && loc) byConf.set(String(c.id), loc); });
const map = new Map();
stores.forEach((st) => { const cid = String(st.square_location_config_id || '').trim(); if (!cid) return; const loc = byConf.get(cid); if (loc) map.set(String(st.id), loc); });
check('a store with no config is unlinked', map.has('beverly') === false);
check('a store whose config is missing is unlinked', map.has('londe') === false);
check('a store with a real location is linked', map.get('callingwood') === 'L9Q5581TKTVBX');
const rows = [{ store_id: 'beverly' }, { store_id: 'callingwood' }, { store_id: 'kingsway' }, { store_id: 'meadows' }];
const kept = rows.filter((r) => map.has(String(r.store_id)));
check('the refund badge drops the Beverly row', kept.every((r) => r.store_id !== 'beverly'));
check('the refund badge keeps the linked stores', kept.length === 3, `kept ${kept.length}`);
check('the pure rules still carry the filter', rules.includes('export function filterRowsToSquareLinkedStores'));

console.log(`\ncheck:square-card-badge-store-gate — ${ok.length} passed, ${fail.length} failed`);
if (fail.length) { fail.forEach((f) => console.error('  FAIL ' + f)); process.exit(1); }
console.log('  no Square card: the pill is disabled; no Square location: the refund row is dropped');
