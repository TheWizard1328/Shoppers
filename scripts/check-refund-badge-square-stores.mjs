#!/usr/bin/env node
/**
 * check:refund-badge-square-stores
 *
 * OWNER RULE (Dec 24 2026): "we need to make sure that the only refunds that show
 * in there are for stores that have a linked Square location. Because I'm seeing
 * one for Beverly but Beverly doesn't have a square card or Square location set
 * up for it."
 */
import { readFileSync } from 'node:fs';
import { buildLinkedStoreLocationMap, filterRowsToSquareLinkedStores } from '../src/components/square/squareStoreLinkRules.js';

const ok = [], fail = [];
const check = (n, c, d = '') => (c ? ok.push(n) : fail.push(`${n}${d ? ' — ' + d : ''}`));

// Real shape of the live stores and configs (8 configs, 15 stores, 11 linked).
const CFG_BD = '696d96b764781afc5b8cb0d8';   // Bonnie Doon / Kingsway / Lakeland / Sherwood
const CFG_CW = '696d98fc84ff1729bc0192ca';   // Callingwood / Hamptons / Meadows / Scona / SouthPoint / WestPark
const CFG_LD = '696d991da39d7e9f2448528a';   // Londonderry
const configs = [
  { id: CFG_BD, square_location_id: 'LJGVZC7VPCJRQ' },
  { id: CFG_CW, square_location_id: 'L9Q5581TKTVBX' },
  { id: CFG_LD, square_location_id: 'L3KB5GVRT8XBS' },
  { id: 'cfg-empty', square_location_id: '' },        // config with no location id
];
const stores = [
  { id: 'st-cw', name: 'Callingwood', abbreviation: 'CW', square_location_config_id: CFG_CW },
  { id: 'st-bs', name: 'Beverly', abbreviation: 'BS', square_location_config_id: '' },
  { id: 'st-ms', name: 'My Store', abbreviation: 'MS', square_location_config_id: null },
  { id: 'st-rc', name: 'Rite-Choice', abbreviation: 'RC' },
  { id: 'st-rb', name: 'Riverbend', abbreviation: 'RB', square_location_config_id: '' },
  { id: 'st-orphan', name: 'Orphan', abbreviation: 'OR', square_location_config_id: 'cfg-missing' },
  { id: 'st-empty', name: 'EmptyCfg', abbreviation: 'EC', square_location_config_id: 'cfg-empty' },
];

// ── The linkage map ──
const map = buildLinkedStoreLocationMap(stores, configs);
check('a store with a linked config maps to its location', map.get('st-cw') === 'L9Q5581TKTVBX');
check('Beverly is not linked', !map.has('st-bs'));
check('a store with no config id is not linked', !map.has('st-ms') && !map.has('st-rc') && !map.has('st-rb'));
check('a config id pointing at a missing config is not linked', !map.has('st-orphan'));
check('a config with no square_location_id is not linked', !map.has('st-empty'));
check('only the linked store survived', map.size === 1);
check('empty input never throws', buildLinkedStoreLocationMap(null, null).size === 0);

// ── The filter ──
const rows = [
  { id: 'r1', store_id: 'st-cw', cod_total_amount_required: 3.05 },
  { id: 'r2', store_id: 'st-bs', cod_total_amount_required: 16.37 },   // the reported Beverly row
  { id: 'r3', store_id: '', cod_total_amount_required: 5 },
  { id: 'r4', store_id: 'st-rb', cod_total_amount_required: 7 },
  { id: 'r5', store_id: 'st-orphan', cod_total_amount_required: 9 },
];
const kept = filterRowsToSquareLinkedStores(rows, map).map((r) => r.id);
check('the Beverly refund is dropped', !kept.includes('r2'));
check('the Callingwood refund stays', kept.includes('r1'));
check('an unlinked store is dropped', !kept.includes('r4'));
check('a store whose config has no location is dropped', !kept.includes('r5'));
check('a row with no store is dropped (nothing to mark on Square)', !kept.includes('r3'));
check('exactly one row survives', kept.length === 1);

// ── Fail-open when the linkage cannot be read ──
check('an unreadable linkage keeps every row', filterRowsToSquareLinkedStores(rows, null).length === rows.length);
check('null rows never throws', filterRowsToSquareLinkedStores(null, map).length === 0);

// ── Wiring ──
const banner = readFileSync(new URL('../src/components/dashboard/DispatcherRefundBanner.jsx', import.meta.url), 'utf8');
check('the banner imports the linkage', banner.includes('@/components/square/squareStoreLink'));
check('the linkage is read offline-first and cached', readFileSync(new URL('../src/components/square/squareStoreLink.js', import.meta.url), 'utf8').includes('offlineDB?.STORES?.SQUARE_LOCATION_CONFIGS'));
check('the filter runs on BOTH kinds of row', banner.includes('filterRowsToSquareLinkedStores([...stillNeeded, ...refundRows]'));
check('the filtered list is what the banner renders', /const combined = filterRowsToSquareLinkedStores\(\[\.\.\.stillNeeded, \.\.\.refundRows\], linkedStores\);/.test(banner) && banner.includes('setRows(combined.map('));

console.log(`\ncheck:refund-badge-square-stores — ${ok.length} passed, ${fail.length} failed`);
if (fail.length) { fail.forEach((f) => console.error('  FAIL ' + f)); process.exit(1); }
console.log('  the refund badge only lists stores that can be refunded on Square');
