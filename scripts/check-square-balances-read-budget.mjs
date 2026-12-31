#!/usr/bin/env node
// OWNER REPORT (Dec 31 2026): "What is a real issue still is the rate limits for
// the Square balance page."
//
// His device log proved two multipliers:
//   • the page ran its heavy reload every 5-7 seconds (126 [SquareBalances] lines
//     in ten minutes, each reload re-reading ledger windows, collections,
//     refunds, transfers, bank sweeps, top-ups, cash swipes, three collected-today
//     delivery reads, refunded deliveries and the catalog);
//   • loadCardTopups resolved each sweep's source payment with its OWN filter
//     call, 25 parallel entity_list requests per chunk.
// Together that blew the platform's 210 entity reads/min. This guard pins the
// fixes: one coalesced cycle per 45s, and one read per chunk instead of per id.
import fs from 'node:fs';
const summary = fs.readFileSync('src/components/square/useSquareBalancesSummary.js', 'utf8');
const view = fs.readFileSync('src/components/square/SquareBalancesView.jsx', 'utf8');
let fail = 0;
const ok = (n, c) => { console.log((c ? '  ok  ' : '  FAIL ') + n); if (!c) fail++; };

// ── the N+1 that ate the budget ───────────────────────────────────────────
const topups = summary.slice(summary.indexOf('export async function loadCardTopups'), summary.indexOf('export async function loadCardTopups') + 4000);
ok('top-up sources are read in one query per chunk, not one per id',
  /square_id: \{ \$in: chunk \}/.test(topups)
  && !/chunk\.map\(\(sid\) =>/.test(topups));
ok('the chunk is 100 ids, not 25',
  /for \(let i = 0; i < srcIds\.length; i \+= 100\)/.test(topups));

// ── one coalesced heavy cycle ─────────────────────────────────────────────
ok('the page defines a minimum gap between heavy cycles',
  /const SQUARE_HEAVY_CYCLE_MIN_GAP_MS = 45000;/.test(view));
ok('the cycle is single-flight and keeps a trailing run',
  /if \(_heavy\.running\) \{ _heavy\.pending = true; return; \}/.test(view)
  && /if \(_heavy\.pending\) \{ _heavy\.pending = false; scheduleHeavyCycle\(\); \}/.test(view));
ok('the scheduler never runs two cycles closer than the gap',
  /Math\.max\(SQUARE_HEAVY_CYCLE_DEBOUNCE_MS, SQUARE_HEAVY_CYCLE_MIN_GAP_MS - sinceLast\)/.test(view));
ok('the ledger windows cache is dropped once per cycle, not per broadcast',
  (view.match(/invalidateLedgerWindows\(\)/g) || []).length >= 1
  && /invalidateLedgerWindows\(\);\s*\n\s*await loadSalesRef\.current\?\.\(configRef\.current\);/.test(view));
ok('all three event paths share the one cycle',
  (view.match(/scheduleHeavyCycle\(\);/g) || []).length >= 3);
ok('no event path keeps its own 5s reload timer',
  !/ledgerTimer = setTimeout/.test(view) && !/catalogTimer = setTimeout/.test(view));
ok('the manual Refresh Square path is untouched by the gap',
  /loadSalesRef\.current\?\.\(/.test(view) && !/REFRESH.*SQUARE_HEAVY_CYCLE/.test(view));

console.log(fail ? `\ncheck:square-balances-read-budget — ${fail} failed` : '\ncheck:square-balances-read-budget — all passed');
process.exit(fail ? 1 : 0);
