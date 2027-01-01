#!/usr/bin/env node
// OWNER REPORT (Jan 1 2027): "as I edit the Driver activity it does not seem to
// be updating to the dashboard. For Dec 31, 2026 Sharuk has 8hr 30min on
// The-Desktop(Editor) - Driver Activity but on The-Desktop(PWA) it shows 24hrs
// and on The-Desktop(Editor) i see 15hrs 15 min"
//
// The Activity page read the record (closed 09:00-17:30 = 510 min). The
// dashboard chip and the stats card each held a stale local copy with an
// unclosed 09:00 leg and ran it against the clock: 09:00 -> the freeze instant
// = 15h15, and > 24h got capped to 24h. Neither followed the edit.
import fs from 'fs';
const view = fs.readFileSync('src/components/dashboard/DashboardView.jsx', 'utf8');
const hook = fs.readFileSync('src/components/dashboard/useLocalPerformanceStats.jsx', 'utf8');
const duty = fs.readFileSync('src/components/utils/driverDutyTime.js', 'utf8');
const tab = fs.readFileSync('src/components/admin/DriverActivityTab.jsx', 'utf8');
let fail = 0;
const ok = (c, m) => { if (!c) { console.error('  FAIL ' + m); fail++; } else console.log('  ok  ' + m); };

// ── the chip ────────────────────────────────────────────────────────────────
const chipStart = view.indexOf('Freeze and display finalized Time on Duty');
const chip = view.slice(chipStart, view.indexOf('driverActivityVersion]);', chipStart));
ok(chipStart > 0, 'the frozen duty chip is found');
ok(/totalOnDutyMinutes\(dailyRec, Date\.now\(\), \{ liveOpenSegment: false \}\)/.test(chip),
  'the chip uses the shared duty math with an unclosed leg never live');
ok(!/end: s\.end_time \? new Date\(s\.end_time\)\.getTime\(\) : Date\.now\(\)/.test(chip),
  'the hand-rolled merge that ran an open leg to now is gone');
ok(/Math\.min\(total, 1440\)/.test(chip), 'the 24h sanity cap is kept');
ok(/ceilTo5Minutes\(total\)/.test(chip), 'the finalized total still rounds the closing boundary up to 5 minutes');
ok(/deliveriesWithStopOrder, selectedDate, currentUser\?\.id, isDriver, driverActivityVersion\]\);/.test(view),
  'the chip re-runs when an activity row changes');
ok(/addEventListener\('driverActivityUpdated'/.test(view) && /invalidateDriverDailyActivityCache/.test(view),
  'an activity save drops the cached copy and re-runs the chip');
ok(/import \{ ceilTo5Minutes, totalOnDutyMinutes \}/.test(view), 'the shared module is imported, not re-implemented');

// ── the stats card ──────────────────────────────────────────────────────────
ok(/const _isTodayDate = segDate === edmontonTodayKey\(\);/.test(hook),
  'the stats card knows whether the record it is reading is today');
ok(/const _liveLeg = _isTodayDate && \(isOnDutyNowFinal \|\| !!_frozenAt\);/.test(hook),
  'a past date can never run an open leg against the clock');
ok(/frozenAt: _isTodayDate \? \(_frozenAt \|\| null\) : null,/.test(hook),
  'the 15s ticker carries the same rule so it cannot re-inflate the number');
ok(/sharedTotalOnDutyMinutes\(dailyRec, _clockMs, \{ liveOpenSegment: _liveLeg \}\)/.test(hook),
  'the card still computes through the shared module');

// ── the two pages agree by construction ─────────────────────────────────────
ok(/liveOpenSegment: record\?\.activity_date === new Date\(\)\.toLocaleDateString\('en-CA', \{ timeZone: 'America\/Edmonton' \}\)/.test(tab),
  'the Activity page keeps its own past-date rule');
ok(/export const calcSegmentMinutes/.test(duty) && /liveOpenSegment \? nowMs : startMs/.test(duty),
  'the shared module is the only place an open leg is allowed to run');

console.log(`\ncheck:duty-chip-matches-activity — ${fail === 0 ? 'all passed' : fail + ' failed'}`);
process.exit(fail ? 1 : 0);
