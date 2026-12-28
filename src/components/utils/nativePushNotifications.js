import { isCapacitorNativeApp, getCapacitorPlatform } from './locationProviders/capacitorRuntime';
import { notePushShown } from './pushPrecedence';
import { base44 } from '@/api/base44Client';

// ── In-app navigation helper for BrowserRouter ────────────────────────────
// The app uses react-router's BrowserRouter (not HashRouter), so setting
// window.location.hash does NOT trigger a route change. This helper uses
// pushState + popstate to navigate without a full page reload, with a
// location.href fallback for edge cases.
// Pushes now carry ABSOLUTE urls pinned to rxdeliver.wizardworxx.com (owner report
// Dec 19 2026: clicks were opening the retired bare wizardworxx.com). The APK
// navigates in place with history.pushState, which throws a SecurityError for any
// url on another origin and then fell back to a full page reload. So an absolute
// url on one of the app's OWN hosts is reduced to its path+query+hash here, which
// keeps the in-place navigation (and the preview host the owner tests on) working.
const APP_OWN_HOSTS = [
  'rxdeliver.wizardworxx.com',
  'wizardworxx.com',
  'www.wizardworxx.com',
  'preview--rx-deliver-2408a9d6.base44.app',
  'preview-sandbox--68570f3cd01bfa2d2408a9d6.base44.app',
];
function toInAppPath(targetUrl) {
  try {
    const raw = String(targetUrl || '/');
    if (!/^https?:\/\//i.test(raw)) return raw;
    const u = new URL(raw);
    if (APP_OWN_HOSTS.includes(u.hostname)) return (u.pathname || '/') + u.search + u.hash;
  } catch (_) { /* fall through to the raw value */ }
  return targetUrl;
}

function navigateInApp(targetUrl) {
  const path = toInAppPath(targetUrl);
  try {
    window.history.pushState({}, '', path);
    window.dispatchEvent(new PopStateEvent('popstate'));
  } catch (e) {
    window.location.href = path;
  }
}



/**
 * Native FCM Push Notifications (Capacitor Android)
 *
 * The standard Web Push API (Notification / PushManager / ServiceWorker) does
 * NOT work inside Android's native WebView. On the APK, we use Capacitor's
 * PushNotifications plugin instead, which gets a real FCM (Firebase Cloud
 * Messaging) token from the OS and receives pushes as native system
 * notifications — visible even when the app is killed.
 *
 * The FCM token is stored in the same PushSubscription entity as web push
 * subscriptions, but with:
 *   - endpoint = "fcm://{token}"  (so the backend can distinguish FCM vs Web Push)
 *   - p256dh_key / auth_key sent as empty strings for FCM (schema types them
 *     as required strings — null/undefined fails validation, empty string is
 *     accepted and ignored by the FCM send path)
 *
 * The backend sendPushNotification function checks the endpoint prefix to
 * route to either web-push (VAPID) or FCM (Firebase Admin SDK v1 API).
 */

let _nativePushInitialized = false;
// OWNER REPORT (Dec 8 2026): the patient portal banner's "Turn on notifications"
// did nothing inside the APK. The patient side only ever trusted its OWN stored
// token, while the app's staff push flow had already registered FCM and thrown the
// token away (it kept a 30-char prefix for diagnostics). So the banner read "off",
// the tap waited 15s for a fresh 'registration' event that never came, and then
// failed silently. The token is now kept in full, in memory and localStorage, so
// every surface can see that this device already receives notifications.
let _lastFcmToken = null;
const FCM_TOKEN_STORE = 'rxdeliver_native_fcm_token';

/** Full FCM token this device already registered, or ''. */
export function getKnownFcmToken() {
  try {
    if (_lastFcmToken) return _lastFcmToken;
    return localStorage.getItem(FCM_TOKEN_STORE) || '';
  } catch { return _lastFcmToken || ''; }
}
// Dedicated Android notification channel (see the createChannel call in init).
const PUSH_CHANNEL_ID = 'rx_general';

let _registrationListenerAdded = false;
let _lastRegistrationResult = null;
let _registrationTimeout = null;

/**
 * Check if native FCM push is available (Capacitor native + Android).
 */
export function isNativePushAvailable() {
  if (!isCapacitorNativeApp()) return false;
  const p = getCapacitorPlatform();
  // iOS IS A PUSH PLATFORM (owner report Dec 21 2026: "I can not activate the
  // push notifications for it in app and I can not activate the notifications in
  // the phones settings"). Gating on android alone meant the iOS app never asked
  // iOS for permission, so it never appeared in Settings > RxDeliver >
  // Notifications and there was no switch to turn on. iOS now runs the same init:
  // request authorization, register, and persist the APNs device token.
  return p === 'android' || p === 'ios';
}

/**
 * Get the last registration result for diagnostics.
 */
export function getRegistrationDiagnostics() {
  return _lastRegistrationResult;
}

/**
 * Initialize native push notifications.
 * Must be called after user login — the FCM token is registered with the
 * user's ID so the backend can route messages to them.
 *
 * Returns { ok, token } or { ok: false, reason }.
 */
/**
 * Short platform tag for the PushState log lines: android / ios / web.
 */
function _pushPlatformTag() {
  try {
    return getCapacitorPlatform() || 'unknown';
  } catch (_) {
    return 'unknown';
  }
}

/**
 * One visible warning when the OS is blocking this device's notifications.
 *
 * A blocked permission is invisible from the inside: the app looks healthy, the
 * server reports every push as sent, and nothing ever appears. The owner spent a
 * night chasing exactly that, so the app now says it out loud, once per session,
 * instead of failing quietly. Only a native device can be in this state.
 */
function _notifyUserPushBlocked() {
  try {
    if (window.__rxPushBlockedWarned) return;
    window.__rxPushBlockedWarned = true;
    import('sonner').then(({ toast }) => {
      const where = _pushPlatformTag() === 'ios'
        ? 'Settings > RxDeliver > Notifications'
        : 'Android Settings > Apps > RxDeliver > Notifications';
      toast.error(`Notifications are blocked on this device. Open ${where} and allow them, then reopen the app.`);
    }).catch(() => {});
  } catch (_) { /* a warning must never break boot */ }
}

export async function initNativePushNotifications(userId) {
  if (!userId) return { ok: false, reason: 'no_user_id' };
  if (!isNativePushAvailable()) return { ok: false, reason: 'not_native' };
  if (_nativePushInitialized) return { ok: true, reason: 'already_initialized' };

  try {
    const { PushNotifications } = await import('@capacitor/push-notifications');

    // Add registration listener ONCE (survives across permission requests)
    if (!_registrationListenerAdded) {
      _registrationListenerAdded = true;

      // ── Register native action types for interactive notifications ─────────
      // Android notification action buttons (e.g. the desktop-parity "Yes, I'm
      // available" / "Unavailable" buttons on Driver Availability Request pushes) require
      // Capacitor's LocalNotifications action types to be registered BEFORE any
      // notification using them is scheduled. This must happen once at startup.
      try {
        const { LocalNotifications } = await import('@capacitor/local-notifications');
        await LocalNotifications.registerActionTypes({
          types: [
            {
              id: 'AVAILABILITY_ACTIONS',
              actions: [
                { id: 'availability_yes', title: 'I Accept' },
                { id: 'availability_no', title: 'Unavailable' },
              ],
            },
            // Stops and chat need their own categories: iOS only draws a button
            // whose action id is registered under the SAME category the push names,
            // so an 'acknowledge' button under AVAILABILITY_ACTIONS (which lists
            // availability_yes/no) rendered nothing at all. Owner report Dec 21 2026.
            {
              id: 'STOPS_ACTIONS',
              actions: [
                { id: 'acknowledge', title: 'Acknowledge' },
              ],
            },
            {
              id: 'MESSAGE_ACTIONS',
              actions: [
                { id: 'mark_read', title: 'Mark as Read' },
              ],
            },
            // Idle alerts (owner request, Sep 28 2026)
            {
              id: 'OFFDUTY_IDLE_ACTIONS',
              actions: [
                { id: 'offduty_force_close', title: 'Force Close' },
              ],
            },
            {
              id: 'ONBREAK_IDLE_ACTIONS',
              actions: [
                { id: 'onbreak_acknowledge', title: 'Acknowledge' },
                { id: 'onbreak_continue', title: 'Continue Route' },
              ],
            },
          ],
        });
        console.log('[NativePush] Action types registered');
      } catch (err) {
        console.error('[NativePush] Failed to register action types:', err?.message);
      }

      PushNotifications.addListener('registration', async (token) => {
        console.log('[NativePush] FCM token received:', token.value?.substring(0, 20) + '...');
        _lastRegistrationResult = { ok: true, reason: 'token_received', token: token.value?.substring(0, 30), ts: Date.now() };
        _lastFcmToken = token.value || null;
        try { if (token.value) localStorage.setItem(FCM_TOKEN_STORE, token.value); } catch { /* private mode */ }

        if (_registrationTimeout) { clearTimeout(_registrationTimeout); _registrationTimeout = null; }

        try {
          const persisted = await persistNativeSubscription(userId, token.value);
          if (persisted) {
            console.log('[NativePush] FCM subscription persisted');
            _lastRegistrationResult = { ok: true, reason: 'persisted', token: token.value?.substring(0, 30), ts: Date.now() };
          } else {
            console.error('[NativePush] FCM token received but persistence returned null');
            _lastRegistrationResult = { ok: false, reason: 'persist_returned_null', token: token.value?.substring(0, 30), ts: Date.now() };
          }
        } catch (err) {
          console.error('[NativePush] Failed to persist FCM subscription:', err?.message);
          _lastRegistrationResult = { ok: false, reason: 'persist_failed', error: err?.message || String(err), ts: Date.now() };
        }
      });

      PushNotifications.addListener('registrationError', (err) => {
        console.error('[NativePush] FCM registration failed:', err);
        _lastRegistrationResult = { ok: false, reason: 'registration_error', error: JSON.stringify(err), ts: Date.now() };
        if (_registrationTimeout) { clearTimeout(_registrationTimeout); _registrationTimeout = null; }
      });

      PushNotifications.addListener('pushNotificationReceived', async (notification) => {
        console.log('[NativePush] Notification received:', JSON.stringify(notification).substring(0, 200));

        // Interactive pushes (Driver Availability Request, etc.) are sent by the
        // backend as DATA-ONLY FCM messages specifically so they always land here
        // — in foreground AND background/killed states — instead of being
        // auto-displayed by the OS with no way to attach action buttons. Try
        // multiple property paths — Capacitor's plugin structure varies between
        // notification-only, data-only, and combined payloads.
        const notifTitle = notification.title || notification.data?.title || notification.data?.gcm?.notification?.title || 'RxDeliver';
        const notifBody = notification.body || notification.data?.body || notification.data?.gcm?.notification?.body || '';
        const extraData = notification.data || {};
        const isInteractive = extraData.__interactive === 'true' && !!extraData.actions;

        // Store for debugging — user can check window.__receivedPushNotifs
        if (!window.__receivedPushNotifs) window.__receivedPushNotifs = [];
        window.__receivedPushNotifs.push({ ts: Date.now(), title: notifTitle, body: notifBody, data: extraData, isInteractive });

        // IN-APP PRECEDENCE (owner request Dec 22 2026): this device displayed
        // the push, so the matching in-app pop-up must stay silent and leave the
        // message in the message section. The web path reports the same thing
        // from the service worker.
        try {
          notePushShown({ messageId: extraData.message_id || extraData.messageId || null, body: notifBody });
        } catch (_) { /* never break push handling */ }

        // ── EMERGENCY STAND-DOWN (owner request Nov 14 2026) ─────────────────
        // A cancellation is the opposite of an alarm: no siren, no full-screen
        // intent. Hand it to the in-app controller (green banner + soft chime)
        // and let the silent local notification below carry it, so a visible
        // app never gets a second sound on top of the chime.
        if (extraData?.type === 'emergency_cancelled') {
          try {
            window.dispatchEvent(new CustomEvent('rx-emergency-cancelled', {
              detail: {
                alert_id: extraData.alert_id || null,
                latitude: extraData.latitude ?? null,
                longitude: extraData.longitude ?? null,
                address: extraData.address || null,
                map_url: extraData.map_url || null,
                by: extraData.by || null,
                title: notifTitle,
                body: notifBody
              }
            }));
          } catch { /* ignore */ }
        }

        // ── EMERGENCY (owner bug report Nov 14 2026) ─────────────────────────
        // Emergency pushes must not become a quiet default-channel card. Hand
        // them to the native bridge so they land on the rx_emergency channel
        // (ALARM-stream sound: audible in silent/vibrate) with a full-screen
        // intent, exactly like the proximity auto-foreground path.
        if (extraData?.type === 'emergency' || extraData?.channel === 'rx_emergency_v2' || extraData?.channel === 'rx_emergency') {
          try {
            const status = window.AndroidNative?.raiseEmergencyAlarm?.(
              notifTitle || 'RxDeliver EMERGENCY',
              notifBody || 'An emergency alert is active.'
            );
            console.log('[NativePush] Emergency alarm raised:', status);
            return;
          } catch (e) {
            console.warn('[NativePush] Emergency alarm bridge failed:', e?.message);
          }
        }

        // ARRIVAL LOG (owner report Dec 21 2026): the only way to tell "FCM never
        // reached this device" apart from "it arrived and the OS hid it" is to
        // record the arrival itself. warn, not log, because console.log is
        // stripped from production builds.
        console.warn(`[PushState] ARRIVED platform=${_pushPlatformTag()} title="${String(notifTitle).slice(0, 40)}" type=${extraData?.type || '-'} interactive=${isInteractive} vis=${document.visibilityState}`);

        try {
          const { LocalNotifications } = await import('@capacitor/local-notifications');
          // The fallback card is worthless without the display permission, and
          // schedule() used to be called without ever asking for it.
          try {
            let lp = await LocalNotifications.checkPermissions();
            if (lp?.display === 'prompt') lp = await LocalNotifications.requestPermissions();
            if (lp?.display !== 'granted') {
              console.warn(`[PushState] LOCAL_BLOCKED display=${lp?.display || 'unknown'} — the app cannot draw its own card either`);
            }
          } catch (_) { /* permission probe is best effort */ }
          const notifId = Math.floor(Math.random() * 100000) + 1;
          const notifConfig = {
            id: notifId,
            title: notifTitle,
            body: notifBody,
            extra: extraData,
            // Large icon REMOVED (owner directive, Sep 28 2026): the OS already
            // shows the app icon on the left of every card, so the large icon
            // rendered as a SECOND duplicate app icon on the right side of the
            // card. Cards drawn by this JS path had it; OS-drawn (killed-app)
            // pushes didn't — that was the some-do/some-don't inconsistency.
            // Small status-bar icon stays — monochrome silhouette, tinted brand green.
            smallIcon: 'ic_stat_notify',
            iconColor: '#22c55e',
            // The loud channel created at init, not the plugin's quiet 'default'.
            channelId: PUSH_CHANNEL_ID,
            // Cancellations are silent: the app plays its own soft chime.
            ...(extraData?.type === 'emergency_cancelled' ? { sound: null } : {}),
          };
          // Attach the registered action type so real tappable buttons render —
          // this is what gives Android parity with the desktop Web Push buttons.
          if (isInteractive && extraData.request_id) {
            notifConfig.actionTypeId = 'AVAILABILITY_ACTIONS';
          }
          await LocalNotifications.schedule({ notifications: [notifConfig] });
          console.warn(`[PushState] LOCAL_SHOWN id=${notifId} title="${String(notifTitle).slice(0, 40)}"`);
        } catch (err) {
          console.warn(`[PushState] LOCAL_FAILED ${err?.message || String(err)}`);
        }
      });

      PushNotifications.addListener('pushNotificationActionPerformed', (action) => {
        console.log('[NativePush] Notification tapped:', action.notification?.data);
        const data = action.notification?.data;
        if (data?.url) {
          navigateInApp(data.url);
        }
      });

      // Handle taps on the LocalNotifications we build ourselves — this is where
      // the "Yes, I'm available" / "Unavailable" action button taps land for interactive
      // notifications (regular non-action taps also land here with actionId 'tap').
      try {
        const { LocalNotifications } = await import('@capacitor/local-notifications');
        LocalNotifications.addListener('localNotificationActionPerformed', async (action) => {
          console.log('[NativePush] Local notif action performed:', action.actionId, action.notification?.extra);
          const extra = action.notification?.extra || {};
          const actionId = action.actionId;

          if ((actionId === 'availability_yes' || actionId === 'availability_no') && extra.request_id) {
            try {
              const result = await base44.functions.invoke('driverAvailabilityManager', {
                action: 'driver_response',
                request_id: extra.request_id,
                response: actionId === 'availability_yes' ? 'yes' : 'no',
              });
              console.log('[NativePush] Availability response sent:', actionId, result);
            } catch (err) {
              console.error('[NativePush] Failed to send availability response:', err?.message);
            }
            // Both "Yes" and "No" are intentionally silent — the driver just wants
            // to submit their response without the app popping open, reloading, or
            // navigating to the chat. The backend call above already handles it.
            return;
          }

          // ── Idle alert actions (owner request, Sep 28 2026) ──
          if (actionId === 'offduty_force_close' && extra.__idle_alert === 'offduty') {
            // Driver acknowledged the off-duty running alert — force close the app
            // (same path the idle-kill uses: stop tracking + App.exitApp()).
            try {
              const { locationTracker } = await import('./locationTracker');
              await locationTracker._forceCloseApp('App closed from notification to save battery.');
            } catch (err) {
              console.error('[NativePush] Idle-alert force close failed:', err?.message);
            }
            return;
          }
          if (extra.__idle_alert === 'onbreak') {
            // Acknowledge = dismiss only (Android auto-dismisses on action tap).
            if (actionId === 'onbreak_continue') {
              // Continue Route = toggle the driver back on duty. DriverStatusToggle
              // runs its full on-duty flow (tracker upgrade, FAB phase restore) —
              // the component is mounted whenever the app process is alive.
              window.dispatchEvent(new CustomEvent('triggerOnDutyFromNotification'));
            }
            return;
          }

          // Default: body tap (or any other action) — navigate to the notification's URL.
          if (extra?.url) {
            navigateInApp(extra.url);
          }
        });
      } catch (_) { /* non-critical */ }
    }

    // ── LOUD ALERT CHANNEL (owner report Dec 21 2026: "in app messages are
    // coming in but no Push notifications are working now") ────────────────
    // Every card the app raises went to Android's channel id 'default', which
    // the plugin creates at IMPORTANCE_DEFAULT: no heads-up, no sound of its
    // own, and if that channel is ever muted or turned down on a device, every
    // push from every path disappears at once while the server still reports
    // success. A dedicated channel is created here, at app start, with HIGH
    // importance, sound and vibration, so pushes have a loud home of their own
    // that no other app setting can quietly silence. Creating a channel is
    // idempotent and Android keeps the user's own choice once it exists.
    try {
      // Channels are an Android concept; iOS has nothing to create here and
      // must not log a failure for it.
      if (_pushPlatformTag() !== 'android') throw { silent: true };
      const { LocalNotifications } = await import('@capacitor/local-notifications');
      await LocalNotifications.createChannel({
        id: PUSH_CHANNEL_ID,
        name: 'RxDeliver alerts',
        description: 'Messages, assigned stops and account alerts',
        importance: 5,
        visibility: 1,
        sound: 'default',
        vibration: true,
        lights: true,
      });
      console.warn(`[PushState] CHANNEL_READY id=${PUSH_CHANNEL_ID}`);
    } catch (err) {
      if (!err?.silent) console.warn(`[PushState] CHANNEL_FAILED ${err?.message || String(err)}`);
    }

    let permStatus = await PushNotifications.checkPermissions();
    console.log('[NativePush] Permission status:', permStatus.receive);
    if (permStatus.receive === 'prompt') {
      permStatus = await PushNotifications.requestPermissions();
      console.log('[NativePush] After request:', permStatus.receive);
    }

    if (permStatus.receive !== 'granted') {
      // OWNER REPORT (Dec 21 2026): "in app messages are coming in but no Push
      // notifications are working now. Not even any push notification are
      // coming to any of my devises." A denied notification permission is the
      // one state that silences EVERY path at once while the server keeps
      // reporting success: FCM still accepts the send (a token exists without
      // the permission), Android then refuses to draw the card, and this init
      // returns before registering the JS listener, so the app's own fallback
      // card never runs either. It used to leave one vague line in the console,
      // which is stripped from production builds. It now logs a single parseable
      // PushState line (warn survives Terser and reaches RemoteLogEntry) and
      // tells the user, because only they can flip the OS switch.
      console.warn(`[PushState] BLOCKED platform=${_pushPlatformTag()} perm=${permStatus.receive} — the OS is refusing to draw cards for this app; enable notifications for RxDeliver in the device settings`);
      _lastRegistrationResult = { ok: false, reason: 'permission_denied', ts: Date.now() };
      _notifyUserPushBlocked();
      return { ok: false, reason: 'permission_denied' };
    }
    console.warn(`[PushState] OK platform=${_pushPlatformTag()} perm=granted — registering FCM token`);

    await PushNotifications.register();
    _nativePushInitialized = true;

    _lastRegistrationResult = { ok: null, reason: 'waiting_for_token', ts: Date.now() };
    if (_registrationTimeout) clearTimeout(_registrationTimeout);
    _registrationTimeout = setTimeout(() => {
      if (_lastRegistrationResult?.reason === 'waiting_for_token') {
        const _ios = _pushPlatformTag() === 'ios';
        _lastRegistrationResult = {
          ok: false,
          reason: 'token_timeout',
          // The old wording always blamed FCM, which is Android-only. On iOS the
          // token comes from APNs, and a timeout there means iOS never handed
          // one back - a push entitlement or delegate-forwarding problem, not
          // an FCM one (owner report Dec 21 2026: "token timeout, Error: FCM did
          // not return a token within 15 sec" on the iPhone).
          error: _ios
            ? 'APNs did not return a device token within 15 seconds'
            : 'FCM did not return a token within 15 seconds',
          ts: Date.now(),
        };
        console.error(_ios
          ? '[NativePush] APNs token timeout - iOS did not hand back a device token within 15s'
          : '[NativePush] FCM token timeout - registration did not complete within 15s');
      }
    }, 15000);

    console.log('[NativePush] Registration requested - waiting for FCM token...');
    return { ok: true, reason: 'registered' };
  } catch (err) {
    console.error('[NativePush] Init failed:', err?.message || err);
    _lastRegistrationResult = { ok: false, reason: 'init_error', error: err?.message, ts: Date.now() };
    return { ok: false, reason: 'init_error', error: err?.message };
  }
}

/**
 * Force re-register (bypasses the _nativePushInitialized flag).
 */
export async function forceReRegisterNativePush(userId) {
  _nativePushInitialized = false;
  return await initNativePushNotifications(userId);
}

/**
 * Run full push notification diagnostics.
 */
export async function runPushDiagnostics(userId) {
  const report = {
    timestamp: new Date().toISOString(),
    isNative: isNativePushAvailable(),
    platform: null,
    permission: null,
    pluginLoaded: false,
    hasRegisterMethod: false,
    hasCheckPermissionsMethod: false,
    registrationResult: _lastRegistrationResult,
    subscriptions: { total: 0, fcm: 0, web: 0 },
    errors: [],
  };

  try {
    report.platform = getCapacitorPlatform();
  } catch (e) {
    report.errors.push('Platform check: ' + e.message);
  }

  try {
    report.permission = await checkNativePushPermission();
  } catch (e) {
    report.permission = 'error';
    report.errors.push('Permission check: ' + e.message);
  }

  try {
    const { PushNotifications } = await import('@capacitor/push-notifications');
    report.pluginLoaded = !!PushNotifications;
    report.hasRegisterMethod = typeof PushNotifications.register === 'function';
    report.hasCheckPermissionsMethod = typeof PushNotifications.checkPermissions === 'function';
  } catch (e) {
    report.errors.push('Plugin load: ' + e.message);
  }

  try {
    const subs = await base44.entities.PushSubscription.filter({ user_id: userId });
    report.subscriptions.total = subs?.length || 0;
    report.subscriptions.fcm = subs?.filter(s => s.endpoint?.startsWith('fcm://')).length || 0;
    // iOS APNs tokens were being counted as "Web Push" because the old line was
    // "everything that is not fcm://". That made the panel say 3 FCM + 1 Web Push
    // while the iPhone token was sitting there registered (owner report Dec 21
    // 2026), which reads as "iOS never registered". Counted separately now.
    report.subscriptions.apns = subs?.filter(s => s.endpoint?.startsWith('apns://')).length || 0;
    report.subscriptions.web = subs?.filter(s => !s.endpoint?.startsWith('fcm://') && !s.endpoint?.startsWith('apns://')).length || 0;
  } catch (e) {
    report.errors.push('Subscription check: ' + e.message);
  }

  return report;
}

/**
 * Persist the FCM token to the PushSubscription entity.
 * Uses endpoint format "fcm://{token}" so the backend can distinguish from web push.
 *
 * IMPORTANT: PushSubscription schema types p256dh_key, auth_key, and
 * device_identifier as "string" (not nullable). Sending `null` for any of
 * these fails schema validation. p256dh_key and auth_key are marked as
 * required by the server schema, so we send empty strings for FCM
 * subscriptions (they're only used by the Web Push send path, not FCM).
 * device_identifier is optional and omitted when not available.
 */
async function persistNativeSubscription(userId, fcmToken) {
  if (!userId || !fcmToken) return null;

  // Android tokens are FCM (fcm://), iOS tokens are raw APNs device tokens
  // (apns://) because the iOS build carries no Firebase SDK - the Capacitor
  // plugin hands back the APNs token directly.
  const _isIos = (() => { try { return getCapacitorPlatform() === 'ios'; } catch (_) { return false; } })();
  const endpoint = `${_isIos ? 'apns' : 'fcm'}://${fcmToken}`;
  const deviceIdentifier = localStorage.getItem('rxdeliver_device_identifier') || null;

  let userName = null;
  try {
    const appUsers = await base44.entities.AppUser.filter({ user_id: userId });
    userName = appUsers?.[0]?.user_name || null;
  } catch (_) { /* non-critical */ }

  // Check if this FCM token already exists
  const existing = await base44.entities.PushSubscription.filter({ user_id: userId, endpoint });
  if (existing && existing.length > 0) {
    const patch = { last_used_at: new Date().toISOString() };
    if (deviceIdentifier && !existing[0].device_identifier) patch.device_identifier = deviceIdentifier;
    if (userName && !existing[0].user_name) patch.user_name = userName;
    // OWNER REPORT (Dec 28 2026): tag the host so a live-only announcement can
    // skip a device that is running the preview path.
    const host = (() => { try { return window.location.hostname; } catch (_) { return ''; } })();
    if (host && existing[0].app_host !== host) patch.app_host = host;
    const updated = await base44.entities.PushSubscription.update(existing[0].id, patch);
    console.log('[NativePush] Updated existing FCM subscription');
    return updated || existing[0];
  }

  // Build create payload. p256dh_key / auth_key are Web Push-only concepts
  // but the Base44 schema marks them as required strings. Sending empty
  // strings satisfies validation without breaking FCM (sendPushNotification
  // only uses these fields for Web Push endpoints, not fcm:// endpoints).
  const payload = {
    user_id: userId,
    endpoint,
    user_agent: navigator.userAgent,
    app_host: (() => { try { return window.location.hostname; } catch (_) { return ''; } })(),
    last_used_at: new Date().toISOString(),
    p256dh_key: '',
    auth_key: '',
  };
  if (deviceIdentifier) payload.device_identifier = deviceIdentifier;
  if (userName) payload.user_name = userName;

  const created = await base44.entities.PushSubscription.create(payload);
  console.log('[NativePush] Created new FCM subscription');
  return created;
}

/**
 * Remove native push registration (used on logout).
 */
export async function removeNativePushNotifications() {
  if (!isNativePushAvailable()) return;
  try {
    const { PushNotifications } = await import('@capacitor/push-notifications');
    await PushNotifications.removeAllDeliveredNotifications();
    _nativePushInitialized = false;
    console.log('[NativePush] Unregistered');
  } catch (_) { /* non-critical */ }
}

/**
 * Check native push permission status.
 */
export async function checkNativePushPermission() {
  if (!isNativePushAvailable()) return 'unsupported';
  try {
    const { PushNotifications } = await import('@capacitor/push-notifications');
    const status = await PushNotifications.checkPermissions();
    return status.receive;
  } catch (_) {
    return 'unsupported';
  }
}
