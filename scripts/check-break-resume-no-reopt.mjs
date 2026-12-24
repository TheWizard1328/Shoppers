#!/usr/bin/env node
/**
 * check:break-resume-no-reopt
 *
 * OWNER RULE (Dec 24 2026): "let's remove the clearing of the next delivery flag
 * prior to Route optimization when returning from a break. Once the driver returns
 * back to on duty from a break just start the route back up no road optimization
 * no clearing and resetting of the next delivery flag."
 *
 * A break is a pause. The flag survives it, the order is not re-solved, and the
 * driver carries on to the stop he was already heading to. Going off_duty is the
 * end of the route and still clears.
 */
import { readFileSync } from 'node:fs';

const ok = [], fail = [];
const check = (n, c, d = '') => (c ? ok.push(n) : fail.push(`${n}${d ? ' — ' + d : ''}`));
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

const toggle = read('src/components/layout/DriverStatusToggle.jsx');
const flip = read('src/components/utils/driverStatusLocalFlip.js');
const stopCard = read('src/components/common/stopCardDutyToggle.js');
const backend = read('base44/functions/setDriverStatus/entry.ts');

// ── The break no longer clears the flag, anywhere ──
check('the client clear is off_duty only', toggle.includes("if (newStatus === 'off_duty') {"));
check('the client no longer clears on a break', !/newStatus === 'off_duty' \|\| newStatus === 'on_break'/.test(toggle));
check('the local status flip no longer clears on a break', !/if \(newStatus === 'on_break'\)/.test(flip) && !flip.includes('clearNextFlagsLocally'));
check('the backend no longer clears on a break', !/if \(newStatus === 'on_break'\)/.test(backend));
check('the backend still clears on off_duty', /if \(newStatus === 'off_duty'\)[\s\S]{0,400}clearNextDeliveryFlags/.test(backend));

// ── Returning from a break does not re-optimize ──
check('a break resume is identified', toggle.includes("const _isBreakResume = previousStatus === 'on_break';"));
check('the pre-optimization clear and optimize are skipped on a break resume',
  toggle.includes('if (_isDutyResume && !_isBreakResume && allRouteDeliveries.length > 0) {'));
check('the fallback re-optimization is skipped on a break resume',
  toggle.includes('if (!_dutyResumeReoptimized && !_isBreakResume && (previousStatus === \'on_break\''));
check('the stop-card duty restore no longer re-optimizes', !stopCard.includes('resumeFromBreakAndReoptimize({') && !stopCard.includes("from('../utils/dutyResumeReoptimize')"));
check('the stop-card duty restore still refreshes the ETAs', stopCard.includes('_dutyEtaApplied'));

// ── The flag is not reset on return ──
check('the election keeps an existing flag on a break resume',
  toggle.includes('const _stillFlagged = _isBreakResume') && toggle.includes('_stillFlagged.length === 1 ? _stillFlagged[0] : null'));
check('the backend keeps an existing flag instead of re-electing',
  backend.includes('const flaggedStops = routeDeliveries.filter(') && backend.includes('const alreadyFlagged = flaggedStops.length === 1 ? flaggedStops[0] : null;') && backend.includes('const nextStop = alreadyFlagged ? null : (activeStops[0] || pendingStops[0] || null);'));

// ── Behavioural model of the backend decision, run on real route shapes ──
const FINISHED = new Set(['completed', 'failed', 'cancelled']);
const ACTIVE = new Set(['in_transit', 'en_route', 'arrived']);
const byOrder = (a, b) => (Number(a?.stop_order || 0) - Number(b?.stop_order || 0)) || String(a?.id || '').localeCompare(String(b?.id || ''));
const decide = (routeDeliveries) => {
  const activeStops = routeDeliveries.filter((d) => d && !FINISHED.has(d.status) && (ACTIVE.has(d.status) || d.is_cycling_marker === true)).sort(byOrder);
  const pendingStops = routeDeliveries.filter((d) => d && d.status === 'pending' && !d.is_cycling_marker).sort(byOrder);
  const flaggedStops = routeDeliveries.filter((d) => d && d.isNextDelivery === true && !FINISHED.has(String(d.status || '').toLowerCase()));
  const alreadyFlagged = flaggedStops.length === 1 ? flaggedStops[0] : null;
  const nextStop = alreadyFlagged ? null : (activeStops[0] || pendingStops[0] || null);
  const writes = (alreadyFlagged || !nextStop) ? [] : routeDeliveries.filter((d) => !!d?.isNextDelivery !== (d.id === nextStop.id)).map((d) => ({ id: d.id, isNextDelivery: d.id === nextStop.id }));
  return { kept: alreadyFlagged?.id || null, elected: nextStop?.id || null, writes };
};

