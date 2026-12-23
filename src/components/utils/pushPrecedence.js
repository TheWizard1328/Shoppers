/**
 * Push precedence for in-app message pop-ups.
 *
 * OWNER REQUEST (Dec 22 2026): "if push notifications are turned on and there is
 * a matching toast notification or pop up notification panel for that same push
 * notification then the push notification takes precedence and we don't show the
 * in app notification, it just stays silent in the message section of the app.
 * But if the user does not have push notifications turned on then we need the
 * toast notifications and the pop-up message banners ... but also with some kind
 * of a notification tone so the driver knows."
 *
 * The in-app copy is a Message entity, so it always lands in the message section
 * either way. This module only decides whether the POP-UP is allowed to draw.
 *
 * The decision is per DEVICE, not per user: the same person can have a tablet
 * with push granted and a browser without it, and each one has to behave on its
 * own. That is why this runs on the receiving client instead of in the sender.
 *
 * BONUS CASE (owner, same message): push is on but nothing actually arrived. The
 * service worker and the native FCM listener both report every push they
 * display, so a pop-up held back for a push waits PUSH_GRACE_MS for that report
 * and draws itself, with the tone, when it never comes.
 */
import { isCapacitorNativeApp } from './locationProviders/capacitorRuntime';

/** How long a suppressed pop-up waits for its push before it gives up. */
export const PUSH_GRACE_MS = 10000;

/** Push availability changes rarely; asking the platform on every message is waste. */
const AVAILABILITY_TTL_MS = 30000;

let _availability = { value: null, at: 0 };
let _availabilityInFlight = null;

/**
 * Is push live on THIS device right now: permission granted AND a real
 * subscription (web) or a granted native permission (APK). Anything uncertain
 * answers false, because false shows the pop-up, and a missed pop-up is worse
 * than a duplicated one.
 */
export async function isPushEnabledOnThisDevice() {
  const now = Date.now();
  if (_availability.value !== null && now - _availability.at < AVAILABILITY_TTL_MS) {
    return _availability.value;
  }
  if (_availabilityInFlight) return _availabilityInFlight;

  _availabilityInFlight = (async () => {
    let enabled = false;
    try {
      if (isCapacitorNativeApp()) {
        const mod = await import('@capacitor/push-notifications');
        const PushNotifications = mod?.PushNotifications;
        const perm = await PushNotifications.checkPermissions();
        enabled = perm?.receive === 'granted';
      } else if (typeof Notification !== 'undefined' && 'serviceWorker' in navigator) {
        if (Notification.permission === 'granted') {
          const reg = await navigator.serviceWorker.getRegistration();
          const sub = await reg?.pushManager?.getSubscription();
          enabled = !!sub;
        }
      }
    } catch (_) {
      enabled = false;
    }
    _availability = { value: enabled, at: Date.now() };
    _availabilityInFlight = null;
    return enabled;
  })();

  return _availabilityInFlight;
}

/** Forget the cached answer, e.g. after the user changes notification settings. */
export function invalidatePushAvailability() {
  _availability = { value: null, at: 0 };
}

// ── Arrival registry ──────────────────────────────────────────────────────
// Every push this device actually displayed is recorded here by the service
// worker (web) or the FCM listener (APK).
const _arrivals = [];              // { ts, messageId, body }
const ARRIVAL_KEEP_MS = 60000;
const _waiters = new Set();        // { resolve, messageId, needle, startedAt, timer }

const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();

function pruneArrivals(now = Date.now()) {
  while (_arrivals.length && now - _arrivals[0].ts > ARRIVAL_KEEP_MS) _arrivals.shift();
}

function matches(entry, waiter) {
  if (waiter.messageId && entry.messageId && String(entry.messageId) === String(waiter.messageId)) return true;
  const body = norm(entry.body);
  if (!body) return false;
  if (waiter.needle && body.includes(waiter.needle)) return true;
  // The in-app copy carries a "[Rule label]\n" prefix the push body does not.
  if (body.length > 12 && norm(waiter.raw).includes(body)) return true;
  return false;
}

