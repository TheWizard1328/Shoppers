import { base44 } from '@/api/base44Client';
import { isCapacitorNativeApp, getCapacitorPlatform } from '@/components/utils/locationProviders/capacitorRuntime';

// OWNER REPORT (Nov 25 2026): inside the APK the portal said "This browser cannot
// show notifications" because Android WebView has no Push API. The APK ships the
// Capacitor PushNotifications plugin (real FCM), so the portal registers an
// fcm:// subscription against the patient instead.
const PATIENT_FCM_TOKEN_KEY = 'rxdeliver_patient_fcm_token';
export const isNativeAndroid = () => {
  // OWNER REPORT (Nov 25 2026): the APK still fell through to the web path and
  // reported no_push_manager, so Capacitor's own detection is not trusted alone.
  // Any native marker means "this is the APK, use FCM".
  try {
    const cap = typeof window !== 'undefined' ? window.Capacitor : null;
    const platform = String(cap?.getPlatform?.() || cap?.platform || '').toLowerCase();
    if (platform === 'android') return true;
    if (cap?.isNativePlatform?.() === true) return true;
  } catch { /* fall through */ }
  try {
    if (isCapacitorNativeApp() && getCapacitorPlatform() === 'android') return true;
  } catch { /* fall through */ }
  try {
    if (typeof window !== 'undefined' && (window.AndroidNative || window.__RXDELIVER_NATIVE__)) return true;
    if (typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent || '') && /; wv\)/.test(navigator.userAgent || '')) return true;
  } catch { /* fall through */ }
  return false;
};

/** The Capacitor push plugin, via the bundle or the runtime bridge. */
async function getNativePushPlugin() {
  try {
    const mod = await import('@capacitor/push-notifications');
    if (mod?.PushNotifications) return { PushNotifications: mod.PushNotifications };
  } catch { /* fall through to the bridge */ }
  const bridge = typeof window !== 'undefined' ? window?.Capacitor?.Plugins?.PushNotifications : null;
  if (bridge) return { PushNotifications: bridge };
  throw new Error('push_plugin_missing');
}

/**
 * Patient portal push notifications (owner build Nov 2 2026).
 *
 * Patients are NOT Base44 users, so the staff helper in
 * components/utils/pushNotifications.js cannot be used: it needs a user id and
 * an authenticated session. This module talks to the `patientPush` backend
 * function instead, which stores the subscription under `patient:<id>` and
 * returns the VAPID public key the browser needs.
 *
 * Device requirements (no APK needed):
 *   - Android Chrome / desktop Chrome / Edge: push works from the browser.
 *   - iPhone / iPad: iOS 16.4+ and the portal must be added to the Home Screen
 *     (Apple only allows web push for installed web apps).
 */

const DEVICE_ID_KEY = 'rxdeliver_patient_device_id';

