#!/usr/bin/env node
/**
 * check:refund-retry-collected
 *
 * OWNER REPORT (Dec 24 2026): "that bevelry Fails COD is still there."
 *
 * Marianna Stopka's $16.37 Beverly stop failed on Dec 10 and its Rx was
 * re-delivered on Dec 16 for the same $16.37, paid in cash — but the reissue got a
 * NEW PUID (cmV -> lbO) and carried no redelivery note, so the badge's retry test
 * could not see it and the row never left.
 *
 * Rule: a failed COD is cleared by a LATER completed delivery for the same patient
 * when it is the same prescription chain (same PUID), OR a redelivery note, OR the
 * same store owing exactly the same COD with the money actually taken.
 */
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../src/components/dashboard/DispatcherRefundBanner.jsx', import.meta.url), 'utf8');
const ok = [], fail = [];
const check = (n, c, d = '') => (c ? ok.push(n) : fail.push(`${n}${d ? ' — ' + d : ''}`));

check('the retry test still honours the same PUID', src.includes('const samePuid = !!puid && String(x.puid || \'\') === puid;'));
check('the retry test still honours a redelivery note', src.includes('const redelivery = /redeliver/i.test(String(x.delivery_notes || \'\'));'));
check('the retry test reads the money taken', src.includes('const money = (rec) => {'));
check('the retry test compares the COD owed', src.includes('Math.abs(Number(x.cod_total_amount_required || 0) - owed) < 0.005'));
check('the retry test requires the same store', src.includes("String(x.store_id || '') === String(d.store_id || '')"));
check('the retry test requires the money', src.includes('&& money(x) >= owed - 0.005;'));
check('the new arm is part of the clear', src.includes('return samePuid || redelivery || sameMoney;'));

// Behaviour: the exact live pair, plus the near-misses that must NOT clear.
const money = (rec) => {
  const ledger = (Array.isArray(rec?.cod_payments) ? rec.cod_payments : []).reduce((s, p) => s + (Number(p?.amount) || 0), 0);
  if (ledger > 0) return ledger;
  const collected = Number(rec?.cod_collected_amount || 0);
  if (collected > 0) return collected;
  return rec?.cod_confirmed_collected ? Number(rec?.cod_total_amount_required || 0) : 0;
};
const clears = (d, x) => {
  if (x.id === d.id) return false;
  const base = String(d.delivery_date || '').slice(0, 10), xk = String(x.delivery_date || '').slice(0, 10);
  if (!xk || xk <= base) return false;
  if (String(x.status || '').toLowerCase() !== 'completed') return false;
  const puid = String(d.puid || '');
  if ((puid && String(x.puid || '') === puid) || /redeliver/i.test(String(x.delivery_notes || ''))) return true;
  const owed = Number(d.cod_total_amount_required || 0);
  return owed > 0
    && Math.abs(Number(x.cod_total_amount_required || 0) - owed) < 0.005
    && String(x.store_id || '') === String(d.store_id || '')
    && money(x) >= owed - 0.005;
};

const failed = { id: 'f1', puid: 'cmV', store_id: 'beverly', cod_total_amount_required: 16.37, delivery_date: '2026-12-10' };
const retryPaid = { id: 'r1', puid: 'lbO', store_id: 'beverly', cod_total_amount_required: 16.37, status: 'completed', delivery_date: '2026-12-16', cod_payments: [{ type: 'Cash', amount: 16.37 }] };
const retryUnpaid = { ...retryPaid, id: 'r2', cod_payments: [] };
const retryOtherStore = { ...retryPaid, id: 'r3', store_id: 'kingsway' };
const retryOtherAmount = { ...retryPaid, id: 'r4', cod_total_amount_required: 18.37, cod_payments: [{ type: 'Cash', amount: 18.37 }] };
const retryEarlier = { ...retryPaid, id: 'r5', delivery_date: '2026-12-09' };
const retryStillFailed = { ...retryPaid, id: 'r6', status: 'failed' };
const samePuid = { ...retryUnpaid, id: 'r7', puid: 'cmV' };
const redeliveryNote = { ...retryUnpaid, id: 'r8', puid: 'zzz', delivery_notes: '[Redelivery] From Dec 10, 26' };

check('the live Beverly pair now clears', clears(failed, retryPaid) === true);
check('an unpaid retry does not clear', clears(failed, retryUnpaid) === false);
check('another store at the same amount does not clear', clears(failed, retryOtherStore) === false);
check('another amount at the same store does not clear', clears(failed, retryOtherAmount) === false);
check('an earlier completed stop does not clear', clears(failed, retryEarlier) === false);
check('a still-failed sibling does not clear', clears(failed, retryStillFailed) === false);
check('the same PUID still clears without money', clears(failed, samePuid) === true);
check('a redelivery note still clears without money', clears(failed, redeliveryNote) === true);

console.log(`\ncheck:refund-retry-collected — ${ok.length} passed, ${fail.length} failed`);
if (fail.length) { fail.forEach((f) => console.error('  FAIL ' + f)); process.exit(1); }
console.log('  a reissued Rx delivered for the same money clears the failed attempt');