function settleWaiters(entry) {
  for (const waiter of [..._waiters]) {
    if (!matches(entry, waiter)) continue;
    clearTimeout(waiter.timer);
    _waiters.delete(waiter);
    waiter.resolve(true);
  }
}

/** Called by the service worker bridge and the native FCM listener. */
export function notePushShown(info = {}) {
  const entry = {
    ts: Date.now(),
    messageId: info.messageId || info.message_id || null,
    body: info.body || '',
  };
  _arrivals.push(entry);
  pruneArrivals(entry.ts);
  settleWaiters(entry);
  return entry;
}

/**
 * Resolves true when a push for this message was displayed on this device
 * inside the grace window, false when nothing arrived.
 *
 * A push whose payload carries no message id (the rule-engine pushes only carry
 * delivery ids) still matches by body text, and as a last resort any push this
 * device showed during the window counts: the in-app copy and its push are
 * dispatched together from the same rule run, so they are seconds apart.
 */
export function waitForPushShown({ messageId = null, content = '', timeoutMs = PUSH_GRACE_MS } = {}) {
  const startedAt = Date.now();
  const needle = norm(content).slice(0, 60);
  const raw = String(content || '');
  pruneArrivals(startedAt);

  const already = _arrivals.find((e) => matches(e, { messageId, needle, raw }));
  if (already) return Promise.resolve(true);

  return new Promise((resolve) => {
    const waiter = { resolve, messageId, needle, raw, startedAt, timer: null };
    waiter.timer = setTimeout(() => {
      _waiters.delete(waiter);
      resolve(false);
    }, timeoutMs);
    _waiters.add(waiter);
  });
}

/**
 * The one call the pop-up makes.
 * show=false  -> push won, stay silent
 * show=true   -> draw the pop-up; tone=true means also chime, because push was
 *                off on this device or was on and never arrived.
 */
export async function decideInAppPopup({ messageId = null, content = '' } = {}) {
  const pushOn = await isPushEnabledOnThisDevice();
  if (!pushOn) return { show: true, tone: true, reason: 'push_off' };
  const arrived = await waitForPushShown({ messageId, content });
  if (arrived) return { show: false, tone: false, reason: 'push_delivered' };
  return { show: true, tone: true, reason: 'push_not_received' };
}

// ── Tone ──────────────────────────────────────────────────────────────────
// Only used when the pop-up draws BECAUSE push did not reach this device, so the
// driver still gets an audible cue. A tiny Web Audio chime, no asset to load and
// nothing to cache offline.
let _audioCtx = null;

function getAudioCtx() {
  try {
    if (!_audioCtx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return null;
      _audioCtx = new Ctx();
    }
    return _audioCtx;
  } catch (_) {
    return null;
  }
}

export function playInAppTone() {
  try { navigator.vibrate?.([90, 70, 90]); } catch (_) { /* not a phone */ }
  const ctx = getAudioCtx();
  if (!ctx) return;
  try {
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    const t0 = ctx.currentTime + 0.01;
    [[880, 0], [1174.66, 0.17]].forEach(([freq, offset]) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, t0 + offset);
      gain.gain.exponentialRampToValueAtTime(0.16, t0 + offset + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + offset + 0.16);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(t0 + offset);
      osc.stop(t0 + offset + 0.19);
    });
  } catch (_) { /* audio is a nicety, never a failure path */ }
}

// ── Arrival bridge (web) ──────────────────────────────────────────────────
let _bridgeInstalled = false;

export function installPushArrivalBridge() {
  if (_bridgeInstalled || typeof window === 'undefined') return;
  _bridgeInstalled = true;
  try {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('message', (event) => {
        const d = event?.data;
        if (!d || d.type !== 'rx-push-shown') return;
        notePushShown({ messageId: d.messageId || d.message_id || null, body: d.body || '' });
      });
    }
  } catch (_) { /* older webview */ }
}

installPushArrivalBridge();