export function getPatientDeviceId() {
  try {
    let id = localStorage.getItem(DEVICE_ID_KEY);
    if (!id) {
      id = `pat-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      localStorage.setItem(DEVICE_ID_KEY, id);
    }
    return id;
  } catch {
    return '';
  }
}

export function isIosDevice() {
  try {
    const ua = navigator.userAgent || '';
    return /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && (navigator.maxTouchPoints || 0) > 1);
  } catch {
    return false;
  }
}

export function isStandalonePwa() {
  try {
    return window.matchMedia?.('(display-mode: standalone)')?.matches
      || window.navigator.standalone === true;
  } catch {
    return false;
  }
}

/**
 * FCM token this device already registered for the app's own notifications.
 * OWNER REPORT (Dec 8 2026): inside the APK the patient banner said "turn on
 * notifications" and the tap did nothing, because the APK's notifications were
 * already on and this client only looked at its own key. Read every place the
 * token can live, newest first.
 */
function getSharedFcmToken() {
  try {
    const own = localStorage.getItem(PATIENT_FCM_TOKEN_KEY);
    if (own) return own;
    const native = localStorage.getItem('rxdeliver_native_fcm_token');
    if (native) return native;
    return String(window.__rxdeliverFcmToken || '');
  } catch { return ''; }
}

export function pushSupported() {
  if (isNativeAndroid()) return true;
  return typeof window !== 'undefined'
    && 'serviceWorker' in navigator
    && 'PushManager' in window
    && 'Notification' in window;
}

async function getRegistration() {
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    const regs = await navigator.serviceWorker.getRegistrations();
    const tile = regs.find((r) => r.active?.scriptURL?.includes('map-tile-sw.js'));
    if (tile) return tile;
    await new Promise((r) => setTimeout(r, 250));
  }
  // NOTHING REGISTERED: the app deliberately unregisters service workers on the
  // preview/editor host, so a patient who taps "Turn on notifications" there had
  // no worker at all (that is the no_push_manager error). A tap is an explicit
  // request, so register the combined tile+push worker here. It caches tiles and
  // handles push only — it never caches the app shell.
  let registered = null;
  try {
    registered = await navigator.serviceWorker.register('/map-tile-sw.js').catch(() => null);
  } catch { registered = null; }
  if (registered?.pushManager) return registered;

  // NEVER wait forever: `navigator.serviceWorker.ready` does not resolve at all
  // when no worker controls the page, which left the portal stuck on
  // "Checking this device..." on iOS. Give it a hard ceiling.
  return Promise.race([
    navigator.serviceWorker.ready,
    new Promise((resolve) => setTimeout(() => resolve(null), 6000)),
  ]).catch(() => null);
}

const urlBase64ToUint8Array = (base64String) => {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = window.atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
};

/** One-line device report so a failed tap can be diagnosed on the phone itself. */
export function getPushDiagnostics() {
  const out = [];
  try {
    const cap = typeof window !== 'undefined' ? window.Capacitor : null;
    out.push(`cap=${cap ? 1 : 0}`);
    out.push(`plat=${String(cap?.getPlatform?.() || cap?.platform || 'none')}`);
    out.push(`native=${cap?.isNativePlatform?.() ? 1 : 0}`);
    out.push(`and=${typeof window !== 'undefined' && window.AndroidNative ? 1 : 0}`);
    out.push(`pm=${typeof window !== 'undefined' && 'PushManager' in window ? 1 : 0}`);
    out.push(`nt=${typeof window !== 'undefined' && 'Notification' in window ? 1 : 0}`);
    out.push(`sw=${typeof navigator !== 'undefined' && 'serviceWorker' in navigator ? 1 : 0}`);
  } catch { /* ignore */ }
  return out.join(' ');
}

/** 'unsupported' | 'blocked' | 'off' | 'on' | 'needs-install' */
export async function getPatientPushState() {
  if (isNativeAndroid()) {
    try {
      const { PushNotifications } = await getNativePushPlugin();
      const status = await PushNotifications.checkPermissions();
      if (status?.receive === 'denied') return 'blocked';
      // The APK already has notifications on: permission granted plus a token this
      // device registered (from either surface) is the truth. Do not ask again.
      if (status?.receive === 'granted' && getSharedFcmToken()) return 'on';
      return 'off';
    } catch {
      return 'off';
    }
  }
  if (!pushSupported()) {
    return isIosDevice() && !isStandalonePwa() ? 'needs-install' : 'unsupported';
  }
  if (isIosDevice() && !isStandalonePwa()) return 'needs-install';
  if (Notification.permission === 'denied') return 'blocked';
  try {
    const reg = await getRegistration();
    const sub = await reg?.pushManager?.getSubscription();
    if (sub && Notification.permission === 'granted') return 'on';
  } catch {
    /* fall through */
  }
  return 'off';
}

/** Ask permission, subscribe this device and register it against the patient. */
export async function enablePatientPush(patient) {
  if (!patient?.id) return { ok: false, reason: 'no_patient' };

  // ── APK (Capacitor + FCM) ────────────────────────────────────────────────
  if (isNativeAndroid()) {
    try {
      const { PushNotifications } = await getNativePushPlugin();
      let perm = await PushNotifications.checkPermissions();
      if (perm?.receive !== 'granted') perm = await PushNotifications.requestPermissions();
      if (perm?.receive !== 'granted') return { ok: false, reason: 'permission' };

      // Reuse the token the app already registered. Asking for a brand new one and
      // waiting on a 'registration' event is what made this tap do nothing: the
      // event had already fired for the staff push flow, so the wait just timed out.
      let token = getSharedFcmToken();
      if (!token) {
        token = await new Promise((resolve) => {
          let settled = false;
          const done = (value) => { if (!settled) { settled = true; resolve(value); } };
          try {
            PushNotifications.addListener('registration', (t) => done(t?.value || '')).catch(() => {});
            PushNotifications.addListener('registrationError', () => done('')).catch(() => {});
            PushNotifications.register().catch(() => done(''));
          } catch { done(''); }
          // The staff listener may capture the token while this waits — pick it up
          // instead of sitting out the whole timeout.
          const poll = setInterval(() => {
            const shared = getSharedFcmToken();
            if (shared) { clearInterval(poll); done(shared); }
          }, 500);
          setTimeout(() => { clearInterval(poll); done(getSharedFcmToken()); }, 8000);
        });
      }
      if (!token) return { ok: false, reason: 'no_token' };

      const res = await base44.functions.invoke('patientPush', {
        action: 'register',
        patient_id: patient.id,
        subscription: { endpoint: `fcm://${token}`, keys: { p256dh: '', auth: '' } },
        device_identifier: getPatientDeviceId(),
        user_agent: navigator.userAgent || '',
      });
      const ok = res?.data?.ok === true || res?.ok === true;
      if (ok) {
        try {
          localStorage.setItem(PATIENT_FCM_TOKEN_KEY, token);
          localStorage.setItem('rxdeliver_native_fcm_token', token);
        } catch { /* private mode */ }
      }
      return { ok, reason: ok ? null : (res?.data?.error || 'register_failed') };
    } catch (error) {
      return { ok: false, reason: error?.message || 'error' };
    }
  }

  if (!pushSupported()) {
    // iPhone/iPad: only a Safari Home Screen app can receive web push. Chrome on
    // iOS cannot, and a plain Safari tab cannot either.
    if (isIosDevice()) return { ok: false, reason: isStandalonePwa() ? 'ios_unsupported_browser' : 'needs_install' };
    return { ok: false, reason: 'unsupported' };
  }
  if (isIosDevice() && !isStandalonePwa()) return { ok: false, reason: 'needs_install' };

  try {
    if (Notification.permission === 'default') {
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') return { ok: false, reason: 'permission' };
    }
    if (Notification.permission !== 'granted') return { ok: false, reason: 'permission' };

    const reg = await getRegistration();
    if (!reg?.pushManager) return { ok: false, reason: 'no_push_manager' };

    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      const keyRes = await base44.functions.invoke('patientPush', { action: 'vapid' });
      const publicKey = keyRes?.data?.publicKey || keyRes?.publicKey;
      if (!publicKey) return { ok: false, reason: 'no_vapid_key' };
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey),
      });
    }

    const res = await base44.functions.invoke('patientPush', {
      action: 'register',
      patient_id: patient.id,
      subscription: { endpoint: sub.endpoint, keys: { p256dh: sub.toJSON().keys.p256dh, auth: sub.toJSON().keys.auth } },
      device_identifier: getPatientDeviceId(),
      user_agent: navigator.userAgent || '',
    });
    const ok = res?.data?.ok === true || res?.ok === true;
    return { ok, reason: ok ? null : (res?.data?.error || 'register_failed') };
  } catch (error) {
    return { ok: false, reason: error?.message || 'error' };
  }
}

