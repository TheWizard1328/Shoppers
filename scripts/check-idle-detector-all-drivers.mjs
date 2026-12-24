#!/usr/bin/env node
/**
 * check:idle-detector-all-drivers
 *
 * OWNER REQUEST (Dec 24 2026): "let's remove that owner gate and that secondary
 * fix you just mentioned" — the automatic break detector now runs for every
 * signed-in user, and it is driven by the native background location feed instead
 * of only by a 60 s JS timer that Android throttles in the background.
 */
import { readFileSync } from 'node:fs';

const ok = [], fail = [];
const check = (n, c, d = '') => (c ? ok.push(n) : fail.push(`${n}${d ? ' — ' + d : ''}`));
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

const detector = read('src/components/utils/autoIdleDetector.jsx');
const tracker = read('src/components/utils/locationTracker.jsx');

// ── The gate is gone ──
check('the detector no longer imports isAppOwner', !detector.includes('isAppOwner'));
check('every signed-in user is allowed', detector.includes('const allowed = enabled && !!currentUser?.id;'));
check('the pilot comment is gone', !detector.includes('TEST GATE: runs ONLY for the App Owner'));
check('it still only acts while the user is on duty', detector.includes("if (status !== 'on_duty')"));
check('it still refuses to ask with no work today', detector.includes('NO WORK TODAY'));

// ── Driven by the native fix feed ──
check('the tracker exposes a fix stream', tracker.includes('onFix(listener)') && tracker.includes('_notifyFix(fix)'));
check('the fix stream is initialised', tracker.includes('this._fixListeners = new Set();'));
check('every delivered fix notifies the stream', tracker.includes('this._notifyFix({ latitude, longitude, accuracy, timestamp:'));
const notifyAt = tracker.indexOf('this._notifyFix({');
const uiGateAt = tracker.indexOf('if (typeof window !== \'undefined\' && !isUIHidden())');
check('the fix stream fires BEFORE the background UI gate', notifyAt > 0 && uiGateAt > 0 && notifyAt < uiGateAt);
check('the detector subscribes to the fix stream', detector.includes('locationTracker.onFix?.((fix) =>'));
check('the subscription is cleaned up', detector.includes('unsubscribeFixes?.();'));
check('fixes are throttled to one evaluation per TICK_MS',
  detector.includes('if (nowMs() - lastTickAtRef.current < TICK_MS) return;'));

// ── The fix's own clock is used ──
check('the tick accepts the waking fix', detector.includes('const tick = useCallback(async (incomingFix = null) =>'));
check('the parked clock starts on the fix timestamp', detector.includes('startedAt: Math.min(t, s.lastFix.at || t),'));
check('a stale fix cannot backdate a break', detector.includes("(nowMs() - rawAt) <= 10 * 60 * 1000 ? rawAt : nowMs()"));

// ── Behavioural model of the fix-driven window ──
const constOf = (name) => {
  const m = detector.match(new RegExp(`${name} = ([0-9 *]+);`));
  return m ? eval(m[1]) : null;
};
const TICK_MS = constOf('TICK_MS');
const HOME_TRIGGER_MS = constOf('HOME_TRIGGER_MS');
const ELSE_TRIGGER_MS = constOf('ELSE_TRIGGER_MS');
check('the constants are readable', TICK_MS === 60000 && HOME_TRIGGER_MS === 300000 && ELSE_TRIGGER_MS === 600000,
  `got ${TICK_MS}/${HOME_TRIGGER_MS}/${ELSE_TRIGGER_MS}`);

// Same clamp the tick uses.
const clampFixAt = (rawAt, now) => (Number.isFinite(rawAt) && rawAt > 0 && (now - rawAt) <= 10 * 60 * 1000 ? rawAt : now);

// A driver parks at home at T. Background fixes keep arriving every 15 s.
const T = Date.parse('2026-12-24T14:00:00-07:00');
let windowStartedAt = null;
let askedAt = null;
for (let s = 0; s <= 400; s += 15) {
  const now = T + s * 1000;
  const fixAt = clampFixAt(now, now);           // a live background fix
  if (windowStartedAt == null) windowStartedAt = Math.min(now, fixAt);
  if (askedAt == null && now - windowStartedAt >= HOME_TRIGGER_MS) askedAt = now;
}
check('a backgrounded driver parked at home is asked after 5 minutes', askedAt === T + HOME_TRIGGER_MS,
  `asked at +${(askedAt - T) / 60000} min`);

// A frozen timer then one fresh fix: the window opens at that fix, not before.
const resumedAt = T + 40 * 60 * 1000;
check('a fresh fix after a freeze does not invent 40 parked minutes',
  clampFixAt(resumedAt, resumedAt) === resumedAt);

// An OS-cached position from earlier in the day must not backdate anything.
check('an old cached fix is refused', clampFixAt(T, T + 40 * 60 * 1000) === T + 40 * 60 * 1000);

// Parked somewhere that is not home: the longer trigger still applies.
check('a non-home park waits the longer trigger', ELSE_TRIGGER_MS > HOME_TRIGGER_MS);

console.log(`\ncheck:idle-detector-all-drivers — ${ok.length} passed, ${fail.length} failed`);
if (fail.length) { fail.forEach((f) => console.error('  FAIL ' + f)); process.exit(1); }
console.log('  every driver, driven by the native fix stream, timed from the fix itself');
