/**
 * Hey Doc — driver voice assistant logic, extracted as a hook so the
 * on/off toggle button (stats panel) and the response overlay (chip
 * / banner, rendered lower on the dashboard) can share one listening
 * session without duplicating state.
 *
 * See HeyDocToggleButton.jsx (the stats panel button) and
 * HeyDocOverlay.jsx (the chip/banner) for the UI pieces.
 */
import { useState, useRef, useCallback, useEffect } from 'react';
import { parseHeyDocCommand, resolveCallTarget } from './heyDocParser';
import { askRxAssist, isRxAssistLikelyUnavailable } from '@/components/utils/rxAssistClient';
import { getMapsUrl } from '@/components/utils/mapHelpers';
import { applyVoiceDataWrite, resolveVoiceTarget, describeVoiceWrite } from './voiceDataWrites';

// ── Native APK speech shim ──────────────────────────────────────────────
// The Android WebView does NOT implement the Web Speech API. When we're
// running inside the APK wrapper (window.AndroidNative + hasNativeSpeech),
// this class backs the same start/abort/onresult/onend contract the wake
// session uses, forwarding to MainActivity's SpeechRecognizer bridge and
// mapping its callbacks into the web SpeechRecognition event shapes.
class NativeSpeechRecognition {
  constructor() {
    this.continuous = false;
    this.interimResults = false;
    this.lang = 'en-CA';
    this.maxAlternatives = 1;
    this.onresult = null;
    this.onend = null;
    this.onerror = null;
    this.onstart = null;
    this._aborted = false;
    // The standby handler lives outside the session object, because the native
    // energy gate fires it while NO session exists. Preserve it across every
    // new NativeSpeechRecognition, or arming would silently drop the gate.
    const priorStandby = (typeof window !== 'undefined' && window.__nativeSpeech
      && window.__nativeSpeech.onStandbySpeech) || null;
    window.__nativeSpeech = {
      onStandbySpeech: priorStandby || (() => {}),
      onResult: (text, isFinal) => {
        if (this._aborted || !this.onresult || typeof text !== 'string') return;
        try {
          this.onresult({
            resultIndex: 0,
            results: [{ isFinal: !!isFinal, length: 1, 0: { transcript: text } }],
          });
        } catch {}
      },
      onError: (err) => {
        if (this._aborted || !this.onerror) return;
        try { this.onerror({ error: err }); } catch {}
      },
      onEnd: () => {
        if (this._aborted) return; // abort() already fired onend locally
        try { this.onend?.(); } catch {}
      },
    };
  }
  start() {
    this._aborted = false;
    try {
      window.AndroidNative.startVoiceRecognition();
    } catch {
      this.onerror?.({ error: 'service-not-allowed' });
      this.onend?.();
    }
  }
  abort() {
    if (this._aborted) return;
    this._aborted = true;
    try { window.AndroidNative.stopVoiceRecognition(); } catch {}
    try { this.onend?.(); } catch {}
  }
  stop() {
    try { window.AndroidNative.stopVoiceRecognition(); } catch {}
  }
}

// OWNER REPORT (Dec 2 2026): the Fold8 logged 'Error invoking hasNativeSpeech:
// Java bridge method invocation error' and '[ChunkErrorBoundary] Caught error:
// Error invoking hasNativeSpeech'. This helper runs during RENDER (const SR =
// getSpeechRecognition()), so a bridge throw became a render error the chunk
// boundary swallowed and logged as an uncaught failure. A native bridge that
// throws is a HANDLED fallback case, not a crash: catch it, fall back to the
// web SpeechRecognition, and log one quiet line so the hourly monitor can tell
// a handled bridge outage from a real uncaught bridge fault.
let _nativeBridgeWarned = false;
const getSpeechRecognition = () => {
  if (typeof window === 'undefined') return null;
  try {
    if (window.AndroidNative?.hasNativeSpeech?.()) return NativeSpeechRecognition;
  } catch (e) {
    if (!_nativeBridgeWarned) {
      _nativeBridgeWarned = true;
      try {
        console.warn(`[HeyDoc] native speech bridge unavailable, using web speech: ${e?.message || e}`);
      } catch { /* logging must never throw */ }
    }
  }
  return window.SpeechRecognition || window.webkitSpeechRecognition || null;
};

const digitsOnly = (v) => String(v || '').replace(/\D/g, '');

const TERMINAL_STATUSES = ['completed', 'failed', 'cancelled', 'returned'];

const WAKE_PATTERNS = [
  /\b(?:hey|hay|okay|ok)\s+(?:doc|dock|dog|doctor|dot|talk)\b/,
  /\ba\s+(?:doc|dock|dog)\b/,
];

const findWake = (normText, loose) => {
  for (const re of WAKE_PATTERNS) {
    const m = normText.match(re);
    if (m) return m;
  }
  // Loose mode (VAD-triggered sessions on mobile web): the speech burst
  // opened the session mid-word, so the "Hey" half of the wake phrase is
  // often clipped — accept the bare "Doc" call sign in these sessions only.
  if (loose) {
    const m = normText.match(/\b(?:doc|dock)\b/);
    if (m) return m;
  }
  return null;
};

const armedStorageKey = (userId) => `heydoc_armed_${userId || 'default'}`;

// Silent always-listening gate (owner request, 10 Dec 2026). The APK holds the
// mic open on a native energy gate and only spins up the recognizer when someone
// speaks, so there is no start/stop ding and no off/on flapping on silence.
const nativeStandbyAvailable = () => {
  try {
    return !!(window.AndroidNative && window.AndroidNative.isVoiceStandbyAvailable
      && window.AndroidNative.isVoiceStandbyAvailable());
  } catch { return false; }
};

