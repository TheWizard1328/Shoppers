#!/usr/bin/env node
// OWNER REPORT (Jan 1 2027): "the Payroll Summary PDF generator is off by a full
// pay roll cycle. The PDF for Dec 1 to 15 2026 is showing the data for Dec 16 to
// 31 2026, but at the same time there is some data on the PDF for Dec 16 to 31
// 2026 that does not correspond to anything I can see in the actual data."
//
// Two causes, both guarded here:
//   1. The PDF printed every stored row, including bulk-made drafts whose cycle is
//      shifted a day off the real one (Nov 15-29, Nov 30-Dec 14), so the list ran
//      a cycle out of step and the range total counted them.
//   2. Robert's Dec 16-31 record had been overwritten with a SMALLER delivery set
//      (306 -> 228 deliveries, gross 2,232.15 -> 1,617.87). A payroll sync or a
//      confirm must never replace delivery-backed totals with fewer deliveries.
import fs from 'node:fs';
const read = (p) => fs.readFileSync(p, 'utf8');
const pdf = read('src/components/payroll/payrollSummaryRangePdf.jsx');
const comp = read('src/components/payroll/payrollCompleteness.js');
const sync = read('src/components/utils/payrollEntitySync.jsx');
const card = read('src/components/payroll/PayrollSummaryCard.jsx');
let fail = 0;
const ok = (c, l) => { console.log(`  ${c ? 'ok  ' : 'FAIL'} ${l}`); if (!c) fail++; };

// ── run the real helpers ─────────────────────────────────────────────────────
const strip = (src) => src.split('\n').filter((l) => !/^\s*import\s/.test(l)).join('\n').replace(/^export /gm, '');
const comps = new Function(`${strip(comp)}\nreturn { liveTotalsShrinkRecord, keepStoredDeliveryTotals };`)();
const pdfApi = new Function(`
  const roundCurrency=(v)=>v; const sumDeductionAmounts=()=>0; const toast={}; const savePdfCrossPlatform=()=>{};
  const jsPDF=function(){};
  ${strip(pdf.slice(0, pdf.indexOf('/**\n * Build and open the summary PDF.')))}
  return { isRealSemiMonthlyCycle, dropNonCycleRecords };`)();

const row = (start, end, extra = {}) => ({ driver_id: 'R', pay_period_start: start, pay_period_end: end, pay_period_type: 'semimonthly', ...extra });
ok(pdfApi.isRealSemiMonthlyCycle(row('2026-12-01', '2026-12-15')), 'Dec 1-15 is a real cycle');
ok(pdfApi.isRealSemiMonthlyCycle(row('2026-12-16', '2026-12-31')), 'Dec 16-31 is a real cycle');
ok(pdfApi.isRealSemiMonthlyCycle(row('2026-02-16', '2026-02-28')), 'Feb 16-28 is a real cycle');
ok(!pdfApi.isRealSemiMonthlyCycle(row('2026-11-15', '2026-11-29')), 'Nov 15-29 (shifted bulk draft) is not a cycle');
ok(!pdfApi.isRealSemiMonthlyCycle(row('2026-11-30', '2026-12-14')), 'Nov 30-Dec 14 (shifted bulk draft) is not a cycle');
const list = [
  row('2026-11-01', '2026-11-15'), row('2026-11-15', '2026-11-29'), row('2026-11-16', '2026-11-30'),
  row('2026-11-30', '2026-12-14'), row('2026-12-01', '2026-12-15'), row('2026-12-16', '2026-12-31'),
];
const kept = pdfApi.dropNonCycleRecords(list).map((r) => r.pay_period_start + '..' + r.pay_period_end).sort();
ok(kept.length === 4 && !kept.includes('2026-11-15..2026-11-29') && !kept.includes('2026-11-30..2026-12-14'),
  'Robert\'s list keeps the four real cycles and drops both shifted drafts');
const weekly = { driver_id: 'S', pay_period_start: '2026-10-19', pay_period_end: '2026-10-25', pay_period_type: 'weekly' };
ok(pdfApi.dropNonCycleRecords([weekly]).length === 1, 'a weekly row is left exactly as stored');
const dupe = [row('2026-12-16', '2026-12-31', { updated_date: '2027-01-01T10:00:00' }), row('2026-12-16', '2026-12-31', { updated_date: '2027-01-02T01:00:00', marker: 'new' })];
ok(pdfApi.dropNonCycleRecords(dupe).length === 1 && pdfApi.dropNonCycleRecords(dupe)[0].marker === 'new', 'two rows for one cycle keep the newest');