/** Silent re-registration on portal boot.
 *  OWNER REPORT (Nov 25 2026): an Android PWA showed notifications as OFF again
 *  after the portal restarted — the toggle only ever read state, so a dropped
 *  subscription (or a not-yet-ready service worker) read as off until the patient
 *  tapped the button again. This repairs the device WITHOUT a prompt: if the
 *  permission is already granted it re-subscribes when needed and re-registers
 *  with the server, so the toggle stays green across restarts.
 */
// Both the header toggle and the banner repair on mount. Share one in-flight call
// per patient for 30s so the portal does not fire the same registration twice.
let _ensureCache = { key: '', at: 0, promise: null };

export async function ensurePatientPushRegistered(patient) {
  const key = String(patient?.id || '');
  if (!key) return { ok: false, reason: 'no_patient' };
  if (_ensureCache.key === key && _ensureCache.promise && Date.now() - _ensureCache.at < 30000) {
    return _ensureCache.promise;
  }
  const promise = _ensurePatientPushRegistered(patient);
  _ensureCache = { key, at: Date.now(), promise };
  return promise;
}

async function _ensurePatientPushRegistered(patient) {
  if (!patient?.id) return { ok: false, reason: 'no_patient' };

  if (isNativeAndroid()) {
    try {
      const { PushNotifications } = await getNativePushPlugin();
      const perm = await PushNotifications.checkPermissions();
      if (perm?.receive !== 'granted') return { ok: false, reason: 'permission' };
      const cached = getSharedFcmToken();
      if (!cached) return { ok: false, reason: 'no_token' };
      const res = await base44.functions.invoke('patientPush', {
        action: 'register',
        patient_id: patient.id,
        subscription: { endpoint: `fcm://${cached}`, keys: { p256dh: '', auth: '' } },
        device_identifier: getPatientDeviceId(),
        user_agent: navigator.userAgent || '',
      });
      const ok = res?.data?.ok === true || res?.ok === true;
      return { ok, reason: ok ? null : (res?.data?.error || 'register_failed') };
    } catch (error) {
      return { ok: false, reason: error?.message || 'error' };
    }
  }

  if (!pushSupported() || (isIosDevice() && !isStandalonePwa())) return { ok: false, reason: 'unsupported' };
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') {
    return { ok: false, reason: 'permission' };
  }

  try {
    // Wait for the service worker to be ready instead of giving up on a boot race.
    let reg = await getRegistration();
    if (!reg?.pushManager && 'serviceWorker' in navigator) {
      reg = await Promise.race([
        navigator.serviceWorker.ready,
        new Promise((resolve) => setTimeout(() => resolve(null), 4000)),
      ]);
    }
    if (!reg?.pushManager) return { ok: false, reason: 'no_push_manager' };

    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      const keyRes = await base44.functions.invoke('patientPush', { action: 'vapid' });
      const publicKey = keyRes?.data?.publicKey || keyRes?.publicKey;
      if (!publicKey) return { ok: false, reason: 'no_vapid_key' };
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey),
      });
    }
    if (!sub) return { ok: false, reason: 'no_subscription' };

    const res = await base44.functions.invoke('patientPush', {
      action: 'register',
      patient_id: patient.id,
      subscription: { endpoint: sub.endpoint, keys: { p256dh: sub.toJSON().keys.p256dh, auth: sub.toJSON().keys.auth } },
      device_identifier: getPatientDeviceId(),
      user_agent: navigator.userAgent || '',
    });
    const ok = res?.data?.ok === true || res?.ok === true;
    return { ok, reason: ok ? null : (res?.data?.error || 'register_failed') };
  } catch (error) {
    return { ok: false, reason: error?.message || 'error' };
  }
}

/** Remove this device's subscription for the patient. */
export async function disablePatientPush(patient) {
  if (!patient?.id) return { ok: false };
  if (isNativeAndroid()) {
    try {
      const token = localStorage.getItem(PATIENT_FCM_TOKEN_KEY);
      if (token) {
        await base44.functions.invoke('patientPush', {
          action: 'unregister',
          patient_id: patient.id,
          subscription: { endpoint: `fcm://${token}` },
        }).catch(() => {});
      }
      localStorage.removeItem(PATIENT_FCM_TOKEN_KEY);
      return { ok: true };
    } catch {
      return { ok: false };
    }
  }
  try {
    const reg = await getRegistration();
    const sub = await reg?.pushManager?.getSubscription();
    if (sub) {
      await base44.functions.invoke('patientPush', {
        action: 'unregister',
        patient_id: patient.id,
        subscription: { endpoint: sub.endpoint },
      }).catch(() => {});
      await sub.unsubscribe().catch(() => {});
    }
    return { ok: true };
  } catch {
    return { ok: false };
  }
}
