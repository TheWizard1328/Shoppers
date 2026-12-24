#!/usr/bin/env node
/**
 * check:refund-return-gate
 *
 * OWNER RULE (Dec 24 2026): "a refund request should only be sent out to the
 * dispatchers and app owner if the failed delivery has had its return button
 * clicked because we are still able to collect on those failed cods if the
 * delivery is retried successfully later. So it's only once the failed delivery
 * has had its return button clicked that the refund requested path should be ran
 * not when the delivery is marked failed."
 *
 * Pins the trigger to the RETURN: the gate must reject a plain failed COD and
 * accept every marker the return button writes.
 */
import { readFileSync } from 'node:fs';
import { hasReturnRecorded } from '../src/components/utils/refundReturnGate.js';

const ok = [];
const fail = [];
const check = (name, cond, detail = '') => (cond ? ok.push(name) : fail.push(`${name}${detail ? ' — ' + detail : ''}`));
const eq = (name, actual, expected) => check(name, Object.is(actual, expected), `got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);

const failedCod = (extra = {}) => ({ id: 'D1', status: 'failed', cod_total_amount_required: 12.5, delivery_notes: '', ...extra });

// 1. Failure alone is not a refund request — the whole point of the rule.
eq('a failed COD with no return does not raise the badge', hasReturnRecorded(failedCod()), false);
eq('a failed COD with ordinary notes does not raise the badge',
  hasReturnRecorded(failedCod({ delivery_notes: '[FAILED] Patient Unavailable' })), false);

// 2. Every marker the return button writes is accepted.
eq('[Returned] note is a return', hasReturnRecorded(failedCod({ delivery_notes: '[Returned] Nov 21, 26' })), true);
eq('a hand-typed brace still counts (Catalina Cammayo, Dec 15 2026)',
  hasReturnRecorded(failedCod({ delivery_notes: '[Returned} Nov 21, 26' })), true);
eq('[DMR Return] note is a return', hasReturnRecorded(failedCod({ delivery_notes: '[DMR Return] Dec 1, 26' })), true);
eq('cod_returned_at alone is a return', hasReturnRecorded(failedCod({ cod_returned_at: '2026-12-24T18:00:00.000Z' })), true);
eq('a return on a later note line still counts',
  hasReturnRecorded(failedCod({ delivery_notes: '[FAILED] Refused\n[Returned] Dec 24, 26' })), true);

// 3. A retry is not a return: the money is being collected, so it must not gate.
eq('[Retried] alone is not a return', hasReturnRecorded(failedCod({ delivery_notes: '[Retried} Nov 21, 26' })), false);

// 4. Missing shapes never throw and never raise the badge.
eq('null delivery', hasReturnRecorded(null), false);
eq('undefined delivery', hasReturnRecorded(undefined), false);
eq('a bare string', hasReturnRecorded('Returned'), false);
eq('an unclosed marker is not a return', hasReturnRecorded(failedCod({ delivery_notes: '[Returned' })), false);

// 5. The banner is actually wired to the gate.
const banner = readFileSync(new URL('../src/components/dashboard/DispatcherRefundBanner.jsx', import.meta.url), 'utf8');
check('the banner imports the gate', banner.includes('hasReturnRecorded } from "@/components/utils/refundReturnGate"'), 'missing import');
check('the banner REQUIRES a return', banner.includes('if (!hasReturnRecorded(d)) return false;'), 'the requirement is missing');
check('a return no longer CLEARS the row', !/if \(\s*\/\\\[returned/.test(banner), 'the old clearing test is still there');
check('cod_returned_at no longer clears the row', !banner.includes("if (String(d.cod_returned_at || '')) return false;"), 'the old clearing stamp check is still there');
check('a retry still clears the row', /if \(\s*\/\\\[retried\[\\s\\\]}\]\/i\.test\(notes\)\) return false;/.test(banner), 'the retried clear must stay');

console.log(`\ncheck:refund-return-gate — ${ok.length} passed, ${fail.length} failed`);
if (fail.length) { fail.forEach((f) => console.error('  FAIL ' + f)); process.exit(1); }
console.log('  a failed COD raises a refund request only once its return is recorded');
