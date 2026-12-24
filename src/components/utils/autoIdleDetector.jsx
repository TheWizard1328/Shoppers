import React, { useCallback, useEffect, useRef, useState } from 'react';
import { base44 } from '@/api/base44Client';
import { offlineDB } from './offlineDatabase';
import { updateDeliveryLocal } from './entityMutations';
import { locationTracker } from './locationTracker';
import { haversineMeters } from './geoUtils';
import { roundInstantToFiveMin } from './timeRoundingHelper';
import { edmontonTodayKey, edmontonWallString, parseAnyTimestamp, edmontonNowMinutes } from './albertaTime';
import setDriverStatusFn from '@/functions/setDriverStatus';
import { applyDriverStatusLocally } from './driverStatusLocalFlip';

/**
 * autoIdleDetector — automatic break / off-duty detection (owner spec Nov 6 2026)
 * ══════════════════════════════════════════════════════════════════════════
 * ACTIVE FOR EVERYONE (owner request Dec 24 2026 — the App Owner pilot gate is
 * removed). It only ever acts on the current user's own duty status, and only
 * while that user is on duty with stops on their route.
 *
 * DRIVEN BY THE NATIVE LOCATION FEED (same request): the tick used to run only on
 * a 60 s JS interval, which Android throttles once the APK is backgrounded, so a
 * driver parked at home with the app in the background was never asked. The
 * detector now also subscribes to locationTracker.onFix, which fires on every
 * delivered fix INCLUDING the native foreground service's fixes while hidden, and
 * runs the same state machine from the fix's own timestamp.
 *
 * The rules, exactly as the owner spec'd them:
 *
 *  1. PARKED = every fix within the mode radius of the anchor AND speed under
 *     the mode limit. The trigger time depends on WHERE the driver is standing
 *     (owner spec Dec 2 2026, replacing the old flat 30 minutes):
 *       - at a FINISHED stop marker (within 100 m)  -> 5 minutes
 *       - at HOME (AppUser home coords, 250 m, 5 km/h jitter) -> 5 minutes
 *       - anywhere else                             -> 10 minutes
 *     Parked past the trigger while on duty with ACTIVE stops  -> ask about a break.
 *     Parked past the trigger while on duty with NO active stops -> ask about off duty.
 *  2. Being parked AT one of the driver's own active (non-terminal) stops
 *     suppresses detection entirely. Cycling markers do NOT suppress, and
 *     sitting long at a FINISHED stop does NOT suppress.
 *  3. Answer window: 5 minutes. Silence applies the toggle automatically.
 *     'No' on the break ask re-asks after 30 min if still parked.
 *  4. Movement inside the 5-minute window cancels the pending toggle and the
 *     detector goes back to waiting for movement.
 *  5. The toggle is BACKDATED by the SAME 5 or 10 minutes that triggered it: the
 *     break/off-duty start is the moment the driver actually stopped moving (the
 *     parked window's start), rounded DOWN to the 5-minute mark so the full
 *     window is always credited, and never earlier than the last finished stop's
 *     own stamp. It is no longer tied to the last stop's finish time, which used
 *     to backdate by however long the driver sat there.
 *  6. actual_delivery_time is only touched when the toggle happened after the
 *     LAST finished stop, and it is stamped with that stop's OWN finish time
 *     (rounded up) — never with the backdated break time. With stops still
 *     remaining the stop times are untouched.
 *  7. Leaving the finished last stop while still on duty: immediately off duty
 *     plus an INFORMATIONAL push (no buttons). The off-duty time and that
 *     stop's actual_delivery_time become the same value: the stop's finish
 *     time rounded UP to the next 5-minute mark.
 *  8. Resume: once a toggle was applied by this detector, moving past the parks
 *     radius asks "I've detected significant movement, are you back on duty?".
 *     5 minutes of silence -> on duty, backdated to the movement time ROUNDED
 *     DOWN to the 5-minute mark.
 */

const TICK_MS = 60 * 1000;
const PARK_RADIUS_M = 150;
const STOP_RADIUS_M = 100;
// OWNER SPEC (Dec 2 2026): 30 min was too long. A finished stop marker or home
// counts at 5 minutes, anywhere else at 10. Home gets a wider radius and a
// looser speed limit because "relatively still" there means GPS jitter, not a
// parked vehicle.
const FINISHED_STOP_TRIGGER_MS = 5 * 60 * 1000;
const HOME_TRIGGER_MS = 5 * 60 * 1000;
const ELSE_TRIGGER_MS = 10 * 60 * 1000;
const HOME_RADIUS_M = 250;
const HOME_SLOW_KMH = 5;
const ANSWER_WINDOW_MS = 5 * 60 * 1000;
// OWNER SPEC (Dec 7 2026): "the 30-minute wait for the return from break is a
// bit long we can make it one minute just in case it was an accidental toggle".
// A break or a decline can be re-asked after a minute instead of half an hour.
const REASK_MS = 60 * 1000;
const SLOW_KMH = 2;
// OWNER SPEC (Dec 2 2026): once every stop is finished and it is past 6 PM the
// "are you back on duty?" question is switched OFF for the night — he was being
// asked while sitting at home with nothing left to deliver. The same detector
// gets a morning window instead: sustained movement at the start of the day asks
// the driver to go on duty, and the native bridge pulls the app to the front so
// he actually sees it.
const EVENING_QUIET_HOUR = 18;
// OWNER SPEC (Dec 2 2026): the morning ask must not start before the drivers
// actually begin — 8 AM on weekdays, 9 AM on weekends — and only when the
// driver has stops on his route for the day.
//
// OWNER SPEC (Dec 9 2026): that clock floor is too early when the route starts
// later. Robert's first stop was scheduled for 10:00 and he was asked to go on
// duty at 8:10, so the ask is now tied to the FIRST STOP: it opens an hour
// before that stop's start time and closes an hour after it. The 8 AM / 9 AM
// floor stays only as the fallback for a route with no scheduled times at all.
const MORNING_WEEKDAY_FROM_HOUR = 8;
const MORNING_WEEKEND_FROM_HOUR = 9;
const MORNING_TO_HOUR = 12;
const MORNING_LEAD_MINUTES = 60;
const MORNING_GRACE_MINUTES = 60;

