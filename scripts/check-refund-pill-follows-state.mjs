// Guard: the red "Refund requested" pill in DispatcherRefundBanner follows the
// delivery's own refund-request state on EVERY row kind, so a failed COD whose
// refund was requested (Bibloh Abdul Rauf, Dec 29 2026) reads the same as a
// driver-requested refund (Susan McKay). Which action Refunded runs stays tied
// to the row kind (_refundRequested).
import fs from 'node:fs';
const src = fs.readFileSync('src/components/dashboard/DispatcherRefundBanner.jsx', 'utf8');
let n = 0, bad = 0;
const ok = (c, m) => { n++; if (!c) { bad++; console.error('FAIL', m); } };
ok(/import \{ isCodRefundRequested \} from "@\/components\/square\/codRefundState"/.test(src), 'imports the shared isCodRefundRequested');
ok(/\{\(d\._refundRequested \|\| isCodRefundRequested\(d\)\) \? \(/.test(src), 'the pill renders for a flagged failed COD too');
ok(/const refundCount = sorted\.filter\(\(d\) => d\._refundRequested \|\| isCodRefundRequested\(d\)\)\.length;/.test(src), 'the pill count and title use the same state');
ok(/if \(d\?\._refundRequested\) \{\s*\n\s*const res = await refundCodDelivery/.test(src), 'the Refunded action is still chosen by row kind');
ok(!/\{d\._refundRequested \? \(\s*\n\s*<span className="inline-flex items-center gap-1 rounded-full bg-red-600/.test(src), 'the pill is no longer gated on row kind alone');
// the shared definition itself
const st = fs.readFileSync('src/components/square/codRefundState.js', 'utf8');
ok(/cod_refund_requested === true/.test(st), 'shared helper reads cod_refund_requested');
ok(/if \(isCodRefunded\(delivery\)\) return false;/.test(st), 'a processed refund is never "requested"');
console.log(`${n - bad}/${n} assertions pass`);
process.exit(bad ? 1 : 0);
