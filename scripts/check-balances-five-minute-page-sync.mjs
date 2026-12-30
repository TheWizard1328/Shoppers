#!/usr/bin/env node
// OWNER SPEC (Dec 30 2026): "when any device opens the square balance page
// [it] pulls the data from the offline database[s] and if the idb has not been
// updated [in] longer than 5 minutes then we pull a fresh sync, publish, the
// websockets everybody gets an update as long as there's changes made, but if
// the offline database and the online databases match then we don't need to do
// any kind of publishing [to] other devices."
import fs from 'node:fs';
let pass = 0; const fails = [];
const ok = (n, c) => { c ? pass++ : fails.push(n); };
const view = fs.readFileSync('src/components/square/SquareBalancesView.jsx', 'utf8');
const hook = fs.readFileSync('src/components/square/useSquareBalancesSummary.js', 'utf8');

// ── the marker ──────────────────────────────────────────────────────────────
ok('a per-device page-sync marker exists', /LS_BAL_PAGE_SYNC = 'rxdeliver_square_balances_page_sync_at'/.test(view));
ok('the window is five minutes', /BAL_PAGE_SYNC_MIN_MS = 5 \* 60_000/.test(view));
ok('freshness is computed from the marker', /pageSyncFreshRef\.current = _pageSyncAt > 0 && \(Date\.now\(\) - _pageSyncAt\) < BAL_PAGE_SYNC_MIN_MS/.test(view));
ok('the page logs that it opened from IDB', /page sync skipped — IDB synced/.test(view));

// ── inside five minutes: IDB only, no shared-snapshot read ──────────────────
const mountIdx = view.indexOf('let painted = false;');
const sharedIdx = view.indexOf('await fetchLatestSharedSnapshot()', mountIdx);
const idbIdx = view.indexOf('getSummarySnapshot(configRef.current || null)', mountIdx);
ok('the shared online snapshot is read only when the marker is stale', view.slice(mountIdx, sharedIdx).includes('if (pageSyncFreshRef.current) {') && view.slice(mountIdx, sharedIdx).includes('} else {'));
ok('the IDB snapshot is painted after it', idbIdx > sharedIdx && idbIdx > -1);
ok('a marker with no IDB snapshot still syncs', /no IDB snapshot on this device — syncing now despite the 5-minute marker/.test(view));

// ── the Square pull is gated on the same marker ─────────────────────────────
ok('the boot Square sync is gated by the marker', /if \(ownerCanEditRef\.current && !pageBootCancelled && !pageSyncFreshRef\.current\) \{/.test(view));
ok('the boot sync stamps the marker when it finishes', /localStorage\.setItem\(LS_BAL_PAGE_SYNC, String\(Date\.now\(\)\)\);/.test(view));
ok('a manual Refresh Square stamps it too', (view.match(/localStorage\.setItem\(LS_BAL_PAGE_SYNC, String\(Date\.now\(\)\)\);/g) || []).length >= 2);
ok('the old 90s page gate is gone', !/page-load COD sync skipped — synced within the last 90s/.test(view));

// ── publish only when the numbers moved ─────────────────────────────────────
ok('the publish path builds a signature', /sig = summaryPayloadSignature\(snap\)/.test(view));
ok('an identical payload returns before publishing', /if \(sig && sig === publishedSig\)[\s\S]{0,220}return;/.test(view));
ok('the signature is remembered only after a successful publish', /publishFromBalancesPage\(snap,[\s\S]{0,300}\.then\(\(\) => \{ if \(sig\)/.test(view));
ok('the shadow page still never publishes', /if \(!shadowMode\) \{\n      publishFromBalancesPage/.test(view));
ok('the signature is exported for testing', /export const summaryPayloadSignature =/.test(hook));
ok('row-snapshot writes still skip unchanged rows', /if \(sig === rowsPersistSigRef\.current\) return; \/\/ unchanged — no write/.test(view));

// ── the signature itself: stable, cent-precise, timestamp-free ──────────────
const src = hook.slice(hook.indexOf('const _stableSig ='), hook.indexOf('export const publishFromBalancesPage'))
  .replace('export const summaryPayloadSignature', 'const summaryPayloadSignature');
const { summaryPayloadSignature } = new Function(`${src}; return { summaryPayloadSignature };`)();
const loc = (card, loan, name = 'Bonnie Doon') => new Map([['L1', { name, cardEstimate: card, loanRemaining: loan, codAvg: 12, sweptOut: 0, pendingDeducted: 0, pendingDeductCount: 0, storeCardSpend: 0, level: 'ok' }]]);
const base = { byLocId: loc(88.22, 2228.05), payouts: [], deliveryCredits: new Map(), codOutstandingDetailed: { L1: [{ amount: 12.06 }] }, weeklyByLoc: { L1: 120 }, config: { loan_rate: 0.165, folder_rate: 0.02, trued_up_at: 'T1' } };
ok('the same numbers in a different key order sign the same', summaryPayloadSignature(base) === summaryPayloadSignature({ config: base.config, weeklyByLoc: base.weeklyByLoc, codOutstandingDetailed: base.codOutstandingDetailed, deliveryCredits: new Map(), payouts: [], byLocId: loc(88.22, 2228.05) }));
ok('float noise does not fake a change', summaryPayloadSignature(base) === summaryPayloadSignature({ ...base, byLocId: loc(88.2200000001, 2228.05) }));
ok('one cent on a card signs differently', summaryPayloadSignature(base) !== summaryPayloadSignature({ ...base, byLocId: loc(88.23, 2228.05) }));
ok('a loan change signs differently', summaryPayloadSignature(base) !== summaryPayloadSignature({ ...base, byLocId: loc(88.22, 2228.06) }));
ok('a new COD row signs differently', summaryPayloadSignature(base) !== summaryPayloadSignature({ ...base, codOutstandingDetailed: { L1: [{ amount: 12.06 }, { amount: 4 }] } }));
ok('a true-up signs differently', summaryPayloadSignature(base) !== summaryPayloadSignature({ ...base, config: { ...base.config, trued_up_at: 'T2' } }));
ok('an empty payload signs without throwing', typeof summaryPayloadSignature() === 'string');

console.log(`${pass}/${pass + fails.length} assertions pass`);
if (fails.length) { console.log('FAILED:'); fails.forEach((f) => console.log(' -', f)); }
process.exit(fails.length ? 1 : 0);