const isNativeApk = () => {
  try { return !!(window.AndroidNative && window.AndroidNative.isNative && window.AndroidNative.isNative()); } catch { return false; }
};

const micBlockedMessage = () =>
  isNativeApk()
    ? 'Open Android Settings > Apps > RxDeliver > Permissions > Microphone, and set it to Allow. Then tap the mic again.'
    : 'Tap the lock/info icon next to the address bar, open Permissions, and set Microphone to Allow. Then tap the mic again.';

const micBlockedSpeech = () =>
  isNativeApk()
    ? 'The microphone is blocked. Open Android app settings, allow the microphone for this app, then tap the mic again.'
    : 'The microphone is blocked. Open browser permissions, allow the microphone, then tap the mic again.';

const speak = (text) => {
  try {
    if (!('speechSynthesis' in window) || !text) return;
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'en-CA';
    u.rate = 1;
    window.speechSynthesis.speak(u);
  } catch (error) {
    console.error('[HeyDoc] TTS failed:', error);
  }
};

// RxAssist answers in paragraphs. Reading one aloud takes forever on a phone
// mount, so the voice gets the first couple of sentences and the chip keeps the
// full text.
const shortenForSpeech = (text) => {
  const clean = String(text || '')
    .replace(/\*\*/g, '')
    .replace(/^[•\-*]\s*/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  const sentences = clean.match(/[^.!?]+[.!?]+/g);
  let out = sentences ? sentences.slice(0, 2).join(' ') : clean;
  if (out.length > 240) out = `${out.slice(0, 240).replace(/\s\S*$/, '')}…`;
  return out || 'Sorry, I did not get an answer.';
};

// Short confirmation beep (Web Audio) — quick feedback the wake word
// was heard, without our own TTS being captured back as a command.
let audioCtx = null;
const chime = () => {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.connect(gain); gain.connect(audioCtx.destination);
    osc.frequency.value = 880;
    osc.type = 'sine';
    gain.gain.setValueAtTime(0.0001, audioCtx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.15, audioCtx.currentTime + 0.03);
    gain.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + 0.25);
    osc.start();
    osc.stop(audioCtx.currentTime + 0.3);
  } catch {}
};

const findCurrentStop = (deliveries) => {
  const active = (deliveries || []).filter(
    (d) => !TERMINAL_STATUSES.includes(d?.status) && !['pending', 'staged'].includes(d?.status)
  );
  return (
    active.find((d) => d.isNextDelivery === true) ||
    active.filter((d) => d.en_route_status === 'in_transit' || d.status === 'en_route' || d.status === 'in_transit')
      .sort((a, b) => (a.stop_order ?? 999) - (b.stop_order ?? 999))[0] ||
    active.sort((a, b) => (a.stop_order ?? 999) - (b.stop_order ?? 999))[0] ||
    null
  );
};