// Same native path the GPS arrival trigger and the impact detector use:
// window.AndroidNative.bringToFront (MainActivity.java) relaunches the activity
// when "Display over other apps" is granted, otherwise posts a full-screen
// notification that opens RxDeliver. No-op when already in front, and nothing
// at all in a browser or PWA.
const bringAppToFront = (title, message) => {
  try {
    if (typeof window !== 'undefined' && typeof window.AndroidNative?.bringToFront === 'function') {
      const status = window.AndroidNative.bringToFront(title, message);
      log('bringToFront:', status);
      return String(status || '');
    }
  } catch (e) {
    log('bringToFront failed:', e?.message || e);
  }
  return '';
};
const STATE_KEY = 'rxdeliver_auto_idle_v1';
const TERMINAL = new Set(['completed', 'failed', 'cancelled']);

const nowMs = () => Date.now();
const kmhBetween = (a, b, dtMs) => {
  if (!a || !b || !dtMs) return 0;
  const m = haversineMeters(a.latitude, a.longitude, b.latitude, b.longitude);
  return (m / (dtMs / 1000)) * 3.6;
};
const hasCoords = (o) => Number.isFinite(Number(o?.latitude)) && Number.isFinite(Number(o?.longitude));
const distTo = (a, b) => (hasCoords(a) && hasCoords(b)
  ? haversineMeters(Number(a.latitude), Number(a.longitude), Number(b.latitude), Number(b.longitude))
  : Infinity);

// OWNER REPORT (Dec 9 2026): "if I click the no ... and that 5 minute timer goes
// off after I've started moving, 5 minutes later if I've come to a stop at a
// light it still triggers that message again saying that I haven't moved even
// though I did — the movement detection [should] deactivate that timer if
// significant movement has been detected."
//
// A parked window measures one continuous stop. Movement inside it — driving
// away, or a gap in ticks while the phone slept so the very next fix is far
// from where the window opened — ends that stop, so the window must be thrown
// away and the still clock restarted at the new spot. Without this, a driver
// who declined the break, drove for a while and then stopped at a light inside
// the old radius was told "you have not moved for 10 min" with a timer that had
// been running since the previous park.
//
// Pure so the rule is testable on its own: returns the reason to reset, or null
// to keep the window.
export function parkWindowResetReason({ window: win, fix, speed, slowLimit, radius }) {
  if (!win) return null;
  if (!hasCoords(win.anchor) || !hasCoords(fix)) return null;
  if (distTo(win.anchor, fix) > (Number(radius) || PARK_RADIUS_M)) return 'moved';
  if (Number(speed) > Number(slowLimit)) return 'moving';
  return null;
}

const isCyclingStop = (d) => !!(d?.is_cycling_marker ||
  /cycling route (start|end)/i.test(String(d?.delivery_notes || '')));

const log = (...args) => console.log('[AutoIdle]', ...args);

const loadState = () => {
  try {
    const raw = localStorage.getItem(STATE_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw);
    if (!s || typeof s !== 'object') return null;
    return s;
  } catch { return null; }
};
const saveState = (s) => {
  try { localStorage.setItem(STATE_KEY, JSON.stringify(s)); } catch { /* ignore */ }
};

