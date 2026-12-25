#!/usr/bin/env node
/**
 * check:collected-rolls-at-5am
 *
 * OWNER REPORT (Dec 25 2026): "i am also still seeing a collected item from
 * yesterday in the Balances page for the CW card." The Callingwood row was a
 * 10.57 Debit collected on Dec 24 (spend 20:57Z, done 14:57) and the fresh
 * builder already drops it — its gate needs a today collection moment. What
 * survived was a PAINT path: a stored snapshot row with no sortMs was kept
 * unconditionally ("leave it to the compute"), so a snapshot written before rows
 * carried sortMs could show yesterday's collection on the card for ever,
 * especially on a day with no new sales to overwrite it.
 *
 * This guard pins both halves:
 *   1. the stored-row filter falls back to the row's own printed day,
 *   2. the assembled Collected list is filtered at render time with the same rule,
 *   3. the documented keep exceptions still survive,
 *   4. the behaviour of the day test itself (run on the real helpers).
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const view = fs.readFileSync(path.join(root, 'src/components/square/SquareBalancesView.jsx'), 'utf8');
let pass = 0;
const failures = [];
const ok = (name, cond) => { if (cond) pass += 1; else failures.push(name); };

// ── 1. the stored-row filter ────────────────────────────────────────────────
const dropBlock = view.slice(view.indexOf('const dropStaleCollectedRows = useCallback'), view.indexOf('const applyRowsFromSnapshot = useCallback'));
ok('stored rows still use a live collection moment when present',
  /if \(Number\.isFinite\(ms\) && ms > 0\) return edmontonBusinessDayKey\(new Date\(ms\)\) === todayBiz;/.test(dropBlock));
ok('a stored row with no moment falls back to its printed day',
  /const rowDay = String\(r\.date \|\| ''\)\.slice\(0, 10\);/.test(dropBlock) && /return rowDay >= todayBiz;/.test(dropBlock));
ok('the fallback only trusts a real YYYY-MM-DD',
  /\^\\\\d\{4\}-\\\\d\{2\}-\\\\d\{2\}\$/.test(dropBlock) || /\^\\d\{4\}-\\d\{2\}-\\d\{2\}\$/.test(dropBlock));
ok('a row with nothing on it is still left to the compute', /return true; \/\/ nothing on the row says when/.test(dropBlock));
ok('the keep exceptions are unchanged',
  /if \(r\.notTapped \|\| r\.carriedOver \|\| r\.refunded \|\| r\.isCardActivity \|\| r\.nonCounted\) return true;/.test(dropBlock));

// ── 2. the render-time guard ────────────────────────────────────────────────
ok('the assembled Collected list is filtered at render time', /\.filter\(_keepCollectedRow\)/.test(view));
ok('the render guard uses the same day test', /const _keepCollectedRow = \(r\) => \{/.test(view) && /return edmontonBusinessDayKey\(new Date\(ms\)\) === todayStr;/.test(view));
ok('the render guard keeps the same exceptions', /if \(r\.notTapped \|\| r\.carriedOver \|\| r\.refunded \|\| r\.isCardActivity \|\| r\.nonCounted\) return true;/.test(view.slice(view.indexOf('const _keepCollectedRow'))));

// ── 3. the day test itself, on the real helpers ─────────────────────────────
const { edmontonBusinessDayKey, parseAnyTimestamp } = await import(
  pathToFileURL(path.join(root, 'src/components/utils/albertaTime.js')).href
);
const bizDay = (ms) => edmontonBusinessDayKey(new Date(ms));
const today = edmontonBusinessDayKey(new Date());
const yesterdayMs = Date.now() - 24 * 3600000;

// the exact CW row the owner reported, run through the builder's gate
const cw = {
  delivery_date: '2026-12-24',
  actual_delivery_time: '2026-12-24T14:57:00',
  cod_card_spend_at: '2026-12-24T20:57:23',
};
const spendDay = edmontonBusinessDayKey(parseAnyTimestamp(cw.cod_card_spend_at));
const doneDay = edmontonBusinessDayKey(parseAnyTimestamp(cw.actual_delivery_time));
ok('the CW 10.57 row is a PREVIOUS business day on both stamps', spendDay !== today && doneDay !== today);

// the keep predicate, exactly as shipped
const keep = (r, todayKey) => {
  if (r.notTapped || r.carriedOver || r.refunded || r.isCardActivity || r.nonCounted) return true;
  const ms = Number(r.sortMs);
  if (Number.isFinite(ms) && ms > 0) return bizDay(ms) === todayKey;
  const day = String(r.date || '').slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(day)) return day >= todayKey;
  return true;
};
ok('a stored row with no moment but yesterday\'s date is dropped', keep({ date: '2026-12-24' }, today) === false);
ok('the same row with today\'s moment is kept', keep({ sortMs: Date.now() }, today) === true);
ok('a stored row with no moment and no date is still kept', keep({}, today) === true);
ok('yesterday\'s moment is dropped', keep({ sortMs: yesterdayMs }, today) === false);
ok('a Not Tapped row is never dropped', keep({ sortMs: yesterdayMs, notTapped: true }, today) === true);
ok('a row switched to Card Spend today is never dropped', keep({ sortMs: yesterdayMs, carriedOver: true }, today) === true);
ok('a refunded row is never dropped', keep({ sortMs: yesterdayMs, refunded: true }, today) === true);
ok('card activity rows are never dropped', keep({ sortMs: yesterdayMs, isCardActivity: true }, today) === true);
ok('a future delivery date is kept', keep({ date: '2026-12-26' }, today) === true);

if (failures.length) {
  console.error('check:collected-rolls-at-5am — FAILED');
  for (const f of failures) console.error('  ✗ ' + f);
  process.exit(1);
}
console.log(`check:collected-rolls-at-5am — ${pass} passed, 0 failed`);
console.log('  yesterday\'s collection cannot paint on a card after the 05:00 rollover');