export function useHeyDoc({ currentUser, filteredDeliveries, patients, stores, appUsers, enabled }) {
  const [armed, setArmed] = useState(false);
  const [awaitingCommand, setAwaitingCommand] = useState(false);
  // Live mic input level 0..1 while the VAD standby holds the mic. Published
  // as a window event ('heydoc-miclevel') instead of state — the mic button's
  // meter listens and updates its DOM directly, so a talking driver never
  // re-renders the dashboard tree.
  const micLevelRef = useRef(null);
  const setMicLevel = useCallback((v) => {
    micLevelRef.current = v;
    try { window.dispatchEvent(new CustomEvent('heydoc-miclevel', { detail: v })); } catch {}
  }, []);
  const [chip, setChip] = useState(null); // { icon, title, body }
  const recognitionRef = useRef(null);
  const armedRef = useRef(false);
  const awaitingRef = useRef(false);
  const wakeHeardRef = useRef(false);
  const restartTimerRef = useRef(null);
  const awaitTimeoutRef = useRef(null);
  const chipTimerRef = useRef(null);
  const cmdDebounceRef = useRef(null);
  // Wake-listen restart backoff (ms). Chrome/Android plays the listening
  // bleep and flashes the "mic in use" indicator on EVERY recognition
  // start; sessions that hear no speech back off 300 -> 600 -> 1200 ...
  // up to 15s so an idle phone isn't bleeping every second. Any speech
  // resets it to 300ms so follow-up commands stay snappy.
  const wakeBackoffRef = useRef(300);
  // ── Silent VAD standby (mobile web) ───────────────────────────────────
  // Chrome/Android plays a bleep + mic indicator on EVERY recognition
  // start, so an always-restarting wake listener bleeps all day. Instead
  // the mic stays silently open (getUserMedia) and a tiny energy detector
  // listens for a speech burst; only real speech opens a recognition
  // session (the bleep lands mid-voice, masked by the driver talking).
  const vadStreamRef = useRef(null);
  const vadCtxRef = useRef(null);
  const vadTimerRef = useRef(null);
  const vadModeRef = useRef(false); // true = VAD standby engine (mobile web)
  const nativeStandbyModeRef = useRef(false); // true = native energy gate (APK)
  const startVadStandbyRef = useRef(null);
  const armNativeStandbyRef = useRef(null); // APK energy gate opener
  const pendingActionRef = useRef(null); // { action, deliveryId, label, progressBody, progressSpeech }
  const pendingTimerRef = useRef(null);

  const SR = getSpeechRecognition();
  const canUse = !!(SR && enabled && currentUser);

  const showChip = useCallback((icon, title, body, speakText) => {
    if (chipTimerRef.current) clearTimeout(chipTimerRef.current);
    setChip({ icon, title, body });
    if (speakText) speak(speakText);
    chipTimerRef.current = setTimeout(() => setChip(null), 12000);
  }, []);

  const clearTimers = () => {
    if (restartTimerRef.current) { clearTimeout(restartTimerRef.current); restartTimerRef.current = null; }
    if (awaitTimeoutRef.current) { clearTimeout(awaitTimeoutRef.current); awaitTimeoutRef.current = null; }
    if (cmdDebounceRef.current) { clearTimeout(cmdDebounceRef.current); cmdDebounceRef.current = null; }
    if (vadTimerRef.current) { clearInterval(vadTimerRef.current); vadTimerRef.current = null; }
  };

  const setAwaiting = useCallback((value) => {
    awaitingRef.current = value;
    setAwaitingCommand(value);
    if (awaitTimeoutRef.current) { clearTimeout(awaitTimeoutRef.current); awaitTimeoutRef.current = null; }
    if (value) {
      awaitTimeoutRef.current = setTimeout(() => {
        awaitingRef.current = false;
        setAwaitingCommand(false);
      }, 10000);
    }
  }, []);

  const stopRecognition = useCallback(() => {
    clearTimers();
    try { recognitionRef.current?.abort?.(); } catch {}
    recognitionRef.current = null;
    wakeHeardRef.current = false;
    awaitingRef.current = false;
    setAwaitingCommand(false);
  }, []);

  // ── RxAssist fallback (owner request Dec 10 2026) ──────────────────────
  // Hey Doc's own commands are a fixed script. Anything it does not recognise is
  // handed to RxAssist with the stop on screen and the answer is spoken back.
  // Read-only from here: if RxAssist proposes a write action the voice says it
  // is ready and points at the assistant panel, because nothing writes without
  // a human tap.
  const askAiFallback = useCallback(async (text) => {
    const trimmed = String(text || '').trim();
    if (!trimmed) {
      showChip('error', 'Nothing heard', 'I did not catch any speech.', "I didn't catch that.");
      return;
    }
    if (isRxAssistLikelyUnavailable()) {
      showChip(
        'error',
        'Not understood',
        `"${trimmed}" — try "what's the address" or "call the store".`,
        "Sorry, I didn't understand that, and the assistant is offline right now. Say what can I say for a list of commands."
      );
      return;
    }
    const stop = findCurrentStop(filteredDeliveries);
    showChip('info', 'Checking', `"${trimmed}"`, 'Let me check.');
    try {
      const dashCtx = typeof window !== 'undefined' ? window.__currentDashboardContext : null;
      const res = await askRxAssist({
        question: trimmed,
        page: 'Driver dashboard',
        date: dashCtx?.deliveryDate || undefined,
        deliveryId: stop?.id || undefined,
        patientId: stop?.patient_id || undefined,
        storeId: stop?.store_id || undefined,
      });
      if (res?.reply) {
        const tail = res.action ? ' I have prepared that change, confirm it in the assistant panel.' : '';
        showChip('info', 'RxAssist', `${res.reply}${tail}`, `${shortenForSpeech(res.reply)}${tail}`);
        return;
      }
      const msg = res?.message || 'RxAssist could not answer that right now.';
      showChip('error', 'No answer', msg, msg);
    } catch (_) {
      showChip('error', 'No answer', 'RxAssist is unavailable right now.', 'The assistant is unavailable right now.');
    }
  }, [filteredDeliveries, showChip]);

  const handleCommand = useCallback((rawText) => {
    // ── Voice confirmation gate ─────────────────────────────────────
    // If a stop action is pending confirmation, the next utterance is
    // read as yes / no. Anything else cancels the pending action and is
    // processed as a brand-new command instead.
    if (pendingActionRef.current) {
      const pending = pendingActionRef.current;
      pendingActionRef.current = null;
      if (pendingTimerRef.current) { clearTimeout(pendingTimerRef.current); pendingTimerRef.current = null; }
      const normCmd = ` ${String(rawText).toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ')} `;
      const isYes = /\b(?:yes|yeah|yep|yup|confirm|confirmed|correct|sure|do it|go ahead)\b/.test(normCmd);
      const isNo = /\b(?:no|nope|nah|cancel|cancelled|never mind|forget it|dont|don't)\b/.test(normCmd);
      if (isYes) {
        if (pending.kind === 'duty') {
          const bridge = typeof window !== 'undefined' ? window.__rxDriverStatusChange : null;
          if (!bridge) {
            showChip('error', 'Not available', 'Duty status cannot be changed on this device.',
              'I cannot change duty status on this device. Use the status button on the dashboard.');
            return;
          }
          showChip('info', 'Working on it', `${pending.label}…`, 'One moment.');
          Promise.resolve(bridge(pending.status)).then((result) => {
            if (result?.ok) {
              showChip('on', 'Done', `You are now ${String(pending.status).replace('_', ' ')}.`,
                `Done. You are now ${String(pending.status).replace('_', ' ')}.`);
            } else {
              showChip('error', 'Refused', result?.message || 'The app refused that change.',
                'That change did not go through. The app refused it, so check the message on the status button.');
            }
          }).catch(() => {
            showChip('error', 'Refused', 'The app refused that change.', 'That change did not go through.');
          });
          return;
        }
        // ── Voice value write (owner split, 10 Dec 2026) ───────────────
        // The read-back already named the stop and the exact value; a yes here
        // writes it through the same path a hand edit takes.
        if (pending.kind === 'write') {
          showChip('info', 'Saving', `${pending.label}…`, 'Saving that now.');
          applyVoiceDataWrite({
            delivery: pending.delivery,
            intent: pending.intent,
            patients: patients || [],
          }).then((res) => {
            if (res?.ok) {
              showChip('on', 'Saved', res.message, res.speech);
            } else {
              showChip('error', 'Not saved', res?.message || 'The save failed.', res?.speech || 'That did not save, so nothing changed.');
            }
          }).catch((e) => {
            showChip('error', 'Not saved', String(e?.message || e), 'That did not save, so nothing changed.');
          });
          return;
        }
        window.dispatchEvent(new CustomEvent('heydoc:stopAction', { detail: { deliveryId: pending.deliveryId, action: pending.action } }));
        showChip('info', 'Working on it', pending.progressBody, pending.progressSpeech);
        return;
      }
      if (isNo) {
        showChip('off', 'Cancelled', `${pending.label} cancelled.`, `${pending.label} cancelled.`);
        return;
      }
      // Neither yes nor no — fall through and parse it as a new command.
    }

    const command = parseHeyDocCommand(rawText);
    const stop = findCurrentStop(filteredDeliveries);

    const dial = (phone, who) => {
      const num = digitsOnly(phone);
      if (!num) {
        showChip('error', 'No phone number', `No phone on file for ${who}`, `There's no phone number on file for ${who}.`);
        return;
      }
      showChip('call', 'Calling', `${who}: ${phone}`, `Calling ${who}.`);
      window.location.href = `tel:${num}`;
    };

    if (command.type === 'help') {
      const body = [
        'Name — who the stop is for',
        'Address — where to go',
        'Phone — the phone number',
        'Notes — delivery notes',
        'Call the store — dials the pickup store',
        'Call [name] — dials a person or store',
        'Optimize my route — best stop order',
        'Start / complete / fail / return stop — with a yes confirm',
        'Retry, restart or delete this stop — with a yes confirm',
        'Navigate — opens maps for this stop',
        'Update my GPS — moves this stop to where you are',
        'Go on duty / go off duty / take a break — with a yes confirm',
        'Phone, notes, unit and buzzer — "update the unit number to 101 Buzz 123"',
        'COD — "add five dollars to the COD", "change the collected type to debit"',
        'Preferences and options — "turn on call on arrival", "remove the fridge item"',
        'Support ticket — "create a support ticket"',
      ].join('\n');
      showChip('info', 'Available commands', body,
        'You can ask for the name, address, phone number, or notes of your current stop. Say call the store, or call, then a name, to dial anyone. Say optimize my route to re-order your stops. Say start, complete, fail, return, retry, restart or delete to work a stop, say navigate to open maps, say update my GPS to move the stop to where you are, or say go on duty, go off duty or take a break. Anything I change, I will always ask for a yes first.');
      return;
    }

    // ── Duty status (v2.52.012) ──────────────────────────────────────
    // Routed through the real toggle bridge, so the 60-second accidental-flip
    // ignore, the 15-minute break question and the mid-route off-duty block
    // all still decide. A refusal is spoken as a refusal, never as done.
    if (command.type === 'duty_on' || command.type === 'duty_off' || command.type === 'duty_break') {
      const target = command.type === 'duty_on' ? 'on_duty' : command.type === 'duty_off' ? 'off_duty' : 'on_break';
      const label = command.type === 'duty_on' ? 'Go on duty' : command.type === 'duty_off' ? 'Go off duty' : 'Start break';
      pendingActionRef.current = { kind: 'duty', status: target, label };
      pendingTimerRef.current = setTimeout(() => { pendingActionRef.current = null; }, 15000);
      setAwaiting(true);
      showChip('info', `${label}?`, 'Say yes to confirm, or no to cancel.',
        `Do you want to ${command.type === 'duty_on' ? 'go on duty' : command.type === 'duty_off' ? 'go off duty' : 'start a break'}? Say yes to confirm, or no to cancel.`);
      return;
    }

    // ── Navigate: hand off to the maps app, no data written ──────────
    if (command.type === 'navigate') {
      if (!stop) {
        showChip('error', 'No current stop', 'You have no active stop right now.', 'You have no active stop right now.');
        return;
      }
      const patient = (patients || []).find((p) => p?.id === stop.patient_id);
      const store = (stores || []).find((s) => s?.id === stop.store_id);
      const address = stop.patient_id ? (patient?.address || '') : (store?.address || '');
      const url = getMapsUrl(address);
      if (!url) {
        showChip('error', 'No address', 'That stop has no address to navigate to.', 'That stop has no address on file, so I cannot open directions.');
        return;
      }
      showChip('call', 'Navigating', address, `Opening directions to ${stop.patient_id ? (patient?.full_name || 'the stop') : (store?.name || 'the pickup')}.`);
      window.open(url, '_blank');
      return;
    }

    // ── Voice value writes (owner split, 10 Dec 2026) ──────────────────
    // VOICE owns these; the AI panel only reads the same fields back. Every one
    // names the resolved stop and the exact new value, then waits for a yes.
    if (command.type === 'set_phone' || command.type === 'set_patient_notes'
      || command.type === 'set_delivery_notes' || command.type === 'set_unit'
      || command.type === 'set_cod_amount' || command.type === 'set_cod_type'
      || command.type === 'set_patient_pref' || command.type === 'set_delivery_option') {
      const resolved = resolveVoiceTarget({
        deliveries: filteredDeliveries || [],
        currentStop: stop,
        targetText: command.target,
      });
      if (resolved.error) {
        if (resolved.error === 'no_current_stop') {
          showChip('error', 'No stop', 'You are not on a stop right now.',
            'You are not on a stop right now, so name the stop you want.');
        } else if (resolved.error === 'stop_number_not_found') {
          showChip('error', 'No such stop', `There is no stop ${resolved.number} on this route.`,
            `There is no stop ${resolved.number} on this route.`);
        } else if (resolved.error === 'ambiguous') {
          showChip('error', 'Which one?', `${resolved.target} matches ${resolved.candidates.join(' and ')}.`,
            `Which stop did you mean, ${resolved.candidates.join(' or ')}?`);
        } else {
          showChip('error', 'No such stop', `I could not find "${resolved.target}".`,
            `I could not find a stop called ${resolved.target}.`);
        }
        return;
      }
      const readBack = describeVoiceWrite(command, resolved.label);
      pendingActionRef.current = { kind: 'write', intent: command, delivery: resolved.delivery, label: resolved.label };
      pendingTimerRef.current = setTimeout(() => { pendingActionRef.current = null; }, 20000);
      setAwaiting(true);
      showChip('info', 'Confirm', `${readBack} Say yes to confirm, or no to cancel.`, `${readBack} Say yes to confirm, or no to cancel.`);
      return;
    }

    // ── Support ticket: the AI owns the ticket action, so hand it over ──
    if (command.type === 'ticket') {
      showChip('info', 'Sending to the assistant', command.text, 'Passing that to the assistant.');
      askAiFallback(`Create a support ticket for the app owner with this report from the driver: ${command.text}`);
      return;
    }

    if (command.type === 'complete_stop' || command.type === 'fail_stop' || command.type === 'return_stop'
      || command.type === 'start_stop' || command.type === 'retry_stop' || command.type === 'restart_stop'
      || command.type === 'delete_stop' || command.type === 'update_gps') {
      if (!stop) {
        showChip('error', 'No current stop', 'You have no active stop right now.', 'You have no active stop right now.');
        return;
      }
      const action = {
        complete_stop: 'complete',
        fail_stop: 'fail',
        return_stop: 'return',
        start_stop: 'start',
        retry_stop: 'retry',
        restart_stop: 'restart',
        delete_stop: 'delete',
        update_gps: 'update_gps',
      }[command.type];
      const label = {
        complete: 'Complete',
        fail: 'Fail',
        return: 'Return',
        start: 'Start',
        retry: 'Retry',
        restart: 'Restart',
        delete: 'Delete',
        update_gps: 'Update GPS',
      }[action];
      const patient = (patients || []).find((p) => p?.id === stop.patient_id);
      const store = (stores || []).find((s) => s?.id === stop.store_id);
      const stopName = stop.patient_id
        ? (patient?.full_name || stop.patient_name || 'this stop')
        : (store?.name || 'this stop');
      pendingActionRef.current = {
        action,
        deliveryId: stop.id,
        label,
        progressBody: `${label}ing ${stopName}…`,
        progressSpeech: `${
          action === 'return' ? 'Returning'
          : action === 'fail' ? 'Marking failed'
          : action === 'start' ? 'Starting'
          : action === 'retry' ? 'Retrying'
          : action === 'restart' ? 'Restarting'
          : action === 'delete' ? 'Deleting'
          : action === 'update_gps' ? 'Updating the location for'
          : 'Completing'
        } ${stopName}.`,
      };
      pendingTimerRef.current = setTimeout(() => { pendingActionRef.current = null; }, 15000);
      setAwaiting(true);
      showChip('info', `${label} this stop?`, `${stopName} — say yes to confirm, or no to cancel.`,
        `Do you want to ${action === 'return' ? 'return' : action === 'update_gps' ? 'move' : action} the stop for ${stopName}? Say yes to confirm, or no to cancel.`);
      return;
    }

    if (command.type === 'optimize_route') {
      const active = (filteredDeliveries || []).filter(
        (d) => d && (d.status === 'in_transit' || d.status === 'en_route')
      );
      if (active.length === 0) {
        showChip('error', 'No active route', 'No in-transit stops to optimize. Accept your stops first.',
          'You have no active route to optimize. Accept your stops first.');
        return;
      }
      const driverId = active[0].driver_id || currentUser?.id;
      const deliveryDate = active[0].delivery_date;
      showChip('info', 'Optimizing', 'Working on the best stop order…', 'Optimizing your route. One moment.');
      let done = false;
      const cleanup = () => {
        window.removeEventListener('triggerReoptimizeRouteDone', onDone);
        clearTimeout(failTimer);
      };
      const onDone = (e) => {
        if (done) return;
        done = true;
        cleanup();
        const ok = e?.detail?.success !== false;
        if (ok) {
          showChip('info', 'Route optimized', 'Your stops are now in the best order.',
            'Route optimized. Your stops are now in the best order.');
        } else {
          showChip('error', 'Optimization failed', e?.detail?.error || 'Something went wrong. Try again in a moment.',
            'Sorry, the optimization failed. Try again in a moment.');
        }
      };
      const failTimer = setTimeout(() => onDone({ detail: { success: false, error: 'Timed out' } }), 120000);
      window.addEventListener('triggerReoptimizeRouteDone', onDone);
      window.dispatchEvent(new CustomEvent('triggerReoptimizeRoute', { detail: { driverId, deliveryDate } }));
      return;
    }

    if (command.type === 'call_store') {
      const store = (stores || []).find((s) => s?.id === stop?.store_id);
      if (!store) {
        showChip('error', 'No current stop', 'No active stop with an assigned store.', "You don't have an active stop with an assigned store.");
        return;
      }
      dial(store.phone, `store ${store.name}`);
      return;
    }

    if (command.type === 'call_name') {
      const people = (appUsers || []).filter(
        (u) => u?.phone && (u?.user_id !== currentUser?.id && u?.id !== currentUser?.id)
      );
      const match = resolveCallTarget(command.name, stores || [], people);
      if (!match) {
        showChip('error', 'Not found', `No match for "${command.name}"`, `I couldn't find anyone called ${command.name}.`);
        return;
      }
      if (match.ambiguousWith) {
        const a = match.record.user_name || match.record.name;
        const b = match.ambiguousWith.record.user_name || match.ambiguousWith.record.name;
        showChip('error', 'Multiple matches', `${a} or ${b}?`, `I found both ${a} and ${b}. Which one do you mean?`);
        return;
      }
      const who = match.kind === 'store' ? `store ${match.record.name}` : match.record.user_name;
      dial(match.record.phone, who);
      return;
    }

    if (command.type === 'info') {
      if (!stop) {
        showChip('error', 'No current stop', 'You have no active stop right now.', 'You have no active stop right now.');
        return;
      }
      const patient = (patients || []).find((p) => p?.id === stop.patient_id);
      const store = (stores || []).find((s) => s?.id === stop.store_id);
      const isPickup = !stop.patient_id;
      const stopName = isPickup ? (store?.name || 'the pickup store') : (patient?.full_name || stop.patient_name || 'the patient');
      const address = isPickup ? store?.address : patient?.address;
      const phone = isPickup ? store?.phone : (patient?.phone || patient?.phone_secondary);
      const notes = stop.delivery_notes;

      const fields = command.field === 'all' ? ['name', 'address', 'phone'] : [command.field];
      const parts = [];
      for (const f of fields) {
        if (f === 'name') parts.push(`Name: ${stopName}`);
        else if (f === 'address') parts.push(`Address: ${address || 'no address on file'}`);
        else if (f === 'phone') parts.push(`Phone: ${phone || 'no phone on file'}`);
        else if (f === 'notes') parts.push(notes ? `Notes: ${notes}` : 'No notes on this stop');
      }
      if (command.field === 'all' && notes) parts.push(`Notes: ${notes}`);

      const body = parts.filter(Boolean).join('\n');
      showChip('info', `Current stop — ${stopName}`, body, body);
      return;
    }

    if (command.type === 'none') {
      showChip('error', 'Nothing heard', 'I did not catch any speech.', "I didn't catch that.");
      return;
    }

    // Not one of the scripted commands — hand the transcript to RxAssist.
    askAiFallback(rawText);
  }, [filteredDeliveries, patients, stores, appUsers, currentUser, showChip, setAwaiting, askAiFallback]);

  const runCommandDebounced = useCallback((sessionFinalGetter, resetter, marker) => {
    if (cmdDebounceRef.current) clearTimeout(cmdDebounceRef.current);
    cmdDebounceRef.current = setTimeout(() => {
      cmdDebounceRef.current = null;
      const full = String(sessionFinalGetter() || '').trim();
      resetter?.();
      if (full) {
        if (marker) marker.sawWake = true;
        setAwaiting(false);
        handleCommand(full);
      }
    }, 900);
  }, [handleCommand, setAwaiting]);

  const startWakeSession = useCallback((opts) => {
    const vadMode = !!(opts && opts.vadMode);
    if (!armedRef.current || recognitionRef.current) return;
    let sessionFinal = '';
    // Wake-word/command engagement marker — shared with the debounced command
    // runner (which executes outside this onresult closure). Only real
    // engagement fast-paths the restart pacing; flaky WebView engines emit
    // junk transcripts constantly, and those must NOT reset the backoff.
    const sawWake = { value: false };

    const recognition = new SR();
    recognition.lang = 'en-CA';
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;

    recognition.onresult = (event) => {
      let interim = '';
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];
        if (result.isFinal) sessionFinal += ` ${result[0].transcript}`;
        else interim += ` ${result[0].transcript}`;
      }



      const norm = (s) => ` ${String(s).toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ')} `;
      const finalNorm = norm(sessionFinal);
      const interimNorm = norm(interim);

      if (awaitingRef.current) {
        let gotFinal = false;
        for (let i = event.resultIndex; i < event.results.length; i++) {
          if (event.results[i].isFinal) gotFinal = true;
        }
        if (gotFinal && sessionFinal.trim()) {
          // More finals may follow ("what" … "can I say") — debounce,
          // then execute the full accumulated sentence at once.
          runCommandDebounced(() => sessionFinal, () => { sessionFinal = ''; }, sawWake);
        } else if (interimNorm.trim()) {
          setChip({ icon: 'listening', title: 'Listening…', body: interim.trim() });
        }
        return;
      }

      const wakeInFinal = findWake(finalNorm, vadMode);
      const wakeInInterim = findWake(interimNorm, vadMode);
      if (wakeInFinal) {
        const after = finalNorm.slice(finalNorm.lastIndexOf(wakeInFinal[0]) + wakeInFinal[0].length).trim();
        const before = finalNorm.slice(0, finalNorm.indexOf(wakeInFinal[0]));
        if (before.split(' ').filter(Boolean).length > 6) {
          sessionFinal = '';
          return;
        }
        chime();
        sawWake.value = true;
        wakeBackoffRef.current = 300;
        // Enter command-collect mode either way. If words followed the wake
        // word in the same breath, seed them and start the debounce; the rest
        // of the sentence arrives as further finals and joins the same run.
        sessionFinal = after.length > 1 ? ` ${after}` : '';
        setAwaiting(true);
        setChip({ icon: 'listening', title: 'Yes?', body: 'Listening for your command…' });
        if (after.length > 1) {
          runCommandDebounced(() => sessionFinal, () => { sessionFinal = ''; }, sawWake);
        }
        return;
      }
      if (wakeInInterim && !wakeHeardRef.current) {
        wakeHeardRef.current = true;
        chime();
      }
    };

    recognition.onend = () => {
      recognitionRef.current = null;
      if (nativeStandbyModeRef.current && armedRef.current) {
        // Native gate: reopen the silent mic. No restart timer, no ding.
        if (document.visibilityState === 'visible') armNativeStandbyRef.current?.();
        return;
      }
      if (vadModeRef.current && armedRef.current) {
        // VAD engine: back to silent standby (respect visibility below)
        if (document.visibilityState === 'visible') startVadStandbyRef.current?.();
        return;
      }
      if (armedRef.current && document.visibilityState === 'visible') {
        const engaged = sawWake.value;
        const delay = engaged ? 300 : Math.min(wakeBackoffRef.current, 15000);
        if (engaged) {
          wakeBackoffRef.current = 300;
        } else {
          // No wake word heard (silence, junk transcripts, or an engine that
          // died instantly): grow the gap so the OS listening bleep + mic
          // indicator aren't firing every second.
          wakeBackoffRef.current = Math.min(wakeBackoffRef.current * 2, 15000);
        }
        restartTimerRef.current = setTimeout(() => {
          if (armedRef.current && document.visibilityState === 'visible') startWakeSession();
        }, delay);
      } else {
        wakeBackoffRef.current = 300;
      }
    };

    recognition.onerror = (event) => {
      const err = event?.error;
      if (err === 'not-allowed' || err === 'service-not-allowed') {
        armedRef.current = false;
        setArmed(false);
        showChip('error', 'Microphone blocked', micBlockedMessage(), micBlockedSpeech());
      } else if (err === 'no-speech' || err === 'network' || err === 'aborted') {
        // handled by onend restart
      } else {
        console.warn('[HeyDoc] recognition error:', err);
      }
    };

    recognitionRef.current = recognition;
    try { recognition.start(); } catch {}
  }, [SR, handleCommand, setAwaiting, showChip, runCommandDebounced]);

  // ── VAD standby engine (mobile web) ──────────────────────────────────
  const stopVad = useCallback(() => {
    if (vadTimerRef.current) { clearInterval(vadTimerRef.current); vadTimerRef.current = null; }
    if (vadStreamRef.current) {
      try { vadStreamRef.current.getTracks().forEach((t) => t.stop()); } catch {}
      vadStreamRef.current = null;
    }
    if (vadCtxRef.current) {
      try { vadCtxRef.current.close(); } catch {}
      vadCtxRef.current = null;
    }
    micLevelRef.current = null;
    setMicLevel(0);
  }, [setMicLevel]);

  const startVadStandby = useCallback(async () => {
    if (!armedRef.current || vadTimerRef.current) return;
    stopVad();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      if (!armedRef.current) {
        try { stream.getTracks().forEach((t) => t.stop()); } catch {}
        return;
      }
      vadStreamRef.current = stream;
      const Ctx = window.AudioContext || window.webkitAudioContext;
      const ctx = new Ctx();
      vadCtxRef.current = ctx;
      try { await ctx.resume(); } catch {}
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      ctx.createMediaStreamSource(stream).connect(analyser);
      const buf = new Uint8Array(analyser.fftSize);
      // Tuned for normal in-car voice: quiet speech sits ~0.008-0.03 RMS;
      // 0.025 (old) only caught near-shouting. Road/driving noise with
      // noiseSuppression stays under ~0.007.
      const TRIGGER = 0.013, QUIET = 0.007;
      let hot = 0;
      let warmup = 0; // ignore first ~1.2s (mic pop / tail of prior session)
      vadTimerRef.current = setInterval(() => {
        if (document.visibilityState !== 'visible') return; // save battery hidden
        analyser.getByteTimeDomainData(buf);
        let sum = 0;
        for (let i = 0; i < buf.length; i++) { const v = (buf[i] - 128) / 128; sum += v * v; }
        const rms = Math.sqrt(sum / buf.length);
        setMicLevel(Math.min(1, rms * 10)); // live meter: quiet speech ~0.1-0.3, talking ~0.5-1
        if (warmup < 8) { warmup += 1; return; }
        if (rms >= TRIGGER) hot += 1;
        else if (rms < QUIET) hot = 0;
        if (hot >= 2) {
          // Real speech — release the mic silently, then open the
          // recognition session (its OS bleep lands mid-voice, masked).
          hot = 0;
          stopVad();
          vadModeRef.current = true;
          startWakeSession({ vadMode: true });
        }
      }, 150);
    } catch (err) {
      console.warn('[HeyDoc] VAD standby failed:', err?.name || err);
      // Fall back to the classic always-on wake loop for this arm cycle
      vadModeRef.current = false;
      if (armedRef.current) startWakeSession();
    }
  }, [stopVad, startWakeSession]);
  startVadStandbyRef.current = startVadStandby;

  // Open the native gate. The handler is installed on window.__nativeSpeech and
  // survives every session object, so the gate keeps working after each command.
  const armNativeStandby = useCallback(() => {
    if (!armedRef.current || recognitionRef.current) return;
    try {
      window.__nativeSpeech = window.__nativeSpeech || {};
      window.__nativeSpeech.onStandbySpeech = () => {
        if (armedRef.current && !recognitionRef.current) startWakeSession();
      };
      window.AndroidNative.startVoiceStandby();
    } catch {}
  }, [startWakeSession]);
  armNativeStandbyRef.current = armNativeStandby;

  const arm = useCallback(() => {
    armedRef.current = true;
    setArmed(true);
    wakeBackoffRef.current = 300;
    // APK with the native gate: hold the mic open silently and let the gate
    // wake the recognizer. This is the path that removes the ding and the
    // off/on flapping the owner reported.
    if (nativeStandbyAvailable()) {
      nativeStandbyModeRef.current = true;
      vadModeRef.current = false;
      armNativeStandby();
      return;
    }
    // Native APK: recognition sessions are silent on-device — keep the
    // simple always-on wake loop. Mobile web (Chrome bleeps every start):
    // silent VAD standby that only opens a session when speech is heard.
    // Desktop web: no bleep either — always-on loop.
    const nativeMicBridge = (() => {
      try { return !!(window.AndroidNative && window.AndroidNative.hasNativeSpeech && window.AndroidNative.hasNativeSpeech()); } catch { return false; }
    })();
    if (!nativeMicBridge && /Android/i.test(navigator.userAgent || '') && navigator.mediaDevices?.getUserMedia) {
      // Mobile web AND old APK builds (WebView engines bleep on every start
      // and die instantly) — silent VAD standby until real speech.
      vadModeRef.current = true;
      startVadStandby();
    } else {
      vadModeRef.current = false;
      startWakeSession();
    }
  }, [startWakeSession, startVadStandby, armNativeStandby]);

  const disarm = useCallback(() => {
    armedRef.current = false;
    setArmed(false);
    nativeStandbyModeRef.current = false;
    try { window.AndroidNative?.stopVoiceStandby?.(); } catch {}
    stopRecognition();
    stopVad();
  }, [stopRecognition, stopVad]);

  // Explicit mic-permission request baked into the toggle tap.
  // getUserMedia from a user gesture triggers the real permission
  // dialog (Chrome/Android PWA + APK WebView). We release the stream
  // immediately — only the grant matters.
  const ensureMicPermission = useCallback(async () => {
    try {
      if (navigator.permissions?.query) {
        try {
          const status = await navigator.permissions.query({ name: 'microphone' });
          if (status.state === 'granted') return true;
        } catch {}
      }
    } catch {}
    try {
      if (!navigator.mediaDevices?.getUserMedia) return true; // older engine — let SpeechRecognition prompt itself
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((t) => t.stop());
      return true;
    } catch (err) {
      console.warn('[HeyDoc] mic permission denied:', err?.name, err?.message);
      return false;
    }
  }, []);

  const toggle = useCallback(async () => {
    try { window.speechSynthesis?.cancel?.(); } catch {}
    if (armedRef.current) {
      disarm();
      showChip('off', 'Hey Doc off', 'Voice commands disabled.', 'Hey Doc is off.');
      return;
    }
    const granted = await ensureMicPermission();
    if (!granted) {
      showChip(
        'error',
        'Microphone blocked',
        micBlockedMessage(),
        micBlockedSpeech()
      );
      return;
    }
    arm();
    showChip('on', 'Hey Doc on', 'Say "Hey Doc", then your command.', "Hey Doc is listening. Say Hey Doc, then your command.");
  }, [arm, disarm, showChip, ensureMicPermission]);

  // Restore persisted armed state — deferred until first user gesture
  // (mic permission/autoplay rules on iOS/Chrome).
  useEffect(() => {
    if (!canUse) return;
    let stored = null;
    try { stored = localStorage.getItem(armedStorageKey(currentUser?.id)); } catch {}
    if (stored === 'true') {
      const onFirstGesture = () => {
        window.removeEventListener('touchend', onFirstGesture);
        window.removeEventListener('click', onFirstGesture);
        if (!armedRef.current && localStorage.getItem(armedStorageKey(currentUser?.id)) === 'true') {
          arm();
        }
      };
      window.addEventListener('touchend', onFirstGesture, { once: false });
      window.addEventListener('click', onFirstGesture, { once: false });
      return () => {
        window.removeEventListener('touchend', onFirstGesture);
        window.removeEventListener('click', onFirstGesture);
      };
    }
  }, [canUse, currentUser?.id, arm]);

  useEffect(() => {
    if (!canUse) return;
    try { localStorage.setItem(armedStorageKey(currentUser?.id), armed ? 'true' : 'false'); } catch {}
  }, [armed, canUse, currentUser?.id]);

  useEffect(() => {
    if (!canUse) return;
    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') {
        try { recognitionRef.current?.abort?.(); } catch {}
        if (nativeStandbyModeRef.current) {
          try { window.AndroidNative?.stopVoiceStandby?.(); } catch {}
        }
      } else if (armedRef.current && !recognitionRef.current) {
        if (nativeStandbyModeRef.current) {
          armNativeStandbyRef.current?.();
        } else if (vadModeRef.current) {
          startVadStandbyRef.current?.();
        } else {
          restartTimerRef.current = setTimeout(() => { if (armedRef.current) startWakeSession(); }, 400);
        }
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
  }, [canUse, startWakeSession]);

  useEffect(() => () => {
    armedRef.current = false;
    stopRecognition();
    stopVad();
    if (chipTimerRef.current) clearTimeout(chipTimerRef.current);
    try { window.speechSynthesis?.cancel?.(); } catch {}
  }, [stopRecognition]);

  const dismissChip = useCallback(() => setChip(null), []);

  return { available: canUse, armed, awaitingCommand, chip, toggle, dismissChip };
}