export default function AutoIdleDetector({ currentUser, enabled = true }) {
  const [prompt, setPrompt] = useState(null); // { kind, question, askedAt, deadline }
  const stateRef = useRef({
    status: null,            // last known driver_status for this driver
    appUserRecordId: null,
    home: null,              // { latitude, longitude } from the AppUser record
    window: null,            // { anchor:{lat,lng}, startedAt, radius }
    pending: null,           // { kind:'break'|'offduty'|'resume', mark, askedAt, deadline, anchor }
    applied: null,           // { kind:'break'|'offduty', at, anchor }
    reaskAt: 0,
    lastStatus: null,         // duty status seen on the previous tick
    lastFix: null,
    // RESUME MOVEMENT TRACKING (owner report Dec 2 2026): a still anchor that
    // FOLLOWS the driver while he is not moving, plus a sustained-movement
    // streak. Distance from the spot where the break was applied is NOT
    // movement — a driver who relocated once and then parked was re-asked
    // "significant movement, are you back on duty?" every few minutes forever.
    stillAnchor: null,
    movingSince: 0,
    movingTicks: 0,
    departedStopId: null,
    dayKey: null,             // Edmonton day the persisted state belongs to
    coordsCache: new Map(),
    coordsCacheAt: 0,
  });
  const timerRef = useRef(null);
  const busyRef = useRef(false);
  // Timestamp of the last evaluation, so a fix can trigger a tick without the
  // native feed (which can deliver every second) turning this into a busy loop.
  const lastTickAtRef = useRef(0);
  // OWNER FIX (Dec 7 2026): the break write and the state machine must never
  // race. While a status write is in flight - and for 90 s after one lands - the
  // detector trusts the status it just applied instead of the offline mirror,
  // which can still echo the pre-break record. That echo is what made the break
  // flip back to on duty and the question re-post three times.
  const writingRef = useRef(false);
  const lastWriteAtRef = useRef(0);

  // OWNER REQUEST (Dec 24 2026): "let's remove that owner gate". The detector was
  // pilot-gated to the App Owner while he watched it behave; it now runs for every
  // signed-in user. It still cannot fire for the wrong person: it only acts on the
  // current user's OWN status, only while that user is on_duty, and only when the
  // route has stops today (see the no-work guard in the tick).
  const allowed = enabled && !!currentUser?.id;

  // ── identity + status bootstrap ───────────────────────────────────────────
  useEffect(() => {
    if (!allowed) return;
    const saved = loadState();
    if (saved) {
      // The persisted day key rides along so the rollover reset only fires on a
      // real date change, never on a same-day app restart.
      stateRef.current.dayKey = saved.dayKey || null;
      stateRef.current.window = saved.window || null;
      stateRef.current.pending = saved.pending || null;
      stateRef.current.applied = saved.applied || null;
      stateRef.current.reaskAt = saved.reaskAt || 0;
      stateRef.current.stillAnchor = saved.stillAnchor || null;
      stateRef.current.movingSince = saved.movingSince || 0;
      stateRef.current.movingTicks = saved.movingTicks || 0;
      if (saved.pending) {
        setPrompt({
          kind: saved.pending.kind,
          question: saved.pending.question,
          askedAt: saved.pending.askedAt,
          deadline: saved.pending.deadline,
        });
      }
    }
    (async () => {
      try {
        const rows = await Promise.race([
          offlineDB.getAll(offlineDB.STORES.APP_USERS),
          new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 5000)),
        ]);
        const mine = (rows || []).find((au) => au?.user_id === currentUser?.id);
        if (mine) {
          stateRef.current.appUserRecordId = mine.id;
          stateRef.current.status = mine.driver_status || null;
          if (hasCoords({ latitude: mine.home_latitude, longitude: mine.home_longitude })) {
            stateRef.current.home = {
              latitude: Number(mine.home_latitude),
              longitude: Number(mine.home_longitude),
            };
          }
          log('boot: status =', mine.driver_status, 'record =', mine.id);
        }
      } catch (e) {
        log('boot: could not read AppUser', e?.message);
      }
    })();
  }, [allowed, currentUser?.id]);

  const persist = useCallback(() => {
    const s = stateRef.current;
    saveState({
      window: s.window, pending: s.pending, applied: s.applied, reaskAt: s.reaskAt,
      stillAnchor: s.stillAnchor, movingSince: s.movingSince, movingTicks: s.movingTicks,
      dayKey: s.dayKey,
    });
  }, []);

  // ── data helpers ──────────────────────────────────────────────────────────
  const readStatus = useCallback(async () => {
    const s = stateRef.current;
    if (!s.appUserRecordId) return s.status;
    // A break/off-duty we just applied wins over a lagging mirror read.
    if (writingRef.current) return s.status;
    if (s.applied && (nowMs() - lastWriteAtRef.current) < 90 * 1000) return s.status;
    try {
      const rec = await offlineDB.getById(offlineDB.STORES.APP_USERS, s.appUserRecordId);
      if (rec?.driver_status) {
        s.status = rec.driver_status;
      }
      if (hasCoords({ latitude: rec?.home_latitude, longitude: rec?.home_longitude })) {
        s.home = { latitude: Number(rec.home_latitude), longitude: Number(rec.home_longitude) };
      }
    } catch { /* keep last known */ }
    return s.status;
  }, []);

  const resolveStopPoint = useCallback(async (d) => {
    const s = stateRef.current;
    if (!d) return null;
    const key = d.patient_id || d.store_id || d.id;
    const cached = s.coordsCache.get(key);
    if (cached && nowMs() - (cached.at || 0) < 5 * 60 * 1000) return cached.point;
    let point = null;
    try {
      if (isCyclingStop(d) && hasCoords({ latitude: d.cycling_latitude, longitude: d.cycling_longitude })) {
        point = { latitude: Number(d.cycling_latitude), longitude: Number(d.cycling_longitude) };
      } else if (d.patient_id) {
        const p = await offlineDB.getById(offlineDB.STORES.PATIENTS, d.patient_id);
        if (hasCoords(p)) point = { latitude: Number(p.latitude), longitude: Number(p.longitude) };
      } else if (d.store_id) {
        const st = await offlineDB.getById(offlineDB.STORES.STORES, d.store_id);
        if (hasCoords(st)) point = { latitude: Number(st.latitude), longitude: Number(st.longitude) };
      }
    } catch { /* no coords */ }
    s.coordsCache.set(key, { point, at: nowMs() });
    return point;
  }, []);

  const readTodayStops = useCallback(async (driverId) => {
    const today = edmontonTodayKey();
    let rows = [];
    try {
      rows = await Promise.race([
        offlineDB.getDeliveriesByDateRange(today, today),
        new Promise((_, rej) => setTimeout(() => rej(new Error('idb timeout')), 6000)),
      ]);
    } catch (e) {
      log('readTodayStops failed', e?.message);
      return { active: [], lastFinished: null, finishedList: [], firstStartMinutes: null };
    }
    const mine = (rows || []).filter((d) => d && d.driver_id === driverId);
    const active = mine.filter((d) => d && !TERMINAL.has(d.status));
    const finished = mine.filter((d) => d && TERMINAL.has(d.status) && d.actual_delivery_time);
    finished.sort((a, b) => String(a.actual_delivery_time).localeCompare(String(b.actual_delivery_time)));
    // The first stop's scheduled start, for the go-on-duty window. A stop with a
    // blank window still carries an ETA, which is the next best thing to know when
    // the route really begins.
    const startMinutesOf = (d) => {
      const raw = String(d?.delivery_time_start || d?.time_window_start || d?.delivery_time_eta || '').trim();
      const m = /^(\d{1,2}):(\d{2})/.exec(raw);
      if (!m) return null;
      const mins = Number(m[1]) * 60 + Number(m[2]);
      return Number.isFinite(mins) ? mins : null;
    };
    const starts = mine.map(startMinutesOf).filter((v) => v != null);
    const firstStartMinutes = starts.length ? Math.min(...starts) : null;
    return { active, lastFinished: finished[finished.length - 1] || null, finishedList: finished, firstStartMinutes };
  }, []);

  // ── writes ────────────────────────────────────────────────────────────────
  const applyStatus = useCallback(async (newStatus, anchorMs, reason, opts = {}) => {
    const s = stateRef.current;
    writingRef.current = true;
    const anchorIso = new Date(anchorMs).toISOString();
    log(`APPLY ${newStatus} anchored ${edmontonWallString(new Date(anchorMs))} (${reason})`);
    const previousStatus = s.status || null;
    const driverId = currentUser?.id || null;

    // ── LOCAL FIRST (owner report Dec 3 2026) ────────────────────────────────
    // The driver answered "yes" on his own phone; the toggle must move NOW, not
    // on the next realtime/background sync. This is the same local flip the
    // DriverStatusToggle and the Start button already do (IDB record + the three
    // UI events), so the auto answer and a manual tap land identically.
    const bookkeeping = () => {
      if (opts.trackApplied === false) return; // departure rule arms no resume ask
      if (newStatus === 'on_break' || newStatus === 'off_duty') {
        s.applied = {
          kind: newStatus === 'on_break' ? 'break' : 'offduty',
          at: anchorMs,
          anchor: s.window?.anchor || s.lastFix || null,
        };
        // Start the resume tracker at the spot the break was applied.
        s.stillAnchor = s.lastFix ? { ...s.lastFix } : null;
        s.movingSince = 0;
        s.movingTicks = 0;
      } else if (newStatus === 'on_duty') {
        s.applied = null;
        s.reaskAt = 0;
        s.stillAnchor = null;
        s.movingSince = 0;
        s.movingTicks = 0;
      }
    };

    s.status = newStatus;
    bookkeeping();
    persist();
    try {
      await applyDriverStatusLocally({ userId: driverId, newStatus, seedUser: currentUser });
    } catch (flipErr) {
      log('local flip failed (backend still runs)', flipErr?.message || flipErr);
    }
    try { locationTracker.setDriverStatus(newStatus); } catch { /* non-fatal */ }

    // Audit trail (owner request Dec 3 2026): say which automatic rule fired.
    const autoSource = newStatus === 'on_break'
      ? 'auto_idle_break'
      : newStatus === 'off_duty'
        ? (opts.trackApplied === false ? 'auto_idle_departure' : 'auto_idle_offduty')
        : 'auto_idle_resume';

    try {
      await setDriverStatusFn({
        newStatus,
        anchorTime: anchorIso,
        previousStatus: previousStatus || undefined,
        source: autoSource,
        reason,
      });
      // Share the change time with the toggle's 60 s / 15 min guards; a break
      // starts at the backdated mark, not at the moment it was written.
      try {
        const { writeStatusSince } = await import('./statusSince');
        writeStatusSince(driverId, newStatus, { at: Date.now(), startedAt: anchorMs });
      } catch { /* non-fatal */ }
      lastWriteAtRef.current = nowMs();
      writingRef.current = false;
      return true;
    } catch (e) {
      log('status write FAILED', e?.message || e);
      // Never leave the toggle showing a status the server refused.
      s.status = previousStatus;
      if (previousStatus) {
        try {
          await applyDriverStatusLocally({ userId: driverId, newStatus: previousStatus, seedUser: currentUser });
        } catch { /* non-fatal */ }
        try { locationTracker.setDriverStatus(previousStatus); } catch { /* non-fatal */ }
      }
      persist();
      lastWriteAtRef.current = nowMs();
      writingRef.current = false;
      return false;
    }
  }, [persist, currentUser]);

  const stampStopTime = useCallback(async (stop, markMs) => {
    if (!stop?.id) return;
    const wall = edmontonWallString(new Date(markMs));
    log('stamp stop', stop.delivery_id || stop.id, '->', wall);
    try {
      await updateDeliveryLocal(stop.id, { actual_delivery_time: wall });
    } catch (e) {
      log('stop stamp failed', e?.message || e);
    }
  }, []);

  const push = useCallback(async ({ title, body, actions = null, tag, data = {} }) => {
    if (!currentUser?.id) return;
    try {
      await base44.functions.invoke('pushSendV2', {
        user_id: currentUser.id,
        title,
        body,
        tag: tag || 'rxdeliver_auto_idle',
        url: '/',
        requireInteraction: true,
        ...(actions ? { actions } : {}),
        data,
      });
      log('push sent:', title);
    } catch (e) {
      log('push failed', e?.message || e);
    }
  }, [currentUser?.id]);

  // ── ask / answer plumbing ─────────────────────────────────────────────────
  const askQuestion = useCallback(async (kind, mark, question, extra = {}) => {
    const s = stateRef.current;
    const deadline = nowMs() + ANSWER_WINDOW_MS;
    const requestId = `${kind}-${mark}-${nowMs()}`;
    s.pending = { kind, mark, askedAt: nowMs(), deadline, question, requestId, ...extra };
    persist();
    setPrompt({ kind, question, askedAt: nowMs(), deadline });
    // OWNER REQUEST (Dec 7 2026): the driver must also get a push carrying the
    // same wording as the in-app panel. No action buttons: an interactive
    // data-only push is not drawn by Android unless the app is already alive
    // (the same rule that removed the Stops Accepted button), so the push is a
    // plain card and the panel's Yes / No stay in the app.
    await push({
      title: kind === 'resume' ? 'Back on duty?' : 'RxDeliver',
      body: question,
      tag: `rxdeliver_auto_idle_${kind}`,
      data: { auto_idle_kind: kind, request_id: requestId },
    });
  }, [persist, push]);

  const finishPending = useCallback(async (answer) => {
    const s = stateRef.current;
    const p = s.pending;
    if (!p) return;
    s.pending = null;
    setPrompt(null);
    persist();

    const status = await readStatus();

    if (p.kind === 'resume') {
      if (answer === 'yes') {
        const moveAt = p.movementAt || nowMs();
        await applyStatus('on_duty', roundInstantToFiveMin(moveAt, 'floor'), 'resume answered/auto');
      } else {
        log('resume declined — staying', status);
        s.reaskAt = nowMs() + REASK_MS;
        // He answered "no": the spot he is standing on is his new still anchor,
        // so this relocation can never trigger the same question again.
        s.stillAnchor = s.lastFix ? { ...s.lastFix } : s.stillAnchor;
        s.movingSince = 0;
        s.movingTicks = 0;
        persist();
      }
      return;
    }

    if (answer === 'yes' || answer === 'timeout') {
      const target = p.kind === 'break' ? 'on_break' : 'off_duty';
      const ok = await applyStatus(target, p.mark, answer === 'timeout' ? 'silence' : 'answered yes');
      // Only the off-duty case touches the deal: it happens after the last stop.
      if (ok && p.kind === 'offduty' && p.lastStop) {
        // The stop keeps its own finish time; only the duty status is backdated.
        await stampStopTime(p.lastStop, p.lastStopMark || p.mark);
      }
      if (p.kind === 'offduty') {
        await push({
          title: 'RxDeliver',
          body: `You were set off duty at ${hhmm(p.mark)} — backdated to when you stopped moving with no stops left.`,
          tag: 'rxdeliver_auto_idle_applied',
        });
      }
      // OWNER REQUEST (Dec 7 2026): when the 5-minute window closes with no answer
      // the system applies the break itself, and the driver gets a second push
      // naming the time movement stopped.
      if (p.kind === 'break' && answer === 'timeout') {
        await push({
          title: 'RxDeliver',
          body: `No answer, so you were put on break at ${hhmm(p.mark)} — the time your movement stopped.`,
          tag: 'rxdeliver_auto_idle_applied',
        });
      }
    } else {
      // OWNER REPORT (Dec 9 2026): declining left the OLD parked window armed, so
      // the next stop (a light, 5 minutes later) inherited its running clock and
      // re-asked "you have not moved". A decline restarts the clock: the window
      // is dropped, the spot becomes the new still anchor, and a fresh window
      // has to fill up again before he is asked once more.
      log('declined', p.kind, '— parked clock restarts, re-ask in a fresh window');
      s.reaskAt = nowMs() + REASK_MS;
      s.window = null;
      s.stillAnchor = s.lastFix ? { ...s.lastFix } : s.stillAnchor;
      s.movingSince = 0;
      s.movingTicks = 0;
      persist();
    }
  }, [applyStatus, persist, push, readStatus, stampStopTime]);

  // Deadline timer: the 5-minute window closes on the dot, not on the next tick.
  useEffect(() => {
    if (!allowed || !prompt) return undefined;
    const ms = Math.max(0, prompt.deadline - Date.now());
    const id = setTimeout(() => { finishPending('timeout'); }, ms + 500);
    return () => clearTimeout(id);
  }, [allowed, prompt, finishPending]);

  // answer from the in-app banner OR a notification action button
  useEffect(() => {
    if (!allowed) return undefined;
    const onMessage = (event) => {
      const d = event?.data;
      if (!d || d.type !== 'notification_action') return;
      if (d.action === 'auto_idle_yes') finishPending('yes');
      if (d.action === 'auto_idle_no') finishPending('no');
    };
    navigator.serviceWorker?.addEventListener?.('message', onMessage);
    return () => navigator.serviceWorker?.removeEventListener?.('message', onMessage);
  }, [allowed, finishPending]);

  // ── the tick ──────────────────────────────────────────────────────────────
  const tick = useCallback(async (incomingFix = null) => {
    lastTickAtRef.current = nowMs();
    const s = stateRef.current;
    if (busyRef.current) return;
    busyRef.current = true;
    try {
      const status = await readStatus();
      const cached = locationTracker.getCachedPosition();
      // PREFER THE FIX THAT WOKE US (owner request Dec 24 2026): it carries the
      // time the position was actually taken, which is what the parked window
      // must be measured from. A throttled or frozen timer can leave a stale
      // cached position, so only trust a fix timestamp from the last 10 minutes
      // — an OS-cached position from earlier in the day must never backdate a
      // break. Falls back to the cached position at "now".
      const rawAt = Number(incomingFix?.timestamp);
      const fixAt = Number.isFinite(rawAt) && rawAt > 0 && (nowMs() - rawAt) <= 10 * 60 * 1000 ? rawAt : nowMs();
      const pos = (incomingFix && Number.isFinite(Number(incomingFix.latitude)) && Number.isFinite(Number(incomingFix.longitude)))
        ? { latitude: Number(incomingFix.latitude), longitude: Number(incomingFix.longitude), at: fixAt }
        : (cached ? { ...cached, at: nowMs() } : null);
      if (!pos) { log('no fix — skip'); return; }

      // OWNER REPORT (Nov 9 2026): 45 minutes on break, set back on duty, and the
      // break ask fired immediately because the parked window opened BEFORE the
      // break and kept aging (the on-break ticks returned early and never closed
      // it). Break / off-duty time is not parked-on-duty time: close the window
      // and clear the re-ask clock whenever the driver is not on duty, and start a
      // fresh window the moment they come back on duty.
      if (status !== 'on_duty') {
        if (s.window) { log('not on duty — parked window closed'); s.window = null; persist(); }
        s.reaskAt = 0;
        s.lastStatus = status;
      } else if (s.lastStatus && s.lastStatus !== 'on_duty') {
        log('back on duty from', s.lastStatus, '— parked window restarts now');
        s.window = null;
        s.reaskAt = 0;
        s.lastStatus = status;
        persist();
      } else {
        s.lastStatus = status;
      }

      const prev = s.lastFix;
      s.lastFix = { latitude: pos.latitude, longitude: pos.longitude, at: pos.at || nowMs() };
      const speed = prev ? kmhBetween(prev, s.lastFix, Math.max(1000, s.lastFix.at - prev.at)) : 0;
      const t = nowMs();

      // ── evening shutdown (owner spec Dec 2 2026) ─────────────────────────
      // Read today's stops up front so the whole tick knows whether any work is
      // left. Past 6 PM with nothing left, the resume question is disabled: a
      // driver sitting at home after his last stop must not be asked if he is
      // back on duty, and any question already on screen is dropped rather than
      // auto-applying an on-duty flip overnight.
      const { active, lastFinished, finishedList, firstStartMinutes } = await readTodayStops(currentUser.id);
      // ── DAY ROLLOVER (owner report Dec 13 2026) ──────────────────────────
      // The applied/pending state is persisted, so a toggle this detector made on
      // an earlier day could still arm today's "are you back on duty?" question.
      // The duty ask must always be judged against the CURRENT date, so state that
      // belongs to a previous day is dropped here before any branch reads it.
      const todayKey = edmontonTodayKey();
      if (s.dayKey !== todayKey) {
        if (s.applied || s.pending) log('day rolled over — clearing previous day detector state');
        s.dayKey = todayKey;
        s.applied = null;
        s.pending = null;
        s.window = null;
        s.movingSince = 0;
        s.movingTicks = 0;
        s.reaskAt = 0;
        s.stillAnchor = s.lastFix ? { ...s.lastFix } : null;
        setPrompt(null);
        persist();
      }
      const edmontonMinutes = edmontonNowMinutes();
      const edmontonHour = Math.floor(edmontonMinutes / 60);
      const edmontonDow = new Date(`${edmontonTodayKey()}T00:00:00`).getDay();
      const morningFromHour = (edmontonDow === 0 || edmontonDow === 6)
        ? MORNING_WEEKEND_FROM_HOUR
        : MORNING_WEEKDAY_FROM_HOUR;
      const noStopsLeft = !active || active.length === 0;
      // Only the OFF-DUTY side is switched off. An on-duty driver still gets the
      // normal break / off-duty handling after his last stop.
      const eveningQuiet = status !== 'on_duty' && noStopsLeft && edmontonHour >= EVENING_QUIET_HOUR;
      if (eveningQuiet) {
        if (s.pending?.kind === 'resume') { log('evening: dropping pending resume question'); setPrompt(null); s.pending = null; }
        s.movingSince = 0;
        s.movingTicks = 0;
        s.stillAnchor = s.lastFix ? { ...s.lastFix } : null;
        persist();
        return;
      }

      // pending question: cancel on movement, otherwise wait for the answer
      if (s.pending) {
        // MOVEMENT FIRST (owner report Dec 9 2026): the timeout used to be
        // checked before this, so a phone that slept through the answer window
        // while the driver drove applied the break at the old mark on the first
        // tick after waking. If he has moved, the question is stale — drop it
        // instead of answering it for him.
        const movedFrom = s.pending.anchor;
        if (movedFrom && distTo(movedFrom, s.lastFix) > PARK_RADIUS_M) {
          log('movement detected inside the answer window — cancelling pending toggle');
          s.pending = null;
          s.window = null;
          setPrompt(null);
          persist();
          return;
        }
        if (t >= s.pending.deadline) {
          log('answer window expired — applying');
          await finishPending('timeout');
          return;
        }
        return; // waiting on the answer
      }

      // suppression: parked at one of our own ACTIVE stops (cycling stops excluded)
      let atActiveStop = false;
      for (const d of active) {
        if (isCyclingStop(d)) continue;
        const pt = await resolveStopPoint(d);
        if (pt && distTo(pt, s.lastFix) <= STOP_RADIUS_M) { atActiveStop = true; break; }
      }
      if (atActiveStop) {
        if (s.window) log('suppressed — parked at an active stop');
        s.window = null;
        persist();
        return;
      }

      if (status !== 'on_duty') {
        // Resume detection only applies when WE put them on break / off duty.
        //
        // OWNER REPORT (Dec 2 2026): "sitting still for the last half hour and it
        // keeps asking are you back on duty every 5 or 10 minutes". The old check
        // measured distance from the spot where the break was APPLIED, so once the
        // driver moved to a new spot and parked (e.g. beside a cycling end marker)
        // the distance never shrank and every answer window produced the same
        // question again. Movement now means real, sustained movement: the still
        // anchor follows him whenever he is not moving, and the question needs two
        // consecutive displaced fixes at speed over at least 90 seconds.
        // Morning window: sustained movement at the start of the day asks the
        // driver to go on duty even when this detector never set him off duty.
        // OWNER SPEC (Dec 9 2026): open an hour before the first stop, close an hour
        // after it. No scheduled start anywhere on the route falls back to the
        // weekday / weekend clock floor.
        const inMorningWindow = firstStartMinutes != null
          ? edmontonMinutes >= firstStartMinutes - MORNING_LEAD_MINUTES && edmontonMinutes <= firstStartMinutes + MORNING_GRACE_MINUTES
          : edmontonHour >= morningFromHour && edmontonHour < MORNING_TO_HOUR;
        const morningAsk = inMorningWindow && !noStopsLeft;
        // ── NO WORK TODAY = NO DUTY QUESTION (owner report Dec 13 2026) ──────
        // "I keep getting this excess movement notification would you like to go
        // on duty message even though I've got no stops for today. The movement
        // detection mechanism should only be asking the driver to go on duty if
        // that driver has stops assigned for that day." The resume branch used to
        // fire on ANY sustained movement once this detector had applied a toggle
        // at some point, with no check for work that day, so a driver with an
        // empty route was nagged every time he drove. Both the resume ask and the
        // morning ask now require at least one non-terminal stop on TODAY's route
        // (readTodayStops is keyed to edmontonTodayKey, never the calendar's
        // selected date), and a resume question already on screen is dropped.
        const hasWorkToday = (active?.length || 0) > 0;
        if (!hasWorkToday) {
          if (s.pending?.kind === 'resume') {
            log('no stops assigned today — dropping pending resume question');
            setPrompt(null);
            s.pending = null;
          }
          if (s.movingSince || s.movingTicks) {
            log('no stops assigned today — duty ask disabled');
          }
          s.movingSince = 0;
          s.movingTicks = 0;
          s.stillAnchor = s.lastFix ? { ...s.lastFix } : null;
          persist();
          return;
        }
        if ((s.applied && s.applied.anchor) || morningAsk) {
          const fix = s.lastFix;
          if (!s.stillAnchor) s.stillAnchor = { ...fix };
          const displaced = distTo(s.stillAnchor, fix);
          const movingNow = speed > SLOW_KMH;
          if (!movingNow || displaced <= PARK_RADIUS_M) {
            // Parked (or GPS jitter): absorb this spot as the new still anchor.
            if (s.movingSince || s.movingTicks) {
              log('not moving — movement streak cleared');
            }
            s.stillAnchor = { ...fix };
            s.movingSince = 0;
            s.movingTicks = 0;
            persist();
            return;
          }
          if (!s.movingSince) s.movingSince = t;
          s.movingTicks = (s.movingTicks || 0) + 1;
          const movingForMs = t - s.movingSince;
          if (s.movingTicks < 2 || movingForMs < 90 * 1000) {
            log('movement not sustained yet:', Math.round(displaced), 'm,', Math.round(movingForMs / 1000), 's');
            persist();
            return;
          }
          if (t < (s.reaskAt || 0)) return;
          const movementAt = s.movingSince;
          // Arm the re-ask clock BEFORE asking, so a tick landing while the answer
          // is being written can never fire the same question twice.
          s.reaskAt = t + REASK_MS;
          s.movingSince = 0;
          s.movingTicks = 0;
          s.stillAnchor = { ...fix };
          persist();
          log('resume detected, moved', Math.round(displaced), 'm over', Math.round(movingForMs / 1000), 's', morningAsk ? '(morning)' : '');
          const question = morningAsk
            ? "Good morning — you're on the move. Go on duty?"
            : "I've detected significant movement, are you back on duty?";
          // Pull the app forward on the APK so the driver actually sees the
          // question instead of finding it in the tray later.
          bringAppToFront('RxDeliver', question);
          await askQuestion('resume', null, question, {
            movementAt,
            anchor: fix,
            morning: !!morningAsk,
          });
        }
        return;
      }

      // ── WHERE is the driver standing? (owner spec Dec 2 2026) ──────────────
      // home is judged from the AppUser record, a finished marker from the stop's
      // own coordinates. Home is checked first so a home that also happens to be
      // near a finished stop still counts as home.
      const atHome = !!s.home && distTo(s.home, s.lastFix) <= HOME_RADIUS_M;
      let atFinishedStop = false;
      for (const d of finishedList || []) {
        const pt = await resolveStopPoint(d);
        if (pt && distTo(pt, s.lastFix) <= STOP_RADIUS_M) { atFinishedStop = true; break; }
      }
      const windowRadius = atHome ? HOME_RADIUS_M : PARK_RADIUS_M;
      const slowLimit = atHome ? HOME_SLOW_KMH : SLOW_KMH;

      // parked-window bookkeeping
      // MOVEMENT KILLS THE WINDOW (owner report Dec 9 2026): checked BEFORE the
      // window can trigger, so a drive between two stops can never be measured
      // as one long park and re-ask "you have not moved".
      const resetReason = parkWindowResetReason({
        window: s.window,
        fix: s.lastFix,
        speed,
        slowLimit,
        radius: s.window?.radius || PARK_RADIUS_M,
      });
      if (resetReason) {
        log(resetReason === 'moving'
          ? 'moving inside the park window — still clock restarts'
          : 'moved away from the park anchor — window reset');
        s.window = null;
        persist();
        return;
      }

      if (!s.window) {
        if (speed <= slowLimit) {
          s.window = {
            anchor: { latitude: pos.latitude, longitude: pos.longitude },
            // The parked clock starts when the fix says he stopped, so a tick that
            // was throttled (or a background fix stream) still measures real time.
            startedAt: Math.min(t, s.lastFix.at || t),
            radius: windowRadius,
          };
          log('window opened, speed', speed.toFixed(1), 'km/h', atHome ? '(home)' : '');
          persist();
        }
        return;
      }

      // OWNER ROOT CAUSE (Dec 15 2026): "I finished the stop I'm sitting at at 3:48
      // and it only waited 2 minutes before saying hey you've been idle for five."
      // The park window opened while he was still WORKING the stop (he had been
      // parked at the marker since 15:45), so by the time he completed it at
      // 15:48:59 the clock was already full and the prompt fired two minutes
      // later claiming five. For a park at a finished stop the clock cannot start
      // before the stop was finished: whenever the window opened earlier than the
      // last stop's own finish, re-anchor it to that finish so the 5-minute wait
      // is measured from the moment he actually stopped working.
      const lastFinishMs = (() => {
        if (!lastFinished) return null;
        const ft = parseAnyTimestamp(lastFinished.actual_delivery_time);
        return ft ? ft.getTime() : null;
      })();
      if (lastFinishMs != null && s.window.startedAt < lastFinishMs) {
        log('window opened before the last stop finished — idle clock re-anchored to', hhmm(lastFinishMs));
        s.window.startedAt = lastFinishMs;
        persist();
      }

      const parkedFor = t - s.window.startedAt;

      // 8. left the finished last stop while still on duty -> off duty, informational push
      if (!active.length) {
        const leftStop = lastFinished && s.departedStopId !== lastFinished.id
          ? await (async () => {
            const pt = await resolveStopPoint(lastFinished);
            return pt ? { stop: lastFinished, moved: distTo(pt, s.lastFix) } : null;
          })()
          : null;
        if (leftStop && leftStop.moved > PARK_RADIUS_M) {
          const stopTime = parseAnyTimestamp(leftStop.stop.actual_delivery_time);
          const mark = roundInstantToFiveMin(stopTime ? stopTime.getTime() : t, 'ceil');
          log('driver left the finished last stop while on duty — off duty at', hhmm(mark));
          const ok = await applyStatus('off_duty', mark, 'left finished last stop', { trackApplied: false });
          if (ok) {
            s.departedStopId = leftStop.stop.id;
            await stampStopTime(leftStop.stop, mark);
            await push({
              title: 'RxDeliver',
              body: `You are still on duty — you were just set off duty at ${hhmm(mark)}.`,
              tag: 'rxdeliver_auto_idle_left_stop',
            });
          }
          return;
        }
      }

      // 5 min at a finished marker or at home, 10 min anywhere else.
      const triggerMs = atFinishedStop || atHome
        ? (atFinishedStop ? FINISHED_STOP_TRIGGER_MS : HOME_TRIGGER_MS)
        : ELSE_TRIGGER_MS;
      if (parkedFor < triggerMs) return;
      if (t < (s.reaskAt || 0)) return;

      // BACKDATE by the same 5 or 10 minutes that triggered it: the toggle starts
      // when the driver actually stopped moving, floored to the 5-minute mark so
      // the whole window is credited. setDriverStatus ceils break/off-duty
      // boundaries, and a value already on a mark is left alone.
      let mark = roundInstantToFiveMin(s.window.startedAt || t, 'floor');
      // A stop's own time is NEVER rewritten with the backdated break time, and
      // the break can never start before the last stop finished: clamp to the
      // stop's own stamp when one exists.
      // The clamp rounds the stop's finish UP to the next 5-minute mark, which is
      // the first mark at or after the stop was actually delivered. It matters
      // because the idle clock is re-anchored to that finish above: a stop
      // completed at 15:48:59 asks at 15:53:59 and starts the break at 15:50, so
      // the break never overlaps the delivery that was completed at 15:48:59.
      const stopStamp = lastFinished
        ? (() => {
          const stopTime = parseAnyTimestamp(lastFinished.actual_delivery_time);
          return stopTime ? roundInstantToFiveMin(stopTime.getTime(), 'ceil') : null;
        })()
        : null;
      if (stopStamp != null && mark < stopStamp) mark = stopStamp;
      const minutes = Math.round(triggerMs / 60000);
      const where = atHome ? 'at home' : (atFinishedStop ? 'at your finished stop' : 'in place');
      log(`trigger: still ${minutes} min ${where} — backdating to`, hhmm(mark));

      // OWNER WORDING (Dec 2 2026): plain sentences that name the trigger and the
      // backdated break time, with a home-specific line that also says when he got
      // there. "since your last stop" is dropped for the anywhere-else case because
      // there is no stop there.
      const breakQuestion = atHome
        // The arrival time is the same backdated break time, so the sentence can
        // never say he arrived after the break started.
        ? `You arrived home at ${hhmm(mark)} and have not moved for at least ${minutes} min since your last stop. Would you like to start your break for ${hhmm(mark)}?`
        : atFinishedStop
          ? `You have not moved for ${minutes} min since your last stop. Would you like to start your break for ${hhmm(mark)}?`
          : `You have not moved for ${minutes} min. Would you like to start your break for ${hhmm(mark)}?`;

      // OWNER FIX (Dec 7 2026): the break question never armed the re-ask clock,
      // so any hiccup in the status write made the very next tick ask again -
      // three prompts for one answer. Arm it before asking, exactly like the
      // resume question does.
      s.reaskAt = t + REASK_MS;
      persist();

      if (active.length > 0) {
        await askQuestion('break', mark, breakQuestion, {
          anchor: s.window.anchor,
        });
      } else {
        s.reaskAt = t + REASK_MS;
        persist();
        await askQuestion('offduty', mark, `Still ${minutes} min ${where} with no stops left. Go off duty at ${hhmm(mark)}?`, {
          anchor: s.window.anchor,
          lastStop: lastFinished || null,
          lastStopMark: stopStamp,
        });
      }
    } catch (e) {
      log('tick error', e?.message || e);
    } finally {
      busyRef.current = false;
    }
  }, [applyStatus, askQuestion, currentUser?.id, finishPending, persist, push, readStatus, readTodayStops, resolveStopPoint, stampStopTime]);

  // OWNER REPORT (Dec 7 2026): the 5-minute auto-answer must still land when the
  // phone was asleep or the app was in the background, where timers are throttled.
  // Check the pending deadline the moment the app is visible again and apply it
  // there and then, at the suggested time rather than the time he looked at it.
  useEffect(() => {
    if (!allowed) return undefined;
    const onVisible = () => {
      if (document.visibilityState && document.visibilityState !== 'visible') return;
      tick();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, [allowed, tick]);

  useEffect(() => {
    if (!allowed) return undefined;
    log('detector armed');

    // OWNER REQUEST (Dec 24 2026): drive the detector from the NATIVE location
    // feed. The 60 s interval below is throttled by Android once the APK is in the
    // background, so a driver parked at home was never asked; locationTracker.onFix
    // fires on every delivered fix including the native foreground service's, so
    // the same state machine now advances while the app is hidden. Throttled to
    // one evaluation per TICK_MS because the native feed can deliver every second.
    const unsubscribeFixes = locationTracker.onFix?.((fix) => {
      if (busyRef.current) return;
      if (nowMs() - lastTickAtRef.current < TICK_MS) return;
      tick(fix);
    });

    timerRef.current = setInterval(() => { tick(); }, TICK_MS);
    const first = setTimeout(() => { tick(); }, 8000);
    return () => {
      clearInterval(timerRef.current);
      clearTimeout(first);
      try { unsubscribeFixes?.(); } catch (_) { /* already gone */ }
      log('detector stopped');
    };
  }, [allowed, tick]);

  if (!allowed) return null;

  // in-app answer banner (the push can be missed; this always works)
  if (!prompt) return null;
  return (
    /* The open Radix dialog dismisses itself on any pointerdown that reaches the
       document, so an answer tap would ALSO close the Fees panel behind it. The
       prompt owns the tap: stopping it here keeps that panel open while Yes/No runs.
       CLICKABLE OVER ANY OPEN DIALOG (owner report Dec 18 2026: "if the auto break
       detection confirmation dialogue appears while the Fees panel is open I am
       unable to click yes or no because the Fees panel has control even though the
       break dialogue is on top"). Radix's modal Dialog locks the page with
       react-remove-scroll, which puts `pointer-events: none` on <body> and re-enables
       it only on the dialog content; pointer-events is an INHERITED property, so this
       banner inherited `none` and swallowed every tap even though z-[62000] paints it
       above the panel. Re-asserting pointer-events on the banner restores the buttons
       without touching the scroll lock. */
    <div
      className="fixed bottom-20 left-1/2 -translate-x-1/2 z-[62000] w-[92vw] max-w-sm rounded-xl border border-amber-300 bg-amber-50 shadow-xl p-3 pointer-events-auto dark:bg-amber-950 dark:border-amber-700"
      style={{ pointerEvents: 'auto' }}
      onPointerDown={(e) => e.stopPropagation()}>
      <div className="text-sm font-semibold text-amber-900 dark:text-amber-100">{prompt.question}</div>
      <div className="text-[11px] text-amber-700 dark:text-amber-300 mt-1">
        Auto-applies in {Math.max(0, Math.ceil((prompt.deadline - Date.now()) / 60000))} min if you don't answer.
      </div>
      <div className="flex gap-2 mt-2">
        <button
          type="button"
          onClick={() => finishPending('yes')}
          className="flex-1 h-9 rounded-md bg-emerald-600 text-white text-sm font-semibold">
          Yes
        </button>
        <button
          type="button"
          onClick={() => finishPending('no')}
          className="flex-1 h-9 rounded-md bg-slate-200 text-slate-800 text-sm font-semibold dark:bg-slate-700 dark:text-slate-100">
          No
        </button>
      </div>
    </div>
  );
}

function hhmm(ms) {
  const d = new Date(ms);
  return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}
