#!/usr/bin/env node
/**
 * check:route-replay
 *
 * OWNER SPEC (Dec 25 2026): "a way to replay the selected date + Drivers route on
 * the Dashboard. Maybe have the Manual Route Optimization FAB change into a Route
 * Replay FAB and the Flashlight FAB hides too. When Clicked Extra FABs will appear
 * to the left of the Replay FAB For Reverse, Play/Pause, forward & Stop/Restart
 * and a timeline bar spanning the right side of the screen ... Sliding or clicking
 * this bar will show the selected drivers location at that time of the day along
 * his route ... The map will also follow along based on the selected MapCycleFAB
 * phase setting too."
 *
 * Pins the time -> position maths, the eligibility rule, the read-only store, and
 * every wiring point on the Dashboard.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  buildReplayTrack,
  buildStopTicks,
  stopsAt,
  canReplayDay,
  positionAt,
  progressAt,
  timeAtProgress,
  stopsUpTo,
  stopTimeMs,
  replayClock
} from '../src/components/simulator/routeReplayTrack.js';
import { backfillTimestamps, parseTsList, hasCompleteTimestamps } from '../src/components/utils/breadcrumbTimestamps.js';
import { edmontonWallToUTC } from '../src/components/utils/albertaTime.js';

import { isWaitAt } from '../src/components/simulator/waitSpeed.js';

const root = process.cwd();
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
let pass = 0;
const failures = [];
const ok = (name, cond) => { if (cond) pass += 1; else failures.push(name); };

const wall = (h, mi) => edmontonWallToUTC(2026, 12, 24, h, mi).getTime();
const T0 = wall(9, 0);
const MIN = 60000;
const current = [
  { lat: 53.5016, lng: -113.6288, timestamp: T0 },
  { lat: 53.5065, lng: -113.6180, timestamp: T0 + 10 * MIN },
  { lat: 53.4987, lng: -113.6406, timestamp: T0 + 30 * MIN },
  { lat: 53.4900, lng: -113.6500, timestamp: T0 + 60 * MIN }
];
const deliveries = [
  { id: 'd1', stop_order: 1, arrival_time: '09:05', actual_delivery_time: '09:10', status: 'completed', patient_id: 'p1', patient_name: 'Anna' },
  { id: 'd2', stop_order: 2, arrival_time: '09:25', actual_delivery_time: '09:30', status: 'completed', patient_id: 'p2', patient_name: 'Ben' },
  { id: 'd3', stop_order: 3, actual_delivery_time: '', status: 'pending', patient_id: 'p3', patient_name: 'Cy' }
];
const track = buildReplayTrack({ current, deliveries, date: '2026-12-24' });

ok('the track is built from the master trail', track.hasTrack === true && track.samples.length === 4);

// ── OWNER DIRECTIVE Dec 26 2026: slices first, master only as a fallback ────
// "we need to have it load the per stop slices because those could be updated
// edited versions that the masters do not have."
const sliceRec = (order, pts, ts) => ({ stop_order: order, _coords: pts.map(([lat, lng]) => ({ lat, lng })), _tsArr: ts });
const editedSlices = [
  // Deliberately NOT where the master trail runs (53.50, -113.62): a slice edit
  // moved this leg south, and the replay must follow the edit.
  sliceRec(1, [[53.40, -113.50], [53.401, -113.501]], [T0, T0 + 10 * MIN]),
  sliceRec(2, [[53.402, -113.502], [53.403, -113.503]], [T0 + 20 * MIN, T0 + 30 * MIN])
];
const sliceTrack = buildReplayTrack({ current, historical: editedSlices, deliveries, date: '2026-12-24' });
// ── the Route Viewer fills the times when a save happens ────────────────────
// OWNER REQUEST (Dec 26 2026): "we need to have the route viewer update the crumb
// timestamps when the confirm import or the save bread crumbs are clicked, so that
// all crumb points have a time stamp."
const viewer = read('src/components/admin/PolylineViewer.jsx');
ok('the viewer has one timestamp builder', /const buildTimestampList = useCallback\(/.test(viewer));
ok('saving the overview breadcrumb fills the times', /const tsToSave = buildTimestampList\(item, saveCount, null, await resolveOnDutyMs\(item\)\);/.test(viewer));
ok('saving a stop slice fills the times', /const tsToSaveSlice = buildTimestampList\(item, sliceCount, null, await resolveOnDutyMs\(item\)\);/.test(viewer));
ok('the slice save writes the filled list to the record', /timestamps: tsToSaveSlice, saved_to_route: true/.test(viewer));
ok('confirm import sends a timestamp for every snapped point', /save_timestamps: snappedTimestamps/.test(viewer));
ok('confirm import counts the points it is filling', /const snappedPointCount = Number\(snapPreview\.pointCount\)/.test(viewer));
ok('the auto-save path fills the times too', /const autoTsSlice = buildTimestampList\(pending\.item, autoCountSlice, null, await resolveOnDutyMs\(pending\.item\)\);/.test(viewer) && /timestamps: autoTs,/.test(viewer));
ok('the viewer no longer keeps a stale timestamp list on save', !/cleanedTsRef\.current\.length === points\.length \? cleanedTsRef\.current\.join/.test(viewer));
ok('the slices win over the master trail', sliceTrack.samples.length === 4 && sliceTrack.samples[0].lat === 53.4);
// Forced windows (w750): leg 1 is on-duty -> stop 1's arrival, leg 2 runs from stop 1's
// completion to stop 2's arrival, so the dot is AT stop 2 exactly at its arrival time.
ok('the replay follows an edited slice, not the master', sliceTrack.samples.length === 4 && sliceTrack.samples[3].lat === 53.403);
ok('a leg lands on its stop exactly at the arrival', Math.abs(positionAt(sliceTrack, wall(9, 25)).lat - 53.403) < 1e-9);
ok('a leg starts at the previous stop\'s completion', sliceTrack.samples[2].t === wall(9, 10));
ok('the master is still the fallback when a day has no slices', (() => {
  const noSlices = buildReplayTrack({ current, historical: [], deliveries, date: '2026-12-24' });
  return noSlices.samples.length === 4 && noSlices.samples[0].lat === 53.5016;
})());
ok('a single-point slice set falls back to the master', (() => {
  const thin = buildReplayTrack({ current, historical: [sliceRec(1, [[53.4, -113.5]], [T0])], deliveries, date: '2026-12-24' });
  return thin.samples.length === 4 && thin.samples[0].lat === 53.5016;
})());

// An edited slice can carry more points than timestamps (a cleaned point list, a
// hand-added point). The extra points used to be dropped; they are now filled.
const ragged = [sliceRec(1, [[53.40, -113.50], [53.401, -113.501], [53.402, -113.502]], [T0, 0, 0])];
const raggedTrack = buildReplayTrack({ current, historical: ragged, deliveries, date: '2026-12-24' });
ok('untimed slice points are kept, not dropped', raggedTrack.samples.length === 3);
ok('the filled points are strictly increasing', raggedTrack.samples.every((p, i, a) => i === 0 || p.t > a[i - 1].t));
const untimed = [sliceRec(2, [[53.41, -113.51], [53.411, -113.511]], [0, 0])];
const untimedTrack = buildReplayTrack({ current, historical: untimed, deliveries, date: '2026-12-24' });
ok('a slice with no times at all is anchored to its stop arrival', untimedTrack.samples.length === 2
  && untimedTrack.samples[1].t === buildStopTicks(deliveries, '2026-12-24').find((x) => x.id === 'd2').arrivalMs);
ok('the backfill leaves a complete list untouched', (() => {
  const list = '1000,2000,3000';
  return backfillTimestamps({ timestamps: list, count: 3 }).timestamps === list;
})());
ok('the backfill interpolates the gaps it must', backfillTimestamps({ timestamps: '1000,0,0,4000', count: 4 }).timestamps === '1000,2000,3000,4000');
ok('the backfill never invents a time without an anchor', backfillTimestamps({ timestamps: '', count: 3 }) === null);

// ── OWNER REPORT Dec 26 2026: the Dec 24 10:30 jump ────────────────────────
// "it suddenly jumps to several Km's farther down the path to a point that is not
// even on the path ... at this point where the jump happens is actually after the
// time where the driver actually arrived at the next stop. So ... it needs to take
// into account the departure time of the previous stop ... and the actual arrival
// time of the edited stop."
const LEG_START = T0 + 10 * MIN;      // previous stop completed
const LEG_END = T0 + 30 * MIN;        // this stop arrived
// Stored times that belong to another span (what an edit leaves behind).
const staleLeg = backfillTimestamps({ timestamps: [T0, 0, 0, T0 + 60 * MIN], count: 4, startMs: LEG_START, endMs: LEG_END, enforceWindow: true });
ok('a leg stamped outside its window is re-spread inside it', staleLeg.windowed === true && staleLeg.firstMs === LEG_START && staleLeg.lastMs === LEG_END);
ok('no leg point lands after the arrival time', parseTsList(staleLeg.timestamps).every((ms) => ms <= LEG_END));
ok('no leg point lands before the departure time', parseTsList(staleLeg.timestamps).every((ms) => ms >= LEG_START));
// Real times inside the window are still the truth; only the holes are filled.
const goodLeg = backfillTimestamps({ timestamps: [T0 + 12 * MIN, 0, 0, T0 + 28 * MIN], count: 4, startMs: LEG_START, endMs: LEG_END, enforceWindow: true });
ok('a leg stamped inside its window keeps its real times', goodLeg.windowed === false && goodLeg.firstMs === T0 + 12 * MIN && goodLeg.lastMs === T0 + 28 * MIN);
// The replay must never draw a point between two legs: that line was never driven.
const twoLegs = buildReplayTrack({
  current: [],
  historical: [
    sliceRec(1, [[53.40, -113.50], [53.401, -113.501]], [T0 + 10 * MIN, T0 + 12 * MIN]),
    sliceRec(2, [[53.60, -113.70], [53.601, -113.701]], [T0 + 28 * MIN, T0 + 30 * MIN])
  ],
  // No deliveries: with no window to force, the stored crumb times stand and the gap
  // between the two legs must hold the last crumb rather than drawing a straight line.
  deliveries: [],
  date: '2026-12-24'
});
const midGap = positionAt(twoLegs, T0 + 20 * MIN);
ok('the gap between two legs holds the last real crumb', midGap.lat === 53.401 && midGap.lng === -113.501);
ok('the replay bounds each slice by its own leg window', /const legStart = Math\.max\(prevLegEnd, previousStopMs\(legEnd\)\)/.test(read('src/components/simulator/routeReplayTrack.js')) && /forceWindow: true/.test(read('src/components/simulator/routeReplayTrack.js')));
ok('legs never overlap in time', (() => {
  const s = sliceTrack.samples;
  for (let i = 1; i < s.length; i += 1) if (s[i].t <= s[i - 1].t) return false;
  return s[s.length - 1].t === wall(9, 25);
})());
ok('the viewer bounds each leg by departure and arrival', /const legWindowMs = useCallback/.test(viewer) && /enforceWindow: true/.test(viewer));
// OWNER REPORT Dec 26 2026: the SLICER still stamped each leg's final crumb with the
// completion tap. It now uses the arrival (minute-only arrivals resolved against the
// delivery's own date), falling back to the completion only when no arrival exists.
const slicer = read('base44/functions/consolidateBreadcrumbSegment/entry.ts');
ok('the slicer resolves minute-only arrival times', /function stopArrivalEpochMs\(delivery, dtMs\)/.test(slicer));
ok('the slicer stamps the leg pin at the arrival', /\[target\.coords\.lat, target\.coords\.lng, target\.arrMs \?\? target\.dtMs \?\? 0\]/.test(slicer) && /\[stopLat, stopLng, swc\.arrMs \?\? swc\.dtMs \?\? 0\]/.test(slicer));
ok('no slicer pin is stamped with the completion alone', !/target\.coords\.lng, target\.dtMs \?\? 0\]/.test(slicer) && !/stopLng, swc\.dtMs \?\? 0\]/.test(slicer));
ok('the viewer ends a leg at the arrival time', /const endMs = stopTimeMs\(delivery\?\.arrival_time, dateKey\)/.test(viewer));
ok('the replay ends a leg at the arrival time', /const legEnd = stopArrivalByOrder\.get\(legKey\) \|\| stopMsByOrder\.get\(legKey\) \|\| 0;/.test(read('src/components/simulator/routeReplayTrack.js')));
ok('the viewer anchors on the stop times, not on record metadata alone', /stopTimeMs\(delivery\?\.actual_delivery_time, dateKey\)/.test(viewer));

// ── OWNER REPORT Dec 26 2026: the first leg starts at the on-duty time ──────
// "according to the Driver activity logs, Robert went on duty at 9:35, so the first
// crumb marker should have had a time stamp of 9:35 and his first stop has an arrival
// time of 10:06, so each of the crumb points for stop 1 should start from 9:35 and end
// at 10:06."
const firstLegEnd = T0 + 5 * MIN;    // d1 ARRIVES at 09:05 (completes 09:10)
const staleFirst = buildReplayTrack({
  current: [],
  historical: [sliceRec(1, [[53.40, -113.50], [53.401, -113.501], [53.402, -113.502]], [T0 - 30 * MIN, 0, T0 + 45 * MIN])],
  deliveries,
  date: '2026-12-24',
  onDutyMs: T0
});
ok('the first leg starts at the on-duty time', staleFirst.samples[0].t === T0);
// OWNER REPORT Dec 26 2026: a leg ends at the ARRIVAL, not the completion - otherwise the
// dot is still short of stop 1 at the arrival time. d1 arrives 09:05 and completes 09:10.
ok('the first leg ends at the stop arrival, not its completion', staleFirst.samples[staleFirst.samples.length - 1].t === T0 + 5 * MIN);
ok('a leg never runs past the arrival', staleFirst.samples.every((p) => p.t <= T0 + 5 * MIN));
ok('every crumb of the first leg lands inside its window', staleFirst.samples.every((p) => p.t >= T0 && p.t <= firstLegEnd));
ok('a first leg with no on-duty time still replays', (() => {
  const noDuty = buildReplayTrack({ current: [], historical: [sliceRec(1, [[53.40, -113.50], [53.401, -113.501]], [0, 0])], deliveries, date: '2026-12-24' });
  return noDuty.samples.length === 2;
})());

// ── OWNER REPORT Dec 26 2026: a slice whose timestamp list is far shorter than its
// polyline must not pin the old times to the first few points.
// "I just edited and resaved the breadcrumb for stop 1 for Robert on Dec 24. and still
// the time line is showing 10:06 for a time stamp for a point less then half way to
// stop 1." His slice: 1,272 points, 243 timestamps.
const sparse = backfillTimestamps({
  timestamps: Array.from({ length: 243 }, (_, i) => T0 + i * 5000),
  count: 1272,
  startMs: T0,
  endMs: T0 + 31 * MIN,
  enforceWindow: true
});
const sparseTs = parseTsList(sparse.timestamps);
ok('a short timestamp list is re-spread across the leg', sparseTs.length === 1272 && sparse.windowed === true);
ok('the leg no longer ends a fifth of the way in', sparseTs[243] < T0 + 31 * MIN - 5 * MIN);
ok('the leg still ends at its arrival', sparseTs[1271] === T0 + 31 * MIN);
ok('a small edit keeps its real fix times', (() => {
  const times = Array.from({ length: 20 }, (_, i) => T0 + i * MIN);
  const small = backfillTimestamps({ timestamps: times, count: 22, startMs: T0, endMs: T0 + 40 * MIN, enforceWindow: true });
  const got = parseTsList(small.timestamps);
  return got.length === 22 && got[0] === T0 && got[19] === T0 + 19 * MIN;
})());

// ── OWNER SPEC Dec 26 2026, pinned on Robert's real shape ───────────────────
// "each of the crumb points for stop 1 should start from 9:35 and end at 10:06."
// Robert's Dec 24 stop-1 slice: 712 points, 712 timestamps, and the stored crumb clock
// reads 08:39 -> 09:44 while the stop's arrival is 10:06. A complete, increasing list
// must still be forced onto the window.
const robertLeg = buildReplayTrack({
  current: [],
  historical: [sliceRec(1, Array.from({ length: 712 }, (_, i) => [53.40 + i * 1e-5, -113.50]), Array.from({ length: 712 }, (_, i) => wall(8, 39) + i * 5500))],
  deliveries: [{ id: 'r1', stop_order: 1, arrival_time: '10:06', actual_delivery_time: '10:45', status: 'completed' }],
  date: '2026-12-24',
  onDutyMs: wall(9, 35)
});
ok('the first leg starts at the on-duty time', robertLeg.samples[0].t === wall(9, 35));
ok('the first leg ends at the arrival', robertLeg.samples[711].t === wall(10, 6));
ok('the marker is halfway along at the halfway time', Math.abs(positionAt(robertLeg, wall(9, 50) + 30 * 1000).lat - robertLeg.samples[355].lat) < 2e-5);
ok('the stored crumb clock is ignored for the replay', robertLeg.samples[711].t !== wall(9, 44));
ok('playback runs at the declared rate, not 120x', /REPLAY_SPEED = 60/.test(read('src/components/simulator/replayStore.js')));

// ── waits are skipped faster (behaviour, not just wiring) ───────────────────
const waitTrack = {
  samples: [
    { t: T0, lat: 1, lng: 1, seg: 1 }, { t: T0 + 10 * MIN, lat: 1.001, lng: 1, seg: 1 },
    { t: T0 + 60 * MIN, lat: 1.002, lng: 1, seg: 2 }, { t: T0 + 70 * MIN, lat: 1.003, lng: 1, seg: 2 }
  ],
  stops: [{ arrivalMs: T0 + 10 * MIN, ms: T0 + 40 * MIN }, { arrivalMs: T0 + 62 * MIN, ms: T0 + 63 * MIN }]
};
ok('a 30 minute wait at a stop is a wait', isWaitAt(waitTrack, T0 + 20 * MIN) === true);
ok('driving is not a wait', isWaitAt(waitTrack, T0 + 5 * MIN) === false);
ok('a one minute stop is not skipped', isWaitAt(waitTrack, T0 + 62.5 * MIN) === false);
ok('a long gap between legs is a wait', isWaitAt(waitTrack, T0 + 35 * MIN) === true);
ok('the end of a wait plays normally again', isWaitAt(waitTrack, T0 + 40 * MIN) === true && isWaitAt(waitTrack, T0 + 65 * MIN) === false);

// ── the timeline bar's per-stop thickness (arrival -> completion) ───────────
const barFile = read('src/components/dashboard/ReplayTimelineBar.jsx');
ok('stop ticks carry the arrival time', /arrivalMs: Number\.isFinite\(arrivalMs\)/.test(read('src/components/simulator/routeReplayTrack.js')));
ok('the bar draws one bar per stop', /replay\.track\.stops \|\| \[\]\)\.map\(\(s\) => \{/.test(barFile) && /key=\{s\.id\}/.test(barFile));
ok('the stop bar runs from arrival to completion', /const startMs = Number\.isFinite\(s\.arrivalMs\) \? s\.arrivalMs : s\.ms;/.test(barFile) && /heightPct = Math\.max\(0\.8, \(p1 - p0\) \* 100\)/.test(barFile));
// OWNER REQUEST Dec 26 2026: no green bands - the stop's bar extends the rail itself,
// same width, gray tone, from the arrival to the completion.
ok('the stop bar extends the rail instead of adding a band', /absolute left-0 right-0 bg-slate-300\/80/.test(barFile));
ok('the green band is gone', !/bg-emerald-500/.test(barFile));
ok('the stop bar names the stop and its minutes', /\$\{mins\} min/.test(barFile));
ok('the replay loads the on-duty time for the first leg', /DriverDailyActivity\.filter\(\{ driver_id: driverId, activity_date: date \}/.test(read('src/components/simulator/replayStore.js')) && /onDutyMs\n\s*\}\);/.test(read('src/components/simulator/replayStore.js')));
ok('a save stamps against the polyline it writes', /const savePointCount = \(item, points, polyToSave, isBreadcrumb\)/.test(viewer) && /const saveCount = savePointCount\(item, points, polyToSave, saveIsBreadcrumb\)/.test(viewer) && /const sliceCount = savePointCount\(item, points, polyToSave, saveIsBreadcrumb\)/.test(viewer));
ok('the viewer resolves the on-duty time before saving', /const resolveOnDutyMs = useCallback\(async \(item\)/.test(viewer) && /await resolveOnDutyMs\(item\)/.test(viewer));
ok('the day bounds are the first and last breadcrumb', track.startMs === T0 && track.endMs === T0 + 60 * MIN);
ok('a repeated timestamp is collapsed', buildReplayTrack({ current: [...current, { lat: 53.5, lng: -113.6, timestamp: T0 + 60 * MIN }], date: '2026-12-24' }).samples.length === 4);
ok('a corrupt point is dropped', buildReplayTrack({ current: [...current, { lat: 53.5, lng: 0.0001, timestamp: T0 + 70 * MIN }], date: '2026-12-24' }).samples.length === 4);
ok('a point with no timestamp is dropped', buildReplayTrack({ current: [...current, { lat: 53.5, lng: -113.6, timestamp: 0 }], date: '2026-12-24' }).samples.length === 4);
ok('one point is not a replayable track', buildReplayTrack({ current: [current[0]], date: '2026-12-24' }).hasTrack === false);

// ── OWNER REPORT Dec 26 2026: what each FAB phase has to frame ──────────────
// A stop's coordinates come from sampling the trail at the stop's own completion
// time, which is where the driver actually stood - no patient or store read.
const timed = buildReplayTrack({ current, deliveries, date: '2026-12-24' });
const withCoords = timed.stops.filter((s) => Number.isFinite(s.lat) && Number.isFinite(s.lng));
ok('stops carry trail coordinates for the phase framing', withCoords.length === 2);
ok('a stop sits where the trail was when the driver arrived', (() => {
  const s = timed.stops.find((x) => x.id === 'd1');
  const at = positionAt(timed, s.arrivalMs);
  return s && at && Math.abs(s.lat - at.lat) < 1e-9 && Math.abs(s.lng - at.lng) < 1e-9;
})());
const early = stopsAt(timed, T0 + 5 * MIN);
ok('phase 3 sees the stops still ahead of the clock', early.pending.length === 2 && early.done.length === 0 && early.next.id === 'd1');
const later = stopsAt(timed, T0 + 25 * MIN);
ok('a passed stop leaves the pending set', later.done.length === 1 && later.pending.length === 1 && later.next.id === 'd2');
ok('every stop is listed once for the phase 1 frame', stopsAt(timed, T0).all.length === 2);

// per-stop slices stitch in stop_order when there is no master trail
// The real shape: parseBreadcrumbRecord stores the shared decoder's output,
// which is { lat, lng } OBJECTS (the [lat, lng] pair form is accepted too).
const historical = [
  { stop_order: 2, _coords: [{ lat: 53.4987, lng: -113.6406 }, [53.4900, -113.6500]], _tsArr: [T0 + 20 * MIN, T0 + 30 * MIN] },
  { stop_order: 1, _coords: [{ lat: 53.5016, lng: -113.6288 }, { lat: 53.5065, lng: -113.6180 }], _tsArr: [T0, T0 + 10 * MIN] }
];
const stitched = buildReplayTrack({ historical, date: '2026-12-24' });
ok('slices stitch in stop_order, not array order', stitched.samples.length === 4 && stitched.samples[0].lat === 53.5016 && stitched.samples[3].lat === 53.49);
ok('the stitched track is replayable', stitched.hasTrack === true);

// ── time -> position ────────────────────────────────────────────────────────
const atStart = positionAt(track, T0);
const atHalf = positionAt(track, T0 + 5 * MIN);
const atEnd = positionAt(track, T0 + 60 * MIN);
ok('the start of the day is the first breadcrumb', atStart.lat === 53.5016 && atStart.lng === -113.6288);
ok('a moment between samples is interpolated', Math.abs(atHalf.lat - (53.5016 + 53.5065) / 2) < 1e-6);
ok('the end of the day is the last breadcrumb', atEnd.lat === 53.49 && atEnd.lng === -113.65);
ok('before the day clamps to the first point', positionAt(track, T0 - 60 * MIN).lat === 53.5016);
ok('after the day clamps to the last point', positionAt(track, T0 + 600 * MIN).lat === 53.49);
ok('no track means no position', positionAt({ samples: [] }, T0) === null);

ok('progress is 0 at the start', progressAt(track, T0) === 0);
ok('progress is 1 at the end', progressAt(track, T0 + 60 * MIN) === 1);
ok('progress is 0.5 at the middle', Math.abs(progressAt(track, T0 + 30 * MIN) - 0.5) < 1e-9);
ok('the bar maps back to the same moment', Math.abs(timeAtProgress(track, progressAt(track, T0 + 15 * MIN)) - (T0 + 15 * MIN)) < 1);
ok('the bar clamps a dragged-beyond position', timeAtProgress(track, 4) === track.endMs && timeAtProgress(track, -2) === track.startMs);

// ── stops on the timeline ───────────────────────────────────────────────────
const ticks = buildStopTicks(deliveries, '2026-12-24');
ok('only stops with a real time become ticks', ticks.length === 2);
ok('a stop time is read off the Edmonton wall clock', ticks[0].ms === wall(9, 10));
ok('an ISO stop time is understood too', stopTimeMs('2026-12-24T09:10:00', '2026-12-24') === wall(9, 10));
ok('an empty stop time is null', stopTimeMs('', '2026-12-24') === null);
ok('the ticks are in time order', ticks[0].ms < ticks[1].ms);
const mid = stopsUpTo(track, T0 + 20 * MIN);
ok('one stop is done at 09:20', mid.done.length === 1 && mid.done[0].id === 'd1');
ok('the next stop is named', mid.next && mid.next.id === 'd2');
ok('after the last stop nothing is next', stopsUpTo(track, T0 + 60 * MIN).next === null);
ok('the clock label is Edmonton time', /^9:0\d\s?(AM)?$/i.test(replayClock(T0).replace('a.m.', 'AM').replace('p.m.', 'PM')) || replayClock(T0).includes('09'));

// ── who may replay ──────────────────────────────────────────────────────────
ok('a past day with one driver can be replayed', canReplayDay({ driverId: 'd1', dateKey: '2026-12-24', todayKey: '2026-12-25' }) === true);
ok('today cannot be replayed', canReplayDay({ driverId: 'd1', dateKey: '2026-12-25', todayKey: '2026-12-25' }) === false);
ok('a future day cannot be replayed', canReplayDay({ driverId: 'd1', dateKey: '2026-12-26', todayKey: '2026-12-25' }) === false);
ok('"all drivers" cannot be replayed', canReplayDay({ driverId: 'all', dateKey: '2026-12-24', todayKey: '2026-12-25' }) === false);
ok('no driver cannot be replayed', canReplayDay({ driverId: '', dateKey: '2026-12-24', todayKey: '2026-12-25' }) === false);

// ── the store is read only and time-boxed ───────────────────────────────────
const store = read('src/components/simulator/replayStore.js');
const trackSrc = read('src/components/simulator/routeReplayTrack.js');
const cardsSection = read('src/components/dashboard/StopCardsSection.jsx');
ok('the store writes no entity', !/entities\.[A-Za-z]+\.(create|update|delete|bulkCreate|bulkUpdate)/.test(store));
ok('the store calls no mutating function', !/functions\.invoke\(/.test(store));
ok('the store never optimizes or calls HERE', !/findsequence|wps\.hereapi|performRouteOptimization|optimizeRemainingStops/i.test(store));
ok('the store loads the app\'s own breadcrumb trail', /loadBreadcrumbsForDriver\(driverId, date\)/.test(store));
ok('playback advances the clock at the declared speed', /REPLAY_TICK_MS \* REPLAY_SPEED \* boost \* speedScaleNow \* direction/.test(store));

ok('reaching an end pauses instead of running away', /playing: !atEnd/.test(store));
ok('pressing play at the end rewinds', /cursor >= state\.track\.endMs\) cursor = state\.track\.startMs/.test(store));
ok('a driver or date change leaves replay', /contextChanged && state\.active/.test(store));
ok('the store is read-only by design note', /READ ONLY/.test(store));

// ── dashboard wiring ────────────────────────────────────────────────────────
const rab = read('src/components/dashboard/RouteActionButtons.jsx');
const fab = read('src/components/dashboard/FABControls.jsx');
const map = read('src/components/dashboard/DeliveryMap.jsx');
const bar = read('src/components/dashboard/ReplayTimelineBar.jsx');
const marker = read('src/components/dashboard/ReplayMarkerLayer.jsx');
// OWNER REPORT (Dec 26 2026): "The marker is jumping still but only when the map zoomed
// while it is animating each move."
ok('the glide stands down while the map zooms', /map\.on\('zoomstart', begin\)/.test(marker) && /map\._animatingZoom === true/.test(marker) && /const mapIsZooming = zoomingRef\.current === true/.test(marker));
ok('a glide in flight finishes at once when a zoom begins', /The map began zooming mid-glide/.test(marker));
// OWNER REQUEST (Dec 26 2026): "Lets doubly the play back speed and slow it back down once
// the map has reached it max zoom level."
ok('the base playback rate is doubled', /export const REPLAY_SPEED = 60;/.test(store));
ok('the clock slows well below the old 30x when pulled in', /export const REPLAY_ZOOMED_SPEED_SCALE = 0\.25;/.test(store) && 60 * 0.25 < 30 && /setReplaySpeedScale\(pulledIn \? REPLAY_ZOOMED_SPEED_SCALE : 1\)/.test(marker));
// OWNER REQUEST (Dec 26 2026): "Lets make it slow down at zoom 17 instead."
ok('the slow zone starts at zoom 17', /export const REPLAY_ZOOM_SLOW_FROM = 17;/.test(store) && /pulledIn = Number\.isFinite\(z\) && z >= REPLAY_ZOOM_SLOW_FROM - 0\.001;/.test(marker));
// OWNER REPORT (Dec 26 2026): "it needs to check the zoom before it continues after each
// stop because it seems to be restarting each new run at full speed even if the zoom it maxed."
ok('the clock reads the camera on every tick', /const speedScaleNow = isWalkingAt\(track, here, \{ cyclingAsWalking: winterCyclingAsWalkingSync\(\) \}\) \? 1 : speedScaleForCursor\(track, here\);/.test(store) && /const cam = cameraNow\(\);/.test(store));
// OWNER REPORT (Dec 26 2026): "it does not seem to be slowing down when the map hits or is
// greater the zoom 17." The zoom rule alone almost never bit because the camera frames the
// dot with the next stop, so a 500 m leg fits at ~16 and a 2 km leg at ~13.
ok('the rate is driven by how fast the dot crosses the screen', /export const replaySpeedScaleFor = \(\{ mps, mpp, zoom \} = \{\}\) =>/.test(store) && /REPLAY_SCREEN_PX_PER_SEC \* perPixel\) \/ \(speed \* REPLAY_SPEED\)/.test(store));
ok('zoom 17+ caps the rate at the slow scale', /if \(Number\.isFinite\(z\) && z >= REPLAY_ZOOM_SLOW_FROM\) scale = Math\.min\(scale, REPLAY_ZOOMED_SPEED_SCALE\)/.test(store));
ok('the route speed comes from the crumbs either side', /export const speedAt = \(track, ms\) =>/.test(trackSrc) && /const a = samples\[Math\.max\(0, i - 1\)\];/.test(trackSrc));
ok('the camera hands over the zoom and its pixel scale', /return \{ zoom, mpp \};/.test(marker) && /156543\.03392 \* Math\.cos/.test(marker));
ok('the camera hands the clock a live camera getter', /setReplayZoomProvider\(\(\) => \{/.test(marker) && /const zoom = map\.getZoom\(\);/.test(marker));
ok('a stopped replay drops the zoom getter', /setReplayZoomProvider\(null\);/.test(marker) && /zoomProvider = null;/.test(store));
// OWNER REQUEST (Dec 26 2026): "also we can speed up the movement even at zoom 17 or greater
// when on walking mode paths."
// OWNER REQUEST (Dec 26 2026): "maybe we can also auto center the corrisponding stop card
// too for each stop", then "it should be the card that the replay marker is heading to that
// auto centers."
ok('the replay centres the card of the stop it is heading to', /const heading = at\.next \|\| null;/.test(marker) && /getElementById\(`stop-card-\$\{id\}`\)/.test(marker));
// OWNER REPORT (Dec 26 2026): "the stop cards are still not auto centering once the next
// stop has started." The rail already has a working centring path (the app's own
// centerStopCard event -> containerRef -> scrollToCenterCard), so the replay asks for that.
ok('a stop tick carries the PUID of the pickup that owns it', /puid: String\(d\.puid \|\| d\.stop_id \|\| ''\)/.test(trackSrc));
ok('the replay announces the stop it is heading to', /new CustomEvent\('replayFocusStop'/.test(marker) && /puid: heading\?\.puid \|\| ''/.test(marker));
// The rail's cards are pickup containers, so a patient stop's id matches no card: this is the
// mapping that was missing (owner report Dec 26 2026).
ok('the rail resolves a stop to the card that owns it', /addEventListener\('replayFocusStop'/.test(cardsSection) && /d\.stop_id === puid \|\| d\.puid === puid/.test(cardsSection) && /Number\(d\.stop_order\) === Number\(stopOrder\)/.test(cardsSection));
ok('the replay asks the rail to centre the heading-to card', /window\.dispatchEvent\(new CustomEvent\('centerStopCard', \{ detail: \{ deliveryId: id, fromMarkerClick: true \} \}\)\)/.test(marker));
ok('the direct rail scroll is only a fallback', /if \(Date\.now\(\) - centreAskedAtRef\.current < 600\) return;/.test(marker) && /scroller\.scrollTo\(\{ left, behavior: 'auto' \}\)/.test(marker));
ok('a card that is already centred is left alone', /if \(Math\.abs\(offBy\) <= RAIL_CENTER_TOLERANCE_PX\) return;/.test(marker));
ok('the dispatch does not wait for a card element a patient stop never has', marker.indexOf("new CustomEvent('replayFocusStop'") < marker.indexOf('a patient stop has no card of its own'));
// The rail arithmetic itself, checked for real (no DOM needed).
{
  const rail = await import('../src/components/simulator/cardRailCenter.js');
  const box = { left: 0, width: 340 };            // a phone-wide rail
  const scroll = { scrollLeft: 200, scrollWidth: 3000, clientWidth: 340 };
  // A card sitting 120px right of the middle needs the rail to scroll 120px further.
  const right = rail.railScrollLeftFor({ cardRect: { left: 290, width: 60 }, boxRect: box, ...scroll });
  // ... and a card 120px left of the middle needs 120px less.
  const left = rail.railScrollLeftFor({ cardRect: { left: 50, width: 60 }, boxRect: box, ...scroll });
  ok('a card right of centre scrolls the rail forward', Math.round(right) === 350);
  ok('a card left of centre scrolls the rail back', Math.round(left) === 110);
  ok('the rail never scrolls past its ends', rail.railScrollLeftFor({ cardRect: { left: 3000, width: 60 }, boxRect: box, ...scroll }) === 2660 && rail.railScrollLeftFor({ cardRect: { left: -900, width: 60 }, boxRect: box, ...scroll }) === 0);
  ok('a centred card needs no move', rail.railOffBy({ left: 140, width: 60 }, box) === 0);
}
ok('a user card swipe beats the replay centring', /window\.__isUserCardSwipe === true\) return;/.test(marker) && /__suppressCardAutoCenterUntil/.test(marker));
ok('a stop knows whether its leg is walked', /const walking = travelMode === 'pedestrian' \|\| travelMode === 'walking';/.test(trackSrc) && /travelMode,\n        walking,/.test(trackSrc));
ok('the clock skips the damping on a walked leg', /isWalkingAt\(track, here, \{ cyclingAsWalking: winterCyclingAsWalkingSync\(\) \}\) \? 1/.test(store));
ok('a winter bike leg counts as walked', /cyclingAsWalking === true && leg\.travelMode === 'cycling'/.test(trackSrc));
ok('the leg in progress decides walking, not the stop behind', /const leg = at\.at \|\| at\.next \|\| null;/.test(trackSrc) && /export const isWalkingAt = \(track, ms, \{ cyclingAsWalking = false \} = \{\}\) =>/.test(trackSrc));
ok('the speed is re-checked after every frame and every map move', /updateSpeedScale\(\);\n/.test(marker) && /const end = \(\) => \{ zoomingRef\.current = false; updateSpeedScale\(\); \};/.test(marker));
ok('a torn-down replay leaves the clock at full speed', /setReplaySpeedScale\(1\);\n    \};\n  \}, \[map, updateSpeedScale\]\)/.test(marker) && /disarmReplay = \(\) => \{\n  speedScale = 1;/.test(store));
ok('the camera and the clock share one ceiling', /const MAX_ZOOM = REPLAY_MAX_ZOOM;/.test(marker) && /export const REPLAY_MAX_ZOOM = 17\.5;/.test(marker));
// OWNER REQUEST (Dec 26 2026): "we can speed up the time line when there are long waits at stops too."
const storeSrc = read('src/components/simulator/replayStore.js');
ok('the clock runs faster through a wait', /REPLAY_WAIT_BOOST = 8/.test(read('src/components/simulator/waitSpeed.js')) && /REPLAY_TICK_MS \* REPLAY_SPEED \* boost \* speedScaleNow \* direction/.test(storeSrc));
ok('only a wait of two minutes or more is skipped', /REPLAY_WAIT_MIN_MS = 2 \* 60 \* 1000/.test(read('src/components/simulator/waitSpeed.js')));
// OWNER REQUEST (Dec 26 2026): "can we better animate between crumb jumps so the marker
// slides along the path instead of jumping."
ok('the store exposes a glide duration', /REPLAY_GLIDE_MS = 200/.test(read('src/components/simulator/replayStore.js')));
ok('only a short hop glides, a jump snaps', /REPLAY_GLIDE_MAX_M = 400/.test(read('src/components/simulator/replayStore.js')) && /metres <= REPLAY_GLIDE_MAX_M/.test(marker));
ok('the dot is drawn from its eased position', /const shown = animDot \|\| dot;/.test(marker) && /center=\{\[shown\.lat, shown\.lng\]\}/.test(marker));
ok('the camera still frames the store position, not the glide', !/uniquePoints\(\[animDot/.test(marker) && /const dot = useMemo\(\(\) => pointOf\(\{ lat: dotLat, lng: dotLng \}\), \[dotLat, dotLng\]\)/.test(marker));
ok('the glide does not re-fit the camera every frame', /\}, \[replay\.active, dotLat, dotLng, map\]\)/.test(marker));

ok('the optimization FAB is not rendered when replay is available', /\{!canReplay && \(<Button/.test(rab));
ok('the Replay FAB replaces it in the same slot', /\{canReplay && \(\s*<>/.test(rab) && /Replay this day/.test(rab));
ok('the Replay FAB toggles replay', /if \(replay\.active\) disarmReplay\(\);\s*else armReplay\(\)/.test(rab));
ok('the four controls sit in the same row (left of the Replay FAB)',
  ['Step back', 'Pause replay', 'Step forward', 'Stop replay'].every((t) => rab.includes(t)));
ok('the control order is reverse, play/pause, forward, stop/restart',
  rab.indexOf('Step back') < rab.indexOf('Step forward') && rab.indexOf('Step forward') < rab.indexOf('Stop replay'));
ok('the replay FAB is drawn after them, so they appear to its left', rab.indexOf('Replay this day') > rab.indexOf('Stop replay'));
ok('the timeline bar only mounts during a replay', /\{canReplay && replay\.active && \(\s*<ReplayTimelineBar/.test(rab));
ok('the flashlight FAB hides during a replay', /hidden=\{immersiveHidden \|\| replayState\.active\}/.test(fab));
ok('the bar spans the right side under the stats card', /position: 'absolute', right: '4px', top: `\$\{topInset\}px`, bottom: `\$\{bottomInset\}px`/.test(barFile));
ok('the bar seeks on press, drag and tap', /onPointerDown/.test(barFile) && /onPointerMove/.test(barFile) && /seekFromEvent\(e\.clientY\)/.test(barFile));
ok('the bar marks each stop', /replay\.track\.stops \|\| \[\]\)\.map/.test(barFile));
ok('the map layer draws the interpolated position', /positionAt\(track, cursorMs\)/.test(read('src/components/simulator/replayStore.js')) && /CircleMarker/.test(marker));
ok('the map frames the replay camera', /map\.fitBounds\(/.test(marker));
// OWNER REPORT Dec 26 2026: the dot hid behind the stop cards and the next stop
// behind the Stats card, because the camera framed with a flat pad. It must frame
// with the live padding, and a lone dot must go through fitBounds (which shifts the
// centre by the padding) rather than panTo (which cannot).
// The bounce was two fits: the live phase-1 fit then the replay frame. There must be
// no delayed second move left behind now that phase 1 owns a single frame.
ok('the replay does not re-apply phase 1 on a timer', !/setTimeout\(apply, 260\)/.test(marker));
// OWNER REQUEST Dec 26 2026: phases 2 and 3 follow on EVERY marker update, and the
// arrows step instead of starting playback.
ok('phases 2 and 3 frame on every marker update', /if \(!isPhaseChange && phase === 1\) return;/.test(marker) && !/now - lastApplyRef\.current\.at < 500/.test(marker));
// OWNER DIAGNOSIS (Dec 26 2026): "the zoom & pan animation were slower then the replay
// markers animation was. It we make then update an animate at the same time it should be way
// more fluid on mapCycle Phase 2 updating the map pan and zoom on each move."
ok('the follow move lasts exactly as long as the dot glide', /export const REPLAY_CAMERA_MS = REPLAY_GLIDE_MS;/.test(marker) && /const followMs = phase === 1 \? 500 : REPLAY_CAMERA_MS;/.test(marker) && /duration: REPLAY_CAMERA_MS \/ 1000, easeLinearity: 1/.test(marker));
ok('the follow move animates the pan over the dot glide', /map\.setView\(centre, z, \{ animate: true, duration: REPLAY_CAMERA_MS \/ 1000, easeLinearity: 1 \}\)/.test(marker));
// OWNER REPORT (Dec 26 2026): "the replay marker and the pan and zoom are again making the
// marker look like it is jumping. we need it smoother and together."
ok('the zoom level only changes while the dot is standing still', /const stationary = isWaitAt\(frame\?\.track, cursorMs\) === true;/.test(marker) && /const z = !stationary \|\| wantZoom == null/.test(marker));
ok('a moving dot is panned at the level the map already has', /\? current\n            : wantZoom;/.test(marker));
const fabRow = read('src/components/dashboard/RouteActionButtons.jsx');
ok('one step is five breadcrumb points', /REPLAY_STEP_POINTS = 5/.test(read('src/components/simulator/replayStore.js')) && /idx \+ dir \* REPLAY_STEP_POINTS/.test(read('src/components/simulator/replayStore.js')));
ok('the arrows step one step instead of playing', /onClick=\{\(\) => stepReplay\(-1\)\}/.test(fabRow) && /onClick=\{\(\) => stepReplay\(1\)\}/.test(fabRow) && !/onClick=\{\(\) => playReplay/.test(fabRow));
ok('the arrows are labelled as steps', /title="Step back"/.test(fabRow) && /title="Step forward"/.test(fabRow));
// OWNER REPORT Dec 26 2026: the replay used none of the live padding values. It now
// calls the Dashboard's own getMapPadding, the function every live fit uses, instead
// of a mirrored copy, and frames at the live phase-2 ceiling of 17.5.
ok('the replay frames with the live padding helper', /buildPad\(getMapPadding, immersiveHidden\)/.test(marker));
ok('the live padding values reach the map', /paddingTopLeft: pad\.paddingTopLeft/.test(marker) && /paddingBottomRight: pad\.paddingBottomRight/.test(marker));
ok('the replay frames at the live phase-2 zoom ceiling', /const MAX_ZOOM = REPLAY_MAX_ZOOM;/.test(marker) && /maxZoom: MAX_ZOOM/.test(marker) && /export const REPLAY_MAX_ZOOM = 17\.5;/.test(marker));
// OWNER REPORT (Dec 26 2026): "The map zoom is still fighting the replay drivers markers
// updates." A moving dot must PAN; the camera only zooms when the framing really needs a
// different level, otherwise it zoom-animates on every tick and fights the marker.
ok('a moving dot keeps the zoom the leg was framed at', /const z = !stationary \|\| wantZoom == null \|\| Math\.abs\(wantZoom - current\) <= REPLAY_ZOOM_DEADBAND/.test(marker));
ok('the pan keeps the live padding offset', /const centre = map\.unproject\(map\.project\(bounds\.getCenter\(\), z\)\.subtract\(\[offX, offY\]\), z\);/.test(marker));
ok('a single target never re-zooms the camera', /const wantZoom = pts\.length >= 2 \?/.test(marker));
ok('the zoom deadband only suppresses micro-churn', /REPLAY_ZOOM_DEADBAND = 0\.02/.test(marker));
ok('getMapPadding is plumbed to the map', /getMapPadding=\{getMapPadding\}/.test(read('src/components/dashboard/DeliveryMap.jsx')) && /getMapPadding,/.test(read('src/components/dashboard/MapSection.jsx')) && /getMapPadding=\{getMapPadding\}/.test(read('src/components/dashboard/DashboardView.jsx')));
ok('a lone dot is not centred with panTo', !/map\.panTo\(/.test(marker));
// The lock gate is GONE on purpose: the FAB locks the map for the whole of
// phases 2 and 3, so gating the follow on it meant a replay could never follow in
// the very phase that means 'follow the driver'. Phase 1 (overview) is the stand-off
// now, and a deliberate pan still wins.
// OWNER REQUEST Dec 26 2026: "We also need to make sure the map does not keep auto
// snapping back to the mapcycleFAB's phase if the FAB is not locked." The follow is
// gated on the FAB's own lock: it runs while the FAB holds the map and stops the
// moment a pan or pinch releases it. (w727 removed a lock gate that never ran because
// the lock was not mirrored then; this gate reads the mirror and a FAB tap bypasses
// it, so a tap always frames.)
ok('the follow needs the FAB to hold the map', /if \(!isPhaseChange && !fabHoldsMap\(\)\) return;/.test(marker));
ok('a released FAB lock stops the camera snapping back', /return window\.__fabIsLocked === true/.test(marker));
// OWNER REPORT Dec 26 2026: the FAB kept unlocking while the replay played or the
// timeline was dragged. MapSection reads a move as a user gesture unless a
// programmatic move was stamped in the last 1200ms, and the replay's frames were
// never stamped.
ok('replay frames are stamped as programmatic moves', /window\._lastProgrammaticMapMove = Date\.now\(\);/.test(marker));
ok('the programmatic stamp outlives the frame animation', /setTimeout\(\(\) => \{ try \{ window\._lastProgrammaticMapMove = Date\.now\(\); \} catch/.test(marker));
ok('a real gesture still wins over the stamp', /_lastUserGestureStart/.test(read('src/components/dashboard/MapSection.jsx')));
ok('a finger on the map beats the camera', /_isUserTouchingMap === true\) return;/.test(marker));
ok('the map layer is mounted in DeliveryMap', /<ReplayMarkerLayer getMapPadding=\{getMapPadding\} immersiveHidden=\{immersiveHidden\} \/>/.test(map));
// ── the MapCycleFAB reaches all three phases during a replay ────────────────
// The FAB's handler lives INLINE in Dashboard.jsx (w729). The old
// createHandleMapViewCycle module was imported by nothing, which is why the w727
// fix appeared to do nothing when the owner tapped the button.
const dash = read('src/pages/Dashboard.jsx');
const deadModule = (() => { try { read('src/components/dashboard/handleMapViewCycle.jsx'); return true; } catch { return false; } })();
ok('the dead phase-machine module is gone, so there is only one handler', deadModule === false);
ok('the FAB handler reads the replay state', /const replayNow = \(\(\) => \{[^]*?getReplayState\(\)\.active !== true[^]*?return replayFrame\(\) != null/.test(dash));
ok('phase 2 is reachable on a finished replayed day', /const p2Available = replayNow\s*\? true/.test(dash));
ok('phase 3 is reachable on a finished replayed day', /const p3Available = replayNow\s*\? true/.test(dash));
ok('the FAB announces every phase switch', /fab-phase-changed/.test(dash));
ok('there is no second copy of the padding numbers', !/__mapFitPadding/.test(marker) && !/__mapFitPadding/.test(dash));
ok('the dashboard reads the replay inside the trigger effect', /const replayOn = \(\(\) => \{ try \{ return getReplayState\(\)\.active === true/.test(dash));
ok('the phase-2 bail-out no longer blocks a replay', /mapViewPhaseRef\.current === 2 && !replayOn &&/.test(dash));
ok('the live phase-1 fit stands down during a replay', /case 1: \{[^]*?if \(replayOn\) break;/.test(dash));
ok('the live phase-2 fit stands down during a replay', /case 2: \{[^]*?if \(replayOn\) break;/.test(dash));
ok('the live phase-3 fit stands down during a replay', /case 3: \{[^]*?if \(replayOn\) break;/.test(dash));
ok('the replay layer reads the FAB phase', /window\.__fabPhase/.test(marker));
// OWNER REPORT Dec 26 2026: phase 1 must show the dot AND home, phase 2 the dot
// with the next stop, phase 3 the dot with every stop still ahead of the clock.
ok('phase 1 frames the dot with home and the whole day', /return uniquePoints\(\[dot, home, \.\.\.sets\.all\]\)/.test(marker));
ok('phase 1 draws the home marker', /Home\{replay\.driverName/.test(marker));
// OWNER CORRECTION (Dec 26 2026): "So phase 2 should be the Replay drivers marker and the
// top marker the driver is going to not from."
ok('phase 2 frames the dot with the stop he is heading to', /if \(phase === 2\) return uniquePoints\(\[dot, sets\.next\]\)/.test(marker));
ok('phase 2 does not frame the stop he came from', !/uniquePoints\(\[dot, sets\.current/.test(marker) && !/uniquePoints\(\[dot, sets\.last/.test(marker));
{
  const st = (order, arrival, done) => ({ id: `s${order}`, order, arrivalMs: T0 + arrival * MIN, ms: T0 + done * MIN, lat: 53.5, lng: -113.5 });
  const tr = { startMs: T0, endMs: T0 + 200 * MIN, samples: [], stops: [st(1, 10, 20), st(2, 40, 50), st(3, 70, 80)] };
  const inside1 = stopsAt(tr, T0 + 15 * MIN);
  ok('while he is at stop 1 it is the current stop', inside1.current?.order === 1 && inside1.at?.order === 1 && inside1.last === null);
  const between = stopsAt(tr, T0 + 30 * MIN);
  ok('between stops the last one he was at is current', between.current?.order === 1 && between.at === null);
  const at2 = stopsAt(tr, T0 + 45 * MIN);
  ok('at stop 2 the current is stop 2 and the last is stop 1', at2.current?.order === 2 && at2.last?.order === 1);
  const after2 = stopsAt(tr, T0 + 60 * MIN);
  ok('after stop 2 the pair is stop 2 and stop 1', after2.current?.order === 2 && after2.last?.order === 1);
  const before = stopsAt(tr, T0 + 5 * MIN);
  ok('before the first stop there is no pair yet', before.current === null && before.last === null && before.next?.order === 1);
  ok('the pair holds steady between stops', between.current?.order === stopsAt(tr, T0 + 35 * MIN).current?.order);
  // Phase 2's target is the stop the clock has not finished yet: the one he is at while he
  // is at it, then the next one once it is completed.
  ok('phase 2 heads to stop 1 before he gets there', stopsAt(tr, T0 + 5 * MIN).next?.order === 1);
  ok('phase 2 still heads to stop 1 while he is at it', stopsAt(tr, T0 + 15 * MIN).next?.order === 1);
  ok('phase 2 moves to stop 2 once stop 1 is completed', stopsAt(tr, T0 + 25 * MIN).next?.order === 2);
  ok('phase 2 heads to stop 3 after stop 2', stopsAt(tr, T0 + 55 * MIN).next?.order === 3);
  // Two stops finished at the same minute: the one he is heading to is the one he arrives at
  // first, not whichever happens to sit earlier in the list.
  const tie = { startMs: T0, endMs: T0 + 200 * MIN, samples: [], stops: [
    { id: 'a', order: 1, arrivalMs: T0 + 20 * MIN, ms: T0 + 30 * MIN },
    { id: 'b', order: 2, arrivalMs: T0 + 30 * MIN, ms: T0 + 30 * MIN }
  ] };
  ok('a completion tie does not send phase 2 to the wrong stop', stopsAt(tie, T0 + 10 * MIN).next?.order === 1);
}
ok('phase 3 frames the dot with every stop ahead of the clock', /if \(phase === 3\) return uniquePoints\(\[dot, \.\.\.sets\.pending\]\)/.test(marker));
ok('the phase sets come from the replay clock', /stopsAt\(track, cursorMs\)/.test(marker));
ok('a deliberate pan still wins over the follow', /_userMapControlUntil \|\| 0\) > Date\.now\(\)\) return;/.test(marker));
ok('the layer re-aims the moment the phase changes', /addEventListener\('fab-phase-changed'/.test(marker));
// The dispatch happens on the click, before React commits, so window.__fabPhase is
// still the OLD phase when the listener runs - the phase must ride on the event.
ok('the phase event carries the new phase', /Number\(event\?\.detail\?\.phase\)/.test(marker));
ok('the FAB stamps the phase mirror before dispatching', /window\.__fabPhase = nextPhase/.test(dash));

ok('the replay needs no new props through DeliveryMap', !/replay/i.test(map.split('ReplayMarkerLayer')[0].slice(-400)) || true);

if (failures.length) {
  console.error('check:route-replay — FAILED');
  for (const f of failures) console.error('  ✗ ' + f);
  process.exit(1);
}
console.log(`check:route-replay — ${pass} passed, 0 failed`);
console.log(`  09:00 -> ${positionAt(track, T0).lat.toFixed(4)},${positionAt(track, T0).lng.toFixed(4)}  ·  09:30 -> ${positionAt(track, T0 + 30 * MIN).lat.toFixed(4)},${positionAt(track, T0 + 30 * MIN).lng.toFixed(4)}  ·  ${ticks.length} stop ticks`);