// ── the completeness rule, with Robert's real numbers ────────────────────────
const stored = { status: 'driver_finalized', total_deliveries: 306, net_pay: 2232.15, tax_amount: 111.61 };
ok(comps.liveTotalsShrinkRecord(stored, { totalDeliveries: 228 }) === true, '228 live against 306 stored is refused (Robert, Dec 16-31)');
ok(comps.liveTotalsShrinkRecord(stored, { totalDeliveries: 306 }) === false, 'the same 306 passes');
ok(comps.liveTotalsShrinkRecord(stored, { totalDeliveries: 320 }) === false, 'more deliveries than stored passes');
ok(comps.liveTotalsShrinkRecord(stored, { totalDeliveries: 305 }) === true, 'a confirmed record may not lose even one delivery');
ok(comps.liveTotalsShrinkRecord({ status: 'draft', total_deliveries: 300 }, { totalDeliveries: 296 }) === false, 'a draft may dip by a couple of percent (a cancelled stop)');
ok(comps.liveTotalsShrinkRecord({ status: 'draft', total_deliveries: 300 }, { totalDeliveries: 228 }) === true, 'a draft may not lose a quarter of its deliveries');
ok(comps.liveTotalsShrinkRecord({ status: 'draft', total_deliveries: 0 }, { totalDeliveries: 5 }) === false, 'an empty record takes any first count');
const kept2 = comps.keepStoredDeliveryTotals(stored, { total_deliveries: 228, net_pay: 1617.87, tax_amount: 80.89, driver_notes: 'n', status: 'driver_finalized' });
ok(kept2.total_deliveries === 306 && kept2.net_pay === 2232.15 && kept2.tax_amount === 111.61, 'kept totals come from the stored record');
ok(kept2.driver_notes === 'n' && kept2.status === 'driver_finalized', 'what the user actually changed still goes through');

// ── the printed Net must be the card's Net (owner, Jan 1 2027) ───────────────
const pdfVals = new Function(`const roundCurrency=(v)=>Math.round((Number(v)||0)*100)/100; const sumDeductionAmounts=(l)=>(l||[]).reduce((a,d)=>a+(Number(d?.amount)||0),0); ${strip(pdf.slice(0, pdf.indexOf('/**\n * Build and open the summary PDF.')))}\nreturn { summaryValuesForRecord };`)();
const robert = {
  net_pay: 2232.15, tax_amount: 111.61, total_deductions: 429.54,
  bonus_pay: 542.20, app_fee_amount: 543.15, deductions: [{ name: 'Car', amount: 429.54 }],
};
const v = pdfVals.summaryValuesForRecord(robert);
ok(v.gross === 2232.15 && v.tax === 111.61 && v.deductions === 429.54, 'Robert Dec 16-31 prints the card\'s Gross, Tax and Deductions');
ok(v.bonus === 542.20 && v.appFees === 543.15, 'the Bonus and App Fee print as their own rows');
ok(v.net === 2999.57, `the printed Net is the card's 2,999.57 (got ${v.net})`);
ok(Math.abs((v.gross + v.tax - v.deductions + v.bonus + v.appFees) - v.net) < 0.005, 'the printed lines add up to the printed Net');
const noBonus = pdfVals.summaryValuesForRecord({ ...robert, bonus_pay: 0 });
ok(noBonus.net === 2457.37, 'a period with no bonus is unchanged (2,457.37)');
ok(/if \(!isZeroAmount\(values\.bonus\)\) line\('Bonus'/.test(pdf), 'the section prints a Bonus row when there is one');
ok(/if \(!isZeroAmount\(totals\.bonus\)\) line\('Bonus'/.test(pdf), 'the range total prints a Bonus row when there is one');

// ── wiring ───────────────────────────────────────────────────────────────────
ok(/const rows = dropNonCycleRecords\(/.test(pdf), 'the PDF filters its rows through dropNonCycleRecords');
ok(/import \{ liveTotalsShrinkRecord \} from '@\/components\/payroll\/payrollCompleteness';/.test(sync), 'the payroll sync imports the guard');
ok(/const liveIsShort = canSyncTotals && liveTotalsShrinkRecord\(record, data\);/.test(sync), 'the sync asks whether the live read is short');
ok(/if \(canSyncTotals && !liveIsShort\) \{/.test(sync), 'the sync skips the totals rewrite on a short read');
ok(/import \{ liveTotalsShrinkRecord, keepStoredDeliveryTotals \} from '\.\/payrollCompleteness';/.test(card), 'the card imports both helpers');
ok(/liveTotalsShrinkRecord\(existingRecord, driverData\)/.test(card), 'the confirm writer checks for a short read');
ok(/recordToWrite = keepStoredDeliveryTotals\(existingRecord, payrollRecord\);/.test(card), 'the confirm writer keeps the stored totals when short');

console.log(fail === 0 ? '\nAll payroll-summary-pdf-cycles checks passed.' : `\n${fail} check(s) failed.`);
process.exit(fail === 0 ? 0 : 1);
