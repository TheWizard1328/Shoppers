// Guard: a FAILED COD whose return was completed (cod_refund_requested open)
// reads 'Refunding' on Square Balances, not 'Failed' (owner rule Dec 29 2026:
// "the moment the delivery return is completed the item on the Square balances
// page should also transition from failed to refunding"). A failed COD has no
// catalogue item, so its row is delivery-derived and must carry the same
// pending-refund flag the catalogue rows use.
import fs from 'node:fs';
const view = fs.readFileSync('src/components/square/SquareBalancesView.jsx', 'utf8');
const list = fs.readFileSync('src/components/square/CardCodList.jsx', 'utf8');
let n = 0, bad = 0;
const ok = (c, m) => { n++; if (!c) { bad++; console.error('FAIL', m); } };
// the pending set is built from the shared helper
ok(/if \(dd\?\.id && isCodRefundRequested\(dd\)\) \{\s*\n\s*refundPendingIds\.add/.test(view), 'pending set uses isCodRefundRequested');
// the delivery-derived rows carry it
ok(/failed: it\.status === 'failed',\s*\n(?:.*\n){0,14}?\s*refunding: !!it\.delivery_id && refundPendingIdsRef\.current\.has\(String\(it\.delivery_id\)\),/.test(view), 'delivery-derived rows carry refunding from the pending set');
// the catalogue rows still carry it (unchanged path)
ok(/refunding: !!it\.refunding/.test(view), 'catalogue rows still carry refunding');
// the badge prefers Refunding over Failed
const label = list.match(/const statusLabel =[^;]+;/)?.[0] || '';
ok(/r\.refunding \? 'Refunding' :/.test(label) && /r\.failed \? 'Failed' :/.test(label) && label.indexOf("r.refunding") < label.indexOf("r.failed"), 'Refunding is tested before Failed in the badge label');
// a failed row keeps failed:true so the tender menu still opens on it
ok(/r\.failed && !r\.collected && canMarkSpend/.test(list), 'failed rows keep their tender menu');
console.log(`${n - bad}/${n} assertions pass`);
process.exit(bad ? 1 : 0);
