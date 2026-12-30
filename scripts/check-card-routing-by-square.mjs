// Guard: a COD's money and its charge belong to the card SQUARE booked them on,
// not the store's configured card, and the same collection can never be credited
// on two cards.
// Owner report Dec 29 2026: "Somehow the balances on the Square Balance page are
// off too. The Page is showing the following differences from the actual Square
// Account. The error is coming from the Bonnie Doon Card mostly but also
// Callingwood is out by these values. Card: +$36.73, Fees: +$0.73, Loan: -$6.06."
// Every Scona COD rings on the Callingwood card (Ksenia Arontz 12/24 + 12/28,
// Gerald Chiselett, Anastasia Lasaga, Jennifer Dubr, Wendy Paustian) while
// Scona's store record points at the Bonnie Doon location, so the $36.73 Credit
// was credited to BD at BD's 16.5% loan (6.06, folder 0.73) instead of
// Callingwood's real 17.25% (634, 73), its 36.73 charge was deducted off BD, and
// Callingwood re-credited the same settled 28.74 as an unlinked arrival.
import fs from 'fs';

const hook = fs.readFileSync('src/components/square/useSquareBalancesSummary.js', 'utf8');
const backend = fs.readFileSync('base44/functions/squareBalancesCompute/entry.ts', 'utf8');
const code = (s) => s.split('\n').filter((l) => !l.trim().startsWith('//') && !l.trim().startsWith('*')).join('\n');

let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log(`  ok  ${name}`); } else { fail++; console.log(`  FAIL ${name}`); } };

console.log('check:card-routing-by-square');

const h = code(hook), b = code(backend);

ok('the client reads the card each COD settled on', /export async function loadDeliveryCardLocationMap/.test(h));
ok('it is built from Square\'s collected rows, not the store map', /loadSquareCardCollectedRows\(cfg, userId\)/.test(h));
ok('a collected row without a delivery or location is skipped', /if \(!r\?\.delivery_id \|\| !r\?\.location_id\) continue;/.test(h));
ok('the first collected row for a delivery wins', /if \(!m\.has\(k\)\) m\.set\(k, String\(r\.location_id\)\);/.test(h));

ok('credits route by the card that took the money', /const cardLocByDelivery = await loadDeliveryCardLocationMap\(cfg, userId\);[\s\S]{0,220}const locOfDelivery = \(d\) =>/.test(h));
ok('the store card is only the fallback', /locOfDelivery = \(d\) => \(d\?\.id && cardLocByDelivery\.get\(String\(d\.id\)\)\) \|\| storeToLoc\.get\(String\(d\?\.store_id \|\| ''\)\) \|\| null/.test(h));
ok('the delivery credit uses it', /let locId = locOfDelivery\(d\);/.test(h));
ok('the COD charge uses it too', (h.match(/const locId = locOfDelivery\(d\);/g) || []).length >= 3);

ok('one payment can only be credited once across cards', /const creditedPaymentsGlobal = new Set\(\);/.test(h));
ok('every credited payment is recorded globally', /creditedPaymentsGlobal\.add\(key\);/.test(h));
ok('the arrival pass consults the global set', /creditedPaymentsGlobal\.has\(_srcPay\) \|\| creditedPaymentsByLoc\.get\(locId\)\?\.has\(_srcPay\)/.test(h));

ok('the backend builds the same delivery -> card map', /const cardLocByDelivery = new Map<string, string>\(\);/.test(b));
ok('the backend reads Square\'s collected rows for it', /entry_kind: 'collected'/.test(b));
ok('the backend resolves a delivery through it', /const locOfDelivery = \(d: any\) =>/.test(b));
ok('the backend credits by it', /let locId = locOfDelivery\(d\);/.test(b));
ok('the backend charges by it', (b.match(/const locId = locOfDelivery\(d\);/g) || []).length >= 3);

// ── a refund row follows the card the refund is processed on ────────────────
const view = fs.readFileSync('src/components/square/SquareBalancesView.jsx', 'utf8');
const v = code(view);
ok('the refund row card comes from the store, not the catalogue item', /const rowLocId = refundPending\s*\n?\s*\? \(storeToLocNow\.get\(String\(it\.store_id \|\| ''\)\) \|\| it\.location_id\)\s*\n?\s*: it\.location_id;/.test(v));
ok('a non-refund row keeps the card that was charged', /: it\.location_id;/.test(v));
ok('the row is pushed onto the refund card', /byLoc\.get\(rowLocId\)\.push\(\{/.test(v));
ok('the store map it uses is the IDB-first one', /const storeToLocNow = await buildStoreToLocMap\(\)\.catch\(\(\) => new Map\(\)\);/.test(v));
ok('the refund CREDIT lands on the store card via locOfDelivery', /const agg = aggFor\(locId\);/.test(h) && /let locId = locOfDelivery\(d\);/.test(h));

// ── one card per refund ─────────────────────────────────────────────────────
ok('a shared helper drops a refund row off the wrong card', /function dropOffCardRefundRows\(byLoc, cardOfDelivery\)/.test(v));
ok('the helper keeps rows that are not refunding', /if \(!r \|\| !r\.refunding\) return true;/.test(v));
ok('the helper compares the delivery card with the card being painted', /return !card \|\| String\(card\) === String\(locId\);/.test(v));
ok('the catalogue sweep records delivery -> refund card', /if \(refundPending && it\.delivery_id\) refundCardByDelivery\.set\(String\(it\.delivery_id\), rowLocId\);/.test(v));
ok('the sweep output is cleaned before it is stored', /Object\.assign\(out, dropOffCardRefundRows\(out, refundCardByDelivery\.get\)\);/.test(v));
ok('the map is published for the snapshot path', /refundCardByDeliveryRef\.current = refundCardByDelivery;/.test(v));
ok('snapshot hydration drops the stale twin before painting', /const _refundClean = dropOffCardRefundRows\(data\.catalogUncollected, refundCardByDeliveryRef\.current\.get\.bind\(refundCardByDeliveryRef\.current\)\);/.test(v));
ok('hydration republishes the cleaned rows, not the twin', /data = \{ \.\.\.data, catalogUncollected: _refundClean \};/.test(v));
ok('the render drops a refund row whose card is another card', /filter\(\(it\) => !\(it\.refunding && it\.refundCardLoc && String\(it\.refundCardLoc\) !== String\(loc\.location_id\)\)\)/.test(v));

console.log(`\n${pass}/${pass + fail} assertions pass`);
process.exit(fail ? 1 : 0);
