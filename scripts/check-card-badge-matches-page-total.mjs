#!/usr/bin/env node
// OWNER REPORT (Dec 30 2026): "the side bar and mobile nav bar totals for the
// Square Balances are showing $304 instead of the correct $296.33. This is now
// $7.67 off from the actual amount of $296.33."
//
// The published snapshot at 05:53Z read Callingwood $11.38 / Bonnie Doon $60.44
// (total $304.00) while the page read Callingwood $3.71 / Bonnie Doon $56.89
// (total $296.33) — 767c and 355c apart, the two dismissed swipes. The page
// subtracts a LIVE pending swipe once (pendingSwipeCentsFor) and credits nothing
// for a dismissal; the summary hook subtracted the swipe AND paid the dismissal
// back, so once the row left the pending set the badge, the snapshot and the
// driver badges carried the amount twice. This guard pins the one formula.
import fs from 'node:fs';

const summary = fs.readFileSync('src/components/square/useSquareBalancesSummary.js', 'utf8');
const view = fs.readFileSync('src/components/square/SquareBalancesView.jsx', 'utf8');
const sidebar = fs.readFileSync('src/components/layout/SidebarSquareData.jsx', 'utf8');
const mobile = fs.readFileSync('src/components/layout/SquareNavBadge.jsx', 'utf8');
const rule = fs.readFileSync('src/components/square/pendingSwipeDeduction.js', 'utf8');

let pass = 0; const fails = [];
const ok = (n, c) => { c ? pass++ : fails.push(n); };

const estimateLine = (summary.match(/const cardEstimate = \([^;]+;/) || [''])[0];

ok('the summary hook builds one card estimate', !!estimateLine);
ok('a live pending swipe still comes off the card',
  /- swipeCents/.test(estimateLine));
ok('a dismissed swipe never adds money back on top of that',
  !/dismissedSwipeCreditCents/.test(estimateLine));
ok('the dismissal figure survives as a display field only',
  /dismissedSwipeCredit: Math\.round\(dismissedSwipeCreditCents\) \/ 100,/.test(summary));
ok('nothing else in the summary adds the dismissal credit to a balance',
  (summary.match(/\+ dismissedSwipeCreditCents/g) || []).length === 0);
ok('the true-up cutoff rule itself is kept in pendingSwipeDeduction',
  /export function dismissedSwipeCreditCentsFor/.test(rule) && /if \(Number\.isFinite\(tuMs\) && at < tuMs\) return false;/.test(rule));

// the page takes a pending swipe off exactly once, through the shared helper
ok('the page subtracts a pending swipe through the shared helper',
  /const \{ cents \} = pendingSwipeCentsFor\(\{/.test(view));
ok('the page subtracts it once, on the displayed card',
  /const next = Math\.round\(Number\(loc\.cardEstimate \|\| 0\) \* 100\) - cents;/.test(view)
  && (view.match(/- cents;/g) || []).length === 1);
ok('the page never adds a dismissal credit',
  !/dismissedSwipeCredit/.test(view));

// both badges read the same rows, so one formula feeds them
ok('the sidebar badge sums the hook card estimates',
  /total \+= Number\(row\?\.cardEstimate \|\| 0\);/.test(sidebar));
ok('the mobile nav badge sums the same field from the same hook',
  /for \(const row of byLocId\.values\(\)\) total \+= Number\(row\?\.cardEstimate \|\| 0\);/.test(mobile));
ok('the sidebar and the mobile badge share one loader module',
  /useSquareBalancesSummary/.test(sidebar) && /useSquareBalancesSummary/.test(mobile));

console.log(`${pass}/${pass + fails.length} assertions pass`);
if (fails.length) { console.log('FAILED:'); fails.forEach((f) => console.log(' -', f)); }
process.exit(fails.length ? 1 : 0);
