#!/usr/bin/env node
// Guard (owner report Dec 30 2026): "I've tried to mark this delivery as
// officially refunded five times but it won't go."
// A refund mark must always land on the DELIVERY (cod_refunded_at is what moves
// the row out of Uncollected), a half-finished mark must be repairable, and a
// failure must never be reported as success.
import fs from 'node:fs';
let pass = 0; const fails = [];
const ok = (n, c) => { c ? pass++ : fails.push(n); };
const read = (p) => fs.readFileSync(p, 'utf8');

const summary = read('src/components/square/useSquareBalancesSummary.js');
const start = summary.indexOf('export async function markFailedCodRefunded');
const end = summary.indexOf('function windowSinceFor(cfg)');
const mark = summary.slice(start, end);

ok('the mark function exists', start > -1 && end > start);
ok('an existing mark never short-circuits the stamp', !/if \(existing\[key\]\) return existing;/.test(mark));
ok('the delivery is read first', /base44\.entities\.Delivery\.filter\(\{ id: key \}/.test(mark));
ok('a hot read budget falls back to the local mirror', /getAllDeliveriesIdb\(\)/.test(mark));
ok('an unreadable delivery is a reported failure', /Could not read that delivery/.test(mark));
ok('the delivery write is not swallowed', /await base44\.entities\.Delivery\.update\(key, payload\);/.test(mark) && !/Delivery\.update\(key, payload\)\.catch/.test(mark));
ok('a failed write returns ok:false', /Could not mark the COD refunded:/.test(mark));
ok('the stamp is idempotent', /const alreadyStamped = !!String\(d\.cod_refunded_at \|\| ''\)/.test(mark));
ok('cod_refunded_at is what gets stamped', /cod_refunded_at: at/.test(mark));
ok('the marks map is written after the stamp', mark.indexOf('BOOKKEEPING ONLY') > mark.indexOf('Delivery.update(key, payload)'));
ok('success is reported only after the stamp', /return \{ ok: true, message: 'Marked refunded/.test(mark));
ok('the marks reader merges every duplicate row', /MERGE EVERY ROW/.test(read('src/components/square/useSquareBalancesSummary.js')));

// every caller must honour the result
const view = read('src/components/square/SquareBalancesView.jsx');
ok('the balances page honours the result', /if \(!res \|\| res\.ok !== true\) \{\s*\n\s*toast\.error/.test(view));
const banner = read('src/components/dashboard/DispatcherRefundBanner.jsx');
ok('the refund banner honours the result', /if \(!markRes \|\| markRes\.ok !== true\) throw/.test(banner));
const mgmt = read('src/pages/SquareManagement.jsx');
ok('the Square COD page honours the result', /if \(markRes\?\.ok === true\) toast\.success/.test(mgmt));

// the state model that moves the row
const state = read('src/components/square/codRefundState.js');
ok('a stamped delivery is REFUNDED, not requested', /export const isCodRefunded = \(delivery\) => !!String\(delivery\?\.cod_refunded_at/.test(state));
ok('refunded wins over requested', /if \(isCodRefunded\(delivery\)\) return false;/.test(state));
ok('a refunded row belongs in collected', /if \(isCodRefunded\(delivery\)\) return 'collected';/.test(state));

// the tender two writers set and two readers read now exists in the schema
const schema = read('base44/entities/Delivery.jsonc');
ok('cod_refunded_tender is in the Delivery schema', /"cod_refunded_tender": \{/.test(schema));
ok('the refund path still stamps it', /cod_refunded_tender: origTender/.test(read('src/components/square/codTenderActions.js')));

console.log(`${pass}/${pass + fails.length} assertions pass`);
if (fails.length) { console.log('FAILED:'); fails.forEach((f) => console.log(' -', f)); }
process.exit(fails.length ? 1 : 0);