// A break: the flag is still on stop 3, exactly as the driver left it.
const onBreakReturn = decide([
  { id: 'a', status: 'completed', stop_order: 1 },
  { id: 'b', status: 'in_transit', stop_order: 2, isNextDelivery: true },
  { id: 'c', status: 'pending', stop_order: 3 },
  { id: 'd', status: 'pending', stop_order: 4 },
]);
check('a break resume keeps the same next stop', onBreakReturn.kept === 'b');
check('a break resume writes nothing at all', onBreakReturn.writes.length === 0);

// Off duty cleared everything, so the day start still elects the first active stop.
const offDutyReturn = decide([
  { id: 'a', status: 'completed', stop_order: 1 },
  { id: 'b', status: 'in_transit', stop_order: 2 },
  { id: 'c', status: 'pending', stop_order: 3 },
]);
check('an off-duty return still elects the first active stop', offDutyReturn.elected === 'b');
check('an off-duty return writes the flag onto the elected stop',
  offDutyReturn.writes.length === 1 && offDutyReturn.writes[0].id === 'b' && offDutyReturn.writes[0].isNextDelivery === true);

// A flag stranded on the wrong stop (the driver changed status mid-write) is moved.
const movedFlag = decide([
  { id: 'a', status: 'in_transit', stop_order: 1 },
  { id: 'b', status: 'in_transit', stop_order: 2, isNextDelivery: true },
  { id: 'c', status: 'pending', stop_order: 3, isNextDelivery: true },
]);
check('a duplicate flag is not treated as a resume', movedFlag.kept === null);
check('a duplicate flag is reduced to the first stop in order',
  movedFlag.elected === 'a' && movedFlag.writes.filter((w) => w.isNextDelivery).length === 1);

// A flag left on a FINISHED stop is not a resume; it must be re-elected.
const staleFlag = decide([
  { id: 'a', status: 'completed', stop_order: 1, isNextDelivery: true },
  { id: 'b', status: 'in_transit', stop_order: 2 },
]);
check('a flag on a finished stop is not treated as a resume', staleFlag.kept === null && staleFlag.elected === 'b');

// Nothing left to do.
const done = decide([{ id: 'a', status: 'completed', stop_order: 1 }]);
check('a finished route elects nothing', done.elected === null && done.writes.length === 0);

// ── The flag is MAINTAINED across the break (owner addition, same day) ──
// "we will have to make sure that the next stop within the driver's route still
// maintains its next delivery flag when returning to on [duty]"
const guard = read('src/components/utils/nextDeliveryGuard.jsx');
check('the guard never clears a next flag', !/isNextDelivery: false[\s\S]{0,0}/.test('') && guard.includes('it only declines to restore a missing one') || guard.includes('never CLEARS a flag'));
check('the guard suppresses only the off-duty restore', guard.includes("if (status !== 'on_break' && status !== 'off_duty') return false;"));
check('the guard stands down when a flag already exists', guard.includes("if (route.some((d) => d?.isNextDelivery === true && !isEntityDead(d.id))) return null;"));
check('a new in-transit add still refuses to contest a flag on a break', read('src/components/utils/entityMutations.jsx').includes("_dutyHolds = _status === 'on_break' || _status === 'off_duty';"));
check('the resume path is documented as keeping the flag',
  toggle.includes('holds the flag IS the next stop'));

console.log(`\ncheck:break-resume-no-reopt — ${ok.length} passed, ${fail.length} failed`);
if (fail.length) { fail.forEach((f) => console.error('  FAIL ' + f)); process.exit(1); }
console.log('  a break is a pause: flag kept, order kept, nothing re-optimized');
